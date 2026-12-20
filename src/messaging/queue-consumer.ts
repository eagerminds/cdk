import { Annotations, Duration, Resource } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { NodeFunction, type NodeFunctionOptions } from '../lambda/node-function.js';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';

export interface QueueConsumerAlarmOptions {
  /** Mensajes en la cola de fallidos para que salte. Por defecto, 1. */
  readonly deadLetterMessages?: number;
  /** Antigüedad del mensaje más viejo de la cola a partir de la que salta. Por defecto, 15 minutos. */
  readonly oldestMessageAge?: Duration;
}

/** Una regla de EventBridge que lleva eventos a la cola. */
export interface QueueEventRuleOptions {
  /**
   * Los eventos que lleva. Para las llamadas a un servicio de AWS que apunta CloudTrail,
   * {@link apiCallEventPattern}.
   */
  readonly eventPattern: events.EventPattern;
  /** El bus. Por defecto, el `default` de la cuenta, donde llegan los eventos de AWS. */
  readonly eventBus?: events.IEventBus;
  readonly description?: string;
  /** Cola para los eventos que EventBridge no consigue entregar a la cola. */
  readonly deadLetterQueue?: sqs.IQueue;
  /** Grupo de mensajes, obligatorio en una cola FIFO. */
  readonly messageGroupId?: string;
}

export interface QueueConsumerProps {
  /**
   * La Lambda que procesa la cola. Con `secureParameters`, puede leer parámetros SecureString con su
   * clave KMS (por ejemplo, la clave de un API externo).
   */
  readonly consumer: NodeFunctionOptions;
  /** Nombre de la cola. Por defecto, uno generado. */
  readonly queueName?: string;
  /** Veces que se entrega un mensaje antes de pasar a la cola de fallidos. Por defecto, 5. */
  readonly maxReceiveCount?: number;
  /** Mensajes por invocación (1 a 10 000). Por defecto, 10. */
  readonly batchSize?: number;
  /** Cuánto espera Lambda a juntar un lote. Por defecto, nada. */
  readonly maxBatchingWindow?: Duration;
  /** Invocaciones simultáneas como máximo (2 a 1000). Por defecto, sin límite. */
  readonly maxConcurrency?: number;
  /** Tiempo de invisibilidad. Por defecto, seis veces el tiempo máximo del consumidor, como recomienda AWS. */
  readonly visibilityTimeout?: Duration;
  /** Cuánto se guardan los mensajes en la cola. Por defecto, 4 días; en la de fallidos, 14. */
  readonly retentionPeriod?: Duration;
  /** Cola FIFO. Por defecto, estándar. */
  readonly fifo?: boolean;
  /**
   * Clave KMS propia. Por defecto, el cifrado de SQS: EventBridge y SNS pueden enviar a la cola sin
   * permisos sobre una clave.
   */
  readonly encryptionKey?: kms.IKey;
  /** Alarmas recomendadas (mensajes en la de fallidos, mensajes atascados y las del consumidor). Por defecto, se crean. */
  readonly alarms?: boolean | QueueConsumerAlarmOptions;
  /** Reglas de EventBridge que llevan eventos a la cola, por defecto en el bus `default` ({@link QueueConsumer.addEventRule}). */
  readonly eventRules?: readonly QueueEventRuleOptions[];
}

/**
 * Cola de SQS cifrada, con su cola de fallidos (DLQ), y la Lambda que la procesa con respuesta
 * parcial por lotes (`ReportBatchItemFailures`): solo se reintentan los mensajes que fallan.
 *
 * ```ts
 * const events = new QueueConsumer(this, 'Events', { consumer: { entry: 'src/entry/consumer.ts' } });
 * ```
 *
 * Los eventos llegan a la cola desde las suscripciones del contrato ({@link EventSubscriptions}), los
 * avisos de un bucket ({@link TemporaryFilesBucket.notifyObjectCreated}), los de SES
 * ({@link MailIdentity.notifyFeedback}) o una regla propia del bus `default` (`eventRules`).
 */
export class QueueConsumer extends Construct implements IHasAlarms {
  readonly queue: sqs.Queue;
  readonly deadLetterQueue: sqs.Queue;
  readonly consumer: NodeFunction;
  readonly rules: events.Rule[] = [];
  private readonly queueAlarms: cloudwatch.Alarm[] = [];
  private readonly encryptionKey?: kms.IKey;
  private readonly fifo: boolean;
  private importedKeyWarned = false;

  constructor(scope: Construct, id: string, props: QueueConsumerProps) {
    super(scope, id);
    const maxReceiveCount = props.maxReceiveCount ?? 5;
    if (maxReceiveCount < 1) throw new Error(`${this.node.path}: \`maxReceiveCount\` tiene que ser al menos 1.`);
    const consumerTimeout = props.consumer.timeout ?? Duration.seconds(10);
    const encryption = props.encryptionKey === undefined ? sqs.QueueEncryption.SQS_MANAGED : sqs.QueueEncryption.KMS;
    const fifo = props.fifo === true ? true : undefined;
    this.fifo = props.fifo === true;
    this.encryptionKey = props.encryptionKey;

    this.deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
      fifo,
      queueName: props.queueName === undefined ? undefined : deadLetterName(props.queueName, props.fifo === true),
      retentionPeriod: Duration.days(14),
      encryption,
      encryptionMasterKey: props.encryptionKey,
      enforceSSL: true,
    });
    this.queue = new sqs.Queue(this, 'Queue', {
      fifo,
      queueName: props.queueName,
      visibilityTimeout: props.visibilityTimeout ?? Duration.seconds(consumerTimeout.toSeconds() * 6),
      retentionPeriod: props.retentionPeriod ?? Duration.days(4),
      encryption,
      encryptionMasterKey: props.encryptionKey,
      enforceSSL: true,
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount },
    });

    this.consumer = new NodeFunction(this, 'Consumer', {
      ...props.consumer,
      alarms: props.alarms === false ? false : props.consumer.alarms,
    });
    this.consumer.function.addEventSource(
      new sources.SqsEventSource(this.queue, {
        batchSize: props.batchSize ?? 10,
        maxBatchingWindow: props.maxBatchingWindow,
        maxConcurrency: props.maxConcurrency,
        reportBatchItemFailures: true,
      }),
    );

    if (props.alarms !== false) {
      const options = typeof props.alarms === 'object' ? props.alarms : {};
      const period = Duration.minutes(5);
      this.queueAlarms.push(
        thresholdAlarm(
          this,
          'DeadLetterAlarm',
          this.deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum' }),
          `Mensajes en la cola de fallidos de ${this.node.path}`,
          { threshold: options.deadLetterMessages ?? 1 },
        ),
        thresholdAlarm(
          this,
          'OldestMessageAlarm',
          this.queue.metricApproximateAgeOfOldestMessage({ period, statistic: 'Maximum' }),
          `Mensajes atascados en ${this.node.path}`,
          { threshold: (options.oldestMessageAge ?? Duration.minutes(15)).toSeconds(), evaluationPeriods: 2 },
        ),
      );
    }

    (props.eventRules ?? []).forEach((rule, index) => this.addEventRule(`EventRule${index + 1}`, rule));
  }

  /**
   * Lleva a la cola los eventos de un patrón, con una regla del bus `default` (u otro): por ejemplo,
   * las llamadas a Cognito que apunta CloudTrail. La política de la cola deja enviar a esa regla y,
   * con una clave KMS propia de este stack, la de la clave deja cifrar a EventBridge.
   */
  addEventRule(id: string, options: QueueEventRuleOptions): events.Rule {
    if (this.fifo && options.messageGroupId === undefined) throw new Error(`${this.node.path}: una cola FIFO necesita \`messageGroupId\` en la regla ${id}.`);
    this.warnImportedKey();
    const rule = new events.Rule(this, id, {
      eventBus: options.eventBus,
      description: options.description ?? `Eventos hacia ${this.node.path}`,
      eventPattern: options.eventPattern,
      targets: [new targets.SqsQueue(this.queue, { deadLetterQueue: options.deadLetterQueue, messageGroupId: options.messageGroupId })],
    });
    this.rules.push(rule);
    return rule;
  }

  /** Una clave importada no cambia su política: EventBridge necesita que deje cifrar a events.amazonaws.com. */
  private warnImportedKey(): void {
    if (this.encryptionKey === undefined || this.importedKeyWarned || Resource.isOwnedResource(this.encryptionKey)) return;
    this.importedKeyWarned = true;
    Annotations.of(this).addWarningV2(
      '@eager-minds/cdk:eventBridgeKey',
      'La clave KMS de la cola es importada: su política tiene que dejar a events.amazonaws.com usar kms:Decrypt y kms:GenerateDataKey.',
    );
  }


  get alarms(): readonly cloudwatch.Alarm[] {
    return [...this.queueAlarms, ...this.consumer.alarms];
  }
}

function deadLetterName(queueName: string, fifo: boolean): string {
  return fifo ? `${queueName.replace(/\.fifo$/, '')}-dlq.fifo` : `${queueName}-dlq`;
}

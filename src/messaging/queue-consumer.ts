import { Annotations, Duration, Resource } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { NodeFunction, type NodeFunctionOptions } from '../lambda/node-function.js';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';

const messages = catalog({
  en: {
    maxReceiveCount: (path: string) => `${path}: \`maxReceiveCount\` must be at least 1.`,
    fifoGroup: (path: string, id: string) => `${path}: a FIFO queue needs \`messageGroupId\` in the rule ${id}.`,
    importedKey: 'The queue\'s KMS key is imported: its policy must let events.amazonaws.com use kms:Decrypt and kms:GenerateDataKey.',
    deadLetterAlarm: (path: string) => `Messages in the dead-letter queue of ${path}`,
    oldestMessageAlarm: (path: string) => `Stuck messages in ${path}`,
  },
  es: {
    maxReceiveCount: (path: string) => `${path}: \`maxReceiveCount\` tiene que ser al menos 1.`,
    fifoGroup: (path: string, id: string) => `${path}: una cola FIFO necesita \`messageGroupId\` en la regla ${id}.`,
    importedKey: 'La clave KMS de la cola es importada: su política tiene que dejar a events.amazonaws.com usar kms:Decrypt y kms:GenerateDataKey.',
    deadLetterAlarm: (path: string) => `Mensajes en la cola de fallidos de ${path}`,
    oldestMessageAlarm: (path: string) => `Mensajes atascados en ${path}`,
  },
});

export interface QueueConsumerAlarmOptions {
  /** Messages in the dead-letter queue that trigger it. Default: 1. */
  readonly deadLetterMessages?: number;
  /** Age of the oldest message in the queue that triggers it. Default: 15 minutes. */
  readonly oldestMessageAge?: Duration;
}

/** An EventBridge rule that brings events to the queue. */
export interface QueueEventRuleOptions {
  /**
   * The events it brings. For the calls to an AWS service that CloudTrail records,
   * {@link apiCallEventPattern}.
   */
  readonly eventPattern: events.EventPattern;
  /** The bus. Default: the account's `default` one, where AWS events arrive. */
  readonly eventBus?: events.IEventBus;
  readonly description?: string;
  /** Queue for the events EventBridge fails to deliver to the queue. */
  readonly deadLetterQueue?: sqs.IQueue;
  /** Message group, required in a FIFO queue. */
  readonly messageGroupId?: string;
}

export interface QueueConsumerProps {
  /**
   * The function that processes the queue. With `secureParameters`, it can read SecureString
   * parameters with their KMS key (for example, an external API's key).
   */
  readonly consumer: NodeFunctionOptions;
  /** Queue name. Default: a generated one. */
  readonly queueName?: string;
  /** Times a message is delivered before it moves to the dead-letter queue. Default: 5. */
  readonly maxReceiveCount?: number;
  /** Messages per invocation (1 to 10,000). Default: 10. */
  readonly batchSize?: number;
  /** How long Lambda waits to gather a batch. Default: none. */
  readonly maxBatchingWindow?: Duration;
  /** Maximum concurrent invocations (2 to 1000). Default: no limit. */
  readonly maxConcurrency?: number;
  /** Visibility timeout. Default: six times the consumer's timeout, as AWS recommends. */
  readonly visibilityTimeout?: Duration;
  /** How long messages are kept in the queue. Default: 4 days; in the dead-letter queue, 14. */
  readonly retentionPeriod?: Duration;
  /** FIFO queue. Default: standard. */
  readonly fifo?: boolean;
  /**
   * Customer KMS key. Default: SQS encryption, so EventBridge and SNS can send to the queue without
   * permissions on a key.
   */
  readonly encryptionKey?: kms.IKey;
  /** Recommended alarms (messages in the dead-letter queue, stuck messages and the consumer's). Default: created. */
  readonly alarms?: boolean | QueueConsumerAlarmOptions;
  /** EventBridge rules that bring events to the queue, by default on the `default` bus ({@link QueueConsumer.addEventRule}). */
  readonly eventRules?: readonly QueueEventRuleOptions[];
}

/**
 * An encrypted SQS queue, with its dead-letter queue (DLQ), and the function that processes it with
 * partial batch responses (`ReportBatchItemFailures`): only the messages that fail are retried.
 *
 * ```ts
 * const events = new QueueConsumer(this, 'Events', { consumer: { entry: 'src/entry/consumer.ts' } });
 * ```
 *
 * Events reach the queue from the contract's subscriptions ({@link EventSubscriptions}), a bucket's
 * notifications ({@link TemporaryFilesBucket.notifyObjectCreated}), SES's
 * ({@link MailIdentity.notifyFeedback}) or a rule of its own on the `default` bus (`eventRules`).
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
    if (maxReceiveCount < 1) throw new Error(messages(this).maxReceiveCount(this.node.path));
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
          messages(this).deadLetterAlarm(this.node.path),
          { threshold: options.deadLetterMessages ?? 1 },
        ),
        thresholdAlarm(
          this,
          'OldestMessageAlarm',
          this.queue.metricApproximateAgeOfOldestMessage({ period, statistic: 'Maximum' }),
          messages(this).oldestMessageAlarm(this.node.path),
          { threshold: (options.oldestMessageAge ?? Duration.minutes(15)).toSeconds(), evaluationPeriods: 2 },
        ),
      );
    }

    (props.eventRules ?? []).forEach((rule, index) => this.addEventRule(`EventRule${index + 1}`, rule));
  }

  /**
   * Brings the events of a pattern to the queue, with a rule on the `default` bus (or another): for
   * example, the calls to Cognito that CloudTrail records. The queue's policy lets that rule send and,
   * with a customer KMS key from this stack, the key's policy lets EventBridge encrypt.
   */
  addEventRule(id: string, options: QueueEventRuleOptions): events.Rule {
    if (this.fifo && options.messageGroupId === undefined) throw new Error(messages(this).fifoGroup(this.node.path, id));
    this.warnImportedKey();
    const rule = new events.Rule(this, id, {
      eventBus: options.eventBus,
      description: options.description ?? `Events to ${this.node.path}`,
      eventPattern: options.eventPattern,
      targets: [new targets.SqsQueue(this.queue, { deadLetterQueue: options.deadLetterQueue, messageGroupId: options.messageGroupId })],
    });
    this.rules.push(rule);
    return rule;
  }

  /** An imported key does not change its policy: EventBridge needs it to let events.amazonaws.com encrypt. */
  private warnImportedKey(): void {
    if (this.encryptionKey === undefined || this.importedKeyWarned || Resource.isOwnedResource(this.encryptionKey)) return;
    this.importedKeyWarned = true;
    Annotations.of(this).addWarningV2(
      '@eager-minds/cdk:eventBridgeKey',
      messages(this).importedKey,
    );
  }

  get alarms(): readonly cloudwatch.Alarm[] {
    return [...this.queueAlarms, ...this.consumer.alarms];
  }
}

function deadLetterName(queueName: string, fifo: boolean): string {
  return fifo ? `${queueName.replace(/\.fifo$/, '')}-dlq.fifo` : `${queueName}-dlq`;
}

import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as pipes from 'aws-cdk-lib/aws-pipes';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import { Construct } from 'constructs';
import type { Table } from '../data/table.js';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';

/** De dónde sale un campo del evento: un atributo de texto del elemento o un valor fijo. */
export class OutboxField {
  /** El valor de un atributo de texto (`S`) del elemento. */
  static attribute(name: string): OutboxField {
    return new OutboxField(`dynamodb.NewImage.${jsonataName(name)}.S`);
  }

  /** Un valor fijo, el mismo para todos los eventos. */
  static value(text: string): OutboxField {
    return new OutboxField(JSON.stringify(text));
  }

  private constructor(
    /** @internal Expresión JSONata sobre un registro del Stream. */
    readonly _expression: string,
  ) {}
}

/** De dónde sale el `detail` del evento. */
export class OutboxDetail {
  /**
   * Un atributo de texto con el JSON del `detail`, por ejemplo `{"meta": …, "data": …}`. El evento
   * publicado lleva ese JSON como objeto, no como texto.
   */
  static jsonAttribute(name: string): OutboxDetail {
    return new OutboxDetail(`dynamodb.NewImage.${jsonataName(name)}.S`);
  }

  /** Un objeto con atributos de texto del elemento: `{ orderId: 'id' }` da `{"orderId": <valor de id>}`. */
  static fromAttributes(fields: Readonly<Record<string, string>>): OutboxDetail {
    const entries = Object.entries(fields).map(([key, attribute]) => `${JSON.stringify(key)}: dynamodb.NewImage.${jsonataName(attribute)}.S`);
    return new OutboxDetail(`$string({${entries.join(', ')}})`);
  }

  /**
   * Una expresión JSONata sobre el registro del Stream (`dynamodb.NewImage…`) que da el `detail` como
   * texto JSON.
   */
  static jsonata(expression: string): OutboxDetail {
    return new OutboxDetail(expression);
  }

  private constructor(
    /** @internal Expresión JSONata que da el texto JSON del `detail`. */
    readonly _expression: string,
  ) {}
}

/** Cómo se convierte un elemento de la bandeja en un evento. */
export interface OutboxTemplate {
  /** `source` del evento. Por defecto, el atributo `source`. */
  readonly source?: OutboxField;
  /** `detail-type` del evento. Por defecto, el atributo `detailType`. */
  readonly detailType?: OutboxField;
  /** `detail` del evento. Por defecto, el JSON del atributo `detail`. */
  readonly detail?: OutboxDetail;
}

export interface OutboxAlarmOptions {
  /** Mensajes en la cola de fallidos para que salte. Por defecto, 1. */
  readonly deadLetterMessages?: number;
  /** Ejecuciones fallidas del Pipe o de la publicación en 5 minutos. Por defecto, 1. */
  readonly failures?: number;
}

export interface OutboxProps {
  /** La tabla del servicio, con Streams activado (`stream: true`). */
  readonly table: Table | { readonly tableArn: string; readonly tableStreamArn?: string };
  /** El bus en el que se publican los eventos. */
  readonly bus: events.IEventBus;
  /** Atributo de la clave de partición. Por defecto, `PK`. */
  readonly keyAttribute?: string;
  /** Prefijo de la clave de los elementos de la bandeja. Por defecto, `OUTBOX#`. */
  readonly prefix?: string;
  readonly template?: OutboxTemplate;
  /** Registros por lote (1 a 10, lo que admite `PutEvents`). Por defecto, 10. */
  readonly batchSize?: number;
  /** Reintentos de un lote antes de mandarlo a la cola de fallidos. Por defecto, 10. */
  readonly maximumRetryAttempts?: number;
  /**
   * Desde dónde lee el Pipe al crearse. Por defecto, `TRIM_HORIZON` (lo más antiguo del Stream, hasta
   * 24 horas): no se pierde ningún evento escrito mientras se recrea, a cambio de poder repetir alguno.
   */
  readonly startingPosition?: 'TRIM_HORIZON' | 'LATEST';
  /** Retención de los registros del Pipe y de la publicación. Por defecto, un mes. */
  readonly logRetention?: logs.RetentionDays;
  /** Alarmas recomendadas: cola de fallidos y fallos al publicar. Por defecto, se crean. */
  readonly alarms?: boolean | OutboxAlarmOptions;
}

/**
 * Bandeja de salida de eventos: publica en EventBridge lo que el servicio escribe en su tabla, en la
 * misma transacción que el cambio, sin código propio.
 *
 * Un EventBridge Pipe lee el Stream de la tabla, se queda con los elementos recién insertados cuya
 * clave empieza por el prefijo (`OUTBOX#`), y se los da a una máquina de Step Functions Express que
 * los publica con `PutEvents`. Así el `detail`, guardado como texto JSON, llega al bus como objeto
 * (un Pipe solo no sabe convertir un texto en objeto). Lo que no se puede publicar va a una cola de
 * fallidos, con alarma.
 *
 * Formato por defecto de un elemento:
 *
 * | Atributo | Valor |
 * |---|---|
 * | `PK` / `SK` | `OUTBOX#{eventId}` / `EVENT` |
 * | `source` | Servicio que publica |
 * | `detailType` | Nombre del evento |
 * | `detail` | Texto JSON del `detail` |
 * | `expiresAt` | TTL |
 */
export class Outbox extends Construct implements IHasAlarms {
  readonly pipe: pipes.CfnPipe;
  readonly publisher: sfn.StateMachine;
  readonly deadLetterQueue: sqs.Queue;
  readonly role: iam.Role;
  readonly alarms: cloudwatch.Alarm[] = [];

  constructor(scope: Construct, id: string, props: OutboxProps) {
    super(scope, id);
    const streamArn = props.table.tableStreamArn;
    if (streamArn === undefined) throw new Error(`${this.node.path}: la tabla necesita Streams (\`stream: true\`).`);
    const batchSize = props.batchSize ?? 10;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10) throw new Error(`${this.node.path}: \`batchSize\` va de 1 a 10.`);
    const keyAttribute = props.keyAttribute ?? 'PK';
    const prefix = props.prefix ?? 'OUTBOX#';
    if (prefix.length === 0) throw new Error(`${this.node.path}: \`prefix\` no puede estar vacío.`);
    const retention = props.logRetention ?? logs.RetentionDays.ONE_MONTH;

    this.publisher = new sfn.StateMachine(this, 'Publisher', {
      stateMachineType: sfn.StateMachineType.EXPRESS,
      definitionBody: sfn.DefinitionBody.fromString(JSON.stringify(publisherDefinition(props.bus.eventBusArn, props.template ?? {}))),
      tracingEnabled: true,
      logs: {
        destination: new logs.LogGroup(this, 'PublisherLogs', { retention, removalPolicy: RemovalPolicy.RETAIN }),
        level: sfn.LogLevel.ERROR,
        includeExecutionData: false,
      },
    });
    props.bus.grantPutEventsTo(this.publisher);

    this.deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
      retentionPeriod: Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });
    const pipeLogs = new logs.LogGroup(this, 'PipeLogs', { retention, removalPolicy: RemovalPolicy.RETAIN });

    this.role = new iam.Role(this, 'PipeRole', {
      assumedBy: new iam.ServicePrincipal('pipes.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': Stack.of(this).account } },
      }),
      description: `Pipe de la bandeja de salida ${this.node.path}`,
    });
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:DescribeStream', 'dynamodb:GetRecords', 'dynamodb:GetShardIterator', 'dynamodb:ListStreams'],
        resources: [streamArn],
      }),
    );
    this.publisher.grantStartSyncExecution(this.role);
    this.deadLetterQueue.grantSendMessages(this.role);
    pipeLogs.grantWrite(this.role);

    this.pipe = new pipes.CfnPipe(this, 'Pipe', {
      roleArn: this.role.roleArn,
      description: `Publica la bandeja de salida (${prefix}) en el bus`,
      source: streamArn,
      sourceParameters: {
        dynamoDbStreamParameters: {
          startingPosition: props.startingPosition ?? 'TRIM_HORIZON',
          batchSize,
          maximumRetryAttempts: props.maximumRetryAttempts ?? 10,
          onPartialBatchItemFailure: 'AUTOMATIC_BISECT',
          deadLetterConfig: { arn: this.deadLetterQueue.queueArn },
        },
        filterCriteria: {
          filters: [{ pattern: JSON.stringify(outboxFilter(keyAttribute, prefix)) }],
        },
      },
      target: this.publisher.stateMachineArn,
      targetParameters: {
        stepFunctionStateMachineParameters: { invocationType: 'REQUEST_RESPONSE' },
      },
      logConfiguration: {
        level: 'ERROR',
        cloudwatchLogsLogDestination: { logGroupArn: pipeLogs.logGroupArn },
      },
    });
    this.pipe.node.addDependency(this.role);

    if (props.alarms !== false) {
      const options = typeof props.alarms === 'object' ? props.alarms : {};
      const period = Duration.minutes(5);
      this.alarms.push(
        thresholdAlarm(
          this,
          'DeadLetterAlarm',
          this.deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum' }),
          `Eventos sin publicar en la cola de fallidos de ${this.node.path}`,
          { threshold: options.deadLetterMessages ?? 1 },
        ),
        thresholdAlarm(this, 'PipeFailuresAlarm', this.metricPipe('ExecutionFailed', { period }), `Fallos del Pipe de ${this.node.path}`, {
          threshold: options.failures ?? 1,
        }),
        thresholdAlarm(this, 'PublishFailuresAlarm', this.publisher.metricFailed({ period }), `Fallos al publicar eventos en ${this.node.path}`, {
          threshold: options.failures ?? 1,
        }),
      );
    }
  }

  /** Una métrica del Pipe (`ExecutionFailed`, `ExecutionThrottled`, `Invocations`…). */
  metricPipe(metricName: string, options: cloudwatch.MetricOptions = {}): cloudwatch.Metric {
    return new cloudwatch.Metric({
      namespace: 'AWS/EventBridge/Pipes',
      metricName,
      dimensionsMap: { PipeName: this.pipe.ref },
      statistic: 'Sum',
      ...options,
    });
  }
}

/** Filtro del Pipe: elementos insertados cuya clave de partición empieza por el prefijo. */
export function outboxFilter(keyAttribute: string, prefix: string): Record<string, unknown> {
  return { eventName: ['INSERT'], dynamodb: { Keys: { [keyAttribute]: { S: [{ prefix }] } } } };
}

/**
 * Máquina de estados (JSONata) que publica un lote de registros del Stream con una sola llamada a
 * `PutEvents`, y falla si EventBridge rechaza alguno: el Pipe reintenta el lote (partiéndolo en dos)
 * y, al agotar los reintentos, lo manda a la cola de fallidos.
 */
export function publisherDefinition(busArn: string, template: OutboxTemplate): Record<string, unknown> {
  return {
    Comment: 'Publica en EventBridge los eventos de la bandeja de salida',
    QueryLanguage: 'JSONata',
    StartAt: 'Publish',
    States: {
      Publish: {
        Type: 'Task',
        Resource: 'arn:aws:states:::events:putEvents',
        Arguments: { Entries: `{% ${entriesExpression(busArn, template)} %}` },
        Next: 'CheckFailures',
      },
      CheckFailures: {
        Type: 'Choice',
        Choices: [{ Condition: '{% $states.input.FailedEntryCount > 0 %}', Next: 'Failed' }],
        Default: 'Published',
      },
      Failed: {
        Type: 'Fail',
        Error: 'PutEventsFailed',
        Cause: 'EventBridge no aceptó todos los eventos del lote',
      },
      Published: { Type: 'Succeed' },
    },
  };
}

/** Expresión JSONata que convierte los registros del Stream (`$states.input`) en las entradas de `PutEvents`. */
export function entriesExpression(busArn: string, template: OutboxTemplate): string {
  const source = (template.source ?? OutboxField.attribute('source'))._expression;
  const detailType = (template.detailType ?? OutboxField.attribute('detailType'))._expression;
  const detail = (template.detail ?? OutboxDetail.jsonAttribute('detail'))._expression;
  return (
    `[($type($states.input) = 'array' ? $states.input : [$states.input]).{` +
    `'EventBusName': ${JSON.stringify(busArn)}, 'Source': ${source}, 'DetailType': ${detailType}, 'Detail': ${detail}}]`
  );
}

/** Nombre de un atributo en una ruta JSONata: entre comillas invertidas si no es un identificador simple. */
function jsonataName(name: string): string {
  if (name.length === 0) throw new Error('El nombre de un atributo no puede estar vacío.');
  if (name.includes('`')) throw new Error(`El atributo "${name}" no puede llevar comillas invertidas.`);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name}\``;
}

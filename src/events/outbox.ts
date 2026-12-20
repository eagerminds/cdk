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
import { catalog } from '../i18n/language.js';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';

const messages = catalog({
  en: {
    noStream: (path: string) => `${path}: the table needs Streams (\`stream: true\`).`,
    batchSize: (path: string) => `${path}: \`batchSize\` goes from 1 to 10.`,
    emptyPrefix: (path: string) => `${path}: \`prefix\` cannot be empty.`,
    emptyAttribute: 'The name of an attribute cannot be empty.',
    backtick: (name: string) => `The attribute "${name}" cannot contain backticks.`,
    deadLetterAlarm: (path: string) => `Unpublished events in the dead-letter queue of ${path}`,
    pipeFailuresAlarm: (path: string) => `Pipe failures in ${path}`,
    publishFailuresAlarm: (path: string) => `Failures publishing events in ${path}`,
  },
  es: {
    noStream: (path: string) => `${path}: la tabla necesita Streams (\`stream: true\`).`,
    batchSize: (path: string) => `${path}: \`batchSize\` va de 1 a 10.`,
    emptyPrefix: (path: string) => `${path}: \`prefix\` no puede estar vacío.`,
    emptyAttribute: 'El nombre de un atributo no puede estar vacío.',
    backtick: (name: string) => `El atributo "${name}" no puede llevar comillas invertidas.`,
    deadLetterAlarm: (path: string) => `Eventos sin publicar en la cola de fallidos de ${path}`,
    pipeFailuresAlarm: (path: string) => `Fallos del Pipe de ${path}`,
    publishFailuresAlarm: (path: string) => `Fallos al publicar eventos en ${path}`,
  },
});

/** Where an event field comes from: a string attribute of the item or a fixed value. */
export class OutboxField {
  /** The value of a string attribute (`S`) of the item. */
  static attribute(name: string): OutboxField {
    return new OutboxField(`dynamodb.NewImage.${jsonataName(name)}.S`);
  }

  /** A fixed value, the same for every event. */
  static value(text: string): OutboxField {
    return new OutboxField(JSON.stringify(text));
  }

  private constructor(
    /** @internal JSONata expression over a Stream record. */
    readonly _expression: string,
  ) {}
}

/** Where the event's `detail` comes from. */
export class OutboxDetail {
  /**
   * A string attribute with the JSON of the `detail`, for example `{"meta": …, "data": …}`. The
   * published event carries that JSON as an object, not as a string.
   */
  static jsonAttribute(name: string): OutboxDetail {
    return new OutboxDetail(`dynamodb.NewImage.${jsonataName(name)}.S`);
  }

  /** An object with string attributes of the item: `{ orderId: 'id' }` gives `{"orderId": <value of id>}`. */
  static fromAttributes(fields: Readonly<Record<string, string>>): OutboxDetail {
    const entries = Object.entries(fields).map(([key, attribute]) => `${JSON.stringify(key)}: dynamodb.NewImage.${jsonataName(attribute)}.S`);
    return new OutboxDetail(`$string({${entries.join(', ')}})`);
  }

  /**
   * A JSONata expression over the Stream record (`dynamodb.NewImage…`) that gives the `detail` as a
   * JSON string.
   */
  static jsonata(expression: string): OutboxDetail {
    return new OutboxDetail(expression);
  }

  private constructor(
    /** @internal JSONata expression that gives the JSON string of the `detail`. */
    readonly _expression: string,
  ) {}
}

/** How an outbox item is turned into an event. */
export interface OutboxTemplate {
  /** The event's `source`. Default: the `source` attribute. */
  readonly source?: OutboxField;
  /** The event's `detail-type`. Default: the `detailType` attribute. */
  readonly detailType?: OutboxField;
  /** The event's `detail`. Default: the JSON of the `detail` attribute. */
  readonly detail?: OutboxDetail;
}

export interface OutboxAlarmOptions {
  /** Messages in the dead-letter queue that trigger it. Default: 1. */
  readonly deadLetterMessages?: number;
  /** Failed executions of the Pipe or of the publishing in 5 minutes. Default: 1. */
  readonly failures?: number;
}

export interface OutboxProps {
  /** The service's table, with Streams on (`stream: true`). */
  readonly table: Table | { readonly tableArn: string; readonly tableStreamArn?: string };
  /** The bus the events are published on. */
  readonly bus: events.IEventBus;
  /** Partition key attribute. Default: `PK`. */
  readonly keyAttribute?: string;
  /** Key prefix of the outbox items. Default: `OUTBOX#`. */
  readonly prefix?: string;
  readonly template?: OutboxTemplate;
  /** Records per batch (1 to 10, what `PutEvents` accepts). Default: 10. */
  readonly batchSize?: number;
  /** Retries of a batch before it is sent to the dead-letter queue. Default: 10. */
  readonly maximumRetryAttempts?: number;
  /**
   * Where the Pipe starts reading when created. Default: `TRIM_HORIZON` (the oldest in the Stream, up
   * to 24 hours): no event written while it is recreated is lost, at the cost of maybe repeating some.
   */
  readonly startingPosition?: 'TRIM_HORIZON' | 'LATEST';
  /** Retention of the Pipe's and the publishing's logs. Default: one month. */
  readonly logRetention?: logs.RetentionDays;
  /** Recommended alarms: dead-letter queue and publishing failures. Default: created. */
  readonly alarms?: boolean | OutboxAlarmOptions;
}

/**
 * An event outbox: publishes on EventBridge what the service writes to its table, in the same
 * transaction as the change, without code of its own.
 *
 * An EventBridge Pipe reads the table's Stream, keeps the newly inserted items whose key starts with
 * the prefix (`OUTBOX#`), and hands them to a Step Functions Express state machine that publishes them
 * with `PutEvents`. So the `detail`, stored as a JSON string, reaches the bus as an object (a Pipe on
 * its own cannot turn a string into an object). What cannot be published goes to a dead-letter queue,
 * with an alarm.
 *
 * Default format of an item:
 *
 * | Attribute | Value |
 * |---|---|
 * | `PK` / `SK` | `OUTBOX#{eventId}` / `EVENT` |
 * | `source` | The publishing service |
 * | `detailType` | The event's name |
 * | `detail` | JSON string of the `detail` |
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
    const text = messages(this);
    const streamArn = props.table.tableStreamArn;
    if (streamArn === undefined) throw new Error(text.noStream(this.node.path));
    const batchSize = props.batchSize ?? 10;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10) throw new Error(text.batchSize(this.node.path));
    const keyAttribute = props.keyAttribute ?? 'PK';
    const prefix = props.prefix ?? 'OUTBOX#';
    if (prefix.length === 0) throw new Error(text.emptyPrefix(this.node.path));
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
      description: `Pipe of the outbox ${this.node.path}`,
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
      description: `Publishes the outbox (${prefix}) on the bus`,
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
          text.deadLetterAlarm(this.node.path),
          { threshold: options.deadLetterMessages ?? 1 },
        ),
        thresholdAlarm(this, 'PipeFailuresAlarm', this.metricPipe('ExecutionFailed', { period }), text.pipeFailuresAlarm(this.node.path), {
          threshold: options.failures ?? 1,
        }),
        thresholdAlarm(this, 'PublishFailuresAlarm', this.publisher.metricFailed({ period }), text.publishFailuresAlarm(this.node.path), {
          threshold: options.failures ?? 1,
        }),
      );
    }
  }

  /** A Pipe metric (`ExecutionFailed`, `ExecutionThrottled`, `Invocations`…). */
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

/** The Pipe's filter: inserted items whose partition key starts with the prefix. */
export function outboxFilter(keyAttribute: string, prefix: string): Record<string, unknown> {
  return { eventName: ['INSERT'], dynamodb: { Keys: { [keyAttribute]: { S: [{ prefix }] } } } };
}

/**
 * State machine (JSONata) that publishes a batch of Stream records with a single `PutEvents` call, and
 * fails if EventBridge rejects any: the Pipe retries the batch (splitting it in two) and, when the
 * retries run out, sends it to the dead-letter queue.
 */
export function publisherDefinition(busArn: string, template: OutboxTemplate): Record<string, unknown> {
  return {
    Comment: 'Publishes the outbox events on EventBridge',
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
        Cause: 'EventBridge did not accept every event in the batch',
      },
      Published: { Type: 'Succeed' },
    },
  };
}

/** JSONata expression that turns the Stream records (`$states.input`) into `PutEvents` entries. */
export function entriesExpression(busArn: string, template: OutboxTemplate): string {
  const source = (template.source ?? OutboxField.attribute('source'))._expression;
  const detailType = (template.detailType ?? OutboxField.attribute('detailType'))._expression;
  const detail = (template.detail ?? OutboxDetail.jsonAttribute('detail'))._expression;
  return (
    `[($type($states.input) = 'array' ? $states.input : [$states.input]).{` +
    `'EventBusName': ${JSON.stringify(busArn)}, 'Source': ${source}, 'DetailType': ${detailType}, 'Detail': ${detail}}]`
  );
}

/** An attribute's name in a JSONata path: between backticks if it is not a simple identifier. */
function jsonataName(name: string): string {
  if (name.length === 0) throw new Error(messages().emptyAttribute);
  if (name.includes('`')) throw new Error(messages().backtick(name));
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name}\``;
}

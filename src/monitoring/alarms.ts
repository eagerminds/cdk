import { Aspects, Duration, Stack, type IAspect } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct, type IConstruct } from 'constructs';
import { catalog } from '../i18n/language.js';

const messages = catalog({
  en: {
    emailsOrTopic: 'AlarmNotifications: give `emails` or `topic`, one of the two.',
    noEmails: 'AlarmNotifications: `emails` cannot be empty.',
    topicName: (stack: string) => `Alarms of ${stack}`,
  },
  es: {
    emailsOrTopic: 'AlarmNotifications: indica `emails` o `topic`, uno de los dos.',
    noEmails: 'AlarmNotifications: `emails` no puede estar vacío.',
    topicName: (stack: string) => `Alarmas de ${stack}`,
  },
});

/** A construct that creates its recommended alarms. */
export interface IHasAlarms {
  /** The construct's recommended alarms (empty if it was created with `alarms: false`). */
  readonly alarms: readonly cloudwatch.Alarm[];
}

/** What every alarm has: threshold and period. */
export interface AlarmThreshold {
  readonly threshold: number;
  /** Period the metric is aggregated over. Default: 5 minutes. */
  readonly period?: Duration;
  /** Consecutive periods above the threshold that trigger it. Default: 1. */
  readonly evaluationPeriods?: number;
}

/**
 * Creates an alarm that goes off when the metric reaches the threshold (`>=`). Missing data is not a
 * failure: a function without invocations or an empty queue publish no metrics.
 */
export function thresholdAlarm(
  scope: Construct,
  id: string,
  metric: cloudwatch.IMetric,
  description: string,
  threshold: AlarmThreshold,
): cloudwatch.Alarm {
  return new cloudwatch.Alarm(scope, id, {
    metric,
    threshold: threshold.threshold,
    evaluationPeriods: threshold.evaluationPeriods ?? 1,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    alarmDescription: description,
  });
}

export interface AlarmNotificationsProps {
  /** Addresses the alarms are sent to. An SNS topic is created with them. */
  readonly emails?: readonly string[];
  /** An existing SNS topic (for example, an account-wide one in the stateful stack), instead of `emails`. */
  readonly topic?: sns.ITopic;
  /**
   * KMS key to encrypt the topic that is created. It must let `cloudwatch.amazonaws.com` use it:
   * CloudWatch cannot publish to a topic encrypted with SNS's managed key (`alias/aws/sns`). Default:
   * the topic is not encrypted (it only carries the alarms' state) and requires TLS.
   */
  readonly encryptionKey?: kms.IKey;
  /** Also notify when an alarm is back to OK. Default: yes. */
  readonly notifyOnOk?: boolean;
  /** Where the alarms are looked for. Default: the whole stack. */
  readonly scope?: IConstruct;
}

/**
 * Groups a stack's alarms and sends them by email (SNS). It walks the stack on synthesis, so it also
 * picks up the alarms created after this construct.
 *
 * ```ts
 * new AlarmNotifications(this, 'Alarms', { emails: ['ops@example.com'] });
 * ```
 */
export class AlarmNotifications extends Construct {
  readonly topic: sns.ITopic;

  constructor(scope: Construct, id: string, props: AlarmNotificationsProps) {
    super(scope, id);
    const text = messages(this);
    if ((props.topic === undefined) === (props.emails === undefined)) throw new Error(text.emailsOrTopic);
    if (props.topic !== undefined) {
      this.topic = props.topic;
    } else {
      const emails = props.emails ?? [];
      if (emails.length === 0) throw new Error(text.noEmails);
      const topic = new sns.Topic(this, 'Topic', {
        displayName: text.topicName(Stack.of(this).stackName),
        enforceSSL: true,
        masterKey: props.encryptionKey,
      });
      for (const email of emails) topic.addSubscription(new subscriptions.EmailSubscription(email));
      this.topic = topic;
    }
    Aspects.of(props.scope ?? Stack.of(this)).add(new NotifyAlarms(this.topic, props.notifyOnOk ?? true));
  }
}

class NotifyAlarms implements IAspect {
  private readonly done = new WeakSet<cloudwatch.Alarm>();

  constructor(
    private readonly topic: sns.ITopic,
    private readonly notifyOnOk: boolean,
  ) {}

  visit(node: IConstruct): void {
    if (!(node instanceof cloudwatch.Alarm) || this.done.has(node)) return;
    this.done.add(node);
    const action = new actions.SnsAction(this.topic);
    node.addAlarmAction(action);
    if (this.notifyOnOk) node.addOkAction(action);
  }
}

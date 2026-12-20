import { Aspects, Duration, Stack, type IAspect } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct, type IConstruct } from 'constructs';

/** Un constructo que crea sus alarmas recomendadas. */
export interface IHasAlarms {
  /** Las alarmas recomendadas del constructo (vacío si se crearon con `alarms: false`). */
  readonly alarms: readonly cloudwatch.Alarm[];
}

/** Lo común de una alarma: umbral y periodo. */
export interface AlarmThreshold {
  readonly threshold: number;
  /** Periodo en el que se agrega la métrica. Por defecto, 5 minutos. */
  readonly period?: Duration;
  /** Periodos seguidos por encima del umbral para que salte. Por defecto, 1. */
  readonly evaluationPeriods?: number;
}

/**
 * Crea una alarma que salta cuando la métrica llega al umbral (`>=`). La falta de datos no es un
 * fallo: una Lambda sin invocaciones o una cola vacía no publican métricas.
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
  /** Direcciones a las que se envían las alarmas. Se crea un tema de SNS con ellas. */
  readonly emails?: readonly string[];
  /** Tema de SNS ya creado (por ejemplo, uno de la cuenta en el stack con estado), en lugar de `emails`. */
  readonly topic?: sns.ITopic;
  /**
   * Clave KMS para cifrar el tema que se crea. Tiene que permitir a `cloudwatch.amazonaws.com` usarla:
   * CloudWatch no puede publicar en un tema cifrado con la clave gestionada de SNS (`alias/aws/sns`).
   * Por defecto, el tema no se cifra (solo lleva el estado de las alarmas) y exige TLS.
   */
  readonly encryptionKey?: kms.IKey;
  /** Avisar también cuando una alarma vuelve a estar bien. Por defecto, sí. */
  readonly notifyOnOk?: boolean;
  /** Dónde se buscan las alarmas. Por defecto, en todo el stack. */
  readonly scope?: IConstruct;
}

/**
 * Agrupa las alarmas de un stack y las envía por email (SNS). Recorre el stack al sintetizar, así que
 * también recoge las alarmas que se creen después que este constructo.
 *
 * ```ts
 * new AlarmNotifications(this, 'Alarms', { emails: ['ops@example.com'] });
 * ```
 */
export class AlarmNotifications extends Construct {
  readonly topic: sns.ITopic;

  constructor(scope: Construct, id: string, props: AlarmNotificationsProps) {
    super(scope, id);
    if ((props.topic === undefined) === (props.emails === undefined)) {
      throw new Error('AlarmNotifications: indica `emails` o `topic`, uno de los dos.');
    }
    if (props.topic !== undefined) {
      this.topic = props.topic;
    } else {
      const emails = props.emails ?? [];
      if (emails.length === 0) throw new Error('AlarmNotifications: `emails` no puede estar vacío.');
      const topic = new sns.Topic(this, 'Topic', {
        displayName: `Alarmas de ${Stack.of(this).stackName}`,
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

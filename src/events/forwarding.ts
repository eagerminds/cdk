import { Annotations, Stack } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { readSubscriptions, receivedEvents, type SubscriptionsDocument } from './subscriptions.js';

/** Un bus de otra cuenta que recibe parte de los eventos. */
export interface ForwardingDestination {
  /** Nombre del destino, por ejemplo el producto (`tienda`). */
  readonly id: string;
  /** Cuenta de AWS del destino en cada entorno, por ejemplo `{ dev: '111…', prod: '333…' }`. */
  readonly accounts: Readonly<Record<string, string>>;
  /** Bus del destino. Por defecto, `default`. */
  readonly busName?: string;
  /** Región del bus. Por defecto, la del stack. */
  readonly region?: string;
  /**
   * Valores que tiene que tener el campo del evento ({@link EventForwardingProps.field}). Si el campo
   * es una lista, basta con que contenga uno. Por defecto, `[id]`.
   */
  readonly values?: readonly string[];
}

export interface EventForwardingProps {
  /** El bus del que salen los eventos. */
  readonly bus: events.IEventBus;
  /** El entorno de este despliegue: cada destino recibe solo en su cuenta del mismo entorno. */
  readonly environment: string;
  readonly destinations: readonly ForwardingDestination[];
  /**
   * Campo del `detail` por el que se filtra, con puntos para bajar de nivel. En EagerMinds,
   * `meta.productIds`: los productos a los que afecta el evento.
   */
  readonly field: string;
  /** Eventos (`detail-type`) que se reenvían. Por defecto, los que recibe `subscriptions.application`. */
  readonly events?: readonly string[];
  /** Saca los eventos (y sus `source`) de lo que recibe una aplicación en el contrato de eventos. */
  readonly subscriptions?: {
    readonly document: string | SubscriptionsDocument;
    readonly application: string;
    /** `source` de cada aplicación. Por defecto, su nombre. */
    readonly source?: (application: string) => string;
  };
  /** Cola para los eventos que no se consiguen entregar al bus de destino. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/**
 * Reenvía eventos a buses de otras cuentas, filtrados por un campo del evento, y solo entre entornos
 * equivalentes: con `environment: 'dev'`, cada destino recibe en su cuenta `dev` y nunca en otra. Un
 * destino sin cuenta para el entorno no recibe nada.
 *
 * El bus de destino tiene que aceptar los eventos de esta cuenta ({@link AcceptEventsFrom}).
 */
export class EventForwarding extends Construct {
  readonly rules: events.Rule[] = [];

  constructor(scope: Construct, id: string, props: EventForwardingProps) {
    super(scope, id);
    const path = props.field.split('.').filter((part) => part.length > 0);
    if (path.length === 0) throw new Error(`${this.node.path}: \`field\` no puede estar vacío.`);

    let detailTypes = props.events;
    let sources: string[] | undefined;
    if (props.subscriptions !== undefined) {
      const received = receivedEvents(readSubscriptions(props.subscriptions.document), props.subscriptions.application, props.events);
      const source = props.subscriptions.source ?? ((application: string) => application);
      detailTypes = received.map((event) => event.event);
      sources = [...new Set(received.map((event) => source(event.from)))];
    }
    if (detailTypes !== undefined && detailTypes.length === 0) throw new Error(`${this.node.path}: no hay eventos que reenviar.`);

    const stack = Stack.of(this);
    for (const destination of props.destinations) {
      const account = destination.accounts[props.environment];
      if (account === undefined) {
        Annotations.of(this).addInfo(`${destination.id} no tiene cuenta en el entorno ${props.environment}: no recibe eventos.`);
        continue;
      }
      if (!/^\d{12}$/.test(account)) throw new Error(`${this.node.path}: la cuenta de ${destination.id} en ${props.environment} no es válida: "${account}".`);
      const busArn = stack.formatArn({
        service: 'events',
        region: destination.region ?? stack.region,
        account,
        resource: 'event-bus',
        resourceName: destination.busName ?? 'default',
      });
      const ruleId = destination.id.replace(/[^A-Za-z0-9]/g, '');
      this.rules.push(
        new events.Rule(this, `Forward${ruleId}`, {
          eventBus: props.bus,
          description: `Eventos de ${destination.id} hacia su cuenta de ${props.environment}`,
          eventPattern: {
            source: sources,
            detailType: detailTypes === undefined ? undefined : [...detailTypes],
            detail: nested(path, [...(destination.values ?? [destination.id])]),
          },
          targets: [
            new targets.EventBus(events.EventBus.fromEventBusArn(this, `Bus${ruleId}`, busArn), { deadLetterQueue: props.deadLetterQueue }),
          ],
        }),
      );
    }
  }
}

export interface AcceptEventsFromProps {
  /** El bus que recibe. */
  readonly bus: events.IEventBus;
  /** La cuenta que puede enviarle eventos (la del mismo entorno). */
  readonly account: string;
  /** Solo eventos con estos `source`. Por defecto, cualquiera de esa cuenta. */
  readonly sources?: readonly string[];
}

/**
 * Deja que otra cuenta (por ejemplo, la central del mismo entorno) envíe eventos a un bus. Sirve
 * también para el bus `default`.
 */
export class AcceptEventsFrom extends Construct {
  readonly policy: events.CfnEventBusPolicy;

  constructor(scope: Construct, id: string, props: AcceptEventsFromProps) {
    super(scope, id);
    if (!/^\d{12}$/.test(props.account)) throw new Error(`${this.node.path}: la cuenta no es válida: "${props.account}".`);
    this.policy = new events.CfnEventBusPolicy(this, 'Policy', {
      eventBusName: props.bus.eventBusName,
      statementId: `accept-${props.account}-${this.node.addr.slice(0, 8)}`,
      statement: {
        Effect: 'Allow',
        Principal: { AWS: `arn:${Stack.of(this).partition}:iam::${props.account}:root` },
        Action: 'events:PutEvents',
        Resource: props.bus.eventBusArn,
        ...(props.sources === undefined || props.sources.length === 0 ? {} : { Condition: { StringEquals: { 'events:source': [...props.sources] } } }),
      },
    });
  }
}

function nested(path: readonly string[], values: string[]): Record<string, unknown> {
  const [head, ...rest] = path;
  return { [head!]: rest.length === 0 ? values : nested(rest, values) };
}

import { Annotations, Stack } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { readSubscriptions, receivedEvents, type SubscriptionsDocument } from './subscriptions.js';

const messages = catalog({
  en: {
    emptyField: (path: string) => `${path}: \`field\` cannot be empty.`,
    noEvents: (path: string) => `${path}: there are no events to forward.`,
    noAccount: (destination: string, environment: string) => `${destination} has no account in the ${environment} environment: it receives no events.`,
    destinationAccount: (path: string, destination: string, environment: string, account: string) =>
      `${path}: the account of ${destination} in ${environment} is not valid: "${account}".`,
    account: (path: string, account: string) => `${path}: the account is not valid: "${account}".`,
  },
  es: {
    emptyField: (path: string) => `${path}: \`field\` no puede estar vacío.`,
    noEvents: (path: string) => `${path}: no hay eventos que reenviar.`,
    noAccount: (destination: string, environment: string) => `${destination} no tiene cuenta en el entorno ${environment}: no recibe eventos.`,
    destinationAccount: (path: string, destination: string, environment: string, account: string) =>
      `${path}: la cuenta de ${destination} en ${environment} no es válida: "${account}".`,
    account: (path: string, account: string) => `${path}: la cuenta no es válida: "${account}".`,
  },
});

/** A bus in another account that receives part of the events. */
export interface ForwardingDestination {
  /** The destination's name, for example the product (`shop`). */
  readonly id: string;
  /** The destination's AWS account in each environment, for example `{ dev: '111…', prod: '333…' }`. */
  readonly accounts: Readonly<Record<string, string>>;
  /** The destination's bus. Default: `default`. */
  readonly busName?: string;
  /** The bus's region. Default: the stack's. */
  readonly region?: string;
  /**
   * Values the event field ({@link EventForwardingProps.field}) must have. If the field is a list, it
   * is enough that it contains one. Default: `[id]`.
   */
  readonly values?: readonly string[];
}

export interface EventForwardingProps {
  /** The bus the events come from. */
  readonly bus: events.IEventBus;
  /** The environment of this deployment: each destination only receives in its account of the same environment. */
  readonly environment: string;
  readonly destinations: readonly ForwardingDestination[];
  /**
   * The `detail` field to filter by, with dots to go down a level. For example, `meta.productIds`:
   * the products the event affects.
   */
  readonly field: string;
  /** Events (`detail-type`) that are forwarded. Default: those `subscriptions.application` receives. */
  readonly events?: readonly string[];
  /** Takes the events (and their `source`) from what an application receives in the event contract. */
  readonly subscriptions?: {
    readonly document: string | SubscriptionsDocument;
    readonly application: string;
    /** Each application's `source`. Default: its name. */
    readonly source?: (application: string) => string;
  };
  /** Queue for the events that cannot be delivered to the destination bus. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/**
 * Forwards events to buses in other accounts, filtered by an event field, and only between equivalent
 * environments: with `environment: 'dev'`, each destination receives in its `dev` account and never in
 * another. A destination without an account for the environment receives nothing.
 *
 * The destination bus must accept the events of this account ({@link AcceptEventsFrom}).
 */
export class EventForwarding extends Construct {
  readonly rules: events.Rule[] = [];

  constructor(scope: Construct, id: string, props: EventForwardingProps) {
    super(scope, id);
    const text = messages(this);
    const path = props.field.split('.').filter((part) => part.length > 0);
    if (path.length === 0) throw new Error(text.emptyField(this.node.path));

    let detailTypes = props.events;
    let sources: string[] | undefined;
    if (props.subscriptions !== undefined) {
      const received = receivedEvents(readSubscriptions(props.subscriptions.document, this), props.subscriptions.application, props.events, this);
      const source = props.subscriptions.source ?? ((application: string) => application);
      detailTypes = received.map((event) => event.event);
      sources = [...new Set(received.map((event) => source(event.from)))];
    }
    if (detailTypes !== undefined && detailTypes.length === 0) throw new Error(text.noEvents(this.node.path));

    const stack = Stack.of(this);
    for (const destination of props.destinations) {
      const account = destination.accounts[props.environment];
      if (account === undefined) {
        Annotations.of(this).addInfo(text.noAccount(destination.id, props.environment));
        continue;
      }
      if (!/^\d{12}$/.test(account)) throw new Error(text.destinationAccount(this.node.path, destination.id, props.environment, account));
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
          description: `Events of ${destination.id} to its ${props.environment} account`,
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
  /** The receiving bus. */
  readonly bus: events.IEventBus;
  /** The account that can send it events (the one of the same environment). */
  readonly account: string;
  /** Only events with these `source` values. Default: any from that account. */
  readonly sources?: readonly string[];
}

/**
 * Lets another account (for example, the central one of the same environment) send events to a bus.
 * Also works for the `default` bus.
 */
export class AcceptEventsFrom extends Construct {
  readonly policy: events.CfnEventBusPolicy;

  constructor(scope: Construct, id: string, props: AcceptEventsFromProps) {
    super(scope, id);
    if (!/^\d{12}$/.test(props.account)) throw new Error(messages(this).account(this.node.path, props.account));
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

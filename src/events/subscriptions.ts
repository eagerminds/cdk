import { Annotations } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct, type IConstruct } from 'constructs';
import { catalog, type Language } from '../i18n/language.js';
import { isRecord, readStructuredFile } from '../internal/files.js';
import { QueueConsumer } from '../messaging/queue-consumer.js';

const messages = catalog({
  en: {
    notObject: (where: string) => `${where} is not a JSON object.`,
    format: (where: string, format: string, expected: string) => `${where}: format "${format}" is not supported; "${expected}" is expected.`,
    noApplications: (where: string) => `${where}: \`applications\` is missing.`,
    sendsReceives: (where: string, application: string) => `${where}: the application "${application}" needs \`sends\` and \`receives\`.`,
    unknownApplication: (application: string, known: readonly string[]) => `The application "${application}" is not in the event contract (${known.join(', ')}).`,
    unknownSender: (application: string, event: string, from: string) => `"${application}" receives ${event} from "${from}", which is not in the contract.`,
    notSent: (application: string, event: string, from: string) => `"${application}" receives ${event}, but "${from}" does not send it.`,
    notReceived: (application: string, event: string) => `"${application}" does not receive the event ${event} in the contract.`,
    noSubscriptions: (application: string) => `"${application}" receives no events in the contract.`,
  },
  es: {
    notObject: (where: string) => `${where} no es un objeto JSON.`,
    format: (where: string, format: string, expected: string) => `${where}: formato "${format}" no admitido; se espera "${expected}".`,
    noApplications: (where: string) => `${where}: falta \`applications\`.`,
    sendsReceives: (where: string, application: string) => `${where}: la aplicación "${application}" necesita \`sends\` y \`receives\`.`,
    unknownApplication: (application: string, known: readonly string[]) => `La aplicación "${application}" no está en el contrato de eventos (${known.join(', ')}).`,
    unknownSender: (application: string, event: string, from: string) => `"${application}" recibe ${event} de "${from}", que no está en el contrato.`,
    notSent: (application: string, event: string, from: string) => `"${application}" recibe ${event}, pero "${from}" no lo envía.`,
    notReceived: (application: string, event: string) => `"${application}" no recibe el evento ${event} en el contrato.`,
    noSubscriptions: (application: string) => `"${application}" no recibe ningún evento en el contrato.`,
  },
});

/** The `subscriptions.json` format that is understood. */
export const SUBSCRIPTIONS_FORMAT = 'contractfirst/subscriptions/v1';

/**
 * contractfirst's `subscriptions.json`: what each application of the event contract sends and
 * receives (format `contractfirst/subscriptions/v1`).
 */
export interface SubscriptionsDocument {
  readonly format: string;
  readonly version: string;
  readonly applications: Readonly<
    Record<string, { readonly sends: readonly string[]; readonly receives: readonly { readonly event: string; readonly from: string }[] }>
  >;
}

/** An event an application receives, with the application that sends it. */
export interface ReceivedEvent {
  readonly event: string;
  readonly from: string;
}

/**
 * Reads `subscriptions.json` (the path or the already-read document) and checks its format and its
 * consistency. Errors are in the language of `scope`.
 */
export function readSubscriptions(source: string | SubscriptionsDocument, scope?: IConstruct | Language): SubscriptionsDocument {
  const text = messages(scope);
  const document = typeof source === 'string' ? readStructuredFile(source, scope) : source;
  const where = typeof source === 'string' ? source : 'subscriptions.json';
  if (!isRecord(document)) throw new Error(text.notObject(where));
  if (document.format !== SUBSCRIPTIONS_FORMAT) throw new Error(text.format(where, String(document.format), SUBSCRIPTIONS_FORMAT));
  if (!isRecord(document.applications)) throw new Error(text.noApplications(where));
  for (const [application, uses] of Object.entries(document.applications)) {
    if (!isRecord(uses) || !Array.isArray(uses.sends) || !Array.isArray(uses.receives)) throw new Error(text.sendsReceives(where, application));
  }
  return document as unknown as SubscriptionsDocument;
}

/**
 * The events an application receives. Fails if the application does not exist, or if an event is sent
 * by an application that does not exist or does not declare it in `sends`.
 */
export function receivedEvents(document: SubscriptionsDocument, application: string, only?: readonly string[], scope?: IConstruct | Language): ReceivedEvent[] {
  const text = messages(scope);
  const uses = document.applications[application];
  if (uses === undefined) throw new Error(text.unknownApplication(application, Object.keys(document.applications)));
  for (const received of uses.receives) {
    const sender = document.applications[received.from];
    if (sender === undefined) throw new Error(text.unknownSender(application, received.event, received.from));
    if (!sender.sends.includes(received.event)) throw new Error(text.notSent(application, received.event, received.from));
  }
  if (only === undefined) return [...uses.receives];
  return only.map((event) => {
    const received = uses.receives.find((candidate) => candidate.event === event);
    if (received === undefined) throw new Error(text.notReceived(application, event));
    return received;
  });
}

export interface EventSubscriptionsProps {
  /** The bus the events come from. */
  readonly bus: events.IEventBus;
  /** The `subscriptions.json` of the library contractfirst generates (the path or the already-read document). */
  readonly subscriptions: string | SubscriptionsDocument;
  /** The receiving application, by its name in the contract (for example, `entitlements`). */
  readonly application: string;
  /** The application's queue. */
  readonly queue: sqs.IQueue | QueueConsumer;
  /**
   * The `source` of the events each application publishes. Default: its name in the contract; for
   * example, `(app) => \`acme.${app}\``.
   */
  readonly source?: (application: string) => string;
  /** Only these of the events it receives. Default: all. */
  readonly events?: readonly string[];
  /** Queue for the events EventBridge fails to deliver to the queue. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/**
 * An application's bus rules, taken from the event contract just as the routes come from the API
 * contract: one rule for every event it receives, filtered by `detail-type` and by the sender's
 * `source`, to its queue. Fails on synthesis if the contract does not have the application or the
 * event.
 *
 * ```ts
 * new EventSubscriptions(this, 'Subscriptions', {
 *   bus,
 *   subscriptions: require.resolve('@acme/events/subscriptions.json'),
 *   application: 'entitlements',
 *   queue: consumer,
 *   source: (app) => `acme.${app}`,
 * });
 * ```
 */
export class EventSubscriptions extends Construct {
  readonly rules: events.Rule[] = [];
  readonly received: readonly ReceivedEvent[];

  constructor(scope: Construct, id: string, props: EventSubscriptionsProps) {
    super(scope, id);
    const document = readSubscriptions(props.subscriptions, this);
    this.received = receivedEvents(document, props.application, props.events, this);
    if (this.received.length === 0) Annotations.of(this).addWarningV2('@eager-minds/cdk:noSubscriptions', messages(this).noSubscriptions(props.application));
    const queue = props.queue instanceof QueueConsumer ? props.queue.queue : props.queue;
    const source = props.source ?? ((application: string) => application);
    const target = new targets.SqsQueue(queue, { deadLetterQueue: props.deadLetterQueue });
    for (const received of this.received) {
      this.rules.push(
        new events.Rule(this, `Rule${received.event.replace(/[^A-Za-z0-9]/g, '')}`, {
          eventBus: props.bus,
          description: `${received.event} from ${received.from} to ${props.application}`,
          eventPattern: { source: [source(received.from)], detailType: [received.event] },
          targets: [target],
        }),
      );
    }
  }
}

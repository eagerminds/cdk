import { Annotations } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { isRecord, readStructuredFile } from '../internal/files.js';
import { QueueConsumer } from '../messaging/queue-consumer.js';

/** Formato que se entiende de `subscriptions.json`. */
export const SUBSCRIPTIONS_FORMAT = 'contractfirst/subscriptions/v1';

/**
 * `subscriptions.json` de contractfirst: qué envía y qué recibe cada aplicación del contrato de
 * eventos (formato `contractfirst/subscriptions/v1`).
 */
export interface SubscriptionsDocument {
  readonly format: string;
  readonly version: string;
  readonly applications: Readonly<
    Record<string, { readonly sends: readonly string[]; readonly receives: readonly { readonly event: string; readonly from: string }[] }>
  >;
}

/** Un evento que recibe una aplicación, con la aplicación que lo envía. */
export interface ReceivedEvent {
  readonly event: string;
  readonly from: string;
}

/** Lee `subscriptions.json` (la ruta o el documento ya leído) y comprueba su formato y su coherencia. */
export function readSubscriptions(source: string | SubscriptionsDocument): SubscriptionsDocument {
  const document = typeof source === 'string' ? readStructuredFile(source) : source;
  const where = typeof source === 'string' ? source : 'subscriptions.json';
  if (!isRecord(document)) throw new Error(`${where} no es un objeto JSON.`);
  if (document.format !== SUBSCRIPTIONS_FORMAT) {
    throw new Error(`${where}: formato "${String(document.format)}" no admitido; se espera "${SUBSCRIPTIONS_FORMAT}".`);
  }
  if (!isRecord(document.applications)) throw new Error(`${where}: falta \`applications\`.`);
  for (const [application, uses] of Object.entries(document.applications)) {
    if (!isRecord(uses) || !Array.isArray(uses.sends) || !Array.isArray(uses.receives)) {
      throw new Error(`${where}: la aplicación "${application}" necesita \`sends\` y \`receives\`.`);
    }
  }
  return document as unknown as SubscriptionsDocument;
}

/**
 * Los eventos que recibe una aplicación. Falla si la aplicación no existe, o si un evento lo envía
 * una aplicación que no existe o que no lo declara en `sends`.
 */
export function receivedEvents(document: SubscriptionsDocument, application: string, only?: readonly string[]): ReceivedEvent[] {
  const uses = document.applications[application];
  if (uses === undefined) {
    throw new Error(`La aplicación "${application}" no está en el contrato de eventos (${Object.keys(document.applications).join(', ')}).`);
  }
  for (const received of uses.receives) {
    const sender = document.applications[received.from];
    if (sender === undefined) throw new Error(`"${application}" recibe ${received.event} de "${received.from}", que no está en el contrato.`);
    if (!sender.sends.includes(received.event)) throw new Error(`"${application}" recibe ${received.event}, pero "${received.from}" no lo envía.`);
  }
  if (only === undefined) return [...uses.receives];
  return only.map((event) => {
    const received = uses.receives.find((candidate) => candidate.event === event);
    if (received === undefined) throw new Error(`"${application}" no recibe el evento ${event} en el contrato.`);
    return received;
  });
}

export interface EventSubscriptionsProps {
  /** El bus del que salen los eventos. */
  readonly bus: events.IEventBus;
  /** `subscriptions.json` de la librería que genera contractfirst (la ruta o el documento ya leído). */
  readonly subscriptions: string | SubscriptionsDocument;
  /** La aplicación que recibe, por su nombre en el contrato (por ejemplo, `permisos`). */
  readonly application: string;
  /** La cola de la aplicación. */
  readonly queue: sqs.IQueue | QueueConsumer;
  /**
   * `source` de los eventos que publica cada aplicación. Por defecto, su nombre en el contrato; en
   * EagerMinds, `(app) => \`eagerminds.${app}\``.
   */
  readonly source?: (application: string) => string;
  /** Solo estos eventos de los que recibe. Por defecto, todos. */
  readonly events?: readonly string[];
  /** Cola para los eventos que EventBridge no consigue entregar a la cola. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/**
 * Las reglas del bus de una aplicación, sacadas del contrato de eventos igual que las rutas salen del
 * contrato del API: una regla por cada evento que recibe, filtrada por `detail-type` y por el
 * `source` de quien lo envía, hacia su cola. Falla al sintetizar si el contrato no tiene la
 * aplicación o el evento.
 *
 * ```ts
 * new EventSubscriptions(this, 'Subscriptions', {
 *   bus,
 *   subscriptions: require.resolve('@acme/events/subscriptions.json'),
 *   application: 'permisos',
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
    const document = readSubscriptions(props.subscriptions);
    this.received = receivedEvents(document, props.application, props.events);
    if (this.received.length === 0) {
      Annotations.of(this).addWarningV2('@eager-minds/cdk:noSubscriptions', `"${props.application}" no recibe ningún evento en el contrato.`);
    }
    const queue = props.queue instanceof QueueConsumer ? props.queue.queue : props.queue;
    const source = props.source ?? ((application: string) => application);
    const target = new targets.SqsQueue(queue, { deadLetterQueue: props.deadLetterQueue });
    for (const received of this.received) {
      this.rules.push(
        new events.Rule(this, `Rule${received.event.replace(/[^A-Za-z0-9]/g, '')}`, {
          eventBus: props.bus,
          description: `${received.event} de ${received.from} hacia ${props.application}`,
          eventPattern: { source: [source(received.from)], detailType: [received.event] },
          targets: [target],
        }),
      );
    }
  }
}

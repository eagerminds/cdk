import { readFileSync } from 'node:fs';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as events from 'aws-cdk-lib/aws-events';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { describe, expect, it } from 'vitest';
import {
  AcceptEventsFrom,
  EventForwarding,
  EventSubscriptions,
  QueueConsumer,
  receivedEvents,
  readSubscriptions,
  type ForwardingDestination,
  type SubscriptionsDocument,
} from '../src/index.js';
import { fixture, handlerEntry, joined, testStack } from './helpers.js';

const subscriptions = fixture('subscriptions.json');
const document = JSON.parse(readFileSync(subscriptions, 'utf8')) as SubscriptionsDocument;
const source = (application: string) => `eagerminds.${application}`;

describe('EventSubscriptions', () => {
  it('crea una regla por cada evento que recibe la aplicación, hacia su cola', () => {
    const stack = testStack();
    const bus = new events.EventBus(stack, 'Bus');
    const consumer = new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    const created = new EventSubscriptions(stack, 'Subscriptions', { bus, subscriptions, application: 'permisos', queue: consumer, source });
    const template = Template.fromStack(stack);

    expect(created.rules).toHaveLength(3);
    template.resourceCountIs('AWS::Events::Rule', 3);
    template.hasResourceProperties('AWS::Events::Rule', {
      EventBusName: { Ref: Match.stringLikeRegexp('Bus') },
      EventPattern: { source: ['eagerminds.cuentas'], 'detail-type': ['account.product-started'] },
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('EventsQueue'), 'Arn'] } })],
    });
    template.hasResourceProperties('AWS::Events::Rule', { EventPattern: { source: ['eagerminds.cobros'], 'detail-type': ['purchase.completed'] } });
    template.hasResourceProperties('AWS::SQS::QueuePolicy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: 'events.amazonaws.com' }, Action: Match.arrayWith(['sqs:SendMessage']) })]) },
    });
  });

  it('puede quedarse con algunos eventos y usar una cola cualquiera', () => {
    const stack = testStack();
    const bus = new events.EventBus(stack, 'Bus');
    const queue = new sqs.Queue(stack, 'Queue');
    new EventSubscriptions(stack, 'Subscriptions', { bus, subscriptions: document, application: 'permisos', queue, events: ['purchase.completed'] });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::Events::Rule', 1);
    template.hasResourceProperties('AWS::Events::Rule', { EventPattern: { source: ['cobros'], 'detail-type': ['purchase.completed'] } });
  });

  it('avisa si la aplicación no recibe nada', () => {
    const stack = testStack();
    new EventSubscriptions(stack, 'Subscriptions', { bus: new events.EventBus(stack, 'Bus'), subscriptions, application: 'cuentas', queue: new sqs.Queue(stack, 'Queue') });
    Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('no recibe ningún evento'));
  });

  it('falla al sintetizar si la aplicación o el evento no existen', () => {
    expect(() => receivedEvents(document, 'facturas')).toThrow(/"facturas" no está en el contrato/);
    expect(() => receivedEvents(document, 'permisos', ['grant.created'])).toThrow(/no recibe el evento grant.created/);
  });

  it('falla si el emisor no existe o no envía el evento', () => {
    const broken = {
      ...document,
      applications: { ...document.applications, uso: { sends: [], receives: [{ event: 'purchase.refunded', from: 'pagos' }] } },
    };
    expect(() => receivedEvents(broken, 'uso')).toThrow(/de "pagos", que no está en el contrato/);
    const notSent = { ...document, applications: { ...document.applications, uso: { sends: [], receives: [{ event: 'account.created', from: 'cuentas' }] } } };
    expect(() => receivedEvents(notSent, 'uso')).toThrow(/"cuentas" no lo envía/);
  });

  it('rechaza otro formato del fichero', () => {
    expect(() => readSubscriptions({ ...document, format: 'contractfirst/subscriptions/v2' })).toThrow(/formato "contractfirst\/subscriptions\/v2" no admitido/);
  });
});

describe('EventForwarding', () => {
  const destinations: ForwardingDestination[] = [
    { id: 'tienda', accounts: { dev: '111111111111', pre: '222222222222', prod: '333333333333' } },
    { id: 'otro', accounts: { prod: '444444444444' } },
  ];

  it('reenvía al bus del mismo entorno de cada destino, filtrando por el campo del evento', () => {
    const stack = testStack();
    const bus = new events.EventBus(stack, 'Bus');
    const forwarding = new EventForwarding(stack, 'Forwarding', {
      bus,
      environment: 'dev',
      destinations,
      field: 'meta.productIds',
      subscriptions: { document: subscriptions, application: 'productos', source },
    });
    const template = Template.fromStack(stack);

    expect(forwarding.rules).toHaveLength(1);
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['eagerminds.permisos', 'eagerminds.cobros'],
        'detail-type': ['entitlements.changed', 'purchase.completed'],
        detail: { meta: { productIds: ['tienda'] } },
      },
      Targets: [Match.objectLike({ Arn: joined(/:111111111111:event-bus\/default$/) })],
    });
    const json = JSON.stringify(template.toJSON());
    expect(json).not.toContain('222222222222');
    expect(json).not.toContain('333333333333');
    Annotations.fromStack(stack).hasInfo('*', Match.stringLikeRegexp('otro no tiene cuenta en el entorno dev'));
  });

  it('acepta una lista de eventos y otro bus de destino', () => {
    const stack = testStack();
    new EventForwarding(stack, 'Forwarding', {
      bus: new events.EventBus(stack, 'Bus'),
      environment: 'prod',
      destinations: [{ id: 'otro', accounts: { prod: '444444444444' }, busName: 'products', values: ['otro', 'otro-pro'] }],
      field: 'meta.productIds',
      events: ['purchase.completed'],
    });
    Template.fromStack(stack).hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { 'detail-type': ['purchase.completed'], detail: { meta: { productIds: ['otro', 'otro-pro'] } } },
      Targets: [Match.objectLike({ Arn: joined(/:444444444444:event-bus\/products$/) })],
    });
  });

  it('rechaza una cuenta mal escrita', () => {
    const stack = testStack();
    expect(
      () =>
        new EventForwarding(stack, 'Forwarding', {
          bus: new events.EventBus(stack, 'Bus'),
          environment: 'dev',
          destinations: [{ id: 'x', accounts: { dev: '123' } }],
          field: 'meta.productIds',
        }),
    ).toThrow(/no es válida/);
  });
});

describe('AcceptEventsFrom', () => {
  it('deja a la cuenta indicada enviar eventos al bus, con los source dados', () => {
    const stack = testStack();
    const bus = events.EventBus.fromEventBusName(stack, 'Default', 'default');
    new AcceptEventsFrom(stack, 'Platform', { bus, account: '999999999999', sources: ['eagerminds.permisos'] });
    Template.fromStack(stack).hasResourceProperties('AWS::Events::EventBusPolicy', {
      EventBusName: 'default',
      Statement: {
        Effect: 'Allow',
        Principal: { AWS: joined(/^arn:.*:iam::999999999999:root$/) },
        Action: 'events:PutEvents',
        Condition: { StringEquals: { 'events:source': ['eagerminds.permisos'] } },
      },
    });
  });
});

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
const source = (application: string) => `acme.${application}`;

describe('EventSubscriptions', () => {
  it('creates a rule for every event the application receives, to its queue', () => {
    const stack = testStack();
    const bus = new events.EventBus(stack, 'Bus');
    const consumer = new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    const created = new EventSubscriptions(stack, 'Subscriptions', { bus, subscriptions, application: 'entitlements', queue: consumer, source });
    const template = Template.fromStack(stack);

    expect(created.rules).toHaveLength(3);
    template.resourceCountIs('AWS::Events::Rule', 3);
    template.hasResourceProperties('AWS::Events::Rule', {
      EventBusName: { Ref: Match.stringLikeRegexp('Bus') },
      EventPattern: { source: ['acme.accounts'], 'detail-type': ['account.product-started'] },
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('EventsQueue'), 'Arn'] } })],
    });
    template.hasResourceProperties('AWS::Events::Rule', { EventPattern: { source: ['acme.billing'], 'detail-type': ['purchase.completed'] } });
    template.hasResourceProperties('AWS::SQS::QueuePolicy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: 'events.amazonaws.com' }, Action: Match.arrayWith(['sqs:SendMessage']) })]) },
    });
  });

  it('can keep some events and use any queue', () => {
    const stack = testStack();
    const bus = new events.EventBus(stack, 'Bus');
    const queue = new sqs.Queue(stack, 'Queue');
    new EventSubscriptions(stack, 'Subscriptions', { bus, subscriptions: document, application: 'entitlements', queue, events: ['purchase.completed'] });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::Events::Rule', 1);
    template.hasResourceProperties('AWS::Events::Rule', { EventPattern: { source: ['billing'], 'detail-type': ['purchase.completed'] } });
  });

  it('warns if the application receives nothing', () => {
    const stack = testStack();
    new EventSubscriptions(stack, 'Subscriptions', { bus: new events.EventBus(stack, 'Bus'), subscriptions, application: 'accounts', queue: new sqs.Queue(stack, 'Queue') });
    Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('receives no events'));
  });

  it('fails on synthesis if the application or the event does not exist', () => {
    expect(() => receivedEvents(document, 'invoices')).toThrow(/"invoices" is not in the event contract/);
    expect(() => receivedEvents(document, 'entitlements', ['grant.created'])).toThrow(/does not receive the event grant.created/);
  });

  it('fails if the sender does not exist or does not send the event', () => {
    const broken = {
      ...document,
      applications: { ...document.applications, usage: { sends: [], receives: [{ event: 'purchase.refunded', from: 'payments' }] } },
    };
    expect(() => receivedEvents(broken, 'usage')).toThrow(/from "payments", which is not in the contract/);
    const notSent = { ...document, applications: { ...document.applications, usage: { sends: [], receives: [{ event: 'account.created', from: 'accounts' }] } } };
    expect(() => receivedEvents(notSent, 'usage')).toThrow(/"accounts" does not send it/);
  });

  it('rejects another file format', () => {
    expect(() => readSubscriptions({ ...document, format: 'contractfirst/subscriptions/v2' })).toThrow(/format "contractfirst\/subscriptions\/v2" is not supported/);
  });
});

describe('EventForwarding', () => {
  const destinations: ForwardingDestination[] = [
    { id: 'shop', accounts: { dev: '111111111111', pre: '222222222222', prod: '333333333333' } },
    { id: 'other', accounts: { prod: '444444444444' } },
  ];

  it('forwards to the bus of the same environment of each destination, filtering by the event field', () => {
    const stack = testStack();
    const bus = new events.EventBus(stack, 'Bus');
    const forwarding = new EventForwarding(stack, 'Forwarding', {
      bus,
      environment: 'dev',
      destinations,
      field: 'meta.productIds',
      subscriptions: { document: subscriptions, application: 'products', source },
    });
    const template = Template.fromStack(stack);

    expect(forwarding.rules).toHaveLength(1);
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['acme.entitlements', 'acme.billing'],
        'detail-type': ['entitlements.changed', 'purchase.completed'],
        detail: { meta: { productIds: ['shop'] } },
      },
      Targets: [Match.objectLike({ Arn: joined(/:111111111111:event-bus\/default$/) })],
    });
    const json = JSON.stringify(template.toJSON());
    expect(json).not.toContain('222222222222');
    expect(json).not.toContain('333333333333');
    Annotations.fromStack(stack).hasInfo('*', Match.stringLikeRegexp('other has no account in the dev environment'));
  });

  it('accepts a list of events and another destination bus', () => {
    const stack = testStack();
    new EventForwarding(stack, 'Forwarding', {
      bus: new events.EventBus(stack, 'Bus'),
      environment: 'prod',
      destinations: [{ id: 'other', accounts: { prod: '444444444444' }, busName: 'products', values: ['other', 'other-pro'] }],
      field: 'meta.productIds',
      events: ['purchase.completed'],
    });
    Template.fromStack(stack).hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { 'detail-type': ['purchase.completed'], detail: { meta: { productIds: ['other', 'other-pro'] } } },
      Targets: [Match.objectLike({ Arn: joined(/:444444444444:event-bus\/products$/) })],
    });
  });

  it('rejects a mistyped account', () => {
    const stack = testStack();
    expect(
      () =>
        new EventForwarding(stack, 'Forwarding', {
          bus: new events.EventBus(stack, 'Bus'),
          environment: 'dev',
          destinations: [{ id: 'x', accounts: { dev: '123' } }],
          field: 'meta.productIds',
        }),
    ).toThrow(/is not valid/);
  });
});

describe('AcceptEventsFrom', () => {
  it('lets the given account send events to the bus, with the given sources', () => {
    const stack = testStack();
    const bus = events.EventBus.fromEventBusName(stack, 'Default', 'default');
    new AcceptEventsFrom(stack, 'Platform', { bus, account: '999999999999', sources: ['acme.entitlements'] });
    Template.fromStack(stack).hasResourceProperties('AWS::Events::EventBusPolicy', {
      EventBusName: 'default',
      Statement: {
        Effect: 'Allow',
        Principal: { AWS: joined(/^arn:.*:iam::999999999999:root$/) },
        Action: 'events:PutEvents',
        Condition: { StringEquals: { 'events:source': ['acme.entitlements'] } },
      },
    });
  });
});

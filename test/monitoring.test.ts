import { Match, Template } from 'aws-cdk-lib/assertions';
import * as events from 'aws-cdk-lib/aws-events';
import * as sns from 'aws-cdk-lib/aws-sns';
import { describe, expect, it } from 'vitest';
import { AlarmNotifications, ApiService, HttpApi, Outbox, QueueConsumer, ServiceDashboard, Table } from '../src/index.js';
import { fixture, handlerEntry, testStack } from './helpers.js';

describe('AlarmNotifications', () => {
  it('emails every alarm of the stack, also those created later', () => {
    const stack = testStack();
    new AlarmNotifications(stack, 'Alarms', { emails: ['ops@example.com', 'dev@example.com'] });
    const consumer = new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::SNS::Subscription', 2);
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]) },
    });
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
    expect(alarms).toHaveLength(consumer.alarms.length);
    for (const alarm of alarms) {
      expect(alarm.Properties.AlarmActions).toEqual([{ Ref: expect.stringMatching(/^AlarmsTopic/) }]);
      expect(alarm.Properties.OKActions).toEqual([{ Ref: expect.stringMatching(/^AlarmsTopic/) }]);
    }
  });

  it('uses an existing topic and can skip notifying when back to OK', () => {
    const stack = testStack();
    const topic = sns.Topic.fromTopicArn(stack, 'Topic', 'arn:aws:sns:eu-west-1:123456789012:alarms');
    new AlarmNotifications(stack, 'Alarms', { topic, notifyOnOk: false });
    new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::SNS::Topic', 0);
    template.allResourcesProperties('AWS::CloudWatch::Alarm', { AlarmActions: ['arn:aws:sns:eu-west-1:123456789012:alarms'], OKActions: Match.absent() });
  });

  it('requires emails or a topic', () => {
    expect(() => new AlarmNotifications(testStack(), 'Alarms', {})).toThrow(/give `emails` or `topic`/);
    expect(() => new AlarmNotifications(testStack(), 'Alarms', { emails: [] })).toThrow(/cannot be empty/);
  });
});

describe('ServiceDashboard', () => {
  it('creates a service dashboard with its functions, the API, the queues, the outbox and the traces', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    const service = new ApiService(stack, 'Entitlements', { api, contract: fixture('openapi.yaml'), tags: ['Entitlements'], entry: handlerEntry });
    const queue = new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    const outbox = new Outbox(stack, 'Outbox', { table: new Table(stack, 'Table', { stream: true }), bus: new events.EventBus(stack, 'Bus') });
    new ServiceDashboard(stack, 'Dashboard', { title: 'Entitlements', functions: [service], api, queues: [queue], outboxes: [outbox] });

    const dashboard = Object.values(Template.fromStack(stack).findResources('AWS::CloudWatch::Dashboard'))[0];
    const body = JSON.stringify(dashboard?.Properties.DashboardBody);
    for (const text of ['# Entitlements', 'xray:traces', 'Invocations', 'Errors', 'p95 duration', 'API requests', 'Queue Events', 'Outbox Outbox']) {
      expect(body).toContain(text);
    }
  });
});

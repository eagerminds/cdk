import { Match, Template } from 'aws-cdk-lib/assertions';
import * as events from 'aws-cdk-lib/aws-events';
import * as sns from 'aws-cdk-lib/aws-sns';
import { describe, expect, it } from 'vitest';
import { AlarmNotifications, ApiService, HttpApi, Outbox, QueueConsumer, ServiceDashboard, Table } from '../src/index.js';
import { fixture, handlerEntry, testStack } from './helpers.js';

describe('AlarmNotifications', () => {
  it('envía por email todas las alarmas del stack, también las creadas después', () => {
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

  it('usa un tema ya creado y puede no avisar al volver a estar bien', () => {
    const stack = testStack();
    const topic = sns.Topic.fromTopicArn(stack, 'Topic', 'arn:aws:sns:eu-west-1:123456789012:alarms');
    new AlarmNotifications(stack, 'Alarms', { topic, notifyOnOk: false });
    new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::SNS::Topic', 0);
    template.allResourcesProperties('AWS::CloudWatch::Alarm', { AlarmActions: ['arn:aws:sns:eu-west-1:123456789012:alarms'], OKActions: Match.absent() });
  });

  it('exige emails o un tema', () => {
    expect(() => new AlarmNotifications(testStack(), 'Alarms', {})).toThrow(/indica `emails` o `topic`/);
    expect(() => new AlarmNotifications(testStack(), 'Alarms', { emails: [] })).toThrow(/no puede estar vacío/);
  });
});

describe('ServiceDashboard', () => {
  it('crea el panel de un servicio con sus Lambdas, el API, las colas, la bandeja de salida y las trazas', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    const service = new ApiService(stack, 'Permisos', { api, contract: fixture('openapi.yaml'), tags: ['Permisos'], entry: handlerEntry });
    const queue = new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    const outbox = new Outbox(stack, 'Outbox', { table: new Table(stack, 'Table', { stream: true }), bus: new events.EventBus(stack, 'Bus') });
    new ServiceDashboard(stack, 'Dashboard', { title: 'Permisos', functions: [service], api, queues: [queue], outboxes: [outbox] });

    const dashboard = Object.values(Template.fromStack(stack).findResources('AWS::CloudWatch::Dashboard'))[0];
    const body = JSON.stringify(dashboard?.Properties.DashboardBody);
    for (const text of ['# Permisos', 'xray:traces', 'Llamadas', 'Errores', 'Duración p95', 'Peticiones al API', 'Cola Events', 'Bandeja de salida Outbox']) {
      expect(body).toContain(text);
    }
  });
});

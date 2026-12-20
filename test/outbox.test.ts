import { Match, Template } from 'aws-cdk-lib/assertions';
import * as events from 'aws-cdk-lib/aws-events';
import jsonata from 'jsonata';
import { describe, expect, it } from 'vitest';
import { entriesExpression, Outbox, OutboxDetail, OutboxField, publisherDefinition, Table } from '../src/index.js';
import { testStack } from './helpers.js';

const BUS = 'arn:aws:events:eu-west-1:123456789012:event-bus/platform';

/** A DynamoDB Stream record with an outbox item, in the default format. */
function record(eventId: string, detail: unknown) {
  return {
    eventName: 'INSERT',
    dynamodb: {
      Keys: { PK: { S: `OUTBOX#${eventId}` }, SK: { S: 'EVENT' } },
      NewImage: {
        PK: { S: `OUTBOX#${eventId}` },
        SK: { S: 'EVENT' },
        source: { S: 'acme.entitlements' },
        detailType: { S: 'entitlements.changed' },
        detail: { S: JSON.stringify(detail) },
        expiresAt: { N: '1767225600' },
      },
    },
  };
}

/** Evaluates the PutEvents entries expression like Step Functions does (`$states.input`). */
async function entries(input: unknown, template = {}) {
  return jsonata(entriesExpression(BUS, template)).evaluate({}, { states: { input } });
}

function outboxStack() {
  const stack = testStack();
  const table = new Table(stack, 'Table', { stream: true, timeToLiveAttribute: 'expiresAt' });
  const bus = new events.EventBus(stack, 'Bus', { eventBusName: 'platform' });
  return { stack, table, bus };
}

describe('Outbox', () => {
  it('reads the Stream with a Pipe that filters the inserted items with the prefix', () => {
    const { stack, table, bus } = outboxStack();
    new Outbox(stack, 'Outbox', { table, bus });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::Pipes::Pipe', {
      Source: { 'Fn::GetAtt': [Match.stringLikeRegexp('Table'), 'StreamArn'] },
      SourceParameters: {
        DynamoDBStreamParameters: Match.objectLike({
          StartingPosition: 'TRIM_HORIZON',
          BatchSize: 10,
          OnPartialBatchItemFailure: 'AUTOMATIC_BISECT',
          DeadLetterConfig: { Arn: Match.anyValue() },
        }),
        FilterCriteria: {
          Filters: [{ Pattern: JSON.stringify({ eventName: ['INSERT'], dynamodb: { Keys: { PK: { S: [{ prefix: 'OUTBOX#' }] } } } }) }],
        },
      },
      TargetParameters: { StepFunctionStateMachineParameters: { InvocationType: 'REQUEST_RESPONSE' } },
      LogConfiguration: Match.objectLike({ Level: 'ERROR' }),
    });
    template.hasResourceProperties('AWS::StepFunctions::StateMachine', { StateMachineType: 'EXPRESS', TracingConfiguration: { Enabled: true } });
  });

  it('gives the Pipe only what it needs: read the Stream, run the publishing and write to the DLQ', () => {
    const { stack, table, bus } = outboxStack();
    new Outbox(stack, 'Outbox', { table, bus });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [Match.objectLike({ Principal: { Service: 'pipes.amazonaws.com' }, Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } } })],
      },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: Match.arrayWith(['dynamodb:GetRecords']) }),
          Match.objectLike({ Action: 'states:StartSyncExecution' }),
          Match.objectLike({ Action: Match.arrayWith(['sqs:SendMessage']) }),
        ]),
      },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: 'events:PutEvents', Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('Bus'), 'Arn'] } })]) },
    });
  });

  it('creates the DLQ, Pipe and publishing alarms', () => {
    const { stack, table, bus } = outboxStack();
    const outbox = new Outbox(stack, 'Outbox', { table, bus });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { Namespace: 'AWS/EventBridge/Pipes', MetricName: 'ExecutionFailed' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { Namespace: 'AWS/States', MetricName: 'ExecutionsFailed' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'ApproximateNumberOfMessagesVisible' });
    expect(outbox.alarms).toHaveLength(3);
  });

  it('fails if the table has no Streams or the batch does not fit in PutEvents', () => {
    const stack = testStack();
    const bus = new events.EventBus(stack, 'Bus');
    expect(() => new Outbox(stack, 'A', { table: new Table(stack, 'NoStream'), bus })).toThrow(/needs Streams/);
    expect(() => new Outbox(stack, 'B', { table: new Table(stack, 'WithStream', { stream: true }), bus, batchSize: 11 })).toThrow(/goes from 1 to 10/);
  });

  it('the state machine publishes with PutEvents and fails if EventBridge rejects any event', () => {
    const definition = publisherDefinition(BUS, {}) as { QueryLanguage: string; States: Record<string, Record<string, unknown>> };
    expect(definition.QueryLanguage).toBe('JSONata');
    expect(definition.States.Publish?.Resource).toBe('arn:aws:states:::events:putEvents');
    expect(definition.States.CheckFailures?.Choices).toEqual([{ Condition: '{% $states.input.FailedEntryCount > 0 %}', Next: 'Failed' }]);
    expect(definition.States.Failed?.Type).toBe('Fail');
  });

  it('turns each record into an entry with the detail as a JSON string, which the bus publishes as an object', async () => {
    const detail = { meta: { eventId: 'e1', productIds: ['shop'] }, data: { accountId: 'a1' } };
    const result = await entries([record('e1', detail), record('e2', { meta: {}, data: {} })]);
    expect(result).toEqual([
      { EventBusName: BUS, Source: 'acme.entitlements', DetailType: 'entitlements.changed', Detail: JSON.stringify(detail) },
      { EventBusName: BUS, Source: 'acme.entitlements', DetailType: 'entitlements.changed', Detail: '{"meta":{},"data":{}}' },
    ]);
    // PutEvents gets Detail as a string and the event carries that JSON as an object.
    expect(JSON.parse((result as { Detail: string }[])[0]!.Detail)).toEqual(detail);
  });

  it('with a single record it still gives a list, also if it does not arrive in a list', async () => {
    expect(await entries([record('e1', {})])).toHaveLength(1);
    expect(await entries(record('e1', {}))).toHaveLength(1);
  });

  it('accepts a template: fixed values, other attributes and a detail made of attributes', async () => {
    const input = [
      {
        dynamodb: {
          NewImage: { 'event-type': { S: 'order.created' }, orderId: { S: 'o1' }, customer: { S: 'c1' } },
        },
      },
    ];
    const result = await entries(input, {
      source: OutboxField.value('shop.orders'),
      detailType: OutboxField.attribute('event-type'),
      detail: OutboxDetail.fromAttributes({ id: 'orderId', customer: 'customer' }),
    });
    expect(result).toEqual([{ EventBusName: BUS, Source: 'shop.orders', DetailType: 'order.created', Detail: '{"id":"o1","customer":"c1"}' }]);
  });

  it('puts the expression in the state machine definition, with the bus resolved on deployment', () => {
    const { stack, table, bus } = outboxStack();
    new Outbox(stack, 'Outbox', { table, bus, prefix: 'EVT#', keyAttribute: 'pk' });
    const template = Template.fromStack(stack);
    const machine = Object.values(template.findResources('AWS::StepFunctions::StateMachine'))[0];
    const definition = JSON.stringify(machine?.Properties.DefinitionString);
    expect(definition).toContain('events:putEvents');
    expect(definition).toContain('Fn::GetAtt');
    template.hasResourceProperties('AWS::Pipes::Pipe', {
      SourceParameters: Match.objectLike({ FilterCriteria: { Filters: [{ Pattern: Match.stringLikeRegexp('"pk":\\{"S":\\[\\{"prefix":"EVT#"\\}\\]\\}') }] } }),
    });
  });
});

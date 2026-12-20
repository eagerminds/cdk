import { Match, Template } from 'aws-cdk-lib/assertions';
import * as events from 'aws-cdk-lib/aws-events';
import jsonata from 'jsonata';
import { describe, expect, it } from 'vitest';
import { entriesExpression, Outbox, OutboxDetail, OutboxField, publisherDefinition, Table } from '../src/index.js';
import { testStack } from './helpers.js';

const BUS = 'arn:aws:events:eu-west-1:123456789012:event-bus/platform';

/** Un registro del Stream de DynamoDB con un elemento de la bandeja, con el formato por defecto. */
function record(eventId: string, detail: unknown) {
  return {
    eventName: 'INSERT',
    dynamodb: {
      Keys: { PK: { S: `OUTBOX#${eventId}` }, SK: { S: 'EVENT' } },
      NewImage: {
        PK: { S: `OUTBOX#${eventId}` },
        SK: { S: 'EVENT' },
        source: { S: 'eagerminds.permisos' },
        detailType: { S: 'entitlements.changed' },
        detail: { S: JSON.stringify(detail) },
        expiresAt: { N: '1767225600' },
      },
    },
  };
}

/** Evalúa la expresión de las entradas de PutEvents como lo hace Step Functions (`$states.input`). */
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
  it('lee el Stream con un Pipe que filtra los elementos insertados con el prefijo', () => {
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

  it('da al Pipe solo lo que necesita: leer el Stream, ejecutar la publicación y escribir en la DLQ', () => {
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

  it('crea las alarmas de la DLQ, del Pipe y de la publicación', () => {
    const { stack, table, bus } = outboxStack();
    const outbox = new Outbox(stack, 'Outbox', { table, bus });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { Namespace: 'AWS/EventBridge/Pipes', MetricName: 'ExecutionFailed' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { Namespace: 'AWS/States', MetricName: 'ExecutionsFailed' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'ApproximateNumberOfMessagesVisible' });
    expect(outbox.alarms).toHaveLength(3);
  });

  it('falla si la tabla no tiene Streams o el lote no cabe en PutEvents', () => {
    const stack = testStack();
    const bus = new events.EventBus(stack, 'Bus');
    expect(() => new Outbox(stack, 'A', { table: new Table(stack, 'NoStream'), bus })).toThrow(/necesita Streams/);
    expect(() => new Outbox(stack, 'B', { table: new Table(stack, 'WithStream', { stream: true }), bus, batchSize: 11 })).toThrow(/va de 1 a 10/);
  });

  it('la máquina publica con PutEvents y falla si EventBridge rechaza algún evento', () => {
    const definition = publisherDefinition(BUS, {}) as { QueryLanguage: string; States: Record<string, Record<string, unknown>> };
    expect(definition.QueryLanguage).toBe('JSONata');
    expect(definition.States.Publish?.Resource).toBe('arn:aws:states:::events:putEvents');
    expect(definition.States.CheckFailures?.Choices).toEqual([{ Condition: '{% $states.input.FailedEntryCount > 0 %}', Next: 'Failed' }]);
    expect(definition.States.Failed?.Type).toBe('Fail');
  });

  it('convierte cada registro en una entrada con el detail como texto JSON, que el bus publica como objeto', async () => {
    const detail = { meta: { eventId: 'e1', productIds: ['tienda'] }, data: { accountId: 'a1' } };
    const result = await entries([record('e1', detail), record('e2', { meta: {}, data: {} })]);
    expect(result).toEqual([
      { EventBusName: BUS, Source: 'eagerminds.permisos', DetailType: 'entitlements.changed', Detail: JSON.stringify(detail) },
      { EventBusName: BUS, Source: 'eagerminds.permisos', DetailType: 'entitlements.changed', Detail: '{"meta":{},"data":{}}' },
    ]);
    // PutEvents recibe Detail como texto y el evento lleva ese JSON como objeto.
    expect(JSON.parse((result as { Detail: string }[])[0]!.Detail)).toEqual(detail);
  });

  it('con un solo registro sigue dando una lista, también si no llega en una lista', async () => {
    expect(await entries([record('e1', {})])).toHaveLength(1);
    expect(await entries(record('e1', {}))).toHaveLength(1);
  });

  it('admite una plantilla: valores fijos, otros atributos y un detail hecho de atributos', async () => {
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

  it('pone la expresión en la definición de la máquina, con el bus resuelto al desplegar', () => {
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

import { Duration } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { describe, expect, it } from 'vitest';
import { QueueConsumer } from '../src/index.js';
import { actions, handlerEntry, testStack } from './helpers.js';

describe('QueueConsumer', () => {
  it('creates the encrypted queue with its DLQ and the function with partial batch responses', () => {
    const stack = testStack();
    new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry, timeout: Duration.seconds(20) }, maxReceiveCount: 3 });
    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::SQS::Queue', 2);
    template.hasResourceProperties('AWS::SQS::Queue', {
      SqsManagedSseEnabled: true,
      VisibilityTimeout: 120,
      RedrivePolicy: { deadLetterTargetArn: Match.anyValue(), maxReceiveCount: 3 },
    });
    template.hasResourceProperties('AWS::SQS::Queue', { MessageRetentionPeriod: 1209600, SqsManagedSseEnabled: true });
    template.hasResourceProperties('AWS::SQS::QueuePolicy', {
      PolicyDocument: { Statement: [Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })] },
    });
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', { BatchSize: 10, FunctionResponseTypes: ['ReportBatchItemFailures'] });
  });

  it('creates the DLQ, stuck messages and consumer alarms', () => {
    const stack = testStack();
    const consumer = new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'ApproximateNumberOfMessagesVisible', Threshold: 1 });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'ApproximateAgeOfOldestMessage', Threshold: 900 });
    expect(consumer.alarms).toHaveLength(5);
  });

  it('no alarms if asked', () => {
    const stack = testStack();
    new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry }, alarms: false });
    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });

  it('names the DLQ after the queue, also in FIFO', () => {
    const stack = testStack();
    new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry }, queueName: 'payments.fifo', fifo: true });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'payments.fifo', FifoQueue: true });
    template.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'payments-dlq.fifo', FifoQueue: true });
  });

  it('brings the events of a default bus rule to the queue, with the queue policy that allows that rule', () => {
    const stack = testStack();
    const consumer = new QueueConsumer(stack, 'CognitoCalls', {
      consumer: { entry: handlerEntry },
      eventRules: [
        {
          description: 'Changes of the person in Cognito',
          eventPattern: { source: ['aws.cognito-idp'], detailType: ['AWS API Call via CloudTrail'], detail: { eventName: ['ChangePassword'] } },
        },
      ],
    });
    const template = Template.fromStack(stack);
    expect(consumer.rules).toHaveLength(1);
    template.hasResourceProperties('AWS::Events::Rule', {
      EventBusName: Match.absent(),
      EventPattern: { source: ['aws.cognito-idp'], 'detail-type': ['AWS API Call via CloudTrail'], detail: { eventName: ['ChangePassword'] } },
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^CognitoCallsQueue'), 'Arn'] } })],
    });
    template.hasResourceProperties('AWS::SQS::QueuePolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Principal: { Service: 'events.amazonaws.com' },
            Action: actions('sqs:SendMessage', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl'),
            Condition: { ArnEquals: { 'aws:SourceArn': { 'Fn::GetAtt': [Match.stringLikeRegexp('^CognitoCallsEventRule1'), 'Arn'] } } },
          }),
        ]),
      },
    });
  });

  it('with a customer KMS key, lets EventBridge encrypt the messages', () => {
    const stack = testStack();
    const consumer = new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry }, encryptionKey: new kms.Key(stack, 'Key') });
    consumer.addEventRule('A', { eventPattern: { source: ['aws.s3'] } });
    Template.fromStack(stack).hasResourceProperties('AWS::KMS::Key', {
      KeyPolicy: {
        Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: 'events.amazonaws.com' }, Action: Match.arrayWith(['kms:Decrypt']) })]),
      },
    });
    Annotations.fromStack(stack).hasNoWarning('/Test/Events', Match.anyValue());
  });

  it('warns if the key is imported and requires the message group in a FIFO queue', () => {
    const stack = testStack();
    const key = kms.Key.fromKeyArn(stack, 'Imported', 'arn:aws:kms:eu-west-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab');
    new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry }, encryptionKey: key, eventRules: [{ eventPattern: { source: ['aws.s3'] } }] });
    const fifo = new QueueConsumer(stack, 'Fifo', { consumer: { entry: handlerEntry }, fifo: true });
    expect(() => fifo.addEventRule('Rule', { eventPattern: { source: ['aws.s3'] } })).toThrow(/needs `messageGroupId`/);
    fifo.addEventRule('Grouped', { eventPattern: { source: ['aws.s3'] }, messageGroupId: 's3' });
    Annotations.fromStack(stack).hasWarning('/Test/Events', Match.stringLikeRegexp('events.amazonaws.com'));
    Template.fromStack(stack).hasResourceProperties('AWS::Events::Rule', { Targets: [Match.objectLike({ SqsParameters: { MessageGroupId: 's3' } })] });
  });

  it('lets the consumer read SecureString parameters, with its KMS key only through Parameter Store', () => {
    const stack = testStack();
    const key = new kms.Key(stack, 'ParamsKey');
    const imported = ssm.StringParameter.fromSecureStringParameterAttributes(stack, 'Webhook', { parameterName: '/billing/paddle/webhook-secret' });
    new QueueConsumer(stack, 'Events', {
      consumer: { entry: handlerEntry, secureParameters: [{ parameter: '/billing/paddle/api-key', key }, { parameter: imported }] },
    });
    const statements = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Policy')).flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    const read = statements.find((statement) => [statement.Action].flat().includes('ssm:GetParameter'));
    expect([read.Action].flat().sort()).toEqual(['ssm:GetParameter', 'ssm:GetParameters']);
    expect(JSON.stringify(read.Resource)).toMatch(/:ssm:eu-west-1:123456789012:parameter\/billing\/paddle\/api-key"/);
    expect(JSON.stringify(read.Resource)).toMatch(/parameter\/billing\/paddle\/webhook-secret"/);
    const decrypt = statements.find((statement) => [statement.Action].flat().includes('kms:Decrypt'));
    expect(decrypt.Condition).toEqual({ StringEquals: { 'kms:ViaService': 'ssm.eu-west-1.amazonaws.com' } });
    expect(JSON.stringify(decrypt.Resource)).toMatch(/ParamsKey/);
  });
});

import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { describe, expect, it } from 'vitest';
import { keyFilter, QueueConsumer, TemporaryFilesBucket } from '../src/index.js';
import { actions, crossStackReference, handlerEntry, testStack } from './helpers.js';

const exports8 = [{ prefix: 'exports/', days: 8 }];

function role(stack: ReturnType<typeof testStack>, id: string) {
  return new iam.Role(stack, id, { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
}

describe('TemporaryFilesBucket', () => {
  it('creates a private, encrypted, TLS-only, unversioned bucket that deletes exports/ after 8 days and sends its events to EventBridge', () => {
    const stack = testStack();
    new TemporaryFilesBucket(stack, 'Exports', { expirations: exports8 });
    const template = Template.fromStack(stack);

    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
        BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
        OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
        VersioningConfiguration: Match.absent(),
        NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
        LifecycleConfiguration: {
          Rules: [
            Match.objectLike({ Id: 'expire-exports-8d', Prefix: 'exports/', ExpirationInDays: 8, Status: 'Enabled' }),
            Match.objectLike({ Id: 'abort-incomplete-uploads', AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } }),
          ],
        },
      }),
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
          Match.objectLike({ Effect: 'Deny', Condition: { NumericLessThan: { 's3:TlsVersion': 1.2 } } }),
        ]),
      },
    });
    // EventBridge is turned on in CloudFormation, without the L2 custom resource function.
    template.resourceCountIs('Custom::S3BucketNotifications', 0);
    template.resourceCountIs('AWS::Lambda::Function', 0);
  });

  it('grants writing to a prefix or a key pattern, reading, and deleting with ListBucket on the prefix', () => {
    const stack = testStack();
    const bucket = new TemporaryFilesBucket(stack, 'Exports', { expirations: exports8 });
    bucket.grantWrite(role(stack, 'Entitlements'), 'exports/*/entitlements.json');
    bucket.grantWrite(role(stack, 'Accounts'), 'exports/');
    bucket.grantRead(role(stack, 'Reader'), 'exports/');
    bucket.grantDelete(role(stack, 'Cleaner'), 'exports/');
    const template = Template.fromStack(stack);

    const objects = (pattern: string) => ({ 'Fn::Join': ['', [{ 'Fn::GetAtt': [Match.stringLikeRegexp('^ExportsBucket'), 'Arn'] }, pattern]] });
    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^Entitlements') }],
      PolicyDocument: { Statement: [{ Effect: 'Allow', Action: actions('s3:PutObject', 's3:AbortMultipartUpload'), Resource: objects('/exports/*/entitlements.json') }] },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^Accounts') }],
      PolicyDocument: { Statement: [Match.objectLike({ Action: actions('s3:PutObject', 's3:AbortMultipartUpload'), Resource: objects('/exports/*') })] },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^Reader') }],
      PolicyDocument: { Statement: [Match.objectLike({ Action: 's3:GetObject', Resource: objects('/exports/*') })] },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^Cleaner') }],
      PolicyDocument: {
        Statement: [
          Match.objectLike({ Action: 's3:DeleteObject', Resource: objects('/exports/*') }),
          Match.objectLike({
            Action: 's3:ListBucket',
            Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ExportsBucket'), 'Arn'] },
            Condition: { StringLike: { 's3:prefix': ['exports/*'] } },
          }),
        ],
      },
    });
  });

  it('with a pattern starting with *, deleting lists the whole bucket (a listing without a prefix has no s3:prefix)', () => {
    const stack = testStack();
    const bucket = new TemporaryFilesBucket(stack, 'Exports', { expirations: exports8 });
    bucket.grantDelete(role(stack, 'Cleaner'), '*/tmp.json');
    template(stack).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: 's3:ListBucket', Condition: Match.absent() })]) },
    });
  });

  it('with a customer KMS key, uses it with the bucket key and grants its permissions when writing and reading', () => {
    const stack = testStack();
    const key = new kms.Key(stack, 'Key');
    const bucket = new TemporaryFilesBucket(stack, 'Exports', { expirations: exports8, encryptionKey: key });
    bucket.grantWrite(role(stack, 'Writer'), 'exports/');
    bucket.grantRead(role(stack, 'Reader'), 'exports/');
    const t = template(stack);
    t.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: { ServerSideEncryptionConfiguration: [Match.objectLike({ BucketKeyEnabled: true, ServerSideEncryptionByDefault: Match.objectLike({ SSEAlgorithm: 'aws:kms' }) })] },
    });
    t.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^Writer') }],
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: actions('kms:GenerateDataKey', 'kms:Decrypt') })]) },
    });
    t.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^Reader') }],
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: 'kms:Decrypt' })]) },
    });
  });

  it('notifies a service queue of every created file, with the rule in the service stack and no circular reference', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const core = testStack({ app, id: 'Core' });
    const service = testStack({ app, id: 'Exportaciones' });
    const bucket = new TemporaryFilesBucket(core, 'Exports', { expirations: exports8 });
    const consumer = new QueueConsumer(service, 'Exports', { consumer: { entry: handlerEntry } });
    const rule = bucket.notifyObjectCreated(consumer, { prefix: 'exports/', suffix: '.json' });
    bucket.notifyObjectCreated(consumer, { suffix: '.csv' });
    const template = Template.fromStack(service);

    expect(rule.stack).toBe(service);
    template.resourceCountIs('AWS::Events::Rule', 2);
    template.hasResourceProperties('AWS::Events::Rule', {
      EventBusName: Match.absent(),
      EventPattern: {
        source: ['aws.s3'],
        'detail-type': ['Object Created'],
        detail: { bucket: { name: [crossStackReference(/ExportsBucket/)] }, object: { key: [{ wildcard: 'exports/*.json' }] } },
      },
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ExportsQueue'), 'Arn'] } })],
    });
    template.hasResourceProperties('AWS::Events::Rule', { EventPattern: Match.objectLike({ detail: Match.objectLike({ object: { key: [{ suffix: '.csv' }] } }) }) });
    template.hasResourceProperties('AWS::SQS::QueuePolicy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: 'events.amazonaws.com' }, Action: Match.arrayWith(['sqs:SendMessage']) })]) },
    });
    expect(service.dependencies).toContain(core);
    expect(core.dependencies).not.toContain(service);
    Template.fromStack(core).resourceCountIs('AWS::Events::Rule', 0);
  });

  it('accepts any queue, without a filter and with its own delivery error queue', () => {
    const stack = testStack();
    const bucket = new TemporaryFilesBucket(stack, 'Exports', { expirations: [{ prefix: '', days: 1 }] });
    bucket.notifyObjectCreated(new sqs.Queue(stack, 'Queue'), { deadLetterQueue: new sqs.Queue(stack, 'Dlq') });
    const t = template(stack);
    t.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { source: ['aws.s3'], 'detail-type': ['Object Created'], detail: { bucket: { name: [{ Ref: Match.stringLikeRegexp('^ExportsBucket') }] } } },
      Targets: [Match.objectLike({ DeadLetterConfig: { Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^Dlq'), 'Arn'] } } })],
    });
    t.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ Id: 'expire-all-1d', ExpirationInDays: 1, Prefix: Match.absent() })]) } });
  });

  it('the key filter treats the prefix and the suffix as literal text', () => {
    const resolve = (filter: string[] | undefined) => testStack().resolve(filter);
    expect(resolve(keyFilter('exports/', undefined))).toEqual([{ prefix: 'exports/' }]);
    expect(resolve(keyFilter(undefined, '.json'))).toEqual([{ suffix: '.json' }]);
    expect(resolve(keyFilter('a*b/', '\\.json'))).toEqual([{ wildcard: 'a\\*b/*\\\\.json' }]);
    expect(keyFilter(undefined, undefined)).toBeUndefined();
  });

  it('rejects rules that are missing, repeated or invalid, and empty prefixes or prefixes starting with "/"', () => {
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [] })).toThrow(/at least one rule/);
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [{ prefix: 'exports/', days: 0 }] })).toThrow(/integer from 1/);
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [{ prefix: 'exports/', days: 1.5 }] })).toThrow(/integer from 1/);
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [...exports8, ...exports8] })).toThrow(/two rules/);
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [{ prefix: '/exports/', days: 8 }] })).toThrow(/do not start with "\/"/);
    const stack = testStack();
    const bucket = new TemporaryFilesBucket(stack, 'B', { expirations: exports8 });
    expect(() => bucket.grantWrite(role(stack, 'R'), '')).toThrow(/give a prefix/);
    expect(() => bucket.grantRead(role(stack, 'S'), '/exports/')).toThrow(/do not start with "\/"/);
    expect(() => bucket.notifyObjectCreated(new sqs.Queue(stack, 'Q'), { prefix: '' })).toThrow(/`prefix` cannot be empty/);
  });
});

function template(stack: ReturnType<typeof testStack>) {
  return Template.fromStack(stack);
}

import { Match, Template } from 'aws-cdk-lib/assertions';
import * as kms from 'aws-cdk-lib/aws-kms';
import { describe, expect, it } from 'vitest';
import { AccountTrail, apiCallEventPattern, QueueConsumer } from '../src/index.js';
import { handlerEntry, testStack } from './helpers.js';

describe('AccountTrail', () => {
  it('creates a multi-region trail of write events, with validation, in a private, encrypted bucket that expires', () => {
    const stack = testStack();
    new AccountTrail(stack, 'Trail');
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudTrail::Trail', {
      IsLogging: true,
      IsMultiRegionTrail: true,
      IncludeGlobalServiceEvents: true,
      EnableLogFileValidation: true,
      EventSelectors: [{ IncludeManagementEvents: true, ReadWriteType: 'WriteOnly' }],
      CloudWatchLogsLogGroupArn: Match.absent(),
    });
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
        BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
        LifecycleConfiguration: { Rules: [Match.objectLike({ Id: 'expire-365d', ExpirationInDays: 365, Status: 'Enabled' })] },
      }),
    });
    for (const statement of [
      { Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } },
      { Principal: { Service: 'cloudtrail.amazonaws.com' }, Action: 's3:GetBucketAcl' },
      { Principal: { Service: 'cloudtrail.amazonaws.com' }, Action: 's3:PutObject' },
    ]) {
      template.hasResourceProperties('AWS::S3::BucketPolicy', { PolicyDocument: { Statement: Match.arrayWith([Match.objectLike(statement)]) } });
    }
  });

  it('with a customer key it encrypts the logs with KMS, and it can include read calls and another retention', () => {
    const stack = testStack();
    new AccountTrail(stack, 'Trail', { encryptionKey: new kms.Key(stack, 'Key'), readEvents: true, retentionDays: 30 });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudTrail::Trail', { KMSKeyId: Match.anyValue(), EventSelectors: [{ IncludeManagementEvents: true, ReadWriteType: 'All' }] });
    template.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 30 })] } });
    expect(() => new AccountTrail(stack, 'Bad', { retentionDays: 0 })).toThrow(/integer from 1/);
  });
});

describe('apiCallEventPattern', () => {
  it('brings the Cognito calls CloudTrail records to a service queue', () => {
    const stack = testStack();
    const accounts = new QueueConsumer(stack, 'CognitoChanges', { consumer: { entry: handlerEntry } });
    accounts.addEventRule('Rule', {
      eventPattern: apiCallEventPattern({ service: 'cognito-idp', eventNames: ['ChangePassword', 'VerifyUserAttribute', 'SetUserMFAPreference'] }),
    });
    Template.fromStack(stack).hasResourceProperties('AWS::Events::Rule', {
      EventBusName: Match.absent(),
      EventPattern: {
        source: ['aws.cognito-idp'],
        'detail-type': ['AWS API Call via CloudTrail'],
        detail: { eventSource: ['cognito-idp.amazonaws.com'], eventName: ['ChangePassword', 'VerifyUserAttribute', 'SetUserMFAPreference'] },
      },
    });
  });

  it('accepts more filters on detail and rejects a service with its domain or without calls', () => {
    expect(apiCallEventPattern({ service: 's3', eventNames: ['PutBucketPolicy'], detail: { errorCode: [{ exists: false }] } }).detail).toEqual({
      errorCode: [{ exists: false }],
      eventSource: ['s3.amazonaws.com'],
      eventName: ['PutBucketPolicy'],
    });
    expect(() => apiCallEventPattern({ service: 'cognito-idp.amazonaws.com', eventNames: ['ChangePassword'] })).toThrow(/without ".amazonaws.com"/);
    expect(() => apiCallEventPattern({ service: 'kms', eventNames: [] })).toThrow(/at least one call/);
  });
});

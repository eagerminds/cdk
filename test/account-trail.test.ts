import { Match, Template } from 'aws-cdk-lib/assertions';
import * as kms from 'aws-cdk-lib/aws-kms';
import { describe, expect, it } from 'vitest';
import { AccountTrail, apiCallEventPattern, QueueConsumer } from '../src/index.js';
import { handlerEntry, testStack } from './helpers.js';

describe('AccountTrail', () => {
  it('crea un registro multirregión de los eventos de escritura, con validación, en un bucket privado y cifrado que caduca', () => {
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

  it('con una clave propia cifra los registros con KMS, y puede incluir las llamadas de lectura y otra retención', () => {
    const stack = testStack();
    new AccountTrail(stack, 'Trail', { encryptionKey: new kms.Key(stack, 'Key'), readEvents: true, retentionDays: 30 });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudTrail::Trail', { KMSKeyId: Match.anyValue(), EventSelectors: [{ IncludeManagementEvents: true, ReadWriteType: 'All' }] });
    template.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 30 })] } });
    expect(() => new AccountTrail(stack, 'Bad', { retentionDays: 0 })).toThrow(/entero desde 1/);
  });
});

describe('apiCallEventPattern', () => {
  it('lleva las llamadas a Cognito que apunta CloudTrail a la cola de un servicio', () => {
    const stack = testStack();
    const cuentas = new QueueConsumer(stack, 'CognitoChanges', { consumer: { entry: handlerEntry } });
    cuentas.addEventRule('Rule', {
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

  it('acepta más filtros sobre detail y rechaza un servicio con su dominio o sin llamadas', () => {
    expect(apiCallEventPattern({ service: 's3', eventNames: ['PutBucketPolicy'], detail: { errorCode: [{ exists: false }] } }).detail).toEqual({
      errorCode: [{ exists: false }],
      eventSource: ['s3.amazonaws.com'],
      eventName: ['PutBucketPolicy'],
    });
    expect(() => apiCallEventPattern({ service: 'cognito-idp.amazonaws.com', eventNames: ['ChangePassword'] })).toThrow(/sin ".amazonaws.com"/);
    expect(() => apiCallEventPattern({ service: 'kms', eventNames: [] })).toThrow(/al menos una llamada/);
  });
});

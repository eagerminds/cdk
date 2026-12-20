import { App, RemovalPolicy, Stack, Stage } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import { AccountTrail, HttpApi, LoginPool, MailIdentity, makeDisposable, NodeFunction, SigningKey, SiteBucket, StaticSite, Table, TemporaryFilesBucket } from '../src/index.js';
import { fixture, handlerEntry } from './helpers.js';

type Resources = Record<string, { Type: string; DeletionPolicy?: string; UpdateReplacePolicy?: string; DependsOn?: string[]; Properties?: Record<string, unknown> }>;

/** An environment with everything that stores data, in one stack, and a website, an API and a function in another. */
function environment(disposable: 'before' | 'after' | 'no'): { data: Template; web: Template } {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stage = new Stage(app, 'dev', { env: { account: '123456789012', region: 'eu-west-1' } });
  if (disposable === 'before') makeDisposable(stage);

  const data = new Stack(stage, 'Data');
  const site = new SiteBucket(data, 'Site');
  new Table(data, 'Orders');
  new TemporaryFilesBucket(data, 'Exports', { expirations: [{ prefix: 'exports/', days: 8 }] });
  new AccountTrail(data, 'Trail');
  new SigningKey(data, 'Key', { alias: 'license-signing' });
  new LoginPool(data, 'Admins', { variant: 'admins', cognitoDomainPrefix: 'acme-admin' });
  // With the zone in another account, it creates the records with a CDK custom resource (AwsCustomResource).
  new MailIdentity(data, 'Mail', { domain: 'acme.com', zone: { hostedZoneId: 'ZACME', roleArn: 'arn:aws:iam::222222222222:role/mail-dns' }, dmarc: false });

  const web = new Stack(stage, 'Web');
  // One that is already emptied when deleted: it is not added again. In this stack, the function that empties the
  // buckets exists from the start; in the data one it is created while walking the tree.
  new s3.Bucket(web, 'Raw', { removalPolicy: RemovalPolicy.DESTROY, autoDeleteObjects: true });
  new StaticSite(web, 'Site', { bucket: site, content: { directory: fixture('web') } });
  new HttpApi(web, 'Api');
  new NodeFunction(web, 'Worker', { entry: handlerEntry });
  // A CDK function outside the constructs, with a role of its own that can create log groups.
  const role = new iam.Role(web, 'ScriptRole', {
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
  });
  new lambda.Function(web, 'Script', { runtime: lambda.Runtime.NODEJS_26_X, handler: 'index.handler', code: lambda.Code.fromInline('exports.handler = async () => {};'), role });

  if (disposable === 'after') makeDisposable(stage);
  return { data: Template.fromStack(data), web: Template.fromStack(web) };
}

function resources(template: Template): Resources {
  return template.toJSON().Resources as Resources;
}

describe('makeDisposable', () => {
  describe.each(['before', 'after'] as const)('called %s creating the constructs', (when) => {
    const { data, web } = environment(when);

    it('deletes everything with its stack, even if a construct says it is kept', () => {
      for (const template of [data, web]) {
        const retained = Object.entries(resources(template)).filter(([, r]) => r.DeletionPolicy === 'Retain' || r.UpdateReplacePolicy === 'Retain');
        expect(retained.map(([id, r]) => `${id} (${r.Type})`)).toEqual([]);
      }
    });

    it('empties each bucket before deleting it, only once', () => {
      expect(Object.keys(data.findResources('AWS::S3::Bucket'))).toHaveLength(3); // the website's, the temporary files' and the trail's
      for (const template of [data, web]) {
        const buckets = Object.keys(template.findResources('AWS::S3::Bucket'));
        const emptied = Object.values(template.findResources('Custom::S3AutoDeleteObjects')).map((r) => JSON.stringify(r.Properties.BucketName));
        expect(emptied.sort()).toEqual(buckets.map((id) => JSON.stringify({ Ref: id })).sort());
      }
    });

    it('removes the deletion protection of tables and user pools, and deletes keys after 7 days', () => {
      data.hasResourceProperties('AWS::DynamoDB::GlobalTable', { Replicas: [Match.objectLike({ DeletionProtectionEnabled: false })] });
      data.hasResourceProperties('AWS::Cognito::UserPool', { DeletionProtection: 'INACTIVE' });
      data.hasResourceProperties('AWS::KMS::Key', { PendingWindowInDays: 7 });
    });

    it('sends the logs of each function to a stack group that is deleted after it and its role', () => {
      let canCreateGroups = 0;
      for (const template of [data, web]) {
        const all = resources(template);
        const functions = Object.entries(all).filter(([, r]) => r.Type === 'AWS::Lambda::Function');
        expect(functions.length).toBeGreaterThan(0);
        for (const [id, fn] of functions) {
          const logGroup = (fn.Properties?.LoggingConfig as { LogGroup?: { Ref?: string } } | undefined)?.LogGroup?.Ref;
          expect(logGroup, `${id} has no stack log group`).toBeDefined();
          expect(all[logGroup!]).toMatchObject({ Type: 'AWS::Logs::LogGroup', DeletionPolicy: 'Delete' });
          // If its role can create log groups, it is deleted before the group: otherwise Lambda would create it again.
          const role = all[(fn.Properties?.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0]]!;
          if (!JSON.stringify(role.Properties?.ManagedPolicyArns ?? []).includes('AWSLambdaBasicExecutionRole')) continue;
          canCreateGroups++;
          expect(role.DependsOn, `the role of ${id} does not wait for its log group`).toContain(logGroup);
        }
      }
      // Those that empty the buckets (one per stack), the one that uploads the website, MailIdentity's and Script.
      expect(canCreateGroups).toBe(5);
    });
  });

  it('outside a disposable scope it changes nothing', () => {
    const { data, web } = environment('no');
    data.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
    data.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
    web.resourceCountIs('Custom::S3AutoDeleteObjects', 1); // only the one that was already emptied
    data.hasResourceProperties('AWS::DynamoDB::GlobalTable', { Replicas: [Match.objectLike({ DeletionProtectionEnabled: true })] });
    data.hasResourceProperties('AWS::Cognito::UserPool', { DeletionProtection: 'ACTIVE' });
    data.hasResourceProperties('AWS::KMS::Key', { PendingWindowInDays: 30 });
    web.hasResource('AWS::Logs::LogGroup', { DeletionPolicy: 'Retain' });
  });

  it('stays within its scope', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const env = { account: '123456789012', region: 'eu-west-1' };
    const dev = new Stage(app, 'dev', { env });
    const prod = new Stage(app, 'prod', { env });
    makeDisposable(dev);
    new SiteBucket(new Stack(dev, 'Data'), 'Site');
    const prodData = new Stack(prod, 'Data');
    new SiteBucket(prodData, 'Site');
    Template.fromStack(prodData).hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
    Template.fromStack(prodData).resourceCountIs('Custom::S3AutoDeleteObjects', 0);
  });
});

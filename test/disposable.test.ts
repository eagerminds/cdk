import { App, RemovalPolicy, Stack, Stage } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import { AccountTrail, HttpApi, LoginPool, MailIdentity, makeDisposable, NodeFunction, SigningKey, SiteBucket, StaticSite, Table, TemporaryFilesBucket } from '../src/index.js';
import { fixture, handlerEntry } from './helpers.js';

type Resources = Record<string, { Type: string; DeletionPolicy?: string; UpdateReplacePolicy?: string; DependsOn?: string[]; Properties?: Record<string, unknown> }>;

/** Un entorno con todo lo que guarda datos, en un stack, y una web, un API y una función en otro. */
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
  // Con la zona en otra cuenta, crea los registros con un recurso personalizado de CDK (AwsCustomResource).
  new MailIdentity(data, 'Mail', { domain: 'acme.com', zone: { hostedZoneId: 'ZACME', roleArn: 'arn:aws:iam::222222222222:role/mail-dns' }, dmarc: false });

  const web = new Stack(stage, 'Web');
  // Uno que ya se vacía al borrarlo: no se le añade otra vez. En este stack, la Lambda que vacía los
  // buckets existe desde el principio; en el de datos se crea al recorrer el árbol.
  new s3.Bucket(web, 'Raw', { removalPolicy: RemovalPolicy.DESTROY, autoDeleteObjects: true });
  new StaticSite(web, 'Site', { bucket: site, content: { directory: fixture('web') } });
  new HttpApi(web, 'Api');
  new NodeFunction(web, 'Worker', { entry: handlerEntry });
  // Una función de CDK sin las piezas, con un rol propio que puede crear grupos de logs.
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
  describe.each(['before', 'after'] as const)('llamado %s de crear las piezas', (when) => {
    const { data, web } = environment(when);

    it('borra todo con su stack, aunque una pieza diga que se conserva', () => {
      for (const template of [data, web]) {
        const retained = Object.entries(resources(template)).filter(([, r]) => r.DeletionPolicy === 'Retain' || r.UpdateReplacePolicy === 'Retain');
        expect(retained.map(([id, r]) => `${id} (${r.Type})`)).toEqual([]);
      }
    });

    it('vacía cada bucket antes de borrarlo, una sola vez', () => {
      expect(Object.keys(data.findResources('AWS::S3::Bucket'))).toHaveLength(3); // el de la web, el de ficheros temporales y el del registro
      for (const template of [data, web]) {
        const buckets = Object.keys(template.findResources('AWS::S3::Bucket'));
        const emptied = Object.values(template.findResources('Custom::S3AutoDeleteObjects')).map((r) => JSON.stringify(r.Properties.BucketName));
        expect(emptied.sort()).toEqual(buckets.map((id) => JSON.stringify({ Ref: id })).sort());
      }
    });

    it('quita la protección contra borrado de las tablas y de los grupos de usuarios, y borra las claves a los 7 días', () => {
      data.hasResourceProperties('AWS::DynamoDB::GlobalTable', { Replicas: [Match.objectLike({ DeletionProtectionEnabled: false })] });
      data.hasResourceProperties('AWS::Cognito::UserPool', { DeletionProtection: 'INACTIVE' });
      data.hasResourceProperties('AWS::KMS::Key', { PendingWindowInDays: 7 });
    });

    it('lleva los logs de cada función a un grupo del stack que se borra después de ella y de su rol', () => {
      let canCreateGroups = 0;
      for (const template of [data, web]) {
        const all = resources(template);
        const functions = Object.entries(all).filter(([, r]) => r.Type === 'AWS::Lambda::Function');
        expect(functions.length).toBeGreaterThan(0);
        for (const [id, fn] of functions) {
          const logGroup = (fn.Properties?.LoggingConfig as { LogGroup?: { Ref?: string } } | undefined)?.LogGroup?.Ref;
          expect(logGroup, `${id} no tiene un grupo de logs del stack`).toBeDefined();
          expect(all[logGroup!]).toMatchObject({ Type: 'AWS::Logs::LogGroup', DeletionPolicy: 'Delete' });
          // Si su rol puede crear grupos de logs, se borra antes que el grupo: si no, Lambda lo volvería a crear.
          const role = all[(fn.Properties?.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0]]!;
          if (!JSON.stringify(role.Properties?.ManagedPolicyArns ?? []).includes('AWSLambdaBasicExecutionRole')) continue;
          canCreateGroups++;
          expect(role.DependsOn, `el rol de ${id} no espera a su grupo de logs`).toContain(logGroup);
        }
      }
      // Las que vacían los buckets (una por stack), la que sube la web, la de MailIdentity y Script.
      expect(canCreateGroups).toBe(5);
    });
  });

  it('fuera de un ámbito desechable no cambia nada', () => {
    const { data, web } = environment('no');
    data.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
    data.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
    web.resourceCountIs('Custom::S3AutoDeleteObjects', 1); // solo el que ya se vaciaba
    data.hasResourceProperties('AWS::DynamoDB::GlobalTable', { Replicas: [Match.objectLike({ DeletionProtectionEnabled: true })] });
    data.hasResourceProperties('AWS::Cognito::UserPool', { DeletionProtection: 'ACTIVE' });
    data.hasResourceProperties('AWS::KMS::Key', { PendingWindowInDays: 30 });
    web.hasResource('AWS::Logs::LogGroup', { DeletionPolicy: 'Retain' });
  });

  it('se limita a su ámbito', () => {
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

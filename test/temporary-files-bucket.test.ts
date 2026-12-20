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
  it('crea un bucket privado, cifrado, solo TLS, sin versiones, que borra exports/ a los 8 días y envía sus eventos a EventBridge', () => {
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
    // EventBridge se activa en CloudFormation, sin la Lambda de recurso propio de la L2.
    template.resourceCountIs('Custom::S3BucketNotifications', 0);
    template.resourceCountIs('AWS::Lambda::Function', 0);
  });

  it('da permiso de escribir en un prefijo o en un patrón de claves, de leer y de borrar con ListBucket en el prefijo', () => {
    const stack = testStack();
    const bucket = new TemporaryFilesBucket(stack, 'Exports', { expirations: exports8 });
    bucket.grantWrite(role(stack, 'Permisos'), 'exports/*/permisos.json');
    bucket.grantWrite(role(stack, 'Cuentas'), 'exports/');
    bucket.grantRead(role(stack, 'Reader'), 'exports/');
    bucket.grantDelete(role(stack, 'Cleaner'), 'exports/');
    const template = Template.fromStack(stack);

    const objects = (pattern: string) => ({ 'Fn::Join': ['', [{ 'Fn::GetAtt': [Match.stringLikeRegexp('^ExportsBucket'), 'Arn'] }, pattern]] });
    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^Permisos') }],
      PolicyDocument: { Statement: [{ Effect: 'Allow', Action: actions('s3:PutObject', 's3:AbortMultipartUpload'), Resource: objects('/exports/*/permisos.json') }] },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^Cuentas') }],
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

  it('con un patrón que empieza por *, borrar lista todo el bucket (un listado sin prefijo no tiene s3:prefix)', () => {
    const stack = testStack();
    const bucket = new TemporaryFilesBucket(stack, 'Exports', { expirations: exports8 });
    bucket.grantDelete(role(stack, 'Cleaner'), '*/tmp.json');
    template(stack).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: 's3:ListBucket', Condition: Match.absent() })]) },
    });
  });

  it('con una clave KMS propia, la usa con la clave de bucket y da sus permisos al escribir y al leer', () => {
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

  it('avisa a la cola de un servicio de cada fichero creado, con la regla en el stack del servicio y sin referencia circular', () => {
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

  it('acepta cualquier cola, sin filtro y con su propia cola de errores de entrega', () => {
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

  it('el filtro de la clave trata el prefijo y el sufijo como texto literal', () => {
    const resolve = (filter: string[] | undefined) => testStack().resolve(filter);
    expect(resolve(keyFilter('exports/', undefined))).toEqual([{ prefix: 'exports/' }]);
    expect(resolve(keyFilter(undefined, '.json'))).toEqual([{ suffix: '.json' }]);
    expect(resolve(keyFilter('a*b/', '\\.json'))).toEqual([{ wildcard: 'a\\*b/*\\\\.json' }]);
    expect(keyFilter(undefined, undefined)).toBeUndefined();
  });

  it('rechaza reglas que faltan, se repiten o no son válidas, y prefijos vacíos o con "/" al principio', () => {
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [] })).toThrow(/al menos una regla/);
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [{ prefix: 'exports/', days: 0 }] })).toThrow(/entero desde 1/);
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [{ prefix: 'exports/', days: 1.5 }] })).toThrow(/entero desde 1/);
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [...exports8, ...exports8] })).toThrow(/dos reglas/);
    expect(() => new TemporaryFilesBucket(testStack(), 'B', { expirations: [{ prefix: '/exports/', days: 8 }] })).toThrow(/no empiezan por "\/"/);
    const stack = testStack();
    const bucket = new TemporaryFilesBucket(stack, 'B', { expirations: exports8 });
    expect(() => bucket.grantWrite(role(stack, 'R'), '')).toThrow(/indica un prefijo/);
    expect(() => bucket.grantRead(role(stack, 'S'), '/exports/')).toThrow(/no empiezan por "\/"/);
    expect(() => bucket.notifyObjectCreated(new sqs.Queue(stack, 'Q'), { prefix: '' })).toThrow(/`prefix` no puede estar vacío/);
  });
});

function template(stack: ReturnType<typeof testStack>) {
  return Template.fromStack(stack);
}

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App, Duration } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as authorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import { ApiService, HttpApi } from '../src/index.js';
import { fixture, handlerEntry, testStack } from './helpers.js';

const contract = fixture('openapi.yaml');

describe('HttpApi', () => {
  it('crea el API con su etapa, límites, registros de acceso en JSON y la alarma de 5xx', () => {
    const stack = testStack();
    new HttpApi(stack, 'Api', { throttle: { rateLimit: 10, burstLimit: 20 } });
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
      AccessLogSettings: { Format: Match.stringLikeRegexp('"routeKey":"\\$context.routeKey"') },
    });
    const format = Object.values(template.findResources('AWS::ApiGatewayV2::Stage'))[0]?.Properties.AccessLogSettings.Format as string;
    // Con valores de ejemplo en lugar de las variables, es JSON con números donde hacen falta.
    const sample = JSON.parse(format.replace(/\$context\.status|\$context\.responseLatency/g, '1').replace(/\$context\.[A-Za-z.]+/g, 'x'));
    expect(sample.status).toBe(1);
    expect(sample.responseLatency).toBe(1);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: '5xx', Namespace: 'AWS/ApiGateway', Threshold: 5 });
  });

  it('publica en su dominio con el mapeo de la versión, un certificado validado por DNS y el alias', () => {
    const stack = testStack();
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z123', zoneName: 'example.com' });
    const api = new HttpApi(stack, 'Api', { domain: { domainName: 'api.example.com', hostedZone: zone } });
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'api.example.com', ValidationMethod: 'DNS' });
    template.hasResourceProperties('AWS::ApiGatewayV2::DomainName', {
      DomainName: 'api.example.com',
      DomainNameConfigurations: [Match.objectLike({ SecurityPolicy: 'TLS_1_2' })],
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::ApiMapping', { ApiMappingKey: 'v1' });
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', { DisableExecuteApiEndpoint: true });
    template.resourceCountIs('AWS::Route53::RecordSet', 2);
    expect(api.url).toBe('https://api.example.com/v1');
    expect(api.origin).toBe('https://api.example.com');
  });

  it('sin dominio propio, la dirección y el origen son los de execute-api', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    expect(stack.resolve(api.url)).toEqual(stack.resolve(api.api.apiEndpoint));
    expect(stack.resolve(api.origin)).toEqual(stack.resolve(api.api.apiEndpoint));
  });

  it('configura CORS solo con los orígenes indicados', () => {
    const stack = testStack();
    new HttpApi(stack, 'Api', { cors: { origins: ['https://app.example.com'], allowHeaders: ['authorization', 'content-type', 'idempotency-key'] } });
    Template.fromStack(stack).hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: { AllowOrigins: ['https://app.example.com'], AllowHeaders: ['authorization', 'content-type', 'idempotency-key'] },
    });
  });

  it('añade a CORS orígenes que se conocen después, como el de una web del mismo stack', () => {
    const empty = testStack();
    new HttpApi(empty, 'Api');
    Template.fromStack(empty).hasResourceProperties('AWS::ApiGatewayV2::Api', { CorsConfiguration: Match.absent() });

    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    const site = new s3.Bucket(stack, 'Site');
    api.allowOrigins(`https://${site.bucketRegionalDomainName}`);
    Template.fromStack(stack).hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: {
        AllowOrigins: [{ 'Fn::Join': ['', ['https://', { 'Fn::GetAtt': [Match.stringLikeRegexp('^Site'), 'RegionalDomainName'] }]] }],
        AllowMethods: ['*'],
        AllowHeaders: ['authorization', 'content-type'],
        MaxAge: 3600,
      },
    });
    expect(() => api.allowOrigins('*')).toThrow(/CORS con "\*"/);
    expect(() => api.allowOrigins(' ')).toThrow(/no puede estar vacío/);
  });

  it('rechaza CORS abierto a todos', () => {
    expect(() => new HttpApi(testStack(), 'Api', { cors: { origins: ['*'] } })).toThrow(/CORS con "\*"/);
  });

  it('un dominio sin certificado ni zona es un error', () => {
    expect(() => new HttpApi(testStack(), 'Api', { domain: { domainName: 'api.example.com' } })).toThrow(/necesita `certificate` o `hostedZone`/);
  });

  it('usa un certificado dado y sin prefijo de versión si se pide', () => {
    const stack = testStack();
    const certificate = acm.Certificate.fromCertificateArn(stack, 'Cert', 'arn:aws:acm:eu-west-1:123456789012:certificate/abc');
    const api = new HttpApi(stack, 'Api', { domain: { domainName: 'api.example.com', certificate }, basePath: '' });
    Template.fromStack(stack).hasResourceProperties('AWS::ApiGatewayV2::ApiMapping', { ApiMappingKey: Match.absent() });
    expect(api.url).toBe('https://api.example.com');
  });
});

describe('ApiService', () => {
  it('crea una ruta por cada operación de sus tags, con una sola integración y un solo permiso', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    const service = new ApiService(stack, 'Permisos', { api, contract, tags: ['Permisos'], entry: handlerEntry });
    const template = Template.fromStack(stack);

    expect(service.operations).toHaveLength(3);
    template.resourceCountIs('AWS::ApiGatewayV2::Route', 3);
    for (const routeKey of ['GET /entitlements', 'GET /me/products/{productId}', 'DELETE /me/products/{productId}']) {
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: routeKey });
    }
    template.resourceCountIs('AWS::ApiGatewayV2::Integration', 1);
    template.hasResourceProperties('AWS::ApiGatewayV2::Integration', { IntegrationType: 'AWS_PROXY', PayloadFormatVersion: '2.0' });
    template.resourceCountIs('AWS::Lambda::Permission', 1);
    expect(api.routes.get('GET /entitlements')).toBe('Test/Permisos');
  });

  it('la Lambda es Node 26 en arm64, con registros en JSON, trazas y un rol que solo escribe sus registros', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    new ApiService(stack, 'Permisos', { api, contract, tags: ['Permisos'], entry: handlerEntry, environment: { TABLE_NAME: 'tabla' } });
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs26.x',
      Architectures: ['arm64'],
      Handler: 'index.handler',
      TracingConfig: { Mode: 'Active' },
      LoggingConfig: Match.objectLike({ LogFormat: 'JSON', ApplicationLogLevel: 'INFO' }),
      Environment: { Variables: { TABLE_NAME: 'tabla', NODE_OPTIONS: '--enable-source-maps' } },
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({ Statement: [Match.objectLike({ Principal: { Service: 'lambda.amazonaws.com' } })] }),
      ManagedPolicyArns: Match.absent(),
    });
    const policies = template.findResources('AWS::IAM::Policy');
    const actions = Object.values(policies).flatMap((policy) =>
      (policy.Properties.PolicyDocument.Statement as { Action: string | string[] }[]).flatMap((statement) => statement.Action),
    );
    expect(new Set(actions)).toEqual(new Set(['logs:CreateLogStream', 'logs:PutLogEvents', 'xray:PutTraceSegments', 'xray:PutTelemetryRecords']));
    template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
  });

  it('falla si otro servicio ya atiende una de sus rutas', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    new ApiService(stack, 'Permisos', { api, contract, tags: ['Permisos'], entry: handlerEntry });
    expect(() => new ApiService(stack, 'Otro', { api, contract, tags: ['Permisos'], entry: handlerEntry })).toThrow(
      /"GET \/entitlements" ya la atiende Test\/Permisos/,
    );
  });

  it('las rutas pueden ir en el stack del servicio, separado del del API', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const core = testStack({ app, id: 'Core' });
    const serviceStack = testStack({ app, id: 'Service' });
    const api = new HttpApi(core, 'Api');
    new ApiService(serviceStack, 'Permisos', { api, contract, tags: ['Permisos'], entry: handlerEntry });
    Template.fromStack(serviceStack).resourceCountIs('AWS::ApiGatewayV2::Route', 3);
    Template.fromStack(core).resourceCountIs('AWS::ApiGatewayV2::Route', 0);
    expect(serviceStack.dependencies).toContain(core);
    expect(core.dependencies).not.toContain(serviceStack);
  });

  it('falla si el contrato no tiene operaciones con sus tags', () => {
    const stack = testStack();
    expect(() => new ApiService(stack, 'Nada', { api: new HttpApi(stack, 'Api'), contract, tags: ['Uso'], entry: handlerEntry })).toThrow(
      /no tiene operaciones con los tags Uso/,
    );
  });

  it('pone el autorizador solo en las operaciones que piden autenticación', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    const authorizer = new authorizers.HttpJwtAuthorizer('Jwt', 'https://issuer.example.com', { jwtAudience: ['client'] });
    new ApiService(stack, 'Cuentas', { api, contract, tags: ['Cuentas'], entry: handlerEntry, authorizer });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'GET /me', AuthorizationType: 'JWT' });
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'GET /products', AuthorizationType: 'NONE' });
  });

  it('con concurrencia aprovisionada, el API invoca el alias', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    new ApiService(stack, 'Permisos', { api, contract, tags: ['Permisos'], entry: handlerEntry, reservedConcurrency: 5, provisionedConcurrency: 2 });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::Lambda::Function', { ReservedConcurrentExecutions: 5 });
    template.hasResourceProperties('AWS::Lambda::Alias', { Name: 'live', ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 2 } });
    const integration = Object.values(template.findResources('AWS::ApiGatewayV2::Integration'))[0];
    expect(JSON.stringify(integration?.Properties.IntegrationUri)).toContain('PermisosHandlerLive');
  });

  it('añade las capas de AppConfig y OpenTelemetry con sus variables', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    new ApiService(stack, 'Permisos', {
      api,
      contract,
      tags: ['Permisos'],
      entry: handlerEntry,
      appConfig: { layerArn: 'arn:aws:lambda:eu-west-1:434848589818:layer:AWS-AppConfig-Extension-Arm64:1', prefetch: ['/applications/a/environments/e/configurations/p'] },
      openTelemetry: { layerArn: 'arn:aws:lambda:eu-west-1:615299751070:layer:AWSOpenTelemetryDistroJs:1' },
    });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::Lambda::Function', {
      Layers: [Match.stringLikeRegexp('AWS-AppConfig-Extension-Arm64'), Match.stringLikeRegexp('AWSOpenTelemetryDistroJs')],
      Environment: {
        Variables: Match.objectLike({
          AWS_LAMBDA_EXEC_WRAPPER: '/opt/otel-instrument',
          AWS_APPCONFIG_EXTENSION_PREFETCH_LIST: '/applications/a/environments/e/configurations/p',
        }),
      },
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      ManagedPolicyArns: [Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([Match.stringLikeRegexp('CloudWatchLambdaApplicationSignalsExecutionRolePolicy')])]) })],
    });
  });

  it('crea alarmas de errores, peticiones limitadas y duración, y de latencia por ruta con un filtro de los registros', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    const service = new ApiService(stack, 'Permisos', {
      api,
      contract,
      tags: ['Permisos'],
      entry: handlerEntry,
      timeout: Duration.seconds(5),
      routeLatencyAlarms: { getEntitlements: Duration.millis(200) },
    });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'Errors', Namespace: 'AWS/Lambda' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'Throttles' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'Duration', ExtendedStatistic: 'p95', Threshold: 4000 });
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: '{ $.routeKey = "GET /entitlements" }',
      MetricTransformations: [Match.objectLike({ MetricValue: '$.responseLatency', MetricName: 'Latency', Unit: 'Milliseconds' })],
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'Latency',
      Namespace: 'HttpApi/Routes',
      ExtendedStatistic: 'p95',
      Threshold: 200,
      Dimensions: Match.arrayWith([{ Name: 'Route', Value: 'GET /entitlements' }]),
    });
    expect(service.alarms).toHaveLength(4);
  });

  it('falla con una alarma de latencia de una operación que no es suya', () => {
    const stack = testStack();
    expect(
      () =>
        new ApiService(stack, 'Permisos', {
          api: new HttpApi(stack, 'Api'),
          contract,
          tags: ['Permisos'],
          entry: handlerEntry,
          routeLatencyAlarms: { getMe: Duration.millis(200) },
        }),
    ).toThrow(/"getMe" no es una operación del servicio/);
  });

  it('empaqueta la Lambda con esbuild en ESM', () => {
    const outdir = mkdtempSync(join(tmpdir(), 'eagerminds-cdk-bundling-'));
    try {
      const app = new App({ outdir });
      const stack = testStack({ app, id: 'Bundled' });
      new ApiService(stack, 'Permisos', { api: new HttpApi(stack, 'Api'), contract, tags: ['Permisos'], entry: handlerEntry });
      const assembly = app.synth();
      const assets = readdirSync(assembly.directory).filter((name) => name.startsWith('asset.'));
      expect(assets.some((asset) => existsSync(join(assembly.directory, asset, 'index.mjs')))).toBe(true);
    } finally {
      rmSync(outdir, { recursive: true, force: true });
    }
  });

  it('acepta código ya construido en lugar de una entrada', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    new ApiService(stack, 'Permisos', { api, contract, tags: ['Permisos'], code: lambda.Code.fromInline('export const handler = async () => ({});'), handler: 'index.handler' });
    Template.fromStack(stack).hasResourceProperties('AWS::Lambda::Function', { Handler: 'index.handler', Runtime: 'nodejs26.x' });
  });

  it('exige `entry` o `code`, uno de los dos', () => {
    const stack = testStack();
    const api = new HttpApi(stack, 'Api');
    expect(() => new ApiService(stack, 'Sin', { api, contract, tags: ['Permisos'] })).toThrow(/indica `entry`/);
  });
});

import { Duration, Lazy, RemovalPolicy } from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';

const messages = catalog({
  en: {
    emptyOrigins: (path: string) => `${path}: \`cors.origins\` cannot be empty.`,
    wildcard: (path: string) => `${path}: CORS with "*" is not allowed; list the origins one by one.`,
    emptyOrigin: (path: string) => `${path}: a CORS origin cannot be empty.`,
    noCertificate: (path: string) => `${path}: the custom domain needs \`certificate\`, or \`hostedZone\` to create one.`,
    routeTaken: (routeKey: string, current: string, owner: string) => `The route "${routeKey}" is already handled by ${current}; ${owner} cannot add it.`,
    unknownRoute: (path: string, routeKey: string) => `${path}: the route "${routeKey}" does not exist in the API.`,
    serverErrorsAlarm: (path: string) => `5xx responses in ${path}`,
    latencyAlarm: (path: string) => `High p95 latency in ${path}`,
  },
  es: {
    emptyOrigins: (path: string) => `${path}: \`cors.origins\` no puede estar vacío.`,
    wildcard: (path: string) => `${path}: CORS con "*" no se admite; da los orígenes uno a uno.`,
    emptyOrigin: (path: string) => `${path}: un origen de CORS no puede estar vacío.`,
    noCertificate: (path: string) => `${path}: el dominio propio necesita \`certificate\` o \`hostedZone\` para crear uno.`,
    routeTaken: (routeKey: string, current: string, owner: string) => `La ruta "${routeKey}" ya la atiende ${current}; ${owner} no puede añadirla.`,
    unknownRoute: (path: string, routeKey: string) => `${path}: la ruta "${routeKey}" no existe en el API.`,
    serverErrorsAlarm: (path: string) => `Respuestas 5xx en ${path}`,
    latencyAlarm: (path: string) => `Latencia p95 alta en ${path}`,
  },
});

/** The API's custom domain. */
export interface HttpApiDomainOptions {
  /** For example, `api.example.com`. */
  readonly domainName: string;
  /** Regional certificate (in the API's region). Without it, one validated by DNS in `hostedZone` is created. */
  readonly certificate?: acm.ICertificate;
  /** DNS zone where the alias and, if needed, the certificate validation are created. */
  readonly hostedZone?: route53.IHostedZone;
}

export interface HttpApiCorsOptions {
  /** Allowed origins, such as `https://app.example.com`. */
  readonly origins: readonly string[];
  /** Headers the browser may send. Default: `authorization` and `content-type`. */
  readonly allowHeaders?: readonly string[];
  /** Response headers the browser may read. */
  readonly exposeHeaders?: readonly string[];
  readonly allowCredentials?: boolean;
  /** How long the browser keeps the preflight response. Default: 1 hour. */
  readonly maxAge?: Duration;
}

export interface HttpApiAlarmOptions {
  /** 5xx responses in 5 minutes that trigger it. Default: 5. */
  readonly serverErrors?: number;
  /** p95 latency of the whole API that triggers it. Default: no alarm. */
  readonly latencyP95?: Duration;
}

export interface HttpApiProps {
  readonly apiName?: string;
  readonly description?: string;
  readonly domain?: HttpApiDomainOptions;
  /**
   * Version prefix on the custom domain (the API mapping): with `v1`, `GET /me` is published at
   * `https://api.example.com/v1/me`. Default: `v1`. With `''`, no prefix.
   */
  readonly basePath?: string;
  /** CORS. Default: none, the browser can only call from the same origin. */
  readonly cors?: HttpApiCorsOptions;
  /** Request limits of the whole API. Default: 100 per second with bursts of 200. */
  readonly throttle?: { readonly rateLimit: number; readonly burstLimit: number };
  /** Retention of the access logs. Default: one month. */
  readonly accessLogRetention?: logs.RetentionDays;
  /**
   * Disables AWS's `execute-api` address, so the API is only reachable through the custom domain.
   * Default: disabled when there is a custom domain.
   */
  readonly disableExecuteApiEndpoint?: boolean;
  /** Recommended alarms: 5xx responses and, if asked, latency. Default: created. */
  readonly alarms?: boolean | HttpApiAlarmOptions;
}

/** JSON access log. `status` and `responseLatency` are numbers, so metrics can be extracted. */
const ACCESS_LOG_FORMAT = JSON.stringify({
  requestId: '$context.requestId',
  apiId: '$context.apiId',
  ip: '$context.identity.sourceIp',
  userAgent: '$context.identity.userAgent',
  requestTime: '$context.requestTime',
  httpMethod: '$context.httpMethod',
  routeKey: '$context.routeKey',
  path: '$context.path',
  protocol: '$context.protocol',
  status: '$context.status',
  responseLength: '$context.responseLength',
  responseLatency: '$context.responseLatency',
  integrationLatency: '$context.integrationLatency',
  integrationError: '$context.integrationErrorMessage',
  error: '$context.error.message',
}).replace('"$context.status"', '$context.status').replace('"$context.responseLatency"', '$context.responseLatency');

/** Namespace of the per-route latency metrics, extracted from the access logs. */
export const ROUTE_METRICS_NAMESPACE = 'HttpApi/Routes';

/**
 * An API Gateway HTTP API shared by several services: custom domain and certificate, version mapping
 * (`/v1`), CORS, request limits and JSON access logs. Every service ({@link ApiService}) adds its
 * routes from the contract, and the API prevents two services from handling the same route.
 *
 * ```ts
 * const api = new HttpApi(this, 'Api', {
 *   domain: { domainName: 'api.example.com', hostedZone: zone },
 *   cors: { origins: ['https://app.example.com'] },
 * });
 * ```
 */
export class HttpApi extends Construct implements IHasAlarms {
  readonly api: apigwv2.HttpApi;
  readonly stage: apigwv2.HttpStage;
  readonly accessLogGroup: logs.LogGroup;
  readonly domainName?: apigwv2.DomainName;
  readonly certificate?: acm.ICertificate;
  readonly basePath: string;
  /** The custom domain, if any. */
  readonly customDomainName?: string;
  readonly alarms: cloudwatch.Alarm[] = [];
  private readonly routeOwners = new Map<string, string>();
  private readonly corsOrigins: string[] = [];

  constructor(scope: Construct, id: string, props: HttpApiProps = {}) {
    super(scope, id);
    const text = messages(this);
    this.basePath = (props.basePath ?? 'v1').replace(/^\/+|\/+$/g, '');

    const cors = props.cors;
    if (cors !== undefined && cors.origins.length === 0) throw new Error(text.emptyOrigins(this.node.path));
    if (cors?.origins.includes('*')) throw new Error(text.wildcard(this.node.path));

    this.api = new apigwv2.HttpApi(this, 'Api', {
      apiName: props.apiName,
      description: props.description,
      createDefaultStage: false,
      disableExecuteApiEndpoint: props.disableExecuteApiEndpoint ?? props.domain !== undefined,
    });
    // CORS is computed on synthesis, to include the origins added later (allowOrigins).
    this.corsOrigins.push(...(cors?.origins ?? []));
    (this.api.node.defaultChild as apigwv2.CfnApi).corsConfiguration = Lazy.any({
      produce: () =>
        this.corsOrigins.length === 0
          ? undefined
          : {
              allowOrigins: [...this.corsOrigins],
              allowMethods: [apigwv2.CorsHttpMethod.ANY],
              allowHeaders: [...(cors?.allowHeaders ?? ['authorization', 'content-type'])],
              exposeHeaders: cors?.exposeHeaders === undefined ? undefined : [...cors.exposeHeaders],
              allowCredentials: cors?.allowCredentials,
              maxAge: (cors?.maxAge ?? Duration.hours(1)).toSeconds(),
            },
    });

    this.accessLogGroup = new logs.LogGroup(this, 'AccessLogs', {
      retention: props.accessLogRetention ?? logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const throttle = props.throttle ?? { rateLimit: 100, burstLimit: 200 };
    this.stage = new apigwv2.HttpStage(this, 'Stage', {
      httpApi: this.api,
      stageName: '$default',
      autoDeploy: true,
      throttle,
      accessLogSettings: {
        destination: new apigwv2.LogGroupLogDestination(this.accessLogGroup),
        format: apigateway.AccessLogFormat.custom(ACCESS_LOG_FORMAT),
      },
    });

    if (props.domain !== undefined) {
      const { domainName, hostedZone } = props.domain;
      this.customDomainName = domainName;
      this.certificate =
        props.domain.certificate ??
        (hostedZone === undefined
          ? undefined
          : new acm.Certificate(this, 'Certificate', { domainName, validation: acm.CertificateValidation.fromDns(hostedZone) }));
      if (this.certificate === undefined) throw new Error(text.noCertificate(this.node.path));
      this.domainName = new apigwv2.DomainName(this, 'Domain', {
        domainName,
        certificate: this.certificate,
        securityPolicy: apigwv2.SecurityPolicy.TLS_1_2,
      });
      new apigwv2.ApiMapping(this, 'Mapping', {
        api: this.api,
        domainName: this.domainName,
        stage: this.stage,
        apiMappingKey: this.basePath === '' ? undefined : this.basePath,
      });
      if (hostedZone !== undefined) {
        const target = route53.RecordTarget.fromAlias(
          new targets.ApiGatewayv2DomainProperties(this.domainName.regionalDomainName, this.domainName.regionalHostedZoneId),
        );
        new route53.ARecord(this, 'AliasIpv4', { zone: hostedZone, recordName: domainName, target });
        new route53.AaaaRecord(this, 'AliasIpv6', { zone: hostedZone, recordName: domainName, target });
      }
    }

    if (props.alarms !== false) {
      const options = typeof props.alarms === 'object' ? props.alarms : {};
      const period = Duration.minutes(5);
      this.alarms.push(
        thresholdAlarm(this, 'ServerErrorsAlarm', this.metric('5xx', { period, statistic: 'Sum' }), text.serverErrorsAlarm(this.node.path), {
          threshold: options.serverErrors ?? 5,
        }),
      );
      if (options.latencyP95 !== undefined) {
        this.alarms.push(
          thresholdAlarm(this, 'LatencyAlarm', this.metric('Latency', { period, statistic: 'p95' }), text.latencyAlarm(this.node.path), {
            threshold: options.latencyP95.toMilliseconds(),
            evaluationPeriods: 2,
          }),
        );
      }
    }
  }

  get apiId(): string {
    return this.api.apiId;
  }

  /** The public address: the custom domain with its prefix, or the `execute-api` one. */
  get url(): string {
    if (this.customDomainName !== undefined) return `https://${this.customDomainName}${this.basePath === '' ? '' : `/${this.basePath}`}`;
    return this.api.apiEndpoint;
  }

  /**
   * Adds origins to CORS, for example that of a website in the same stack (`site.url`), known only
   * after the API is created. An origin from another stack would make the API's stack depend on it.
   */
  allowOrigins(...origins: string[]): void {
    const text = messages(this);
    for (const origin of origins) {
      if (origin === '*') throw new Error(text.wildcard(this.node.path));
      if (origin.trim() === '') throw new Error(text.emptyOrigin(this.node.path));
    }
    this.corsOrigins.push(...origins);
  }

  /** The origin, without the prefix (`https://api.example.com`): for example, for a website's CSP. */
  get origin(): string {
    return this.customDomainName === undefined ? this.api.apiEndpoint : `https://${this.customDomainName}`;
  }

  /** An API metric (`5xx`, `4xx`, `Count`, `Latency`, `IntegrationLatency`…) in its stage. */
  metric(metricName: string, options: cloudwatch.MetricOptions = {}): cloudwatch.Metric {
    return new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName,
      dimensionsMap: { ApiId: this.api.apiId, Stage: '$default' },
      ...options,
    });
  }

  /** Reserves a route for a service. Fails if another one has it: two services cannot handle the same operation. */
  claimRoute(routeKey: string, owner: string): void {
    const current = this.routeOwners.get(routeKey);
    if (current !== undefined && current !== owner) throw new Error(messages(this).routeTaken(routeKey, current, owner));
    this.routeOwners.set(routeKey, owner);
  }

  /** The reserved routes, with the service that handles each one. */
  get routes(): ReadonlyMap<string, string> {
    return this.routeOwners;
  }

  /**
   * Latency metric of a route (milliseconds), extracted from the access logs with a metric filter:
   * there is no need to turn on the API's detailed metrics, which are charged per route. The filter is
   * created in `scope` (for example, the service's stack).
   */
  routeLatencyMetric(scope: Construct, id: string, routeKey: string, options: cloudwatch.MetricOptions = {}): cloudwatch.Metric {
    if (!this.routeOwners.has(routeKey)) throw new Error(messages(this).unknownRoute(this.node.path, routeKey));
    const filter = new logs.MetricFilter(scope, id, {
      logGroup: this.accessLogGroup,
      filterPattern: logs.FilterPattern.stringValue('$.routeKey', '=', routeKey),
      metricNamespace: ROUTE_METRICS_NAMESPACE,
      metricName: 'Latency',
      metricValue: '$.responseLatency',
      dimensions: { ApiId: '$.apiId', Route: '$.routeKey' },
      unit: cloudwatch.Unit.MILLISECONDS,
    });
    return new cloudwatch.Metric({
      namespace: ROUTE_METRICS_NAMESPACE,
      metricName: 'Latency',
      dimensionsMap: { ApiId: this.api.apiId, Route: routeKey },
      unit: cloudwatch.Unit.MILLISECONDS,
      statistic: 'p95',
      period: Duration.minutes(5),
      ...options,
    }).attachTo(filter);
  }
}

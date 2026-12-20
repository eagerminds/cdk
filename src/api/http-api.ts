import { Duration, Lazy, RemovalPolicy } from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';

/** Dominio propio del API. */
export interface HttpApiDomainOptions {
  /** Por ejemplo, `api.example.com`. */
  readonly domainName: string;
  /** Certificado regional (en la región del API). Si falta, se crea uno validado por DNS en `hostedZone`. */
  readonly certificate?: acm.ICertificate;
  /** Zona DNS en la que se crean el alias y, si hace falta, la validación del certificado. */
  readonly hostedZone?: route53.IHostedZone;
}

export interface HttpApiCorsOptions {
  /** Orígenes admitidos, como `https://app.example.com`. */
  readonly origins: readonly string[];
  /** Cabeceras que puede enviar el navegador. Por defecto, `authorization` y `content-type`. */
  readonly allowHeaders?: readonly string[];
  /** Cabeceras de la respuesta que puede leer el navegador. */
  readonly exposeHeaders?: readonly string[];
  readonly allowCredentials?: boolean;
  /** Cuánto guarda el navegador la respuesta a la consulta previa. Por defecto, 1 hora. */
  readonly maxAge?: Duration;
}

export interface HttpApiAlarmOptions {
  /** Respuestas 5xx en 5 minutos para que salte. Por defecto, 5. */
  readonly serverErrors?: number;
  /** Latencia p95 de todo el API a partir de la que salta. Por defecto, sin alarma. */
  readonly latencyP95?: Duration;
}

export interface HttpApiProps {
  readonly apiName?: string;
  readonly description?: string;
  readonly domain?: HttpApiDomainOptions;
  /**
   * Prefijo de la versión en el dominio propio (el mapeo del API): con `v1`, `GET /me` se publica en
   * `https://api.example.com/v1/me`. Por defecto, `v1`. Con `''`, sin prefijo.
   */
  readonly basePath?: string;
  /** CORS. Por defecto, ninguno: el navegador solo puede llamar desde el mismo origen. */
  readonly cors?: HttpApiCorsOptions;
  /** Límites de peticiones de todo el API. Por defecto, 100 por segundo con ráfagas de 200. */
  readonly throttle?: { readonly rateLimit: number; readonly burstLimit: number };
  /** Retención de los registros de acceso. Por defecto, un mes. */
  readonly accessLogRetention?: logs.RetentionDays;
  /**
   * Desactiva la dirección `execute-api` de AWS, para que solo se llegue por el dominio propio. Por
   * defecto, se desactiva si hay dominio propio.
   */
  readonly disableExecuteApiEndpoint?: boolean;
  /** Alarmas recomendadas: respuestas 5xx y, si se pide, latencia. Por defecto, se crean. */
  readonly alarms?: boolean | HttpApiAlarmOptions;
}

/** Registro de acceso en JSON. `status` y `responseLatency` son números, para poder sacar métricas. */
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

/** Espacio de nombres de las métricas de latencia por ruta, sacadas de los registros de acceso. */
export const ROUTE_METRICS_NAMESPACE = 'HttpApi/Routes';

/**
 * HTTP API de API Gateway que comparten varios servicios: dominio propio y certificado, mapeo de la
 * versión (`/v1`), CORS, límites de peticiones y registros de acceso en JSON. Cada servicio
 * ({@link ApiService}) le añade sus rutas desde el contrato, y el API impide que dos servicios
 * atiendan la misma ruta.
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
  /** El dominio propio, si lo hay. */
  readonly customDomainName?: string;
  readonly alarms: cloudwatch.Alarm[] = [];
  private readonly routeOwners = new Map<string, string>();
  private readonly corsOrigins: string[] = [];

  constructor(scope: Construct, id: string, props: HttpApiProps = {}) {
    super(scope, id);
    this.basePath = (props.basePath ?? 'v1').replace(/^\/+|\/+$/g, '');

    const cors = props.cors;
    if (cors !== undefined && cors.origins.length === 0) throw new Error(`${this.node.path}: \`cors.origins\` no puede estar vacío.`);
    if (cors?.origins.includes('*')) throw new Error(`${this.node.path}: CORS con "*" no se admite; da los orígenes uno a uno.`);

    this.api = new apigwv2.HttpApi(this, 'Api', {
      apiName: props.apiName,
      description: props.description,
      createDefaultStage: false,
      disableExecuteApiEndpoint: props.disableExecuteApiEndpoint ?? props.domain !== undefined,
    });
    // CORS se calcula al generar, para incluir los orígenes que se añadan después (allowOrigins).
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
      if (this.certificate === undefined) {
        throw new Error(`${this.node.path}: el dominio propio necesita \`certificate\` o \`hostedZone\` para crear uno.`);
      }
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
        thresholdAlarm(this, 'ServerErrorsAlarm', this.metric('5xx', { period, statistic: 'Sum' }), `Respuestas 5xx en ${this.node.path}`, {
          threshold: options.serverErrors ?? 5,
        }),
      );
      if (options.latencyP95 !== undefined) {
        this.alarms.push(
          thresholdAlarm(this, 'LatencyAlarm', this.metric('Latency', { period, statistic: 'p95' }), `Latencia p95 alta en ${this.node.path}`, {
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

  /** La dirección pública: la del dominio propio con su prefijo, o la de `execute-api`. */
  get url(): string {
    if (this.customDomainName !== undefined) return `https://${this.customDomainName}${this.basePath === '' ? '' : `/${this.basePath}`}`;
    return this.api.apiEndpoint;
  }

  /**
   * Añade orígenes a CORS, por ejemplo el de una web del mismo stack (`site.url`), que se conoce
   * después de crear el API. Un origen de otro stack haría que el del API dependa de ese.
   */
  allowOrigins(...origins: string[]): void {
    for (const origin of origins) {
      if (origin === '*') throw new Error(`${this.node.path}: CORS con "*" no se admite; da los orígenes uno a uno.`);
      if (origin.trim() === '') throw new Error(`${this.node.path}: un origen de CORS no puede estar vacío.`);
    }
    this.corsOrigins.push(...origins);
  }

  /** El origen, sin el prefijo (`https://api.example.com`): por ejemplo, para la CSP de una web. */
  get origin(): string {
    return this.customDomainName === undefined ? this.api.apiEndpoint : `https://${this.customDomainName}`;
  }

  /** Una métrica del API (`5xx`, `4xx`, `Count`, `Latency`, `IntegrationLatency`…) en su etapa. */
  metric(metricName: string, options: cloudwatch.MetricOptions = {}): cloudwatch.Metric {
    return new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName,
      dimensionsMap: { ApiId: this.api.apiId, Stage: '$default' },
      ...options,
    });
  }

  /**
   * Reserva una ruta para un servicio. Falla si ya la tiene otro: dos servicios no pueden atender la
   * misma operación.
   */
  claimRoute(routeKey: string, owner: string): void {
    const current = this.routeOwners.get(routeKey);
    if (current !== undefined && current !== owner) {
      throw new Error(`La ruta "${routeKey}" ya la atiende ${current}; ${owner} no puede añadirla.`);
    }
    this.routeOwners.set(routeKey, owner);
  }

  /** Las rutas reservadas, con el servicio que atiende cada una. */
  get routes(): ReadonlyMap<string, string> {
    return this.routeOwners;
  }

  /**
   * Métrica de latencia de una ruta (milisegundos), sacada de los registros de acceso con un filtro
   * de métricas: no hace falta activar las métricas detalladas del API, que se cobran por ruta.
   * El filtro se crea en `scope` (por ejemplo, el stack del servicio).
   */
  routeLatencyMetric(scope: Construct, id: string, routeKey: string, options: cloudwatch.MetricOptions = {}): cloudwatch.Metric {
    if (!this.routeOwners.has(routeKey)) throw new Error(`${this.node.path}: la ruta "${routeKey}" no existe en el API.`);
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

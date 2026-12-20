import { Duration } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { NodeFunction, type NodeFunctionOptions } from '../lambda/node-function.js';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';
import type { HttpApi } from './http-api.js';
import { contractOperations, operationsWithTags, readContract, type ContractOperation, type OpenApiDocument } from './openapi.js';

export interface ApiServiceProps extends NodeFunctionOptions {
  /** El API compartido al que se añaden las rutas. */
  readonly api: HttpApi;
  /**
   * El contrato OpenAPI 3, en JSON o YAML, o ya leído. Por ejemplo, el `openapi.json` de la librería
   * que genera apifirst.
   */
  readonly contract: string | OpenApiDocument;
  /** Tags de las operaciones que atiende el servicio: una ruta por cada operación con alguno de ellos. */
  readonly tags: readonly string[];
  /** Prefijo que se antepone a las rutas del contrato. Por defecto, ninguno. */
  readonly pathPrefix?: string;
  /**
   * Autorizador de API Gateway para las operaciones que piden autenticación en el contrato. Por
   * defecto, ninguno: el servicio comprueba los tokens.
   */
  readonly authorizer?: apigwv2.IHttpRouteAuthorizer;
  /**
   * Alarmas de latencia p95 por ruta, con la operación (`operationId`) o la clave de la ruta
   * (`GET /entitlements`) y el umbral.
   */
  readonly routeLatencyAlarms?: Readonly<Record<string, Duration>>;
}

/**
 * Un servicio: una Lambda que atiende un grupo de operaciones del contrato OpenAPI (las que tienen sus
 * tags). Las rutas salen del contrato, sin escribirlas a mano, y el API falla si otra ya la tiene
 * otro servicio. La Lambda no recibe más permisos que los que se le den.
 *
 * ```ts
 * const service = new ApiService(this, 'Permisos', {
 *   api,
 *   contract: require.resolve('@acme/api-hono-server/openapi.json'),
 *   tags: ['Permisos'],
 *   entry: 'services/permisos/src/entry/lambda.ts',
 *   environment: { TABLE_NAME: table.tableName },
 * });
 * table.grantReadWrite(service);
 * ```
 */
export class ApiService extends Construct implements iam.IGrantable, IHasAlarms {
  readonly handler: NodeFunction;
  readonly operations: readonly ContractOperation[];
  readonly routes: apigwv2.HttpRoute[] = [];
  readonly grantPrincipal: iam.IPrincipal;
  private readonly routeAlarms: cloudwatch.Alarm[] = [];

  constructor(scope: Construct, id: string, props: ApiServiceProps) {
    super(scope, id);
    if (props.tags.length === 0) throw new Error(`${this.node.path}: indica al menos un tag.`);
    const contract = readContract(props.contract);
    this.operations = operationsWithTags(contractOperations(contract, props.pathPrefix), props.tags);
    if (this.operations.length === 0) {
      throw new Error(`${this.node.path}: el contrato no tiene operaciones con los tags ${props.tags.join(', ')}.`);
    }
    for (const operation of this.operations) props.api.claimRoute(operation.routeKey, this.node.path);

    this.handler = new NodeFunction(this, 'Handler', props);
    this.grantPrincipal = this.handler.grantPrincipal;

    // Una sola integración y un solo permiso para todo el API: un permiso por ruta llenaría la
    // política de la Lambda (20 KB) en un servicio con muchas operaciones.
    const integration = new integrations.HttpLambdaIntegration('Integration', this.handler.invocable, {
      payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
      scopePermissionToRoute: false,
    });
    for (const operation of this.operations) {
      this.routes.push(
        new apigwv2.HttpRoute(this, routeId(operation), {
          httpApi: props.api.api,
          routeKey: apigwv2.HttpRouteKey.with(operation.path, operation.method as apigwv2.HttpMethod),
          integration,
          authorizer: operation.secured ? props.authorizer : undefined,
        }),
      );
    }

    for (const [name, threshold] of Object.entries(props.routeLatencyAlarms ?? {})) {
      const operation = this.operations.find((candidate) => candidate.operationId === name || candidate.routeKey === name);
      if (operation === undefined) throw new Error(`${this.node.path}: "${name}" no es una operación del servicio.`);
      const metricId = `${routeId(operation)}Latency`;
      const metric = props.api.routeLatencyMetric(this, `${metricId}Metric`, operation.routeKey);
      this.routeAlarms.push(
        thresholdAlarm(this, `${metricId}Alarm`, metric, `Latencia p95 de ${operation.routeKey} por encima de ${threshold.toMilliseconds()} ms`, {
          threshold: threshold.toMilliseconds(),
          evaluationPeriods: 2,
        }),
      );
    }
  }

  get alarms(): readonly cloudwatch.Alarm[] {
    return [...this.handler.alarms, ...this.routeAlarms];
  }

  addEnvironment(key: string, value: string): this {
    this.handler.addEnvironment(key, value);
    return this;
  }
}

/** Identificador estable de la ruta en el árbol de CDK: el `operationId` o, si falta, método y ruta. */
function routeId(operation: ContractOperation): string {
  const base = operation.operationId ?? `${operation.method}${operation.path}`;
  return `Route${base.replace(/[^A-Za-z0-9]/g, '')}`;
}

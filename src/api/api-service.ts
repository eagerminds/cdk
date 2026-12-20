import { Duration } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { NodeFunction, type NodeFunctionOptions } from '../lambda/node-function.js';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';
import type { HttpApi } from './http-api.js';
import { contractOperations, operationsWithTags, readContract, type ContractOperation, type OpenApiDocument } from './openapi.js';

const messages = catalog({
  en: {
    noTags: (path: string) => `${path}: give at least one tag.`,
    noOperations: (path: string, tags: readonly string[]) => `${path}: the contract has no operations with the tags ${tags.join(', ')}.`,
    unknownOperation: (path: string, name: string) => `${path}: "${name}" is not an operation of the service.`,
    latencyAlarm: (routeKey: string, milliseconds: number) => `p95 latency of ${routeKey} above ${milliseconds} ms`,
  },
  es: {
    noTags: (path: string) => `${path}: indica al menos un tag.`,
    noOperations: (path: string, tags: readonly string[]) => `${path}: el contrato no tiene operaciones con los tags ${tags.join(', ')}.`,
    unknownOperation: (path: string, name: string) => `${path}: "${name}" no es una operación del servicio.`,
    latencyAlarm: (routeKey: string, milliseconds: number) => `Latencia p95 de ${routeKey} por encima de ${milliseconds} ms`,
  },
});

export interface ApiServiceProps extends NodeFunctionOptions {
  /** The shared API the routes are added to. */
  readonly api: HttpApi;
  /**
   * The OpenAPI 3 contract, in JSON or YAML, or already read. For example, the `openapi.json` of the
   * library that apifirst generates.
   */
  readonly contract: string | OpenApiDocument;
  /** Tags of the operations the service handles: one route for every operation with any of them. */
  readonly tags: readonly string[];
  /** Prefix added before the contract paths. Default: none. */
  readonly pathPrefix?: string;
  /**
   * API Gateway authorizer for the operations that require authentication in the contract. Default:
   * none, the service checks the tokens.
   */
  readonly authorizer?: apigwv2.IHttpRouteAuthorizer;
  /**
   * p95 latency alarms per route, by operation (`operationId`) or route key (`GET /entitlements`),
   * with their threshold.
   */
  readonly routeLatencyAlarms?: Readonly<Record<string, Duration>>;
}

/**
 * A service: a Lambda function that handles a group of operations of the OpenAPI contract (those with
 * its tags). The routes come from the contract, without writing them by hand, and the API fails if
 * another service already handles one of them. The function gets no permissions beyond those granted.
 *
 * ```ts
 * const service = new ApiService(this, 'Entitlements', {
 *   api,
 *   contract: require.resolve('@acme/api-hono-server/openapi.json'),
 *   tags: ['Entitlements'],
 *   entry: 'services/entitlements/src/entry/lambda.ts',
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
    const text = messages(this);
    if (props.tags.length === 0) throw new Error(text.noTags(this.node.path));
    const contract = readContract(props.contract, this);
    this.operations = operationsWithTags(contractOperations(contract, props.pathPrefix, this), props.tags);
    if (this.operations.length === 0) throw new Error(text.noOperations(this.node.path, props.tags));
    for (const operation of this.operations) props.api.claimRoute(operation.routeKey, this.node.path);

    this.handler = new NodeFunction(this, 'Handler', props);
    this.grantPrincipal = this.handler.grantPrincipal;

    // A single integration and a single permission for the whole API: one permission per route would
    // fill the function's policy (20 KB) in a service with many operations.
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
      if (operation === undefined) throw new Error(text.unknownOperation(this.node.path, name));
      const metricId = `${routeId(operation)}Latency`;
      const metric = props.api.routeLatencyMetric(this, `${metricId}Metric`, operation.routeKey);
      this.routeAlarms.push(
        thresholdAlarm(this, `${metricId}Alarm`, metric, text.latencyAlarm(operation.routeKey, threshold.toMilliseconds()), {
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

/** A stable id for the route in the CDK tree: its `operationId` or, without one, method and path. */
function routeId(operation: ContractOperation): string {
  const base = operation.operationId ?? `${operation.method}${operation.path}`;
  return `Route${base.replace(/[^A-Za-z0-9]/g, '')}`;
}

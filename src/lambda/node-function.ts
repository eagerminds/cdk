import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';

const messages = catalog({
  en: {
    entryOrCode: (path: string) => `${path}: give \`entry\` (esbuild) or \`code\` (already built), one of the two.`,
    provisionedAboveReserved: (path: string) => `${path}: the provisioned concurrency cannot exceed the reserved one.`,
    noParameters: (path: string) => `${path}: give at least one parameter.`,
    parameterName: (path: string, parameter: string) => `${path}: give the parameter's name, such as "/service/key": "${parameter}".`,
    errorsAlarm: (path: string) => `Errors in ${path}`,
    throttlesAlarm: (path: string) => `Throttled requests in ${path}`,
    durationAlarm: (path: string) => `High p95 duration in ${path}`,
  },
  es: {
    entryOrCode: (path: string) => `${path}: indica \`entry\` (esbuild) o \`code\` (ya construido), uno de los dos.`,
    provisionedAboveReserved: (path: string) => `${path}: la concurrencia aprovisionada no puede pasar de la reservada.`,
    noParameters: (path: string) => `${path}: indica al menos un parámetro.`,
    parameterName: (path: string, parameter: string) => `${path}: indica el nombre del parámetro, como "/servicio/clave": "${parameter}".`,
    errorsAlarm: (path: string) => `Errores en ${path}`,
    throttlesAlarm: (path: string) => `Peticiones limitadas en ${path}`,
    durationAlarm: (path: string) => `Duración p95 alta en ${path}`,
  },
});

/** The AppConfig extension as a layer of the function. */
export interface AppConfigExtensionOptions {
  /**
   * ARN of the extension layer for arm64 in the region, for example
   * `arn:aws:lambda:eu-west-1:434848589818:layer:AWS-AppConfig-Extension-Arm64:<version>`. AWS
   * publishes the current version in the AppConfig documentation.
   */
  readonly layerArn: string;
  /** How often the extension checks for a new version. Default: AWS's (45 s). */
  readonly pollInterval?: Duration;
  /**
   * Configurations the extension reads on start, such as
   * `/applications/<app>/environments/<environment>/configurations/<profile>`.
   */
  readonly prefetch?: readonly string[];
}

/** The OpenTelemetry collector (ADOT or Application Signals) as a layer of the function. */
export interface OpenTelemetryOptions {
  /**
   * ARN of the layer for Node.js on arm64, for example the Application Signals one
   * (`arn:aws:lambda:eu-west-1:615299751070:layer:AWSOpenTelemetryDistroJs:<version>`).
   */
  readonly layerArn: string;
  /** Adds the Application Signals policy to the role. Default: yes. */
  readonly applicationSignals?: boolean;
  /** OpenTelemetry environment variables (`OTEL_*`). */
  readonly environment?: Readonly<Record<string, string>>;
}

/** Thresholds of a function's recommended alarms. */
export interface FunctionAlarmOptions {
  /** Errors in 5 minutes that trigger it. Default: 1. */
  readonly errors?: number;
  /** Throttled requests in 5 minutes. Default: 1. */
  readonly throttles?: number;
  /** p95 duration that triggers it. Default: 80 % of the timeout. */
  readonly durationP95?: Duration;
}

export type LogLevel = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';

/** A Parameter Store SecureString parameter the function reads (for example, an external API's key). */
export interface SecureParameter {
  /** Its name (`/orders/payments/api-key`) or the parameter. */
  readonly parameter: string | ssm.IParameter;
  /**
   * The KMS key it is encrypted with. Default: AWS's (`aws/ssm`), whose policy already lets whoever
   * can read the parameter decrypt through Parameter Store.
   */
  readonly key?: kms.IKey;
}

/** How a Node.js function is built: code, memory, logs, layers and alarms. */
export interface NodeFunctionOptions {
  /** Entry file (TypeScript or JavaScript), bundled with esbuild. */
  readonly entry?: string;
  /** Exported function that handles the invocations. Default: `handler`. */
  readonly handler?: string;
  /** Already-built code, instead of `entry`. With it, `handler` is `file.function` (default: `index.handler`). */
  readonly code?: lambda.Code;
  /** esbuild options, added to the default ones (ESM, minified, source maps). */
  readonly bundling?: nodejs.BundlingOptions;
  readonly description?: string;
  /** Function name. Default: a generated one, so the stack can be recreated. */
  readonly functionName?: string;
  /** Default: 512 MB. */
  readonly memorySize?: number;
  /** Default: 10 seconds. */
  readonly timeout?: Duration;
  readonly environment?: Readonly<Record<string, string>>;
  /** Default: one month. */
  readonly logRetention?: logs.RetentionDays;
  /** Level of the application logs (`AWS_LAMBDA_LOG_LEVEL`). Default: `INFO`. */
  readonly logLevel?: LogLevel;
  /** What happens to the log group when the function is deleted. Default: it is kept. */
  readonly logRemovalPolicy?: RemovalPolicy;
  /** X-Ray traces. Default: on. */
  readonly tracing?: boolean;
  /** Reserved concurrency. */
  readonly reservedConcurrency?: number;
  /** Provisioned concurrency: creates the `live` alias, which is what gets invoked. */
  readonly provisionedConcurrency?: number;
  readonly appConfig?: AppConfigExtensionOptions;
  readonly openTelemetry?: OpenTelemetryOptions;
  /** SecureString parameters it can read, with their KMS key ({@link NodeFunction.grantReadSecureParameters}). */
  readonly secureParameters?: readonly SecureParameter[];
  /** Recommended alarms: errors, throttled requests and duration. Default: created. */
  readonly alarms?: boolean | FunctionAlarmOptions;
}

export interface NodeFunctionProps extends NodeFunctionOptions {}

const ESM_REQUIRE_SHIM = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";

/**
 * A Node.js 26 function on arm64, bundled with esbuild, with its own role (with no permissions beyond
 * writing to its log group), JSON logs, X-Ray traces, optional AppConfig and OpenTelemetry layers, and
 * its recommended alarms.
 *
 * ```ts
 * const fn = new NodeFunction(this, 'Api', { entry: 'src/entry/lambda.ts', environment: { TABLE_NAME } });
 * table.grantReadWrite(fn);
 * ```
 */
export class NodeFunction extends Construct implements iam.IGrantable, IHasAlarms {
  readonly function: lambda.Function;
  readonly role: iam.Role;
  readonly logGroup: logs.LogGroup;
  /** The `live` alias, if there is provisioned concurrency. */
  readonly alias?: lambda.Alias;
  readonly alarms: cloudwatch.Alarm[] = [];
  readonly grantPrincipal: iam.IPrincipal;

  constructor(scope: Construct, id: string, props: NodeFunctionProps) {
    super(scope, id);
    const text = messages(this);
    if ((props.entry === undefined) === (props.code === undefined)) throw new Error(text.entryOrCode(this.node.path));
    if (props.reservedConcurrency !== undefined && props.provisionedConcurrency !== undefined && props.provisionedConcurrency > props.reservedConcurrency) {
      throw new Error(text.provisionedAboveReserved(this.node.path));
    }
    const timeout = props.timeout ?? Duration.seconds(10);

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      retention: props.logRetention ?? logs.RetentionDays.ONE_MONTH,
      removalPolicy: props.logRemovalPolicy ?? RemovalPolicy.RETAIN,
    });
    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `Role of ${this.node.path}`,
    });
    this.logGroup.grantWrite(this.role);
    this.grantPrincipal = this.role;

    const environment: Record<string, string> = { NODE_OPTIONS: '--enable-source-maps', ...props.environment };
    const layers: lambda.ILayerVersion[] = [];
    if (props.appConfig !== undefined) {
      layers.push(lambda.LayerVersion.fromLayerVersionArn(this, 'AppConfigLayer', props.appConfig.layerArn));
      if (props.appConfig.pollInterval !== undefined) {
        environment.AWS_APPCONFIG_EXTENSION_POLL_INTERVAL_SECONDS = String(props.appConfig.pollInterval.toSeconds());
      }
      if (props.appConfig.prefetch !== undefined && props.appConfig.prefetch.length > 0) {
        environment.AWS_APPCONFIG_EXTENSION_PREFETCH_LIST = props.appConfig.prefetch.join(',');
      }
    }
    if (props.openTelemetry !== undefined) {
      layers.push(lambda.LayerVersion.fromLayerVersionArn(this, 'OpenTelemetryLayer', props.openTelemetry.layerArn));
      Object.assign(environment, { AWS_LAMBDA_EXEC_WRAPPER: '/opt/otel-instrument' }, props.openTelemetry.environment);
      if (props.openTelemetry.applicationSignals ?? true) {
        this.role.addManagedPolicy(iam.ManagedPolicy.fromAwsManagedPolicyName('CloudWatchLambdaApplicationSignalsExecutionRolePolicy'));
      }
    }

    const common = {
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      role: this.role,
      description: props.description,
      functionName: props.functionName,
      memorySize: props.memorySize ?? 512,
      timeout,
      environment,
      layers,
      logGroup: this.logGroup,
      loggingFormat: lambda.LoggingFormat.JSON,
      applicationLogLevelV2: lambda.ApplicationLogLevel[props.logLevel ?? 'INFO'],
      systemLogLevelV2: lambda.SystemLogLevel.WARN,
      tracing: props.tracing === false ? lambda.Tracing.DISABLED : lambda.Tracing.ACTIVE,
      reservedConcurrentExecutions: props.reservedConcurrency,
    } satisfies Partial<lambda.FunctionProps>;

    if (props.entry !== undefined) {
      this.function = new nodejs.NodejsFunction(this, 'Function', {
        ...common,
        entry: props.entry,
        handler: props.handler ?? 'handler',
        bundling: {
          format: nodejs.OutputFormat.ESM,
          target: 'node26',
          minify: true,
          sourceMap: true,
          sourcesContent: false,
          mainFields: ['module', 'main'],
          banner: ESM_REQUIRE_SHIM,
          ...props.bundling,
        },
      });
    } else {
      this.function = new lambda.Function(this, 'Function', {
        ...common,
        code: props.code as lambda.Code,
        handler: props.handler ?? 'index.handler',
      });
    }

    if (props.provisionedConcurrency !== undefined) {
      this.alias = new lambda.Alias(this, 'Live', {
        aliasName: 'live',
        version: this.function.currentVersion,
        provisionedConcurrentExecutions: props.provisionedConcurrency,
      });
    }

    if (props.secureParameters !== undefined && props.secureParameters.length > 0) this.grantReadSecureParameters(...props.secureParameters);

    if (props.alarms !== false) {
      const options = typeof props.alarms === 'object' ? props.alarms : {};
      const period = Duration.minutes(5);
      this.alarms.push(
        thresholdAlarm(this, 'ErrorsAlarm', this.function.metricErrors({ period }), text.errorsAlarm(this.node.path), {
          threshold: options.errors ?? 1,
        }),
        thresholdAlarm(this, 'ThrottlesAlarm', this.function.metricThrottles({ period }), text.throttlesAlarm(this.node.path), {
          threshold: options.throttles ?? 1,
        }),
        thresholdAlarm(this, 'DurationAlarm', this.function.metricDuration({ period, statistic: 'p95' }), text.durationAlarm(this.node.path), {
          threshold: (options.durationP95 ?? Duration.millis(Math.floor(timeout.toMilliseconds() * 0.8))).toMilliseconds(),
          evaluationPeriods: 2,
        }),
      );
    }
  }

  /** What gets invoked: the `live` alias if there is provisioned concurrency; otherwise, the function. */
  get invocable(): lambda.IFunction {
    return this.alias ?? this.function;
  }

  get functionName(): string {
    return this.function.functionName;
  }

  get functionArn(): string {
    return this.function.functionArn;
  }

  addEnvironment(key: string, value: string): this {
    this.function.addEnvironment(key, value);
    return this;
  }

  /**
   * Permission to read SecureString parameters (`ssm:GetParameter` and `ssm:GetParameters`, with
   * decryption) and, if they are encrypted with a customer key, to decrypt with it only through
   * Parameter Store (`kms:Decrypt` with `kms:ViaService`).
   */
  grantReadSecureParameters(...parameters: SecureParameter[]): void {
    const text = messages(this);
    if (parameters.length === 0) throw new Error(text.noParameters(this.node.path));
    const stack = Stack.of(this);
    const arns = parameters.map(({ parameter }) => {
      if (typeof parameter !== 'string') return parameter.parameterArn;
      if (parameter.length === 0 || parameter.startsWith('arn:')) throw new Error(text.parameterName(this.node.path, parameter));
      return stack.formatArn({ service: 'ssm', resource: 'parameter', resourceName: parameter.replace(/^\//, '') });
    });
    this.role.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter', 'ssm:GetParameters'], resources: arns }));
    const keys = [...new Set(parameters.flatMap(({ key }) => (key === undefined ? [] : [key.keyArn])))];
    if (keys.length > 0) {
      this.role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['kms:Decrypt'],
          resources: keys,
          conditions: { StringEquals: { 'kms:ViaService': `ssm.${stack.region}.amazonaws.com` } },
        }),
      );
    }
  }
}

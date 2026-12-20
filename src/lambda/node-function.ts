import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { thresholdAlarm, type IHasAlarms } from '../monitoring/alarms.js';

/** La extensión de AppConfig como capa de la Lambda. */
export interface AppConfigExtensionOptions {
  /**
   * ARN de la capa de la extensión para arm64 en la región, por ejemplo
   * `arn:aws:lambda:eu-west-1:434848589818:layer:AWS-AppConfig-Extension-Arm64:<versión>`. AWS publica
   * la versión vigente en la documentación de AppConfig.
   */
  readonly layerArn: string;
  /** Cada cuánto consulta la extensión si hay una versión nueva. Por defecto, la de AWS (45 s). */
  readonly pollInterval?: Duration;
  /**
   * Configuraciones que la extensión lee al arrancar, como
   * `/applications/<app>/environments/<entorno>/configurations/<perfil>`.
   */
  readonly prefetch?: readonly string[];
}

/** El recolector de OpenTelemetry (ADOT o Application Signals) como capa de la Lambda. */
export interface OpenTelemetryOptions {
  /**
   * ARN de la capa para Node.js en arm64, por ejemplo la de Application Signals
   * (`arn:aws:lambda:eu-west-1:615299751070:layer:AWSOpenTelemetryDistroJs:<versión>`).
   */
  readonly layerArn: string;
  /** Añade la política de Application Signals al rol. Por defecto, sí. */
  readonly applicationSignals?: boolean;
  /** Variables de entorno de OpenTelemetry (`OTEL_*`). */
  readonly environment?: Readonly<Record<string, string>>;
}

/** Umbrales de las alarmas recomendadas de una Lambda. */
export interface FunctionAlarmOptions {
  /** Errores en 5 minutos para que salte. Por defecto, 1. */
  readonly errors?: number;
  /** Peticiones limitadas (throttles) en 5 minutos. Por defecto, 1. */
  readonly throttles?: number;
  /** Duración p95 a partir de la que salta. Por defecto, el 80 % del tiempo máximo. */
  readonly durationP95?: Duration;
}

export type LogLevel = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';

/** Un parámetro SecureString de Parameter Store que la Lambda lee (por ejemplo, la clave de un API externo). */
export interface SecureParameter {
  /** Su nombre (`/orders/payments/api-key`) o el parámetro. */
  readonly parameter: string | ssm.IParameter;
  /**
   * La clave KMS con la que está cifrado. Por defecto, la de AWS (`aws/ssm`), cuya política ya deja
   * descifrar a través de Parameter Store a quien puede leer el parámetro.
   */
  readonly key?: kms.IKey;
}

/** Cómo se construye una Lambda de Node.js: código, memoria, registros, capas y alarmas. */
export interface NodeFunctionOptions {
  /** Fichero de entrada (TypeScript o JavaScript), que empaqueta esbuild. */
  readonly entry?: string;
  /** Función exportada que atiende las invocaciones. Por defecto, `handler`. */
  readonly handler?: string;
  /** Código ya construido, en lugar de `entry`. Con él, `handler` es `fichero.función` (por defecto, `index.handler`). */
  readonly code?: lambda.Code;
  /** Opciones de esbuild, que se suman a las de por defecto (ESM, minificado, mapas de código). */
  readonly bundling?: nodejs.BundlingOptions;
  readonly description?: string;
  /** Nombre de la función. Por defecto, uno generado: así se puede recrear el stack. */
  readonly functionName?: string;
  /** Por defecto, 512 MB. */
  readonly memorySize?: number;
  /** Por defecto, 10 segundos. */
  readonly timeout?: Duration;
  readonly environment?: Readonly<Record<string, string>>;
  /** Por defecto, un mes. */
  readonly logRetention?: logs.RetentionDays;
  /** Nivel de los registros de la aplicación (`AWS_LAMBDA_LOG_LEVEL`). Por defecto, `INFO`. */
  readonly logLevel?: LogLevel;
  /** Qué pasa con el grupo de registros al borrar la función. Por defecto, se conserva. */
  readonly logRemovalPolicy?: RemovalPolicy;
  /** Trazas de X-Ray. Por defecto, activas. */
  readonly tracing?: boolean;
  /** Concurrencia reservada. */
  readonly reservedConcurrency?: number;
  /** Concurrencia aprovisionada: crea el alias `live`, que es lo que se invoca. */
  readonly provisionedConcurrency?: number;
  readonly appConfig?: AppConfigExtensionOptions;
  readonly openTelemetry?: OpenTelemetryOptions;
  /** Parámetros SecureString que puede leer, con su clave KMS ({@link NodeFunction.grantReadSecureParameters}). */
  readonly secureParameters?: readonly SecureParameter[];
  /** Alarmas recomendadas: errores, peticiones limitadas y duración. Por defecto, se crean. */
  readonly alarms?: boolean | FunctionAlarmOptions;
}

export interface NodeFunctionProps extends NodeFunctionOptions {}

const ESM_REQUIRE_SHIM = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";

/**
 * Lambda de Node.js 26 en arm64, empaquetada con esbuild, con su propio rol (sin más permisos que
 * escribir en su grupo de registros), registros en JSON, trazas de X-Ray, capas opcionales de
 * AppConfig y OpenTelemetry, y sus alarmas recomendadas.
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
  /** El alias `live`, si hay concurrencia aprovisionada. */
  readonly alias?: lambda.Alias;
  readonly alarms: cloudwatch.Alarm[] = [];
  readonly grantPrincipal: iam.IPrincipal;

  constructor(scope: Construct, id: string, props: NodeFunctionProps) {
    super(scope, id);
    if ((props.entry === undefined) === (props.code === undefined)) {
      throw new Error(`${this.node.path}: indica \`entry\` (esbuild) o \`code\` (ya construido), uno de los dos.`);
    }
    if (props.reservedConcurrency !== undefined && props.provisionedConcurrency !== undefined && props.provisionedConcurrency > props.reservedConcurrency) {
      throw new Error(`${this.node.path}: la concurrencia aprovisionada no puede pasar de la reservada.`);
    }
    const timeout = props.timeout ?? Duration.seconds(10);

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      retention: props.logRetention ?? logs.RetentionDays.ONE_MONTH,
      removalPolicy: props.logRemovalPolicy ?? RemovalPolicy.RETAIN,
    });
    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `Rol de ${this.node.path}`,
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
        thresholdAlarm(this, 'ErrorsAlarm', this.function.metricErrors({ period }), `Errores en ${this.node.path}`, {
          threshold: options.errors ?? 1,
        }),
        thresholdAlarm(this, 'ThrottlesAlarm', this.function.metricThrottles({ period }), `Peticiones limitadas en ${this.node.path}`, {
          threshold: options.throttles ?? 1,
        }),
        thresholdAlarm(
          this,
          'DurationAlarm',
          this.function.metricDuration({ period, statistic: 'p95' }),
          `Duración p95 alta en ${this.node.path}`,
          { threshold: (options.durationP95 ?? Duration.millis(Math.floor(timeout.toMilliseconds() * 0.8))).toMilliseconds(), evaluationPeriods: 2 },
        ),
      );
    }
  }

  /** Lo que se invoca: el alias `live` si hay concurrencia aprovisionada; si no, la función. */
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
   * Permiso para leer parámetros SecureString (`ssm:GetParameter` y `ssm:GetParameters`, con
   * descifrado) y, si están cifrados con una clave propia, para descifrar con ella solo a través de
   * Parameter Store (`kms:Decrypt` con `kms:ViaService`).
   */
  grantReadSecureParameters(...parameters: SecureParameter[]): void {
    if (parameters.length === 0) throw new Error(`${this.node.path}: indica al menos un parámetro.`);
    const stack = Stack.of(this);
    const arns = parameters.map(({ parameter }) => {
      if (typeof parameter !== 'string') return parameter.parameterArn;
      if (parameter.length === 0 || parameter.startsWith('arn:')) throw new Error(`${this.node.path}: indica el nombre del parámetro, como "/servicio/clave": "${parameter}".`);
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

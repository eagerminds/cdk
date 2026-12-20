import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { ArnFormat, Duration, Lazy, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { pascal } from '../internal/names.js';

/** Despliegue gradual: crece por pasos y hornea al final, con marcha atrás si salta una alarma. */
export interface GradualDeploymentOptions {
  /** Porcentaje de destinos que se añaden en cada paso. Por defecto, 20. */
  readonly growthFactor?: number;
  /** Duración del despliegue. Por defecto, 10 minutos. */
  readonly duration?: Duration;
  /** Cuánto se vigilan las alarmas después de llegar al 100 %. Por defecto, 10 minutos. */
  readonly bakeTime?: Duration;
  /** Por defecto, lineal. */
  readonly growthType?: 'LINEAR' | 'EXPONENTIAL';
}

export interface AppConfigEnvironmentOptions {
  readonly description?: string;
  /**
   * Alarmas que revierten un despliegue si saltan, por ejemplo las de errores de las Lambdas que leen
   * la configuración. Pueden ser el ARN de una alarma de otro stack.
   */
  readonly monitors?: readonly (cloudwatch.IAlarm | string)[];
}

export type DeploymentStrategyKind = 'gradual' | 'immediate';

export interface ConfigurationProfileOptions {
  readonly description?: string;
  /** Tipo de perfil. Por defecto, configuración libre (`AWS.Freeform`). */
  readonly type?: 'freeform' | 'featureFlags';
  /** Esquema JSON que valida cada versión: la ruta de un fichero o el esquema ya leído. */
  readonly schema?: string | Readonly<Record<string, unknown>>;
  /**
   * Primera versión: la ruta de un fichero o el contenido (que se guarda como JSON). Se despliega al
   * crear el perfil, para que la extensión de AppConfig tenga algo que leer desde el principio.
   *
   * Si el perfil lo escribe una aplicación (ver {@link ConfigurationProfile.grantWrite}), no cambies
   * el fichero después: una versión nueva desplegada por CDK pisaría lo que haya guardado.
   */
  readonly initialContent?: string | Readonly<Record<string, unknown>> | readonly unknown[];
  /** Tipo MIME del contenido. Por defecto, por la extensión del fichero (JSON, YAML o texto). */
  readonly contentType?: string;
  /** Estrategia con la que se despliegan sus versiones. Por defecto, `gradual`. */
  readonly strategy?: DeploymentStrategyKind;
  /** Entornos en los que se despliega la primera versión. Por defecto, en todos. */
  readonly deployTo?: readonly string[];
}

export interface AppConfigurationProps {
  readonly applicationName: string;
  readonly description?: string;
  /** Entornos por nombre, con sus alarmas de marcha atrás. */
  readonly environments: readonly string[] | Readonly<Record<string, AppConfigEnvironmentOptions>>;
  /** Estrategia gradual. */
  readonly gradual?: GradualDeploymentOptions;
  /** Perfiles por nombre. También se pueden añadir con {@link AppConfiguration.addProfile}. */
  readonly profiles?: Readonly<Record<string, ConfigurationProfileOptions>>;
}

interface EnvironmentEntry {
  readonly resource: appconfig.CfnEnvironment;
  readonly monitors: (cloudwatch.IAlarm | string)[];
  /** Último despliegue de este constructo en el entorno: AppConfig admite uno a la vez por entorno. */
  lastDeployment?: appconfig.CfnDeployment;
}

/**
 * Aplicación de AppConfig con sus entornos y perfiles alojados, cada uno con su validador JSON Schema.
 * Tiene dos estrategias: gradual (con marcha atrás automática si salta una alarma del entorno) e
 * inmediata (sin esperar ni hornear, para que un cambio llegue en segundos: las predefinidas de AWS
 * hornean al menos 10 minutos).
 *
 * ```ts
 * const config = new AppConfiguration(this, 'Config', {
 *   applicationName: 'tienda',
 *   environments: ['production'],
 *   profiles: {
 *     catalog: { schema: 'config/catalog.schema.json', initialContent: 'config/catalog.json' },
 *     campaigns: { schema: 'config/campaigns.schema.json', initialContent: [], strategy: 'immediate' },
 *   },
 * });
 * config.profile('catalog').grantRead(service);
 * ```
 */
export class AppConfiguration extends Construct {
  readonly application: appconfig.CfnApplication;
  readonly gradualStrategy: appconfig.CfnDeploymentStrategy;
  readonly immediateStrategy: appconfig.CfnDeploymentStrategy;
  readonly applicationName: string;
  private readonly environmentEntries = new Map<string, EnvironmentEntry>();
  private readonly profiles = new Map<string, ConfigurationProfile>();
  private monitorRole?: iam.Role;

  constructor(scope: Construct, id: string, props: AppConfigurationProps) {
    super(scope, id);
    this.applicationName = props.applicationName;
    this.application = new appconfig.CfnApplication(this, 'Application', {
      name: props.applicationName,
      description: props.description,
    });

    const gradual = props.gradual ?? {};
    const growthFactor = gradual.growthFactor ?? 20;
    if (growthFactor <= 0 || growthFactor > 100) throw new Error(`${this.node.path}: \`gradual.growthFactor\` va de 1 a 100.`);
    this.gradualStrategy = new appconfig.CfnDeploymentStrategy(this, 'GradualStrategy', {
      name: `${props.applicationName}-gradual`,
      description: 'Despliegue gradual con marcha atrás automática',
      growthFactor,
      growthType: gradual.growthType ?? 'LINEAR',
      deploymentDurationInMinutes: (gradual.duration ?? Duration.minutes(10)).toMinutes(),
      finalBakeTimeInMinutes: (gradual.bakeTime ?? Duration.minutes(10)).toMinutes(),
      replicateTo: 'NONE',
    });
    this.immediateStrategy = new appconfig.CfnDeploymentStrategy(this, 'ImmediateStrategy', {
      name: `${props.applicationName}-immediate`,
      description: 'Despliegue inmediato: sin esperar ni hornear',
      growthFactor: 100,
      growthType: 'LINEAR',
      deploymentDurationInMinutes: 0,
      finalBakeTimeInMinutes: 0,
      replicateTo: 'NONE',
    });

    const environments: [string, AppConfigEnvironmentOptions][] = Array.isArray(props.environments)
      ? (props.environments as readonly string[]).map((name) => [name, {}])
      : Object.entries(props.environments as Readonly<Record<string, AppConfigEnvironmentOptions>>);
    if (environments.length === 0) throw new Error(`${this.node.path}: indica al menos un entorno.`);
    for (const [name, options] of environments) this.addEnvironment(name, options);
    for (const [name, options] of Object.entries(props.profiles ?? {})) this.addProfile(name, options);
  }

  get applicationId(): string {
    return this.application.ref;
  }

  get environmentNames(): string[] {
    return [...this.environmentEntries.keys()];
  }

  addEnvironment(name: string, options: AppConfigEnvironmentOptions = {}): appconfig.CfnEnvironment {
    if (this.environmentEntries.has(name)) throw new Error(`${this.node.path}: el entorno "${name}" ya existe.`);
    const monitors = [...(options.monitors ?? [])];
    const resource = new appconfig.CfnEnvironment(this, `Environment${pascal(name)}`, {
      applicationId: this.applicationId,
      name,
      description: options.description,
      monitors: Lazy.any({
        produce: () =>
          monitors.length === 0
            ? undefined
            : monitors.map((alarm) => ({
                alarmArn: typeof alarm === 'string' ? alarm : alarm.alarmArn,
                alarmRoleArn: this.roleForMonitors().roleArn,
              })),
      }),
    });
    this.environmentEntries.set(name, { resource, monitors });
    return resource;
  }

  /** Añade una alarma que revierte los despliegues graduales del entorno. */
  addMonitor(environment: string, alarm: cloudwatch.IAlarm | string): void {
    this.entry(environment).monitors.push(alarm);
  }

  environment(name: string): appconfig.CfnEnvironment {
    return this.entry(name).resource;
  }

  environmentId(name: string): string {
    return this.entry(name).resource.ref;
  }

  addProfile(name: string, options: ConfigurationProfileOptions = {}): ConfigurationProfile {
    if (this.profiles.has(name)) throw new Error(`${this.node.path}: el perfil "${name}" ya existe.`);
    const profile = new ConfigurationProfile(this, `Profile${pascal(name)}`, { configuration: this, name, ...options });
    this.profiles.set(name, profile);
    return profile;
  }

  profile(name: string): ConfigurationProfile {
    const profile = this.profiles.get(name);
    if (profile === undefined) throw new Error(`${this.node.path}: el perfil "${name}" no existe.`);
    return profile;
  }

  strategy(kind: DeploymentStrategyKind): appconfig.CfnDeploymentStrategy {
    return kind === 'immediate' ? this.immediateStrategy : this.gradualStrategy;
  }

  /** @internal Encadena los despliegues de un entorno para que no coincidan. */
  _chainDeployment(environment: string, deployment: appconfig.CfnDeployment): void {
    const entry = this.entry(environment);
    if (entry.lastDeployment !== undefined) deployment.addResourceDependency(entry.lastDeployment);
    entry.lastDeployment = deployment;
  }

  private entry(name: string): EnvironmentEntry {
    const entry = this.environmentEntries.get(name);
    if (entry === undefined) throw new Error(`${this.node.path}: el entorno "${name}" no existe.`);
    return entry;
  }

  private roleForMonitors(): iam.Role {
    this.monitorRole ??= new iam.Role(this, 'MonitorRole', {
      assumedBy: new iam.ServicePrincipal('appconfig.amazonaws.com'),
      description: `AppConfig lee las alarmas de ${this.applicationName} para revertir despliegues`,
      inlinePolicies: {
        alarms: new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({ actions: ['cloudwatch:DescribeAlarms'], resources: ['*'] })],
        }),
      },
    });
    return this.monitorRole;
  }
}

export interface ConfigurationProfileProps extends ConfigurationProfileOptions {
  readonly configuration: AppConfiguration;
  readonly name: string;
}

export interface GrantWriteProfileOptions {
  /** Entornos en los que puede desplegar. Por defecto, en todos. */
  readonly environments?: readonly string[];
  /** Estrategia con la que puede desplegar. Por defecto, la del perfil. */
  readonly strategy?: DeploymentStrategyKind;
}

/** Un perfil alojado de AppConfig. Lo crea {@link AppConfiguration.addProfile}. */
export class ConfigurationProfile extends Construct {
  readonly resource: appconfig.CfnConfigurationProfile;
  readonly name: string;
  readonly strategy: DeploymentStrategyKind;
  readonly initialVersion?: appconfig.CfnHostedConfigurationVersion;
  private readonly configuration: AppConfiguration;

  constructor(scope: Construct, id: string, props: ConfigurationProfileProps) {
    super(scope, id);
    this.configuration = props.configuration;
    this.name = props.name;
    this.strategy = props.strategy ?? 'gradual';

    this.resource = new appconfig.CfnConfigurationProfile(this, 'Resource', {
      applicationId: props.configuration.applicationId,
      name: props.name,
      description: props.description,
      locationUri: 'hosted',
      type: props.type === 'featureFlags' ? 'AWS.AppConfig.FeatureFlags' : 'AWS.Freeform',
      validators: props.schema === undefined ? undefined : [{ type: 'JSON_SCHEMA', content: schemaText(props.schema) }],
    });

    if (props.initialContent !== undefined) {
      const { content, contentType } = initialContent(props.initialContent, props.contentType);
      this.initialVersion = new appconfig.CfnHostedConfigurationVersion(this, 'InitialVersion', {
        applicationId: props.configuration.applicationId,
        configurationProfileId: this.profileId,
        content,
        contentType,
        description: 'Primera versión, creada al desplegar la infraestructura',
      });
      // La aplicación puede borrar versiones antiguas: CloudFormation no debe intentarlo también.
      this.initialVersion.applyRemovalPolicy(RemovalPolicy.RETAIN);
      for (const environment of props.deployTo ?? props.configuration.environmentNames) {
        const deployment = new appconfig.CfnDeployment(this, `Deployment${pascal(environment)}`, {
          applicationId: props.configuration.applicationId,
          environmentId: props.configuration.environmentId(environment),
          configurationProfileId: this.profileId,
          configurationVersion: this.initialVersion.ref,
          // La primera versión no tiene nada a lo que volver: se despliega sin esperar.
          deploymentStrategyId: props.configuration.immediateStrategy.ref,
          description: 'Despliegue de la primera versión',
        });
        props.configuration._chainDeployment(environment, deployment);
      }
    }
  }

  get profileId(): string {
    return this.resource.ref;
  }

  /** Ruta con la que la extensión de AppConfig lee el perfil en un entorno (`AWS_APPCONFIG_EXTENSION_PREFETCH_LIST`). */
  extensionPath(environment: string): string {
    this.configuration.environment(environment);
    return `/applications/${this.configuration.applicationName}/environments/${environment}/configurations/${this.name}`;
  }

  /** Permiso para leer el perfil (con la extensión o la API de datos) en los entornos indicados o en todos. */
  grantRead(grantee: iam.IGrantable, environments?: readonly string[]): iam.Grant {
    return iam.Grant.addToPrincipal({
      grantee,
      actions: ['appconfig:StartConfigurationSession', 'appconfig:GetLatestConfiguration'],
      resourceArns: (environments ?? this.configuration.environmentNames).map((environment) =>
        this.arn(`environment/${this.configuration.environmentId(environment)}/configuration/${this.profileId}`),
      ),
    });
  }

  /**
   * Permiso para escribir el perfil: crear, listar, leer y borrar sus versiones e iniciar su
   * despliegue con una estrategia dada, y consultar los despliegues del entorno para esperar al que
   * esté en curso.
   */
  grantWrite(grantee: iam.IGrantable, options: GrantWriteProfileOptions = {}): void {
    const environments = (options.environments ?? this.configuration.environmentNames).map((name) => this.configuration.environmentId(name));
    const strategy = this.configuration.strategy(options.strategy ?? this.strategy);
    const profileArn = this.arn(`configurationprofile/${this.profileId}`);
    const policy = (actions: string[], resources: string[]) =>
      grantee.grantPrincipal.addToPrincipalPolicy(new iam.PolicyStatement({ actions, resources }));
    policy(
      ['appconfig:CreateHostedConfigurationVersion', 'appconfig:GetHostedConfigurationVersion', 'appconfig:DeleteHostedConfigurationVersion'],
      [`${profileArn}/hostedconfigurationversion/*`],
    );
    policy(['appconfig:ListHostedConfigurationVersions', 'appconfig:GetConfigurationProfile'], [profileArn]);
    policy(['appconfig:StartDeployment'], [
      this.arn(''),
      profileArn,
      ...environments.map((id) => this.arn(`environment/${id}`)),
      Stack.of(this).formatArn({ service: 'appconfig', resource: 'deploymentstrategy', resourceName: strategy.ref, arnFormat: ArnFormat.SLASH_RESOURCE_NAME }),
    ]);
    policy(['appconfig:ListDeployments', 'appconfig:GetDeployment'], [
      ...environments.map((id) => this.arn(`environment/${id}`)),
      ...environments.map((id) => this.arn(`environment/${id}/deployment/*`)),
    ]);
  }

  private arn(suffix: string): string {
    return Stack.of(this).formatArn({
      service: 'appconfig',
      resource: 'application',
      resourceName: suffix === '' ? this.configuration.applicationId : `${this.configuration.applicationId}/${suffix}`,
      arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
    });
  }
}

function schemaText(schema: string | Readonly<Record<string, unknown>>): string {
  if (typeof schema !== 'string') return JSON.stringify(schema);
  const text = readFileSync(schema, 'utf8');
  try {
    JSON.parse(text);
  } catch (error) {
    throw new Error(`El esquema ${schema} no es JSON válido: ${(error as Error).message}`);
  }
  return text;
}

function initialContent(
  value: string | Readonly<Record<string, unknown>> | readonly unknown[],
  contentType: string | undefined,
): { content: string; contentType: string } {
  if (typeof value !== 'string') return { content: JSON.stringify(value), contentType: contentType ?? 'application/json' };
  const extension = extname(value).toLowerCase();
  const byExtension = extension === '.json' ? 'application/json' : extension === '.yaml' || extension === '.yml' ? 'application/x-yaml' : 'text/plain';
  return { content: readFileSync(value, 'utf8'), contentType: contentType ?? byExtension };
}

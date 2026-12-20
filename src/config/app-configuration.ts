import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { ArnFormat, Duration, Lazy, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct, type IConstruct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { pascal } from '../internal/names.js';

const messages = catalog({
  en: {
    growthFactor: (path: string) => `${path}: \`gradual.growthFactor\` goes from 1 to 100.`,
    noEnvironments: (path: string) => `${path}: give at least one environment.`,
    environmentExists: (path: string, name: string) => `${path}: the environment "${name}" already exists.`,
    unknownEnvironment: (path: string, name: string) => `${path}: the environment "${name}" does not exist.`,
    profileExists: (path: string, name: string) => `${path}: the profile "${name}" already exists.`,
    unknownProfile: (path: string, name: string) => `${path}: the profile "${name}" does not exist.`,
    invalidSchema: (schema: string, reason: string) => `The schema ${schema} is not valid JSON: ${reason}`,
  },
  es: {
    growthFactor: (path: string) => `${path}: \`gradual.growthFactor\` va de 1 a 100.`,
    noEnvironments: (path: string) => `${path}: indica al menos un entorno.`,
    environmentExists: (path: string, name: string) => `${path}: el entorno "${name}" ya existe.`,
    unknownEnvironment: (path: string, name: string) => `${path}: el entorno "${name}" no existe.`,
    profileExists: (path: string, name: string) => `${path}: el perfil "${name}" ya existe.`,
    unknownProfile: (path: string, name: string) => `${path}: el perfil "${name}" no existe.`,
    invalidSchema: (schema: string, reason: string) => `El esquema ${schema} no es JSON válido: ${reason}`,
  },
});

/** Gradual deployment: grows in steps and bakes at the end, rolling back if an alarm goes off. */
export interface GradualDeploymentOptions {
  /** Percentage of targets added in each step. Default: 20. */
  readonly growthFactor?: number;
  /** Duration of the deployment. Default: 10 minutes. */
  readonly duration?: Duration;
  /** How long the alarms are watched after reaching 100 %. Default: 10 minutes. */
  readonly bakeTime?: Duration;
  /** Default: linear. */
  readonly growthType?: 'LINEAR' | 'EXPONENTIAL';
}

export interface AppConfigEnvironmentOptions {
  readonly description?: string;
  /**
   * Alarms that roll a deployment back if they go off, for example the error alarms of the functions
   * that read the configuration. They can be the ARN of an alarm in another stack.
   */
  readonly monitors?: readonly (cloudwatch.IAlarm | string)[];
}

export type DeploymentStrategyKind = 'gradual' | 'immediate';

export interface ConfigurationProfileOptions {
  readonly description?: string;
  /** Profile type. Default: free-form configuration (`AWS.Freeform`). */
  readonly type?: 'freeform' | 'featureFlags';
  /** JSON schema that validates each version: the path of a file or the already-read schema. */
  readonly schema?: string | Readonly<Record<string, unknown>>;
  /**
   * First version: the path of a file or the content (stored as JSON). It is deployed when the profile
   * is created, so the AppConfig extension has something to read from the start.
   *
   * If an application writes the profile (see {@link ConfigurationProfile.grantWrite}), do not change
   * the file afterwards: a new version deployed by CDK would overwrite what it saved.
   */
  readonly initialContent?: string | Readonly<Record<string, unknown>> | readonly unknown[];
  /** MIME type of the content. Default: by the file's extension (JSON, YAML or text). */
  readonly contentType?: string;
  /** Strategy its versions are deployed with. Default: `gradual`. */
  readonly strategy?: DeploymentStrategyKind;
  /** Environments the first version is deployed to. Default: all. */
  readonly deployTo?: readonly string[];
}

export interface AppConfigurationProps {
  readonly applicationName: string;
  readonly description?: string;
  /** Environments by name, with their rollback alarms. */
  readonly environments: readonly string[] | Readonly<Record<string, AppConfigEnvironmentOptions>>;
  /** The gradual strategy. */
  readonly gradual?: GradualDeploymentOptions;
  /** Profiles by name. They can also be added with {@link AppConfiguration.addProfile}. */
  readonly profiles?: Readonly<Record<string, ConfigurationProfileOptions>>;
}

interface EnvironmentEntry {
  readonly resource: appconfig.CfnEnvironment;
  readonly monitors: (cloudwatch.IAlarm | string)[];
  /** Last deployment of this construct in the environment: AppConfig allows one at a time per environment. */
  lastDeployment?: appconfig.CfnDeployment;
}

/**
 * An AppConfig application with its environments and hosted profiles, each with its JSON Schema
 * validator. It has two strategies: gradual (with automatic rollback if an environment alarm goes off)
 * and immediate (no waiting or baking, so a change arrives in seconds: AWS's predefined ones bake for
 * at least 10 minutes).
 *
 * ```ts
 * const config = new AppConfiguration(this, 'Config', {
 *   applicationName: 'shop',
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
    if (growthFactor <= 0 || growthFactor > 100) throw new Error(messages(this).growthFactor(this.node.path));
    this.gradualStrategy = new appconfig.CfnDeploymentStrategy(this, 'GradualStrategy', {
      name: `${props.applicationName}-gradual`,
      description: 'Gradual deployment with automatic rollback',
      growthFactor,
      growthType: gradual.growthType ?? 'LINEAR',
      deploymentDurationInMinutes: (gradual.duration ?? Duration.minutes(10)).toMinutes(),
      finalBakeTimeInMinutes: (gradual.bakeTime ?? Duration.minutes(10)).toMinutes(),
      replicateTo: 'NONE',
    });
    this.immediateStrategy = new appconfig.CfnDeploymentStrategy(this, 'ImmediateStrategy', {
      name: `${props.applicationName}-immediate`,
      description: 'Immediate deployment: no waiting or baking',
      growthFactor: 100,
      growthType: 'LINEAR',
      deploymentDurationInMinutes: 0,
      finalBakeTimeInMinutes: 0,
      replicateTo: 'NONE',
    });

    const environments: [string, AppConfigEnvironmentOptions][] = Array.isArray(props.environments)
      ? (props.environments as readonly string[]).map((name) => [name, {}])
      : Object.entries(props.environments as Readonly<Record<string, AppConfigEnvironmentOptions>>);
    if (environments.length === 0) throw new Error(messages(this).noEnvironments(this.node.path));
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
    if (this.environmentEntries.has(name)) throw new Error(messages(this).environmentExists(this.node.path, name));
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

  /** Adds an alarm that rolls back the environment's gradual deployments. */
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
    if (this.profiles.has(name)) throw new Error(messages(this).profileExists(this.node.path, name));
    const profile = new ConfigurationProfile(this, `Profile${pascal(name)}`, { configuration: this, name, ...options });
    this.profiles.set(name, profile);
    return profile;
  }

  profile(name: string): ConfigurationProfile {
    const profile = this.profiles.get(name);
    if (profile === undefined) throw new Error(messages(this).unknownProfile(this.node.path, name));
    return profile;
  }

  strategy(kind: DeploymentStrategyKind): appconfig.CfnDeploymentStrategy {
    return kind === 'immediate' ? this.immediateStrategy : this.gradualStrategy;
  }

  /** @internal Chains an environment's deployments so they do not overlap. */
  _chainDeployment(environment: string, deployment: appconfig.CfnDeployment): void {
    const entry = this.entry(environment);
    if (entry.lastDeployment !== undefined) deployment.addResourceDependency(entry.lastDeployment);
    entry.lastDeployment = deployment;
  }

  private entry(name: string): EnvironmentEntry {
    const entry = this.environmentEntries.get(name);
    if (entry === undefined) throw new Error(messages(this).unknownEnvironment(this.node.path, name));
    return entry;
  }

  private roleForMonitors(): iam.Role {
    this.monitorRole ??= new iam.Role(this, 'MonitorRole', {
      assumedBy: new iam.ServicePrincipal('appconfig.amazonaws.com'),
      description: `AppConfig reads the alarms of ${this.applicationName} to roll deployments back`,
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
  /** Environments it can deploy to. Default: all. */
  readonly environments?: readonly string[];
  /** Strategy it can deploy with. Default: the profile's. */
  readonly strategy?: DeploymentStrategyKind;
}

/** A hosted AppConfig profile. Created by {@link AppConfiguration.addProfile}. */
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
      validators: props.schema === undefined ? undefined : [{ type: 'JSON_SCHEMA', content: schemaText(props.schema, this) }],
    });

    if (props.initialContent !== undefined) {
      const { content, contentType } = initialContent(props.initialContent, props.contentType);
      this.initialVersion = new appconfig.CfnHostedConfigurationVersion(this, 'InitialVersion', {
        applicationId: props.configuration.applicationId,
        configurationProfileId: this.profileId,
        content,
        contentType,
        description: 'First version, created when the infrastructure is deployed',
      });
      // The application may delete old versions: CloudFormation must not try as well.
      this.initialVersion.applyRemovalPolicy(RemovalPolicy.RETAIN);
      for (const environment of props.deployTo ?? props.configuration.environmentNames) {
        const deployment = new appconfig.CfnDeployment(this, `Deployment${pascal(environment)}`, {
          applicationId: props.configuration.applicationId,
          environmentId: props.configuration.environmentId(environment),
          configurationProfileId: this.profileId,
          configurationVersion: this.initialVersion.ref,
          // The first version has nothing to roll back to: it is deployed without waiting.
          deploymentStrategyId: props.configuration.immediateStrategy.ref,
          description: 'Deployment of the first version',
        });
        props.configuration._chainDeployment(environment, deployment);
      }
    }
  }

  get profileId(): string {
    return this.resource.ref;
  }

  /** Path the AppConfig extension reads the profile with in an environment (`AWS_APPCONFIG_EXTENSION_PREFETCH_LIST`). */
  extensionPath(environment: string): string {
    this.configuration.environment(environment);
    return `/applications/${this.configuration.applicationName}/environments/${environment}/configurations/${this.name}`;
  }

  /** Permission to read the profile (with the extension or the data API) in the given environments or in all. */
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
   * Permission to write the profile: create, list, read and delete its versions and start their
   * deployment with a given strategy, and look up the environment's deployments to wait for the one in
   * progress.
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

function schemaText(schema: string | Readonly<Record<string, unknown>>, scope: IConstruct): string {
  if (typeof schema !== 'string') return JSON.stringify(schema);
  const text = readFileSync(schema, 'utf8');
  try {
    JSON.parse(text);
  } catch (error) {
    throw new Error(messages(scope).invalidSchema(schema, (error as Error).message));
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

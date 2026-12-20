import { catalog } from '@eager-minds/cdk';
import type { IConstruct } from 'constructs';

/** The project configuration (see config/environments.ts). */
export interface ProjectConfig {
  /** Short name: lowercase letters, numbers and hyphens, starting with a letter. */
  readonly name: string;
  /** Email addresses that receive the alarms. */
  readonly alarmEmails: readonly string[];
  /** The environments, by name (`dev`, `prod`…). */
  readonly environments: Readonly<Record<string, EnvironmentConfig>>;
  /** The website. Default: none. */
  readonly web?: WebConfig;
  /** The HTTP API. Default: none. */
  readonly api?: ApiConfig;
}

/** An environment: where it is deployed and with which domain. */
export interface EnvironmentConfig {
  /** AWS account, 12 digits. */
  readonly account: string;
  /** AWS region, for example `eu-west-1`. */
  readonly region: string;
  /**
   * For an environment with real data: what stores data is kept even if the environment is
   * destroyed, and its `base` stack cannot be deleted. Without `protect`, the environment is a test
   * one and destroying it deletes everything, data included. Default: no.
   */
  readonly protect?: boolean;
  /** Custom domain. Default: the addresses AWS gives. */
  readonly domain?: DomainConfig;
}

/** The domain of an environment, with its Route 53 hosted zone in the same account. */
export interface DomainConfig {
  readonly hostedZoneId: string;
  /** The zone's domain, for example `example.com`. */
  readonly hostedZoneName: string;
  /** Address of the website, for example `www.example.com`. */
  readonly web: string;
  /** Address of the API, for example `api.example.com`. */
  readonly api: string;
}

/**
 * The website: the folder with the built site (`index.html`, scripts, styles), as its repository
 * publishes it. Paths are relative to the project folder.
 */
export interface WebConfig {
  /** For example `node_modules/@acme/web/dist` (a package) or `../web/dist` (a folder next to this one). */
  readonly directory: string;
}

/** The HTTP API: its OpenAPI contract and the services that handle its operations. */
export interface ApiConfig {
  /** The OpenAPI 3 contract, in JSON or YAML: for example the one in the package that apifirst generates. */
  readonly contract: string;
  /** The services, by name: each one handles the contract operations with its tags. */
  readonly services: Readonly<Record<string, ServiceConfig>>;
}

/** A service: a Lambda function that handles the contract operations with its tags. Give `entry` or `code`. */
export interface ServiceConfig {
  /** Tags of the operations it handles. */
  readonly tags: readonly string[];
  /** Entry file (TypeScript or JavaScript), bundled with esbuild on deploy. */
  readonly entry?: string;
  /** Or the folder with the already-built code, as the service's repository publishes it. */
  readonly code?: string;
  /** With `code`, `file.function`. Default: `index.handler`. */
  readonly handler?: string;
}

const messages = catalog({
  en: {
    fix: (problems: readonly string[]) => `Fix config/environments.ts:\n- ${problems.join('\n- ')}`,
    name: (name: string) => `name: "${name}" must use lowercase letters, numbers and hyphens, start with a letter and have 40 characters at most.`,
    noEmails: 'alarmEmails: give at least one email address.',
    email: (email: string) => `alarmEmails: "${email}" does not look like an email address.`,
    noEnvironments: 'environments: give at least one environment.',
    environmentName: (name: string) => `environments: the name "${name}" must use lowercase letters, numbers and hyphens.`,
    account: (name: string, account: string) => `environments.${name}.account: "${account}" must be a 12-digit AWS account.`,
    region: (name: string, region: string) => `environments.${name}.region: "${region}" is not an AWS region (for example, eu-west-1).`,
    noServices: 'api.services: give at least one service.',
    serviceCode: (name: string) => `api.services.${name}: give \`entry\` or \`code\`, one of the two.`,
    serviceTags: (name: string) => `api.services.${name}.tags: give at least one tag.`,
    unknownEnvironment: (name: string) => `There is no "${name}" environment in config/environments.ts.`,
  },
  es: {
    fix: (problems: readonly string[]) => `Hay que corregir config/environments.ts:\n- ${problems.join('\n- ')}`,
    name: (name: string) => `name: "${name}" tiene que ir en minúsculas, con números y guiones, empezar por una letra y tener 40 caracteres como mucho.`,
    noEmails: 'alarmEmails: indica al menos un correo.',
    email: (email: string) => `alarmEmails: "${email}" no parece un correo.`,
    noEnvironments: 'environments: indica al menos un entorno.',
    environmentName: (name: string) => `environments: el nombre "${name}" tiene que ir en minúsculas, con números y guiones.`,
    account: (name: string, account: string) => `environments.${name}.account: "${account}" tiene que ser una cuenta de AWS de 12 cifras.`,
    region: (name: string, region: string) => `environments.${name}.region: "${region}" no es una región de AWS (por ejemplo, eu-west-1).`,
    noServices: 'api.services: indica al menos un servicio.',
    serviceCode: (name: string) => `api.services.${name}: indica \`entry\` o \`code\`, uno de los dos.`,
    serviceTags: (name: string) => `api.services.${name}.tags: indica al menos un tag.`,
    unknownEnvironment: (name: string) => `No hay un entorno "${name}" en config/environments.ts.`,
  },
});

/**
 * Checks the configuration and explains what is wrong, before creating anything. The messages are
 * in the language of `scope` (the `@eager-minds/cdk:language` context in cdk.json).
 */
export function checkConfig(config: ProjectConfig, scope?: IConstruct): void {
  const text = messages(scope);
  const problems: string[] = [];
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(config.name)) problems.push(text.name(config.name));
  if (config.alarmEmails.length === 0) problems.push(text.noEmails);
  for (const email of config.alarmEmails) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) problems.push(text.email(email));
  }
  const names = Object.keys(config.environments);
  if (names.length === 0) problems.push(text.noEnvironments);
  for (const name of names) {
    const environment = config.environments[name];
    if (environment === undefined) continue;
    if (!/^[a-z][a-z0-9-]{0,19}$/.test(name)) problems.push(text.environmentName(name));
    if (!/^\d{12}$/.test(environment.account)) problems.push(text.account(name, environment.account));
    if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(environment.region)) problems.push(text.region(name, environment.region));
  }
  if (config.api !== undefined) {
    const services = Object.entries(config.api.services);
    if (services.length === 0) problems.push(text.noServices);
    for (const [name, service] of services) {
      if ((service.entry === undefined) === (service.code === undefined)) problems.push(text.serviceCode(name));
      if (service.tags.length === 0) problems.push(text.serviceTags(name));
    }
  }
  if (problems.length > 0) throw new Error(text.fix(problems));
}

/** The configuration of an environment, or an error that says which ones exist. */
export function environmentConfig(config: ProjectConfig, name: string, scope?: IConstruct): EnvironmentConfig {
  const environment = config.environments[name];
  if (environment === undefined) throw new Error(messages(scope).unknownEnvironment(name));
  return environment;
}

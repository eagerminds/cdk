import { resolve } from 'node:path';
import { CfnOutput, Stack, Stage, Tags, type App } from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { AlarmNotifications, ApiService, CloudFrontCertificate, HttpApi, makeDisposable, SiteBucket, StaticSite } from '@eager-minds/cdk';
import { checkConfig, environmentConfig, type ProjectConfig } from './config.ts';

/** The project folder: the paths in the configuration are relative to it. */
const root = resolve(import.meta.dirname, '..');

/**
 * Creates everything in an environment, split into stacks (groups of resources deployed together):
 *
 * - `base`: what stores data. Here, the website's bucket; tables would go here too. In an environment
 *   with `protect`, it is kept even if the rest is destroyed.
 * - `certificates`: the website's certificate, which CloudFront requires in us-east-1. Only with a
 *   website and a domain.
 * - `app`: what can be created again without losing anything: the API, its functions, the website
 *   and the alarms.
 *
 * An environment without `protect` is a test one: destroying it (`cdk destroy`) deletes everything,
 * data included.
 */
export function createEnvironment(app: App, config: ProjectConfig, name: string): Stage {
  checkConfig(config, app);
  const environment = environmentConfig(config, name, app);
  const { account, region, domain } = environment;
  const prefix = `${config.name}-${name}`;

  const stage = new Stage(app, name, { env: { account, region } });
  Tags.of(stage).add('project', config.name);
  Tags.of(stage).add('environment', name);
  if (environment.protect !== true) makeDisposable(stage);

  // What is kept
  const base = new Stack(stage, 'Base', { stackName: `${prefix}-base`, terminationProtection: environment.protect ?? false });
  const siteBucket = config.web === undefined ? undefined : new SiteBucket(base, 'Site');

  // The website's certificate, in us-east-1
  let certificate: acm.ICertificate | undefined;
  if (domain !== undefined && config.web !== undefined) {
    const certificates = new Stack(stage, 'Certificates', { stackName: `${prefix}-certificates`, env: { account, region: 'us-east-1' } });
    const zone = route53.HostedZone.fromHostedZoneAttributes(certificates, 'Zone', { hostedZoneId: domain.hostedZoneId, zoneName: domain.hostedZoneName });
    certificate = new CloudFrontCertificate(certificates, 'Web', { domainName: domain.web, hostedZone: zone }).certificate;
  }

  // What can be created again
  const stack = new Stack(stage, 'App', { stackName: `${prefix}-app`, crossRegionReferences: certificate !== undefined });
  const zone =
    domain === undefined ? undefined : route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: domain.hostedZoneId, zoneName: domain.hostedZoneName });

  // The API: its routes come from the contract, and each service handles the operations with its tags
  let api: HttpApi | undefined;
  if (config.api !== undefined) {
    api = new HttpApi(stack, 'Api', { domain: domain === undefined ? undefined : { domainName: domain.api, hostedZone: zone } });
    for (const [service, options] of Object.entries(config.api.services)) {
      new ApiService(stack, constructId(service), {
        api,
        contract: resolve(root, config.api.contract),
        tags: options.tags,
        ...(options.code === undefined
          ? { entry: resolve(root, options.entry ?? '') }
          : { code: lambda.Code.fromAsset(resolve(root, options.code)), handler: options.handler }),
      });
    }
    new CfnOutput(stack, 'ApiUrl', { description: 'The API', value: api.url });
  }

  // The website, with a config.json that tells it where the API is
  if (config.web !== undefined && siteBucket !== undefined) {
    const site = new StaticSite(stack, 'Web', {
      bucket: siteBucket,
      domainName: domain?.web,
      certificate,
      hostedZone: zone,
      // Without a domain, the API's address is not known until it exists: the website accepts the region's APIs.
      contentSecurityPolicy: api === undefined ? undefined : { connectSrc: [domain === undefined ? `https://*.execute-api.${region}.amazonaws.com` : api.origin] },
      content: { directory: resolve(root, config.web.directory), config: api === undefined ? undefined : { apiUrl: api.url } },
    });
    api?.allowOrigins(site.url);
    new CfnOutput(stack, 'WebUrl', { description: 'The website', value: site.url });
  }

  // An email to alarmEmails when something fails
  new AlarmNotifications(stack, 'Alarms', { emails: config.alarmEmails });

  return stage;
}

/** `orders` → `Orders`, `user-profiles` → `UserProfiles`: the service's name in AWS. */
function constructId(name: string): string {
  return name.replace(/(^|[^A-Za-z0-9])([A-Za-z0-9])/g, (_, _separator: string, letter: string) => letter.toUpperCase());
}

import { join } from 'node:path';
import { CfnOutput, Stack, Stage, Tags, type App } from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { AlarmNotifications, ApiService, CloudFrontCertificate, HttpApi, makeDisposable, SiteBucket, StaticSite } from '@eager-minds/cdk';
import { checkConfig, type ProjectConfig } from './config.ts';

/** La carpeta del proyecto, para encontrar el contrato, el código y la web estén donde estén. */
const root = join(import.meta.dirname, '..');

/**
 * Crea todo lo de un entorno, repartido en stacks (grupos de recursos que se despliegan juntos):
 *
 * - `base`: lo que guarda datos. Aquí, el bucket de la web; aquí irían también las tablas. En un
 *   entorno con `protect`, se conserva aunque se borre lo demás.
 * - `certificates`: el certificado de la web, que CloudFront exige en us-east-1. Solo con dominio.
 * - `app`: lo que se puede volver a crear sin perder nada: el API, sus funciones, la web y las alarmas.
 *
 * Un entorno sin `protect` es de prueba: al borrarlo (`cdk destroy`) se borra entero, datos incluidos.
 */
export function createEnvironment(app: App, config: ProjectConfig, name: string): Stage {
  checkConfig(config);
  const environment = config.environments[name];
  if (environment === undefined) throw new Error(`No hay un entorno "${name}" en config/environments.ts.`);
  const { account, region, domain } = environment;
  const prefix = `${config.name}-${name}`;

  const stage = new Stage(app, name, { env: { account, region } });
  Tags.of(stage).add('project', config.name);
  Tags.of(stage).add('environment', name);
  if (environment.protect !== true) makeDisposable(stage);

  // Lo que se conserva
  const base = new Stack(stage, 'Base', { stackName: `${prefix}-base`, terminationProtection: environment.protect ?? false });
  const siteBucket = new SiteBucket(base, 'Site');

  // El certificado de la web, en us-east-1
  let certificate: acm.ICertificate | undefined;
  if (domain !== undefined) {
    const certificates = new Stack(stage, 'Certificates', { stackName: `${prefix}-certificates`, env: { account, region: 'us-east-1' } });
    const zone = route53.HostedZone.fromHostedZoneAttributes(certificates, 'Zone', { hostedZoneId: domain.hostedZoneId, zoneName: domain.hostedZoneName });
    certificate = new CloudFrontCertificate(certificates, 'Web', { domainName: domain.web, hostedZone: zone }).certificate;
  }

  // Lo que se puede volver a crear
  const stack = new Stack(stage, 'App', { stackName: `${prefix}-app`, crossRegionReferences: domain !== undefined });
  const zone =
    domain === undefined ? undefined : route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: domain.hostedZoneId, zoneName: domain.hostedZoneName });

  // El API: sus rutas salen del contrato (api/openapi.yaml)
  const api = new HttpApi(stack, 'Api', { domain: domain === undefined ? undefined : { domainName: domain.api, hostedZone: zone } });
  new ApiService(stack, 'Hello', {
    api,
    contract: join(root, 'api/openapi.yaml'),
    tags: ['Hello'],
    entry: join(root, 'services/hello/handler.ts'),
  });

  // La web (carpeta web/), con un config.json que le dice dónde está el API
  const site = new StaticSite(stack, 'Web', {
    bucket: siteBucket,
    domainName: domain?.web,
    certificate,
    hostedZone: zone,
    // Sin dominio, la dirección del API no se sabe hasta crearlo: la web admite los API de la región.
    contentSecurityPolicy: { connectSrc: [domain === undefined ? `https://*.execute-api.${region}.amazonaws.com` : api.origin] },
    content: { directory: join(root, 'web'), config: { apiUrl: api.url } },
  });
  api.allowOrigins(site.url);

  // Las direcciones, que se muestran al terminar el despliegue
  new CfnOutput(stack, 'WebUrl', { description: 'La web', value: site.url });
  new CfnOutput(stack, 'ApiUrl', { description: 'El API', value: api.url });

  // Un correo a alarmEmails cuando algo falla
  new AlarmNotifications(stack, 'Alarms', { emails: config.alarmEmails });

  return stage;
}

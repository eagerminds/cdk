import { App, Duration, SecretValue, Stack } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as events from 'aws-cdk-lib/aws-events';
import * as route53 from 'aws-cdk-lib/aws-route53';
import {
  AccountTrail,
  AlarmNotifications,
  apiCallEventPattern,
  AppConfiguration,
  EventSubscriptions,
  HttpApi,
  ApiService,
  LoginPool,
  MailIdentity,
  Outbox,
  QueueConsumer,
  ServiceDashboard,
  SigningKey,
  SiteBucket,
  StaticSite,
  Table,
  TemporaryFilesBucket,
} from '../src/index.js';
import { fixture, handlerEntry } from './helpers.js';

/**
 * Una aplicación como la de un proyecto real, con todos los constructos repartidos en stacks: uno con
 * estado, uno por servicio y uno de webs. Sirve para comprobarlos juntos (referencias entre stacks,
 * reglas de cdk-nag) y no solo uno a uno.
 */
export function exampleApp(): { app: App; stacks: Stack[] } {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const env = { account: '123456789012', region: 'eu-west-1' };
  const core = new Stack(app, 'Core', { env });
  const permisos = new Stack(app, 'Permisos', { env });
  const cuentas = new Stack(app, 'Cuentas', { env });
  const web = new Stack(app, 'Web', { env });

  // Con estado
  const zone = route53.HostedZone.fromHostedZoneAttributes(core, 'Zone', { hostedZoneId: 'Z1EXAMPLE', zoneName: 'example.com' });
  const certificate = acm.Certificate.fromCertificateArn(core, 'Certificate', 'arn:aws:acm:us-east-1:123456789012:certificate/1234abcd-12ab-34cd-56ef-1234567890ab');
  const table = new Table(core, 'PermisosTable', { timeToLiveAttribute: 'expiresAt', stream: true });
  const api = new HttpApi(core, 'Api', { domain: { domainName: 'api.example.com', hostedZone: zone }, cors: { origins: ['https://account.example.com'] } });
  const bus = new events.EventBus(core, 'Bus', { eventBusName: 'platform' });
  const exports = new TemporaryFilesBucket(core, 'Exports', { expirations: [{ prefix: 'exports/', days: 8 }] });
  const accountSite = new SiteBucket(core, 'AccountSite');
  const signing = new SigningKey(core, 'Signing', { alias: 'license-signing' });
  new AccountTrail(core, 'Trail');
  const config = new AppConfiguration(core, 'Config', {
    applicationName: 'example',
    environments: ['production'],
    profiles: { catalog: { schema: fixture('catalog.schema.json'), initialContent: fixture('catalog.json') } },
  });
  const mail = new MailIdentity(core, 'Mail', {
    domain: 'example.com',
    zone,
    feedback: { bus: events.EventBus.fromEventBusName(core, 'DefaultBus', 'default') },
    contactList: { contactListName: 'example', topics: [{ name: 'acme', displayName: 'Acme' }] },
  });
  const login = new LoginPool(core, 'People', {
    domain: { domainName: 'login.example.com', certificate, hostedZone: zone },
    email: { from: 'no-reply@example.com' },
    google: { clientId: 'google-id', clientSecret: SecretValue.secretsManager('google') },
    triggers: { preSignUp: 'arn:aws:lambda:eu-west-1:123456789012:function:cuentas-pre-signup' },
  });
  login.addApplicationsFromFile(fixture('acme.yaml'));
  login.addApplications({
    product: null,
    baseUrl: 'https://account.example.com',
    applications: [
      { id: 'account', platform: 'WEB', callbackUrls: ['/callback'] },
      { id: 'link', platform: 'WEB', providers: ['google'], link: true, callbackUrls: ['/security/link'] },
    ],
  });

  // Un servicio con su API, su bandeja de salida y sus suscripciones
  const service = new ApiService(permisos, 'Api', {
    api,
    contract: fixture('openapi.yaml'),
    tags: ['Permisos'],
    entry: handlerEntry,
    environment: { TABLE_NAME: table.tableName, ...login.clientEnvironment() },
  });
  table.grantReadWrite(service, { protectedPrefixes: ['AUDIT#'] });
  signing.grantSign(service);
  config.profile('catalog').grantRead(service, ['production']);
  const consumer = new QueueConsumer(permisos, 'Events', { consumer: { entry: handlerEntry, timeout: Duration.seconds(30) } });
  new EventSubscriptions(permisos, 'Subscriptions', { bus, subscriptions: fixture('subscriptions.json'), application: 'permisos', queue: consumer });
  const outbox = new Outbox(permisos, 'Outbox', { table, bus });
  exports.grantWrite(consumer.consumer, 'exports/*/permisos.json');
  new AlarmNotifications(permisos, 'Alarms', { emails: ['ops@example.com'] });
  new ServiceDashboard(permisos, 'Dashboard', { title: 'Permisos', functions: [service], api, queues: [consumer], outboxes: [outbox] });

  // Otro servicio: avisos de correo, llamadas a Cognito y ficheros exportados
  const notifications = new QueueConsumer(cuentas, 'MailEvents', {
    consumer: { entry: handlerEntry, secureParameters: [{ parameter: '/cuentas/provider/api-key' }] },
    eventRules: [{ eventPattern: apiCallEventPattern({ service: 'cognito-idp', eventNames: ['ChangePassword'] }) }],
  });
  mail.notifyFeedback(notifications);
  mail.grantSendEmail(notifications.consumer);
  mail.grantManageContacts(notifications.consumer);
  exports.notifyObjectCreated(notifications, { prefix: 'exports/' });
  login.grantManageUsers(notifications.consumer);

  // Webs
  const webCertificate = acm.Certificate.fromCertificateArn(web, 'Certificate', 'arn:aws:acm:us-east-1:123456789012:certificate/1234abcd-12ab-34cd-56ef-1234567890ab');
  new StaticSite(web, 'Account', {
    bucket: accountSite,
    domainName: 'account.example.com',
    certificate: webCertificate,
    contentSecurityPolicy: { connectSrc: ['https://api.example.com', 'https://login.example.com'] },
    content: { directory: fixture('web'), config: { apiUrl: 'https://api.example.com/v1', clientId: login.application(null, 'account').clientId } },
  });

  return { app, stacks: [core, permisos, cuentas, web] };
}

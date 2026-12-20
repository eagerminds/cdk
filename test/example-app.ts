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
 * An application like a real project's, with every construct spread over stacks: a stateful one,
 * one per service and one for websites. It checks them together (cross-stack references, cdk-nag
 * rules) and not only one by one.
 */
export function exampleApp(): { app: App; stacks: Stack[] } {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const env = { account: '123456789012', region: 'eu-west-1' };
  const core = new Stack(app, 'Core', { env });
  const entitlements = new Stack(app, 'Entitlements', { env });
  const accounts = new Stack(app, 'Accounts', { env });
  const web = new Stack(app, 'Web', { env });

  // Stateful
  const zone = route53.HostedZone.fromHostedZoneAttributes(core, 'Zone', { hostedZoneId: 'Z1EXAMPLE', zoneName: 'example.com' });
  const certificate = acm.Certificate.fromCertificateArn(core, 'Certificate', 'arn:aws:acm:us-east-1:123456789012:certificate/1234abcd-12ab-34cd-56ef-1234567890ab');
  const table = new Table(core, 'EntitlementsTable', { timeToLiveAttribute: 'expiresAt', stream: true });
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
    triggers: { preSignUp: 'arn:aws:lambda:eu-west-1:123456789012:function:accounts-pre-signup' },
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

  // A service with its API, its outbox and its subscriptions
  const service = new ApiService(entitlements, 'Api', {
    api,
    contract: fixture('openapi.yaml'),
    tags: ['Entitlements'],
    entry: handlerEntry,
    environment: { TABLE_NAME: table.tableName, ...login.clientEnvironment() },
  });
  table.grantReadWrite(service, { protectedPrefixes: ['AUDIT#'] });
  signing.grantSign(service);
  config.profile('catalog').grantRead(service, ['production']);
  const consumer = new QueueConsumer(entitlements, 'Events', { consumer: { entry: handlerEntry, timeout: Duration.seconds(30) } });
  new EventSubscriptions(entitlements, 'Subscriptions', { bus, subscriptions: fixture('subscriptions.json'), application: 'entitlements', queue: consumer });
  const outbox = new Outbox(entitlements, 'Outbox', { table, bus });
  exports.grantWrite(consumer.consumer, 'exports/*/entitlements.json');
  new AlarmNotifications(entitlements, 'Alarms', { emails: ['ops@example.com'] });
  new ServiceDashboard(entitlements, 'Dashboard', { title: 'Entitlements', functions: [service], api, queues: [consumer], outboxes: [outbox] });

  // Another service: mail notifications, Cognito calls and exported files
  const notifications = new QueueConsumer(accounts, 'MailEvents', {
    consumer: { entry: handlerEntry, secureParameters: [{ parameter: '/accounts/provider/api-key' }] },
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

  return { app, stacks: [core, entitlements, accounts, web] };
}

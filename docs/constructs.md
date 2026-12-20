# Constructs reference

English · [Español](constructs.es.md)

Each piece of `@eager-minds/cdk` is an AWS CDK *construct*: a class that creates, together and well
configured, the AWS resources of a specific need. They are all here, with their options and
examples. If you are new to CDK, start with the [guide](getting-started.md) and the
[glossary](glossary.md).

```ts
import { ApiService, HttpApi, Table } from '@eager-minds/cdk';
```

## Principles

- **No state in the code constructs.** Tables, keys, buckets and user pools go in a separate stack,
  with deletion protection and retention (except in a test environment marked with
  [`makeDisposable`](#makedisposable)). Code stacks can be created again. The constructs are designed
  so that a code stack points to the data stack and never the other way round: there are no circular
  references.
- **Secure by default.** Encryption, least privilege, no public access and logging on. Relaxing
  something has to be asked for explicitly (for example, `deletionProtection: false`).
- **What comes from a contract is not repeated by hand.** Routes come from the OpenAPI contract and
  the bus rules from the event contract.
- **What is not supported is rejected at synthesis**, with a message that says what is missing. It
  is never ignored.

## Example split into stacks

```ts
const app = new App();
const certificates = new Stack(app, 'Certificates', { env: { region: 'us-east-1' } });
const core = new Stack(app, 'Core', { env, crossRegionReferences: true, terminationProtection: true });
const orders = new Stack(app, 'Orders', { env });

// Stateful (Core): data, shared API, bus, configuration.
const zone = HostedZone.fromLookup(core, 'Zone', { domainName: 'example.com' });
const table = new Table(core, 'OrdersTable', { timeToLiveAttribute: 'expiresAt', stream: true });
const api = new HttpApi(core, 'Api', { domain: { domainName: 'api.example.com', hostedZone: zone } });
const bus = new EventBus(core, 'Bus', { eventBusName: 'shop' });

// Stateless (one stack per service): Lambdas, routes, queues, Pipe, rules and alarms.
const service = new ApiService(orders, 'Api', { api, contract, tags: ['Orders'], entry: 'src/lambda.ts' });
table.grantReadWrite(service, { protectedPrefixes: ['AUDIT#'] });
new Outbox(orders, 'Outbox', { table, bus });
new AlarmNotifications(orders, 'Alarms', { emails: ['ops@example.com'] });
```

## Language of the messages

Errors, warnings, alarm descriptions and dashboard titles are in English. For Spanish, set the
`@eager-minds/cdk:language` context (`LANGUAGE_CONTEXT`) to `es`, in the `context` of `cdk.json` or
with `cdk synth -c @eager-minds/cdk:language=es`. Without the context, the `EAGERMINDS_CDK_LANG`
environment variable (`LANGUAGE_ENV`) decides; without either, English. Codes such as `ES`, `es-ES`
or `es_ES.UTF-8` count as `es`, and an unknown one as unset.

Helpers without a scope (`contentSecurityPolicy`, `apiCallEventPattern`, `readContract`…) take the
language as an optional last argument. Resource descriptions (IAM roles, rules, state machines) are
always in English.

A project can write its own messages the same way with `catalog`, which checks that both languages
have the same keys and arguments:

```ts
const messages = catalog({
  en: { noEmails: 'alarmEmails: give at least one email address.' },
  es: { noEmails: 'alarmEmails: indica al menos un correo.' },
});
throw new Error(messages(scope).noEmails);
```

## Constructs

| What for | Constructs |
|---|---|
| A shared API and services with their routes taken from the OpenAPI contract | [`HttpApi`, `ApiService`, `NodeFunction`](#httpapi-and-apiservice) |
| Storing data | [`Table`](#table) |
| Files that expire, like exports | [`TemporaryFilesBucket`](#temporaryfilesbucket) |
| Background work | [`QueueConsumer`](#queueconsumer) |
| Publishing events of what happens in a service | [`Outbox`](#outbox) |
| Receiving events from other services and other accounts | [`EventSubscriptions`, `EventForwarding`, `AcceptEventsFrom`](#eventsubscriptions-eventforwarding-and-accepteventsfrom) |
| Configuration that changes without deploying | [`AppConfiguration`](#appconfiguration) |
| Signing (licenses, tokens) | [`SigningKey`](#signingkey) |
| Sending mail from your own domain | [`MailIdentity`, `MailContactList`, `MailDnsRole`](#mailidentity-and-maildnsrole) |
| Sign-in of people and applications | [`LoginPool`](#loginpool) |
| Static websites and files with CloudFront | [`SiteBucket`, `StaticSite`, `CloudFrontCertificate`](#sitebucket-staticsite-and-cloudfrontcertificate) |
| A record of the account's AWS calls | [`AccountTrail`, `apiCallEventPattern`](#accounttrail-and-apicalleventpattern) |
| Knowing when something fails | [`AlarmNotifications`, `ServiceDashboard` and each construct's alarms](#alarms-and-dashboards) |
| Test environments that are deleted entirely | [`makeDisposable`](#makedisposable) |

### HttpApi and ApiService

`HttpApi` is the HTTP API the services share: custom domain and certificate, version mapping
(`/v1`), CORS with the origins it is given, request limits (by default, 100 per second with bursts
of 200) and access logs in JSON. Its recommended alarm goes off with 5 responses 5xx in 5 minutes.

```ts
const api = new HttpApi(core, 'Api', {
  domain: { domainName: 'api.example.com', hostedZone: zone }, // or certificate: a regional certificate
  cors: { origins: ['https://shop.example.com'], allowHeaders: ['authorization', 'content-type', 'idempotency-key'] },
  throttle: { rateLimit: 200, burstLimit: 400 },
});
```

`api.url` is its address (`https://api.example.com/v1`, or API Gateway's without a custom domain)
and `api.origin` its origin, for a website's CSP. `allowOrigins` adds CORS origins that are known
after the API is created, like that of a website in the same stack (`site.url`).

`ApiService` adds a service to that API: a Lambda and a route for each contract operation with its
tags. It reads the contract in JSON or YAML (for example, the `openapi.json` of the library that
apifirst generates) and **fails if another service already has a route**, if there are no
operations with those tags or if a route does not fit in API Gateway (a parameter that does not take
a whole segment, `TRACE`…).

```ts
const service = new ApiService(orders, 'Api', {
  api,
  contract: 'node_modules/@acme/api-contract/openapi.json',
  tags: ['Orders'],
  entry: 'services/orders/src/entry/lambda.ts',
  environment: { TABLE_NAME: table.tableName },
  reservedConcurrency: 20,
  appConfig: { layerArn: appConfigLayerArn, prefetch: [catalog.extensionPath('production')] },
  openTelemetry: { layerArn: otelLayerArn },
  routeLatencyAlarms: { getOrder: Duration.millis(200) },
});
table.grantReadWrite(service);
```

- The Lambda (`NodeFunction`) is Node 26 on arm64, bundled with esbuild as ESM, with its own role,
  which can only write to its log group and send traces to X-Ray. Permissions and environment
  variables are given to it explicitly.
- Logs in JSON with a level (`logLevel`, by default `INFO`) and one month of retention.
- Optional AppConfig and OpenTelemetry layers (ADOT or Application Signals). Their ARNs change
  version often, so they are always passed in: the library has no fixed versions.
- Reserved concurrency (`reservedConcurrency`) or provisioned (`provisionedConcurrency`, which
  creates the `live` alias, and that is what the API invokes).
- A single integration and a single invoke permission for the whole API: one permission per route
  would fill the Lambda's policy in a service with many operations.
- With `authorizer`, the authorizer is set only on the operations that ask for authentication in the
  contract. By default there is none: the service checks the tokens.
- Recommended alarms: errors, throttled requests and p95 duration (by default, 80 % of the maximum
  time). `routeLatencyAlarms` adds p95 latency alarms per route, with a metric taken from the access
  logs: there is no need to turn on the API's detailed metrics, which are charged per route.
- The routes can go in the service's stack even if the API is in another one.

### Table

On-demand DynamoDB with a `PK`/`SK` key, the indexes you ask for, point-in-time recovery (35 days),
deletion protection, retention, and optional TTL and Streams.

```ts
const table = new Table(core, 'Orders', {
  timeToLiveAttribute: 'expiresAt',
  stream: true, // for Outbox
  indexes: [{ name: 'GSI1', partitionKey: 'GSI1PK', sortKey: 'GSI1SK' }],
});
table.grantRead(reader);
table.grantReadWrite(service, { protectedPrefixes: ['AUDIT#'] });
```

`protectedPrefixes` denies the role modifying or deleting (`UpdateItem`, `DeleteItem`,
`BatchWriteItem`, PartiQL) the items whose partition key starts with the prefix, with an IAM
condition on `dynamodb:LeadingKeys`. It can add them and read them. IAM does not tell a `PutItem`
that adds from one that overwrites: the service has to add with `attribute_not_exists(PK)`.

In a test environment, [`makeDisposable`](#makedisposable) deletes the table with its stack. Each
protection can also be relaxed one by one: `deletionProtection: false`, `pointInTimeRecovery: false`,
`removalPolicy: RemovalPolicy.DESTROY`.

### TemporaryFilesBucket

A bucket where several services leave files, another one finds out about each one and gives signed
links to download them, and the files delete themselves after a while. For example, data exports:
`exports/{exportId}/{service}.json`. It goes in the stateful stack: private, encrypted (SSE-S3, or
KMS with `encryptionKey`), with no public access, only TLS 1.2 or later and no versioning, because
what expires has to be really deleted.

```ts
// Stateful
const exportsBucket = new TemporaryFilesBucket(core, 'Exports', { expirations: [{ prefix: 'exports/', days: 8 }] });

// In each service's stack
exportsBucket.grantWrite(orders, 'exports/*/orders.json'); // only its own file
exportsBucket.grantWrite(customers, 'exports/*/customers.json');
exportsBucket.grantRead(exporter, 'exports/'); // signs the download links
exportsBucket.grantDelete(exporter, 'exports/'); // delete, with ListBucket on the prefix
exportsBucket.notifyObjectCreated(exportsQueue, { prefix: 'exports/', suffix: '.json' }); // a QueueConsumer or any queue
```

- `expirations` creates one lifecycle rule per prefix. S3 counts the days from when the file is
  created, rounding up to the next midnight UTC, and deletes it shortly after (it stops charging for
  it once it expires). Unfinished multipart uploads are deleted after a day.
- Permissions go by prefix (`exports/`) or, if they have `*`, by key pattern. Writing gives
  `s3:PutObject` and `s3:AbortMultipartUpload`. Reading gives `s3:GetObject`. Deleting gives
  `s3:DeleteObject` and `s3:ListBucket` limited to that prefix, to list what has to be deleted.
- A signed link is worth what the signer's permissions are worth, and it expires when their
  credentials expire even if more time is asked for. In a Lambda that is a few hours.
- **Notifications go through EventBridge**, not S3 notifications. The bucket sends its events to the
  `default` bus and `notifyObjectCreated` creates, in the queue's stack, a rule filtered by prefix and
  suffix. With S3 notifications the bucket would have to point to each service's queue, which creates
  a circular reference between stacks. Besides, S3 does not accept two notifications with overlapping
  prefixes. The message that reaches the queue is EventBridge's `Object Created` event, not S3's
  `Records[]`: the key, not encoded, is in `detail.object.key` and the size in `detail.object.size`.

### QueueConsumer

An encrypted SQS queue with its DLQ (5 deliveries by default, `maxReceiveCount`) and the Lambda that
processes it with partial batch responses (`ReportBatchItemFailures`). The visibility timeout is six
times the consumer's, as AWS recommends. Alarms: messages in the DLQ, messages stuck for more than 15
minutes and the Lambda's.

```ts
const events = new QueueConsumer(orders, 'Events', {
  consumer: { entry: 'services/orders/src/entry/consumer.ts', timeout: Duration.seconds(30) },
  maxReceiveCount: 3,
});
```

Events arrive from the contract's subscriptions (`EventSubscriptions`), a bucket's notifications
(`TemporaryFilesBucket.notifyObjectCreated`), SES's (`MailIdentity.notifyFeedback`) or a rule of
your own on the `default` bus with `eventRules` (or `addEventRule`), with the queue policy that
allows that rule:

```ts
const webhooks = new QueueConsumer(payments, 'Webhooks', {
  consumer: {
    entry: 'services/payments/src/entry/webhooks.ts',
    // SecureString with its key: ssm:GetParameter and kms:Decrypt only through Parameter Store
    secureParameters: [{ parameter: '/payments/provider/api-key', key: paramsKey }],
  },
  maxConcurrency: 5, // do not go over the external service's pace
  eventRules: [{ eventPattern: { source: ['aws.s3'], detailType: ['Object Created'] } }],
});
```

With your own KMS key (`encryptionKey`) from this stack, its policy lets EventBridge encrypt; if it
is imported, it warns at synthesis so that whoever manages it changes the policy.

### Outbox

Publishes to EventBridge what the service writes to its table, in the same transaction as the
change, with no code of its own. An EventBridge Pipe reads the table's Stream and keeps the newly
inserted items whose key starts with the prefix (by default, `OUTBOX#` in `PK`). It gives them to a
Step Functions Express state machine, defined in JSONata, which publishes them with one `PutEvents`
call per batch.

Why a state machine? A Pipe cannot turn a text attribute holding JSON into an object: `detail` would
reach the bus as text. `PutEvents` takes `Detail` as text and publishes that JSON as an object, which
is what is wanted. If EventBridge rejects any event, the state machine fails, the Pipe retries the
batch (splitting it in two) and, when the retries run out, leaves it in the DLQ.

```ts
new Outbox(orders, 'Outbox', { table, bus });
```

Default format of an item:

| Attribute | Value | Goes to |
|---|---|---|
| `PK` / `SK` | `OUTBOX#{eventId}` / `EVENT` | The Pipe's filter |
| `source` | The service that publishes | `source` |
| `detailType` | Name of the event | `detail-type` |
| `detail` | JSON text `{ "meta": …, "data": … }` | `detail`, as an object |
| `expiresAt` | TTL | — |

The template can be changed:

```ts
new Outbox(stack, 'Outbox', {
  table,
  bus,
  prefix: 'EVT#',
  template: {
    source: OutboxField.value('shop.orders'),
    detailType: OutboxField.attribute('eventType'),
    detail: OutboxDetail.fromAttributes({ orderId: 'orderId' }), // or OutboxDetail.jsonAttribute('payload')
  },
});
```

The Pipe starts from the oldest in the Stream (`TRIM_HORIZON`): if it is created again, it loses no
events, at the cost of possibly repeating some. Consumers have to be idempotent. Alarms: messages in
the DLQ, Pipe failures and publishing failures.

### EventSubscriptions, EventForwarding and AcceptEventsFrom

`EventSubscriptions` reads the `subscriptions.json` that contractfirst generates (format
`contractfirst/subscriptions/v1`) and creates, for an application, one rule on the bus for each event
it receives, filtered by `detail-type` and by the `source` of the sender, to its queue. It fails at
synthesis if the file names an application or an event that does not exist, or if the sender does
not send it.

```ts
new EventSubscriptions(orders, 'Subscriptions', {
  bus,
  subscriptions: 'node_modules/@acme/events/subscriptions.json',
  application: 'orders',
  queue: events, // a QueueConsumer or any queue
  source: (app) => `acme.${app}`,
});
```

`EventForwarding` forwards events to buses in other accounts, filtered by a field of the event, and
**only between equivalent environments**: each destination receives in its account for the given
environment, and a destination without an account for that environment receives nothing.

```ts
new EventForwarding(core, 'Products', {
  bus,
  environment: 'dev',
  field: 'meta.productIds',
  subscriptions: { document: subscriptionsFile, application: 'products', source: (app) => `acme.${app}` },
  destinations: [{ id: 'shop', accounts: { dev: '111111111111', pre: '222222222222', prod: '333333333333' } }],
});
```

In the destination account, `AcceptEventsFrom` lets the account of the same environment send events
to its bus (also the `default` one), optionally only with certain `source` values.

```ts
const defaultBus = EventBus.fromEventBusName(productStack, 'Default', 'default');
new AcceptEventsFrom(productStack, 'Central', { bus: defaultBus, account: centralAccount, sources: ['acme.products'] });
```

### AppConfiguration

An AppConfig application with its environments and hosted profiles, each one with its JSON Schema
validator.

```ts
const config = new AppConfiguration(core, 'Config', {
  applicationName: 'shop',
  environments: { production: { monitors: [errorsAlarmArn] } },
  profiles: {
    catalog: { schema: 'config/catalog.schema.json', initialContent: 'config/catalog.json' },
    campaigns: { schema: 'config/campaigns.schema.json', initialContent: [], strategy: 'immediate' },
  },
});
config.profile('catalog').grantRead(service);
config.profile('campaigns').grantWrite(backoffice); // versions and immediate deployment
```

- Two strategies. **Gradual** (by default 20 % per step, 10 minutes and 10 of bake time), which rolls
  back by itself if an alarm of the environment goes off (`monitors` or `addMonitor`, also by ARN).
  And **immediate**, which neither waits nor bakes: AWS's predefined ones bake for at least 10 minutes
  and a change from the backoffice has to arrive in seconds.
- `initialContent` creates the first version and deploys it when the profile is created (with the
  immediate strategy), so the AppConfig extension has something to read from the start. That version
  is kept even if it is removed from the stack, because the application may delete old versions. If
  an application writes the profile, do not change the file afterwards: a new version deployed by CDK
  would overwrite what was saved.
- Deployments in the same environment are chained: AppConfig only accepts one at a time.
- `grantWrite` gives creating, listing, reading and deleting the profile's versions, starting its
  deployment with a given strategy and looking up the environment's deployments (to wait for the one
  in progress).
- `extensionPath(environment)` gives the path for `AWS_APPCONFIG_EXTENSION_PREFETCH_LIST`.

### SigningKey

An asymmetric Ed25519 KMS key (`ECC_NIST_EDWARDS25519`) to sign, with a 30-day waiting period before
deletion and retention. Anyone in the account can read the public key. Only the given roles can
sign: the key policy denies `kms:Sign` to anyone else, even with an IAM permission.

```ts
const key = new SigningKey(core, 'LicenseKey', {
  alias: 'license-signing',
  signers: [`arn:aws:iam::${account}:role/orders-*`], // roles from other stacks, by ARN
});
key.grantSign(ordersRole); // in its stack: the IAM permission
```

A role in the same stack that gets `grantSign` is added to the signers automatically. One from
another stack has to be in `signers`: adding it to the policy would create a circular reference.

### MailIdentity and MailDnsRole

An SES domain identity with DKIM, *MAIL FROM* (`mail.<domain>`) and the DMARC record (by default,
`p=quarantine`; `dmarc: false` if the domain already has one). The records are created in a hosted
zone of this account or of another one.

```ts
// Zone in this account
new MailIdentity(core, 'Mail', { domain: 'example.com', zone, feedback: { queue: bounces } });

// Zone in the product's account, with a role of that account
new MailIdentity(core, 'ProductMail', {
  domain: 'acme.com',
  zone: { hostedZoneId: 'Z123', roleArn: 'arn:aws:iam::222222222222:role/mail-dns' },
});

// In the product's account: the role, which can only touch those records
new MailDnsRole(productStack, 'MailDns', { hostedZone, trustedAccount: centralAccount, roleName: 'mail-dns' });
```

`feedback` creates a configuration set, with bounce and complaint suppression, that sends
deliveries, bounces, complaints and list unsubscribes (`DELIVERY`, `BOUNCE`, `COMPLAINT` and
`SUBSCRIPTION`; others with `events`) to a queue (through an SNS topic, without an envelope) or to the
`default` bus (SES does not accept another one). From the bus, `notifyFeedback` takes them to a
service's queue with a rule in the queue's stack, filtered by the configuration set.

```ts
const mail = new MailIdentity(core, 'Mail', {
  domain: 'example.com',
  zone,
  feedback: { bus: EventBus.fromEventBusName(core, 'DefaultBus', 'default') },
  contactList: {
    contactListName: 'example', // SES accepts one list per account and region
    topics: products.map((product) => ({ name: product.id, displayName: product.name })), // OPT_OUT by default
  },
});
mail.notifyFeedback(sesEvents);     // the notifications service's QueueConsumer
mail.grantSendEmail(sender);        // ses:SendEmail with the identity, the set and the list
mail.grantManageContacts(sender);   // GetContact, CreateContact, UpdateContact and DeleteContact
```

The contact list is kept when the stack is deleted (it stores the unsubscribes). With several
identities in the account, create the list once with `MailContactList` and pass it in `contactList`.

### LoginPool

A Cognito user pool (Essentials plan) with managed login and a branding style per application,
optional Google and Apple, passkeys and TOTP, rotating refresh tokens, triggers and deletion
protection.

```ts
const login = new LoginPool(core, 'People', {
  domain: { domainName: 'login.example.com', certificate, hostedZone: zone }, // certificate in us-east-1
  email: { from: 'no-reply@example.com', fromName: 'Example' },
  google: { clientId, clientSecret: SecretValue.secretsManager('google') },
  triggers: { preTokenGeneration: preTokenArn, postConfirmation: postConfirmationArn },
  resourceServers: [{ identifier: 'orders', scopes: [{ name: 'orders.read', description: 'Read orders' }] }],
});
login.addApplicationsFromFile('infra/products/acme.yaml');
service.addEnvironment('CLIENTS', login.clientsJson());
preSignUp.addEnvironment('LINK_CLIENTS', login.linkClientsJson()); // trigger from another stack
login.grantManageUsers(customers);
```

The applications (app clients) are read from JSON or YAML files, for example one per product:

```yaml
product: acme               # null or missing if they belong to no product
baseUrl: https://acme.com   # to complete the relative addresses
applications:
  - id: web
    platform: WEB           # WEB, MACOS, IOS, IPADOS, ANDROID, WINDOWS, LINUX or SERVER
    callbackUrls: [/auth/callback]
    logoutUrls: [/]
    branding:               # optional: style of the managed login
      settings: branding/acme.json
      assets: [{ category: PAGE_HEADER_LOGO, colorMode: LIGHT, file: branding/logo.svg }]
  - id: link                # link Google or Apple to an account that already exists
    platform: WEB
    providers: [google, apple] # by default, all of the pool's (cognito, google and apple)
    link: true                # goes in LINK_CLIENTS
    scopes: [openid, email]
    callbackUrls: [/security/link]
    logoutUrls: [/security/link]
  - id: backend             # application credentials, with no person
    platform: SERVER
    clientCredentials: true
    scopes: [orders/orders.read]
```

A branding with no settings or images uses Cognito's defaults. Images need the settings: Cognito does
not accept them with its defaults, so they are rejected at synthesis.

A file in another format (for example, a project's product registry, with other keys) is read by
passing a mapper: `addApplicationsFromFile(file, (doc) => ({ product, applications }))`.

- For each application it returns its client id with the product and the platform of its file.
  `clientsJson()` (`{ clientId: product }`, with `null` without a product) and `clientPlatformsJson()`
  give them as JSON for environment variables, and `linkClientsJson()` the list of those marked with
  `link`; `clientEnvironment()` gives all three (`CLIENTS`, `CLIENT_PLATFORMS` and `LINK_CLIENTS`).
  They are computed at synthesis, so they include the applications registered after asking for them.
- `LINK_CLIENTS` is for the pre sign-up trigger, which has to be in another stack (by ARN): a Lambda
  in the same stack that reads the client ids would be a circular reference.
- The token generation trigger uses its version 2 (`V2_0`, which requires Essentials). A trigger in
  the same stack gets the invoke permission automatically. One from another stack is passed by ARN
  and the permission is given in its stack with `login.allowInvoke(fn)`, with no circular reference.
- `grantManageUsers` gives looking up (`AdminGetUser`), signing out their sessions
  (`AdminUserGlobalSignOut`), disabling and enabling (`AdminDisableUser`, `AdminEnableUser`),
  deleting (`AdminDeleteUser`) and linking a provider (`AdminLinkProviderForUser`).
- `variant: 'admins'`: no open sign-up, no Google or Apple, and a mandatory second factor (TOTP or a
  passkey that verifies the user).

### SiteBucket, StaticSite and CloudFrontCertificate

`SiteBucket` (in the stateful stack) is a private, encrypted, versioned, TLS-only bucket that lets
the account's CloudFront distributions read it without pointing to any of them. That way
`StaticSite` can go in a separate stack with no circular references.

`StaticSite` is CloudFront with Origin Access Control, TLS 1.2 or later, HTTP/3, security headers
(CSP, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) and optional `noindex`.
In a SPA, a CloudFront function serves `index.html` on any path without an extension.

```ts
// Certificates (us-east-1)
const cert = new CloudFrontCertificate(certificates, 'Web', { domainName: 'account.example.com', hostedZone: zone });

// Stateful
const account = new SiteBucket(core, 'Account');
const media = new SiteBucket(core, 'Media', { uploadOrigins: ['https://admin.example.com'], allowCloudFrontList: true });
media.grantUpload(backoffice, 'images/');

// Stateless (stack with crossRegionReferences: true)
new StaticSite(web, 'Account', { bucket: account, domainName: 'account.example.com', certificate: cert.certificate, hostedZone: zone, noIndex: true });
new StaticSite(web, 'Media', { bucket: media, spa: false, domainName: 'media.example.com', certificate: mediaCert.certificate, hostedZone: zone });
```

- `spa: false` is the variant for files (for example, `media`).
- `uploadOrigins` adds CORS to upload with signed links from those origins.
- `grantUpload(role, prefix)` gives uploading and looking up in a prefix. Looking up includes
  `s3:ListBucket`: without it, S3 answers `403` instead of `404` for a file that does not exist.
  `allowCloudFrontList` does the same for CloudFront.
- CloudFront requires the certificate in `us-east-1`: `StaticSite` fails if it knows it is in another
  region, and `CloudFrontCertificate` can only be created in a stack of that region.

The default CSP only accepts resources from the same origin. `contentSecurityPolicy` adds the origins
of each directive (or is the whole text), and rejects those that accept any origin (`*`, `https:`):

```ts
new StaticSite(web, 'Account', {
  bucket: account,
  domainName: 'account.example.com',
  certificate: cert.certificate,
  contentSecurityPolicy: {
    connectSrc: ['https://api.example.com', 'https://login.example.com', 'https://cognito-idp.eu-west-1.amazonaws.com'],
    imgSrc: ['https://media.example.com'],
    scriptSrc: ['https://js.payments.example'],
    frameSrc: ['https://checkout.payments.example'],
  },
  content: {
    directory: 'apps/account/dist',          // built before synthesizing
    config: {                                // the environment's config.json, not cached
      apiUrl: 'https://api.example.com/v1',
      issuer: login.userPool.userPoolProviderUrl,
      clientId: login.application(null, 'account').clientId,
    },
  },
});
```

`content` uploads the website on deploy: hashed files (`immutable`, by default `assets/*`) cached
for a year and without deleting those of earlier versions; the environment's `config.json` not cached
(not in CloudFront either), so the same build works for every environment; and the rest, revalidated
on every visit, with a CloudFront invalidation. In the backoffice, `media.uploadOrigin` is the origin
of the signed-link uploads for `connectSrc`.

### AccountTrail and apiCallEventPattern

The calls to an AWS service (for example, those a person makes to Cognito with their token) reach the
`default` bus as "AWS API Call via CloudTrail" if the account has a CloudTrail trail. `AccountTrail`
creates it, in the stateful stack: write management events (`readEvents` for read ones),
multi-region, with file validation, in a private and encrypted bucket that deletes them after 365
days (`retentionDays`). If the account already has one (for example, the organization's), do not
create it: the events already arrive.

`apiCallEventPattern` gives the pattern of some calls for the rule of a service's queue:

```ts
new AccountTrail(core, 'Trail');
customers.addEventRule('CognitoChanges', {
  eventPattern: apiCallEventPattern({
    service: 'cognito-idp',
    eventNames: ['ChangePassword', 'VerifyUserAttribute', 'SetUserMFAPreference', 'CompleteWebAuthnRegistration'],
  }),
});
```

The calls made with the person's token carry their `sub` in `additionalEventData`: check it in
development with the calls each service uses.

### Alarms and dashboards

Each construct creates its recommended alarms and exposes them in `alarms` (with `alarms: false`
they are not created): errors, throttled requests and duration of the Lambdas, messages in the DLQs,
stuck messages, Pipe and publishing failures, 5xx responses and latency of a route.

`AlarmNotifications` collects all the alarms of a stack, also those created later, and sends them by
email (SNS), also when they are back to OK.

```ts
new AlarmNotifications(orders, 'Alarms', { emails: ['ops@example.com'] });
// or a shared topic: { topic }
```

The topic it creates is not encrypted by default: CloudWatch cannot publish to a topic encrypted with
SNS's managed key, and it only carries the alarms' state. To encrypt it, pass your own key that lets
`cloudwatch.amazonaws.com` use it (`encryptionKey`).

`ServiceDashboard` is a service's dashboard: invocations, errors, duration and throttled requests of
its Lambdas, requests and latency of the API, queues and outbox, with links to its traces.

```ts
new ServiceDashboard(orders, 'Dashboard', { title: 'Orders', functions: [service], api, queues: [events], outboxes: [outbox] });
```

### makeDisposable

Makes a test environment disposable (a `Stage`, a stack or any construct): deleting it with
`cdk destroy` deletes everything, including what stores data, leaving nothing in the account. Never
in an environment with real data.

```ts
const dev = new Stage(app, 'dev', { env });
makeDisposable(dev);
```

- Everything is deleted with its stack (`RemovalPolicy.DESTROY`), even if a construct says it is
  kept.
- Buckets are emptied before being deleted, with all their versions (CDK's `autoDeleteObjects`).
- DynamoDB tables and Cognito user pools lose their deletion protection.
- KMS keys are deleted after 7 days, the minimum KMS accepts.
- Lambda functions without their own log group (like the one that empties the buckets) write to one
  of the stack, which is deleted after them. Otherwise Lambda creates one that nobody deletes.

It also works for what the project creates without the constructs. It is applied when the templates
are synthesized, so it does not matter whether it is called before or after creating the rest. Only
log groups can be left: those of the functions CDK creates to share values between regions
(`crossRegionReferences`, for example a certificate in us-east-1) and those of the project's custom
resources that have their own log group.

The `init` template uses it in the environments without `protect`.

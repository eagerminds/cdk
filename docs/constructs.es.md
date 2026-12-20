# Referencia de las piezas

[English](constructs.md) · Español

Cada pieza de `@eager-minds/cdk` es un *constructo* de AWS CDK: una clase que crea, juntos y bien
configurados, los recursos de AWS de una necesidad concreta. Aquí están todas, con sus opciones y
ejemplos. Si eres nuevo en CDK, empieza por la [guía](getting-started.es.md) y el [glosario](glossary.es.md).

```ts
import { ApiService, HttpApi, Table } from '@eager-minds/cdk';
```

## Principios

- **Sin estado en los constructos de código.** Las tablas, claves, buckets y grupos de usuarios van
  en un stack aparte, con protección contra borrado y retención (salvo en un entorno de prueba
  marcado con [`makeDisposable`](#makedisposable)). Los stacks de código se pueden recrear. Los
  constructos están pensados para que un stack de código apunte al de datos y nunca al revés: no hay
  referencias circulares.
- **Seguro por defecto.** Cifrado, mínimo privilegio, sin acceso público y registros activados. Para
  relajar algo hay que pedirlo explícitamente (por ejemplo, `deletionProtection: false`).
- **Lo que viene de un contrato no se repite a mano.** Las rutas salen del contrato OpenAPI y las
  reglas del bus, del contrato de eventos.
- **Lo que no se admite se rechaza al sintetizar**, con un mensaje que dice qué falta. Nunca se ignora.

## Ejemplo de reparto en stacks

```ts
const app = new App();
const certificates = new Stack(app, 'Certificates', { env: { region: 'us-east-1' } });
const core = new Stack(app, 'Core', { env, crossRegionReferences: true, terminationProtection: true });
const orders = new Stack(app, 'Orders', { env });

// Con estado (Core): datos, API compartido, bus, configuración.
const zone = HostedZone.fromLookup(core, 'Zone', { domainName: 'example.com' });
const table = new Table(core, 'OrdersTable', { timeToLiveAttribute: 'expiresAt', stream: true });
const api = new HttpApi(core, 'Api', { domain: { domainName: 'api.example.com', hostedZone: zone } });
const bus = new EventBus(core, 'Bus', { eventBusName: 'shop' });

// Sin estado (un stack por servicio): Lambdas, rutas, colas, Pipe, reglas y alarmas.
const service = new ApiService(orders, 'Api', { api, contract, tags: ['Orders'], entry: 'src/lambda.ts' });
table.grantReadWrite(service, { protectedPrefixes: ['AUDIT#'] });
new Outbox(orders, 'Outbox', { table, bus });
new AlarmNotifications(orders, 'Alarms', { emails: ['ops@example.com'] });
```

## Idioma de los mensajes

Los errores, avisos, descripciones de las alarmas y títulos de los paneles salen en inglés. Para
verlos en español, pon el contexto `@eager-minds/cdk:language` (`LANGUAGE_CONTEXT`) a `es`, en el
`context` de `cdk.json` o con `cdk synth -c @eager-minds/cdk:language=es`. Sin el contexto decide la
variable de entorno `EAGERMINDS_CDK_LANG` (`LANGUAGE_ENV`); sin ninguno de los dos, inglés. Códigos
como `ES`, `es-ES` o `es_ES.UTF-8` cuentan como `es`, y uno desconocido como no indicado.

Las funciones sin scope (`contentSecurityPolicy`, `apiCallEventPattern`, `readContract`…) reciben el
idioma como último argumento opcional. Las descripciones de los recursos (roles de IAM, reglas,
máquinas de estados) van siempre en inglés.

Un proyecto puede escribir sus propios mensajes igual, con `catalog`, que comprueba que los dos
idiomas tienen las mismas claves y argumentos:

```ts
const messages = catalog({
  en: { noEmails: 'alarmEmails: give at least one email address.' },
  es: { noEmails: 'alarmEmails: indica al menos un correo.' },
});
throw new Error(messages(scope).noEmails);
```

## Constructos

| Para qué | Constructos |
|---|---|
| Un API compartido y servicios con sus rutas sacadas del contrato OpenAPI | [`HttpApi`, `ApiService`, `NodeFunction`](#httpapi-y-apiservice) |
| Guardar datos | [`Table`](#table) |
| Ficheros que caducan, como las exportaciones | [`TemporaryFilesBucket`](#temporaryfilesbucket) |
| Trabajo en segundo plano | [`QueueConsumer`](#queueconsumer) |
| Publicar eventos de lo que pasa en un servicio | [`Outbox`](#outbox) |
| Recibir eventos de otros servicios y de otras cuentas | [`EventSubscriptions`, `EventForwarding`, `AcceptEventsFrom`](#eventsubscriptions-eventforwarding-y-accepteventsfrom) |
| Configuración que cambia sin desplegar | [`AppConfiguration`](#appconfiguration) |
| Firmar (licencias, tokens) | [`SigningKey`](#signingkey) |
| Enviar correo desde un dominio propio | [`MailIdentity`, `MailContactList`, `MailDnsRole`](#mailidentity-y-maildnsrole) |
| Inicio de sesión de personas y de aplicaciones | [`LoginPool`](#loginpool) |
| Webs estáticas y ficheros con CloudFront | [`SiteBucket`, `StaticSite`, `CloudFrontCertificate`](#sitebucket-staticsite-y-cloudfrontcertificate) |
| Registro de las llamadas a AWS de la cuenta | [`AccountTrail`, `apiCallEventPattern`](#accounttrail-y-apicalleventpattern) |
| Saber cuándo algo falla | [`AlarmNotifications`, `ServiceDashboard` y las alarmas de cada constructo](#alarmas-y-paneles) |
| Entornos de prueba que se borran enteros | [`makeDisposable`](#makedisposable) |

### HttpApi y ApiService

`HttpApi` es el HTTP API que comparten los servicios: dominio propio y certificado, mapeo de la
versión (`/v1`), CORS con los orígenes que se le den, límites de peticiones (por defecto, 100 por
segundo con ráfagas de 200) y registros de acceso en JSON. Su alarma recomendada salta con 5
respuestas 5xx en 5 minutos.

```ts
const api = new HttpApi(core, 'Api', {
  domain: { domainName: 'api.example.com', hostedZone: zone }, // o certificate: un certificado regional
  cors: { origins: ['https://shop.example.com'], allowHeaders: ['authorization', 'content-type', 'idempotency-key'] },
  throttle: { rateLimit: 200, burstLimit: 400 },
});
```

`api.url` es su dirección (`https://api.example.com/v1`, o la de API Gateway sin dominio propio) y
`api.origin` su origen, para la CSP de una web. `allowOrigins` añade orígenes a CORS que se conocen
después de crear el API, como el de una web del mismo stack (`site.url`).

`ApiService` añade un servicio a ese API: una Lambda y una ruta por cada operación del contrato que
tenga sus tags. Lee el contrato en JSON o YAML (por ejemplo, el `openapi.json` de la librería que
genera apifirst) y **falla si una ruta ya la tiene otro servicio**, si no hay operaciones con esos
tags o si una ruta no cabe en API Gateway (un parámetro que no ocupa un segmento entero, `TRACE`…).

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

- La Lambda (`NodeFunction`) es Node 26 en arm64, empaquetada con esbuild en ESM, con su propio rol,
  que solo puede escribir en su grupo de registros y enviar trazas a X-Ray. Los permisos y las
  variables de entorno se le dan explícitamente.
- Registros en JSON con nivel (`logLevel`, por defecto `INFO`) y retención de un mes.
- Capas opcionales de AppConfig y de OpenTelemetry (ADOT o Application Signals). Sus ARN cambian de
  versión con frecuencia, así que se pasan siempre: no hay versiones fijas en la librería.
- Concurrencia reservada (`reservedConcurrency`) o aprovisionada (`provisionedConcurrency`, que crea
  el alias `live` y es lo que invoca el API).
- Una sola integración y un solo permiso de invocación para todo el API: un permiso por ruta llenaría
  la política de la Lambda en un servicio con muchas operaciones.
- Con `authorizer`, el autorizador se pone solo en las operaciones que piden autenticación en el
  contrato. Por defecto no hay: el servicio comprueba los tokens.
- Alarmas recomendadas: errores, peticiones limitadas y duración p95 (por defecto, el 80 % del tiempo
  máximo). `routeLatencyAlarms` añade alarmas de latencia p95 por ruta, con una métrica sacada de los
  registros de acceso: no hace falta activar las métricas detalladas del API, que se cobran por ruta.
- Las rutas pueden ir en el stack del servicio aunque el API esté en otro.

### Table

DynamoDB bajo demanda con clave `PK`/`SK`, los índices que se pidan, recuperación a un momento dado
(35 días), protección contra borrado, retención, TTL y Streams opcionales.

```ts
const table = new Table(core, 'Orders', {
  timeToLiveAttribute: 'expiresAt',
  stream: true, // para Outbox
  indexes: [{ name: 'GSI1', partitionKey: 'GSI1PK', sortKey: 'GSI1SK' }],
});
table.grantRead(reader);
table.grantReadWrite(service, { protectedPrefixes: ['AUDIT#'] });
```

`protectedPrefixes` deniega al rol modificar o borrar (`UpdateItem`, `DeleteItem`, `BatchWriteItem`,
PartiQL) los elementos cuya clave de partición empieza por el prefijo, con una condición de IAM sobre
`dynamodb:LeadingKeys`. Puede añadirlos y leerlos. IAM no distingue un `PutItem` que añade de uno que
sobrescribe: el servicio tiene que añadir con `attribute_not_exists(PK)`.

En un entorno de prueba, [`makeDisposable`](#makedisposable) borra la tabla con su stack. Una por una
también se puede relajar: `deletionProtection: false`, `pointInTimeRecovery: false`,
`removalPolicy: RemovalPolicy.DESTROY`.

### TemporaryFilesBucket

Bucket donde varios servicios dejan ficheros, otro se entera de cada uno y da enlaces firmados para
descargarlos, y los ficheros se borran solos pasado un tiempo. Por ejemplo, las exportaciones de
datos: `exports/{exportId}/{servicio}.json`. Va en el stack con estado: privado, cifrado (SSE-S3, o
KMS con `encryptionKey`), sin acceso público, solo TLS 1.2 o superior y sin versiones, porque lo que
caduca tiene que borrarse de verdad.

```ts
// Con estado
const exportsBucket = new TemporaryFilesBucket(core, 'Exports', { expirations: [{ prefix: 'exports/', days: 8 }] });

// En el stack de cada servicio
exportsBucket.grantWrite(orders, 'exports/*/orders.json'); // solo su propio fichero
exportsBucket.grantWrite(customers, 'exports/*/customers.json');
exportsBucket.grantRead(exporter, 'exports/'); // firma los enlaces de descarga
exportsBucket.grantDelete(exporter, 'exports/'); // borrar, con ListBucket en el prefijo
exportsBucket.notifyObjectCreated(exportsQueue, { prefix: 'exports/', suffix: '.json' }); // un QueueConsumer o cualquier cola
```

- `expirations` crea una regla de ciclo de vida por prefijo. S3 cuenta los días desde que se crea el
  fichero, redondeando a la medianoche UTC siguiente, y lo borra poco después (deja de cobrarlo
  desde que caduca). Las subidas por partes sin terminar se borran al día.
- Los permisos van por prefijo (`exports/`) o, si llevan `*`, por patrón de claves. Escribir da
  `s3:PutObject` y `s3:AbortMultipartUpload`. Leer da `s3:GetObject`. Borrar da `s3:DeleteObject` y
  `s3:ListBucket` limitado a ese prefijo, para listar lo que hay que borrar.
- Un enlace firmado vale lo que valen los permisos de quien lo firma, y caduca cuando caducan sus
  credenciales aunque se pida más tiempo. En una Lambda eso son unas horas.
- **Los avisos van por EventBridge**, no con las notificaciones de S3. El bucket envía sus eventos al
  bus `default` y `notifyObjectCreated` crea, en el stack de la cola, una regla filtrada por prefijo y
  sufijo. Con las notificaciones de S3 el bucket tendría que apuntar a la cola de cada servicio, lo que
  crea una referencia circular entre stacks. Además, S3 no admite dos notificaciones con prefijos que
  se solapan. El mensaje que llega a la cola es el evento `Object Created` de EventBridge, no
  `Records[]` de S3: la clave, sin codificar, va en `detail.object.key` y el tamaño en
  `detail.object.size`.

### QueueConsumer

Cola SQS cifrada con su DLQ (5 entregas por defecto, `maxReceiveCount`) y la Lambda que la procesa con
respuesta parcial por lotes (`ReportBatchItemFailures`). El tiempo de invisibilidad es seis veces el
del consumidor, como recomienda AWS. Alarmas: mensajes en la DLQ, mensajes atascados más de 15 minutos
y las de la Lambda.

```ts
const events = new QueueConsumer(orders, 'Events', {
  consumer: { entry: 'services/orders/src/entry/consumer.ts', timeout: Duration.seconds(30) },
  maxReceiveCount: 3,
});
```

Los eventos llegan desde las suscripciones del contrato (`EventSubscriptions`), los avisos de un
bucket (`TemporaryFilesBucket.notifyObjectCreated`), los de SES (`MailIdentity.notifyFeedback`) o
una regla propia del bus `default` con `eventRules` (o `addEventRule`), con la política de la cola
que se lo permite a esa regla:

```ts
const webhooks = new QueueConsumer(payments, 'Webhooks', {
  consumer: {
    entry: 'services/payments/src/entry/webhooks.ts',
    // SecureString con su clave: ssm:GetParameter y kms:Decrypt solo a través de Parameter Store
    secureParameters: [{ parameter: '/payments/provider/api-key', key: paramsKey }],
  },
  maxConcurrency: 5, // no pasar del ritmo del servicio externo
  eventRules: [{ eventPattern: { source: ['aws.s3'], detailType: ['Object Created'] } }],
});
```

Con una clave KMS propia (`encryptionKey`) de este stack, su política deja cifrar a EventBridge; si
es importada, avisa al generar para que la política la cambie quien la gestiona.

### Outbox

Publica en EventBridge lo que el servicio escribe en su tabla, en la misma transacción que el cambio,
sin código propio. Un EventBridge Pipe lee el Stream de la tabla y se queda con los elementos recién
insertados cuya clave empieza por el prefijo (por defecto, `OUTBOX#` en `PK`). Se los da a una máquina
de Step Functions Express, definida en JSONata, que los publica con una llamada a `PutEvents` por lote.

¿Por qué una máquina de estados? Un Pipe no sabe convertir un atributo de texto con JSON en un
objeto: el `detail` llegaría al bus como texto. `PutEvents` recibe `Detail` como texto y publica ese
JSON como objeto, que es lo que se quiere. Si EventBridge rechaza algún evento, la máquina falla, el
Pipe reintenta el lote (partiéndolo en dos) y, al agotar los reintentos, lo deja en la DLQ.

```ts
new Outbox(orders, 'Outbox', { table, bus });
```

Formato por defecto de un elemento:

| Atributo | Valor | Va a |
|---|---|---|
| `PK` / `SK` | `OUTBOX#{eventId}` / `EVENT` | Filtro del Pipe |
| `source` | Servicio que publica | `source` |
| `detailType` | Nombre del evento | `detail-type` |
| `detail` | Texto JSON `{ "meta": …, "data": … }` | `detail`, como objeto |
| `expiresAt` | TTL | — |

La plantilla se puede cambiar:

```ts
new Outbox(stack, 'Outbox', {
  table,
  bus,
  prefix: 'EVT#',
  template: {
    source: OutboxField.value('shop.orders'),
    detailType: OutboxField.attribute('eventType'),
    detail: OutboxDetail.fromAttributes({ orderId: 'orderId' }), // o OutboxDetail.jsonAttribute('payload')
  },
});
```

El Pipe empieza por lo más antiguo del Stream (`TRIM_HORIZON`): si se recrea, no pierde eventos, a
cambio de poder repetir alguno. Los consumidores tienen que ser idempotentes. Alarmas: mensajes en la
DLQ, fallos del Pipe y fallos al publicar.

### EventSubscriptions, EventForwarding y AcceptEventsFrom

`EventSubscriptions` lee el `subscriptions.json` que genera contractfirst (formato
`contractfirst/subscriptions/v1`) y crea, para una aplicación, una regla en el bus por cada evento que
recibe, filtrada por `detail-type` y por el `source` de quien lo envía, hacia su cola. Falla al
sintetizar si el fichero nombra una aplicación o un evento que no existe, o si el emisor no lo envía.

```ts
new EventSubscriptions(orders, 'Subscriptions', {
  bus,
  subscriptions: 'node_modules/@acme/events/subscriptions.json',
  application: 'orders',
  queue: events, // un QueueConsumer o cualquier cola
  source: (app) => `acme.${app}`,
});
```

`EventForwarding` reenvía eventos a buses de otras cuentas, filtrados por un campo del evento, y
**solo entre entornos equivalentes**: cada destino recibe en su cuenta del entorno indicado, y un
destino sin cuenta para ese entorno no recibe nada.

```ts
new EventForwarding(core, 'Products', {
  bus,
  environment: 'dev',
  field: 'meta.productIds',
  subscriptions: { document: subscriptionsFile, application: 'products', source: (app) => `acme.${app}` },
  destinations: [{ id: 'tienda', accounts: { dev: '111111111111', pre: '222222222222', prod: '333333333333' } }],
});
```

En la cuenta de destino, `AcceptEventsFrom` deja que la cuenta del mismo entorno envíe eventos a su bus
(también el `default`), opcionalmente solo con ciertos `source`.

```ts
const defaultBus = EventBus.fromEventBusName(productStack, 'Default', 'default');
new AcceptEventsFrom(productStack, 'Central', { bus: defaultBus, account: centralAccount, sources: ['acme.products'] });
```

### AppConfiguration

Aplicación de AppConfig con sus entornos y perfiles alojados, cada uno con su validador JSON Schema.

```ts
const config = new AppConfiguration(core, 'Config', {
  applicationName: 'tienda',
  environments: { production: { monitors: [errorsAlarmArn] } },
  profiles: {
    catalog: { schema: 'config/catalog.schema.json', initialContent: 'config/catalog.json' },
    campaigns: { schema: 'config/campaigns.schema.json', initialContent: [], strategy: 'immediate' },
  },
});
config.profile('catalog').grantRead(service);
config.profile('campaigns').grantWrite(backoffice); // versiones y despliegue inmediato
```

- Dos estrategias. **Gradual** (por defecto 20 % cada paso, 10 minutos y 10 de horneado), que se
  revierte sola si salta una alarma del entorno (`monitors` o `addMonitor`, también por ARN). E
  **inmediata**, que no espera ni hornea: las predefinidas de AWS hornean al menos 10 minutos y un
  cambio del backoffice tiene que llegar en segundos.
- `initialContent` crea la primera versión y la despliega al crear el perfil (con la estrategia
  inmediata), para que la extensión de AppConfig tenga algo que leer desde el principio. Esa versión
  se conserva aunque se quite del stack, porque la aplicación puede borrar versiones antiguas. Si una
  aplicación escribe el perfil, no cambies el fichero después: una versión nueva desplegada por CDK
  pisaría lo guardado.
- Los despliegues de un mismo entorno se encadenan: AppConfig solo admite uno a la vez.
- `grantWrite` da crear, listar, leer y borrar versiones del perfil, iniciar su despliegue con una
  estrategia dada y consultar los despliegues del entorno (para esperar al que esté en curso).
- `extensionPath(entorno)` da la ruta para `AWS_APPCONFIG_EXTENSION_PREFETCH_LIST`.

### SigningKey

Clave KMS asimétrica Ed25519 (`ECC_NIST_EDWARDS25519`) para firmar, con 30 días de espera para
borrarla y retención. Cualquiera de la cuenta puede leer la clave pública. Solo los roles indicados
pueden firmar: la política de la clave deniega `kms:Sign` a cualquier otro, aunque tenga permiso en
IAM.

```ts
const key = new SigningKey(core, 'LicenseKey', {
  alias: 'license-signing',
  signers: [`arn:aws:iam::${account}:role/orders-*`], // roles de otros stacks, por ARN
});
key.grantSign(ordersRole); // en su stack: el permiso de IAM
```

Un rol del mismo stack que reciba `grantSign` se añade solo a los firmantes. Uno de otro stack tiene
que estar en `signers`: añadirlo a la política crearía una referencia circular.

### MailIdentity y MailDnsRole

Identidad de dominio de SES con DKIM, *MAIL FROM* (`mail.<dominio>`) y el registro DMARC (por
defecto, `p=quarantine`; `dmarc: false` si el dominio ya tiene uno). Los registros se crean en una
zona de esta cuenta o de otra.

```ts
// Zona en esta cuenta
new MailIdentity(core, 'Mail', { domain: 'example.com', zone, feedback: { queue: bounces } });

// Zona en la cuenta del producto, con un rol de esa cuenta
new MailIdentity(core, 'ProductMail', {
  domain: 'acme.com',
  zone: { hostedZoneId: 'Z123', roleArn: 'arn:aws:iam::222222222222:role/mail-dns' },
});

// En la cuenta del producto: el rol, que solo puede tocar esos registros
new MailDnsRole(productStack, 'MailDns', { hostedZone, trustedAccount: centralAccount, roleName: 'mail-dns' });
```

`feedback` crea un conjunto de configuración, con supresión de rebotes y quejas, que envía las
entregas, los rebotes, las quejas y las bajas de las listas (`DELIVERY`, `BOUNCE`, `COMPLAINT` y
`SUBSCRIPTION`; otros con `events`) a una cola (a través de un tema de SNS, sin envoltorio) o al bus
`default` (SES no admite otro). Desde el bus, `notifyFeedback` los lleva a la cola de un servicio con
una regla en el stack de la cola, filtrada por el conjunto de configuración.

```ts
const mail = new MailIdentity(core, 'Mail', {
  domain: 'example.com',
  zone,
  feedback: { bus: EventBus.fromEventBusName(core, 'DefaultBus', 'default') },
  contactList: {
    contactListName: 'example', // SES admite una lista por cuenta y región
    topics: products.map((product) => ({ name: product.id, displayName: product.name })), // OPT_OUT por defecto
  },
});
mail.notifyFeedback(sesEvents);     // el QueueConsumer del servicio de avisos
mail.grantSendEmail(sender);        // ses:SendEmail con la identidad, el conjunto y la lista
mail.grantManageContacts(sender);   // GetContact, CreateContact, UpdateContact y DeleteContact
```

La lista de contactos se conserva al borrar el stack (guarda las bajas). Con varias identidades en
la cuenta, crea la lista una vez con `MailContactList` y pásala en `contactList`.

### LoginPool

Grupo de usuarios de Cognito (plan Essentials) con inicio de sesión gestionado y un estilo de marca
por aplicación, Google y Apple opcionales, llaves de acceso y TOTP, tokens de renovación que rotan,
triggers y protección contra borrado.

```ts
const login = new LoginPool(core, 'People', {
  domain: { domainName: 'login.example.com', certificate, hostedZone: zone }, // certificado en us-east-1
  email: { from: 'no-reply@example.com', fromName: 'Example' },
  google: { clientId, clientSecret: SecretValue.secretsManager('google') },
  triggers: { preTokenGeneration: preTokenArn, postConfirmation: postConfirmationArn },
  resourceServers: [{ identifier: 'orders', scopes: [{ name: 'orders.read', description: 'Leer pedidos' }] }],
});
login.addApplicationsFromFile('infra/products/acme.yaml');
service.addEnvironment('CLIENTS', login.clientsJson());
preSignUp.addEnvironment('LINK_CLIENTS', login.linkClientsJson()); // trigger de otro stack
login.grantManageUsers(customers);
```

Las aplicaciones (app clients) se leen de ficheros JSON o YAML, por ejemplo uno por producto:

```yaml
product: acme               # null o ausente si no son de un producto
baseUrl: https://acme.com   # para completar las direcciones relativas
applications:
  - id: web
    platform: WEB           # WEB, MACOS, IOS, IPADOS, ANDROID, WINDOWS, LINUX o SERVER
    callbackUrls: [/auth/callback]
    logoutUrls: [/]
    branding:               # opcional: estilo del inicio de sesión gestionado
      settings: branding/acme.json
      assets: [{ category: PAGE_HEADER_LOGO, colorMode: LIGHT, file: branding/logo.svg }]
  - id: link                # vincular Google o Apple a una cuenta que ya existe
    platform: WEB
    providers: [google, apple] # por defecto, todos los del grupo (cognito, google y apple)
    link: true                # va en LINK_CLIENTS
    scopes: [openid, email]
    callbackUrls: [/security/link]
    logoutUrls: [/security/link]
  - id: backend             # credenciales de aplicación, sin persona
    platform: SERVER
    clientCredentials: true
    scopes: [orders/orders.read]
```

Una marca sin ajustes ni imágenes usa los valores de Cognito. Las imágenes necesitan los ajustes:
Cognito no las admite con sus valores, así que se rechazan al generar.

Un fichero con otro formato (por ejemplo, el registro de productos de un proyecto, con otras claves)
se lee pasando un conversor: `addApplicationsFromFile(file, (doc) => ({ product, applications }))`.

- Por aplicación devuelve su identificador de cliente con el producto y la plataforma de su fichero.
  `clientsJson()` (`{ clientId: producto }`, con `null` sin producto) y `clientPlatformsJson()` los dan
  como JSON para las variables de entorno, y `linkClientsJson()` la lista de las marcadas con `link`;
  `clientEnvironment()` da los tres (`CLIENTS`, `CLIENT_PLATFORMS` y `LINK_CLIENTS`). Se calculan al
  generar, así que incluyen las aplicaciones registradas después de pedirlos.
- `LINK_CLIENTS` es para el trigger de prealta, que tiene que ser de otro stack (por ARN): una Lambda
  del mismo stack que lee los identificadores de cliente sería una referencia circular.
- El trigger de generación de tokens va en su versión 2 (`V2_0`, que pide Essentials). Un trigger del
  mismo stack recibe el permiso de invocación solo. Uno de otro stack se pasa por ARN y el permiso se
  da en su stack con `login.allowInvoke(fn)`, sin referencia circular.
- `grantManageUsers` da consultar (`AdminGetUser`), cerrar sus sesiones (`AdminUserGlobalSignOut`),
  desactivar y activar (`AdminDisableUser`, `AdminEnableUser`), borrar (`AdminDeleteUser`) y vincular
  un proveedor (`AdminLinkProviderForUser`).
- `variant: 'admins'`: sin registro abierto ni Google ni Apple, y segundo factor obligatorio (TOTP o
  una llave de acceso que verifica al usuario).

### SiteBucket, StaticSite y CloudFrontCertificate

`SiteBucket` (en el stack con estado) es un bucket privado, cifrado, con versiones y solo TLS, que
deja leer a las distribuciones de CloudFront de la cuenta sin apuntar a ninguna. Así `StaticSite`
puede ir en un stack aparte sin referencias circulares.

`StaticSite` es CloudFront con Origin Access Control, TLS 1.2 o superior, HTTP/3, cabeceras de
seguridad (CSP, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) y `noindex`
opcional. En una SPA, una función de CloudFront sirve `index.html` en cualquier ruta sin extensión.

```ts
// Certificados (us-east-1)
const cert = new CloudFrontCertificate(certificates, 'Web', { domainName: 'account.example.com', hostedZone: zone });

// Con estado
const account = new SiteBucket(core, 'Account');
const media = new SiteBucket(core, 'Media', { uploadOrigins: ['https://admin.example.com'], allowCloudFrontList: true });
media.grantUpload(backoffice, 'images/');

// Sin estado (stack con crossRegionReferences: true)
new StaticSite(web, 'Account', { bucket: account, domainName: 'account.example.com', certificate: cert.certificate, hostedZone: zone, noIndex: true });
new StaticSite(web, 'Media', { bucket: media, spa: false, domainName: 'media.example.com', certificate: mediaCert.certificate, hostedZone: zone });
```

- `spa: false` es la variante para ficheros (por ejemplo, `media`).
- `uploadOrigins` añade CORS para subir con enlaces firmados desde esos orígenes.
- `grantUpload(rol, prefijo)` da subir y consultar en un prefijo. Consultar incluye `s3:ListBucket`:
  sin él, S3 responde `403` en lugar de `404` a un fichero que no existe. `allowCloudFrontList` hace lo
  mismo para CloudFront.
- CloudFront exige el certificado en `us-east-1`: `StaticSite` falla si sabe que está en otra región,
  y `CloudFrontCertificate` solo se puede crear en un stack de esa región.

La CSP por defecto solo admite recursos del mismo origen. `contentSecurityPolicy` suma los orígenes
de cada directiva (o es el texto entero), y rechaza los que admiten cualquiera (`*`, `https:`):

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
    directory: 'apps/account/dist',          // compilada antes de generar
    config: {                                // config.json del entorno, sin caché
      apiUrl: 'https://api.example.com/v1',
      issuer: login.userPool.userPoolProviderUrl,
      clientId: login.application(null, 'account').clientId,
    },
  },
});
```

`content` sube la web al desplegar: los ficheros con hash (`immutable`, por defecto `assets/*`) con
caché de un año y sin borrar los de versiones anteriores; el `config.json` del entorno sin caché
(tampoco en CloudFront), para que la misma compilación valga para todos los entornos; y el resto,
revalidado en cada visita, con una invalidación de CloudFront. En el backoffice, `media.uploadOrigin`
es el origen de las subidas con enlaces firmados para `connectSrc`.

### AccountTrail y apiCallEventPattern

Las llamadas a un servicio de AWS (por ejemplo, las que hace una persona a Cognito con su token)
llegan al bus `default` como «AWS API Call via CloudTrail» si la cuenta tiene un registro de
CloudTrail. `AccountTrail` lo crea, en el stack con estado: eventos de administración de escritura
(`readEvents` para los de lectura), multirregión, con validación de los ficheros, en un bucket privado
y cifrado que los borra a los 365 días (`retentionDays`). Si la cuenta ya tiene uno (por ejemplo, el
de la organización), no lo crees: los eventos ya llegan.

`apiCallEventPattern` da el patrón de unas llamadas para la regla de la cola de un servicio:

```ts
new AccountTrail(core, 'Trail');
customers.addEventRule('CognitoChanges', {
  eventPattern: apiCallEventPattern({
    service: 'cognito-idp',
    eventNames: ['ChangePassword', 'VerifyUserAttribute', 'SetUserMFAPreference', 'CompleteWebAuthnRegistration'],
  }),
});
```

Las llamadas con el token de la persona traen su `sub` en `additionalEventData`: compruébalo en
desarrollo con las llamadas que use cada servicio.

### Alarmas y paneles

Cada constructo crea sus alarmas recomendadas y las expone en `alarms` (con `alarms: false` no se
crean): errores, peticiones limitadas y duración de las Lambdas, mensajes en las DLQ, mensajes
atascados, fallos de un Pipe y de la publicación, respuestas 5xx y latencia de una ruta.

`AlarmNotifications` recoge todas las alarmas de un stack, también las que se creen después, y las
envía por email (SNS), también cuando vuelven a estar bien.

```ts
new AlarmNotifications(orders, 'Alarms', { emails: ['ops@example.com'] });
// o un tema compartido: { topic }
```

El tema que crea no se cifra por defecto: CloudWatch no puede publicar en un tema cifrado con la clave
gestionada de SNS y solo lleva el estado de las alarmas. Para cifrarlo, pasa una clave propia que
permita usarla a `cloudwatch.amazonaws.com` (`encryptionKey`).

`ServiceDashboard` es el panel de un servicio: llamadas, errores, duración y peticiones limitadas de
sus Lambdas, peticiones y latencia del API, colas y bandeja de salida, con enlaces a sus trazas.

```ts
new ServiceDashboard(orders, 'Dashboard', { title: 'Pedidos', functions: [service], api, queues: [events], outboxes: [outbox] });
```

### makeDisposable

Hace desechable un entorno de prueba (un `Stage`, un stack o cualquier constructo): al borrarlo con
`cdk destroy` se borra todo, también lo que guarda datos, sin dejar nada en la cuenta. Nunca en un
entorno con datos de verdad.

```ts
const dev = new Stage(app, 'dev', { env });
makeDisposable(dev);
```

- Todo se borra con su stack (`RemovalPolicy.DESTROY`), aunque una pieza diga que se conserva.
- Los buckets se vacían antes de borrarlos, con todas sus versiones (el `autoDeleteObjects` de CDK).
- Las tablas de DynamoDB y los grupos de usuarios de Cognito, sin protección contra borrado.
- Las claves KMS se borran a los 7 días, el mínimo que admite KMS.
- Las funciones Lambda sin grupo de logs propio (como la que vacía los buckets) escriben en uno del
  stack, que se borra después de ellas. Si no, Lambda crea uno que nadie borra.

Vale también para lo que el proyecto crea sin las piezas. Se aplica al generar las plantillas, así que
da igual llamarlo antes o después de crear lo demás. Solo pueden quedar grupos de logs: los de las
funciones que CDK crea al compartir valores entre regiones (`crossRegionReferences`, por ejemplo un
certificado en us-east-1) y los de recursos personalizados (*custom resources*) del proyecto que tengan
su propio grupo de logs.

La plantilla de `init` lo usa en los entornos sin `protect`.

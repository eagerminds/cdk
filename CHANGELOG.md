# Cambios

Este proyecto sigue el [versionado semántico](https://semver.org/lang/es/).

## 0.1.0

Primera versión de `@eager-minds/cdk`: constructos de AWS CDK seguros por defecto y una plantilla
para empezar proyectos sin conocer AWS. Licencia Apache 2.0; se publica en npmjs desde la CI de
[eagerminds/ci-cd](https://github.com/eagerminds/ci-cd) y se instala sin token.

### Para empezar

- `npx @eager-minds/cdk init <carpeta>` crea un proyecto con una web y un API de ejemplo, sus
  entornos en un solo fichero de configuración (el de pruebas se borra entero; el de producción
  conserva los datos), pruebas, CI y una guía paso a paso.
- Documentación para quien no conoce AWS: guía para empezar, glosario y referencia de las piezas.

### Piezas

- **API y servicios:** `HttpApi`, `ApiService` y `NodeFunction`. Un API compartido y servicios con
  sus rutas sacadas del contrato OpenAPI; CORS con orígenes que se conocen después
  (`allowOrigins`) y parámetros SecureString con su clave KMS (`secureParameters`).
- **Datos:** `Table` (DynamoDB con las protecciones de una tabla con datos y prefijos protegidos con
  `dynamodb:LeadingKeys`) y `TemporaryFilesBucket` (ficheros que caducan, con permisos por prefijo y
  avisos por EventBridge).
- **Colas y eventos:** `QueueConsumer` (SQS con DLQ y una Lambda con respuesta parcial por lotes),
  `Outbox` (bandeja de salida con EventBridge Pipes y Step Functions Express),
  `EventSubscriptions`, `EventForwarding` y `AcceptEventsFrom` (reglas del bus desde
  `subscriptions.json` de contractfirst y reenvío entre cuentas del mismo entorno).
- **Configuración y claves:** `AppConfiguration` (AppConfig con JSON Schema y despliegue gradual con
  marcha atrás) y `SigningKey` (clave KMS Ed25519 que solo firman los roles indicados).
- **Correo:** `MailIdentity`, `MailContactList` y `MailDnsRole`. SES con DKIM, *MAIL FROM* y DMARC,
  también en zonas de otra cuenta; entregas, rebotes, quejas y bajas al bus de eventos, y lista de
  contactos con un tema por producto.
- **Inicio de sesión:** `LoginPool`. Cognito Essentials con inicio de sesión gestionado,
  aplicaciones desde ficheros, Google y Apple opcionales, llaves de acceso y tokens que rotan.
- **Webs:** `SiteBucket`, `StaticSite` y `CloudFrontCertificate`. Webs estáticas en CloudFront con
  su dirección (`url`), el `config.json` de cada entorno y una CSP construida con los orígenes de
  cada directiva.
- **Vigilancia y auditoría:** `AlarmNotifications` (alarmas por correo), `ServiceDashboard` (panel
  por servicio), `AccountTrail` (CloudTrail de la cuenta) y `apiCallEventPattern` (las llamadas a
  AWS como eventos para una cola).
- **Entornos de prueba:** `makeDisposable`. Todo lo de un entorno se borra con sus stacks: los
  buckets se vacían, las tablas, los grupos de usuarios y las claves pierden su protección, y las
  Lambdas de CDK escriben en grupos de logs que se borran con ellos.

### Calidad

- Sin APIs obsoletas de `aws-cdk-lib`.
- Probada con y sin los *feature flags* recomendados de CDK.
- Comprobada con las reglas de AWS Solutions de cdk-nag; las excepciones están justificadas.

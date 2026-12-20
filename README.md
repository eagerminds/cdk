# @eager-minds/cdk

Piezas para montar la infraestructura de una aplicación en AWS sin tener que conocer cada servicio
de AWS: una web con su dominio, un API, tablas, colas, inicio de sesión, correo, alarmas… Cada pieza
viene ya segura (cifrado, permisos mínimos, copias de seguridad, alarmas), así que un proyecto solo
dice qué necesita y la librería decide cómo hacerlo bien.

Está hecha sobre [AWS CDK](https://aws.amazon.com/cdk/), la herramienta de AWS para describir la
infraestructura con código en lugar de crearla a mano en la consola. Si alguna palabra no te suena,
está en el [glosario](docs/conceptos.md).

## Empezar un proyecto

```bash
npx @eager-minds/cdk init mi-proyecto
```

Crea un proyecto con una web y un API de ejemplo, con un entorno de pruebas y otro de producción,
listo para desplegar. Su README explica, paso a paso, cómo desplegarlo y cambiarlo. Lo que necesitas
antes está en la [guía para empezar](docs/empezar.md).

## Qué piezas hay

| Necesito… | Pieza |
|---|---|
| Una web, también una SPA (React, Vue, Angular…), con HTTPS y mi dominio | `StaticSite`, `SiteBucket`, `CloudFrontCertificate` |
| Un API cuyas rutas salen de su contrato OpenAPI | `HttpApi`, `ApiService` |
| Una función que ejecuta código (Lambda) | `NodeFunction` |
| Guardar datos | `Table` |
| Hacer trabajo en segundo plano | `QueueConsumer` |
| Que los servicios se avisen de lo que pasa (eventos) | `Outbox`, `EventSubscriptions`, `EventForwarding`, `AcceptEventsFrom` |
| Que las personas inicien sesión (con contraseña, Google, Apple o llaves de acceso) | `LoginPool` |
| Enviar correo desde mi dominio y gestionar las bajas | `MailIdentity`, `MailContactList`, `MailDnsRole` |
| Ficheros que se borran solos, como las exportaciones | `TemporaryFilesBucket` |
| Cambiar la configuración sin desplegar | `AppConfiguration` |
| Firmar licencias o tokens | `SigningKey` |
| Enterarme cuando algo falla | `AlarmNotifications`, `ServiceDashboard` |
| Un registro de lo que se hace en la cuenta | `AccountTrail` |
| Un entorno de prueba que se borre entero, sin dejar nada | `makeDisposable` |

## Documentación

- [Guía para empezar](docs/empezar.md): de cero a una web y un API en AWS.
- [Glosario](docs/conceptos.md): las palabras de AWS y de CDK, sin tecnicismos.
- [Referencia de las piezas](docs/piezas.md): qué hace cada una, sus opciones y ejemplos.
- [Desarrollo de la librería](docs/desarrollo.md): pruebas, la plantilla de proyecto, CI y
  publicación.

## Requisitos

- Node.js 26. El paquete es ESM, con tipos de TypeScript.
- `aws-cdk-lib` 2 (2.278 o posterior) y `constructs` 10, que la plantilla ya instala.

## Licencia

[Apache 2.0](LICENSE). Para informar de una vulnerabilidad, ver [SECURITY.md](SECURITY.md).

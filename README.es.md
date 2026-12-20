# @eager-minds/cdk

[English](README.md) · Español

Piezas para montar la infraestructura de una aplicación en AWS sin tener que conocer cada servicio
de AWS: una web con su dominio, un API, tablas, colas, inicio de sesión, correo, alarmas… Cada pieza
viene ya segura (cifrado, permisos mínimos, copias de seguridad, alarmas), así que un proyecto solo
dice qué necesita y la librería decide cómo hacerlo bien.

Está hecha sobre [AWS CDK](https://aws.amazon.com/cdk/), la herramienta de AWS para describir la
infraestructura con código en lugar de crearla a mano en la consola. Si alguna palabra no te suena,
está en el [glosario](docs/glossary.es.md).

## Empezar un proyecto

```bash
npx @eager-minds/cdk init mi-proyecto --lang es
```

Crea un proyecto de infraestructura con un entorno de pruebas y otro de producción, listo para
desplegar: le dices dónde están tu web y tu API en un solo fichero de configuración. Con
`--example` trae además una web, un API y un servicio de ejemplo para probarlo todo, y con
`--lang es` (también `-lang es`, `-lang=es` o `-es`) la salida, los mensajes del proyecto y su guía
van en español. Su README explica, paso a paso, cómo desplegarlo y cambiarlo. Lo que necesitas antes
está en la [guía para empezar](docs/getting-started.es.md).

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

## Mensajes en inglés y en español

Los errores, avisos, descripciones de las alarmas y títulos de los paneles de la librería salen en
inglés. Para verlos en español, pon el contexto `@eager-minds/cdk:language` a `es` (en `cdk.json`, o
con `cdk synth -c @eager-minds/cdk:language=es`) o la variable de entorno `EAGERMINDS_CDK_LANG=es`.

## Documentación

- [Guía para empezar](docs/getting-started.es.md): de cero a una web y un API en AWS.
- [Glosario](docs/glossary.es.md): las palabras de AWS y de CDK, sin tecnicismos.
- [Referencia de las piezas](docs/constructs.es.md): qué hace cada una, sus opciones y ejemplos.
- [Desarrollo de la librería](docs/development.es.md): pruebas, la plantilla de proyecto, CI y
  publicación.

## Requisitos

- Node.js 26. El paquete es ESM, con tipos de TypeScript.
- `aws-cdk-lib` 2 (2.278 o posterior) y `constructs` 10, que la plantilla ya instala.

## Licencia

[Apache 2.0](LICENSE). Para informar de una vulnerabilidad, ver [SECURITY.es.md](SECURITY.es.md).

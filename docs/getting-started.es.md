# Guía para empezar

[English](getting-started.md) · Español

Esta guía lleva de cero a una web y un API funcionando en AWS, con un entorno de pruebas y otro de
producción. No hace falta saber de AWS: los pasos dicen qué hacer y por qué. Las palabras nuevas
están en el [glosario](glossary.es.md).

## Qué vas a tener

```text
          tu ordenador                                AWS (una cuenta por entorno)
┌─────────────────────────────┐   npm run deploy   ┌─────────────────────────────────────┐
│ config/environments.ts      │ ─────────────────► │ web: CloudFront + S3 (tu dominio)   │
│   web: tu web compilada     │                    │ API: API Gateway + Lambda           │
│   api: contrato + servicios │                    │ alarmas por correo                  │
│ infra/ (qué se crea)        │                    │                                     │
└─────────────────────────────┘                    └─────────────────────────────────────┘
```

Todo está en ficheros: la configuración de cada entorno y lo que se crea en AWS. La web y los
servicios viven en sus propios repositorios; el proyecto apunta a lo que publican. Un comando lo
crea o lo actualiza todo, así que dos entornos son siempre iguales y un cambio se revisa como
cualquier otro código.

## 1. Lo que necesitas (una sola vez)

| Qué | Para qué | Cómo |
|---|---|---|
| Una cuenta de AWS y acceso a ella | Donde se crea todo | Pide un usuario a quien gestione las cuentas; en tu ordenador, [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) y `aws configure sso` |
| Node.js 26 | Ejecuta CDK y las pruebas | [nodejs.org](https://nodejs.org) o [mise](https://mise.jdx.dev) |

La librería está en [npmjs](https://www.npmjs.com/package/@eager-minds/cdk): se instala sin cuentas
ni tokens.

## 2. Crea el proyecto

```bash
npx @eager-minds/cdk init mi-proyecto --example --lang es
```

El nombre va en minúsculas, con números y guiones: es el prefijo de todo lo que se crea en AWS.
`--example` añade una web, un API y un servicio de ejemplo, para desplegar algo que funciona antes
de conectar los tuyos; sin él, el proyecto solo despliega las alarmas hasta que configures la web y
el API. `--lang es` (también `-lang es`, `-lang=es` o `-es`) pone en español la salida, los mensajes
del proyecto y su guía.

El proyecto es un repositorio normal: súbelo a GitHub como cualquier otro.

## 3. Configura y despliega

Sigue el README del proyecto. En resumen:

1. `npm install`.
2. En `config/environments.ts`, tu correo y las cuentas de AWS de cada entorno.
3. `npm test`, que comprueba todo sin conectarse a AWS.
4. `npx cdk bootstrap aws://<cuenta>/<región>`, una vez por cuenta y región, que prepara la cuenta
   para CDK.
5. `npm run deploy:dev`. Al terminar, muestra la dirección de la web.

## 4. Y después

- **Tu web.** Apunta `web.directory` a la carpeta con tu web compilada, tal como la publica su
  repositorio (un paquete o una carpeta junto al proyecto).
- **Tu API.** Apunta `api.contract` a tu contrato OpenAPI y enumera los servicios que atienden sus
  operaciones, cada uno con sus tags y su código.
- **Tu dominio.** Rellena `domain` en el entorno; los certificados y las direcciones se crean solos.
- **Más piezas.** Tablas, colas, inicio de sesión, correo…: se añaden en `infra/environment.ts`, con
  los ejemplos de la [referencia de las piezas](constructs.es.md).
- **Producción.** `npm run diff:prod` para ver qué va a cambiar y `npm run deploy:prod` para
  aplicarlo.
- **Revisión de cada cambio.** El proyecto trae la CI de
  [eagerminds/ci-cd](https://github.com/eagerminds/ci-cd), que ejecuta las pruebas en cada pull
  request.

## Si ya tienes un proyecto de CDK

Instala la librería y usa las piezas en tus stacks:

```bash
npm install @eager-minds/cdk
```

```ts
import { HttpApi, SiteBucket, StaticSite } from '@eager-minds/cdk';
```

Una idea guía el reparto en stacks: lo que guarda datos (tablas, buckets, el grupo de usuarios) va
en un stack que se conserva, y lo demás en stacks que se pueden volver a crear y que apuntan al
primero, nunca al revés. La [referencia](constructs.es.md#ejemplo-de-reparto-en-stacks) tiene un
ejemplo.

Los mensajes de la librería salen en inglés; para verlos en español, añade
`"@eager-minds/cdk:language": "es"` al `context` de `cdk.json` o define `EAGERMINDS_CDK_LANG=es`.

# Guía para empezar

Esta guía lleva de cero a una web y un API funcionando en AWS, con un entorno de pruebas y otro de
producción. No hace falta saber de AWS: los pasos dicen qué hacer y por qué. Las palabras nuevas
están en el [glosario](conceptos.md).

## Qué vas a tener

```text
            tu ordenador                                AWS (una cuenta por entorno)
┌─────────────────────────────┐   npm run deploy   ┌─────────────────────────────────────┐
│ config/environments.ts      │ ─────────────────► │ web: CloudFront + S3 (tu dominio)   │
│ web/   api/   services/     │                    │ API: API Gateway + Lambda           │
│ infra/ (qué se crea)        │                    │ alarmas por correo                  │
└─────────────────────────────┘                    └─────────────────────────────────────┘
```

Todo está en ficheros: la configuración de cada entorno, la web, el código del API y lo que se crea
en AWS. Un comando lo crea o lo actualiza, así que dos entornos son siempre iguales y un cambio se
revisa como cualquier otro código.

## 1. Lo que necesitas (una sola vez)

| Qué | Para qué | Cómo |
|---|---|---|
| Una cuenta de AWS y acceso a ella | Donde se crea todo | Pide un usuario a quien gestione las cuentas; en tu ordenador, [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) y `aws configure sso` |
| Node.js 26 | Ejecuta CDK y las pruebas | [nodejs.org](https://nodejs.org) o [mise](https://mise.jdx.dev) |

La librería está en [npmjs](https://www.npmjs.com/package/@eager-minds/cdk): se instala sin cuentas
ni tokens.

## 2. Crea el proyecto

```bash
npx @eager-minds/cdk init mi-proyecto
```

El nombre va en minúsculas, con números y guiones: es el prefijo de todo lo que se crea en AWS.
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

- **Tu web.** Cambia la carpeta `web/` o apunta a la carpeta que compila tu framework.
- **Tu dominio.** Rellena `domain` en el entorno; los certificados y las direcciones se crean solos.
- **Más piezas.** Tablas, colas, inicio de sesión, correo…: se añaden en `infra/environment.ts`, con
  los ejemplos de la [referencia de las piezas](piezas.md).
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
primero, nunca al revés. La [referencia](piezas.md#ejemplo-de-reparto-en-stacks) tiene un ejemplo.

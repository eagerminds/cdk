# __PROJECT_NAME__

[English](README.md) · Español

La infraestructura en AWS de __PROJECT_NAME__, hecha con [@eager-minds/cdk](https://github.com/eagerminds/cdk).

Este proyecto describe en ficheros lo que la aplicación necesita en AWS (una web, un API, las
alarmas…) y lo crea o lo actualiza con un comando. Así, cada entorno es igual que los demás, los
cambios se revisan como cualquier otro código y nada depende de lo que alguien hizo a mano en la
consola de AWS.

Es solo infraestructura. La web y los servicios viven en sus propios repositorios: este proyecto
apunta a lo que publican (la web compilada, el contrato del API, el código de los servicios) y lo
despliega. De entrada despliega las alarmas; la web y el API se añaden en `config/environments.ts`.
Si lo creaste con `init --example`, trae una web, un API y un servicio de ejemplo, ya configurados,
para probarlo todo antes de conectar los tuyos.

Si alguna palabra no te suena, está explicada en el
[glosario](https://github.com/eagerminds/cdk/blob/main/docs/glossary.es.md).

## Qué hay en el proyecto

| Carpeta o fichero | Qué es | ¿Lo cambio? |
|---|---|---|
| `config/environments.ts` | La configuración: nombre, correos, cuentas de AWS, dominios, web y API | Sí, lo primero |
| `infra/` | Qué se crea en AWS a partir de la configuración | Al añadir piezas (tablas, colas…) |
| `test/` | Comprueba que todo se genera bien, sin desplegar | Rara vez |
| `web/`, `api/`, `services/` | Solo con `--example`: una web, un contrato de API y un servicio de ejemplo | Cámbialos por los tuyos |

## Antes de empezar (una sola vez)

1. **Node.js 26.** Si usas [mise](https://mise.jdx.dev) o asdf, el fichero `.tool-versions` ya
   dice la versión.
2. **Acceso a la cuenta de AWS** desde tu ordenador, con la [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html).
   Lo habitual es entrar con tu usuario de la organización: pide los datos a quien gestione las
   cuentas y ejecuta `aws configure sso`. Para comprobar que funciona:

   ```bash
   aws sts get-caller-identity
   ```

## Primeros pasos

1. Instala las dependencias:

   ```bash
   npm install
   ```

2. Abre `config/environments.ts` y cambia el correo de las alarmas y las cuentas de AWS de cada
   entorno (12 cifras; la tuya sale en `aws sts get-caller-identity`). Para empezar vale la misma
   cuenta en los dos entornos.

3. Comprueba que todo se genera bien. No se conecta a AWS ni crea nada:

   ```bash
   npm test
   ```

4. Prepara la cuenta para CDK. Se hace una vez por cuenta y región, con tu cuenta en lugar de
   `111111111111`:

   ```bash
   npx cdk bootstrap aws://111111111111/eu-west-1
   ```

5. Despliega el entorno de pruebas. CDK enseña los permisos que va a crear y pide confirmación; con
   una web, la primera vez tarda unos minutos, sobre todo por CloudFront:

   ```bash
   npm run deploy:dev
   ```

6. Al terminar, la salida muestra `WebUrl` y `ApiUrl` si el proyecto tiene web y API. Con
   `--example`, abre `WebUrl`: la web dice que funciona y muestra la respuesta del API.

7. Te llegará un correo de AWS (*AWS Notification - Subscription Confirmation*): confírmalo para
   recibir las alarmas.

## El día a día

| Quiero… | Hago… |
|---|---|
| Ver qué va a cambiar en AWS antes de desplegar | `npm run diff:dev` |
| Comprobar que todo está bien sin desplegar | `npm test` |
| Desplegar en el entorno de pruebas | `npm run deploy:dev` |
| Pasar los cambios a producción | `npm run diff:prod` y `npm run deploy:prod` |

### Tu web

Apunta `web.directory`, en `config/environments.ts`, a la carpeta con la web compilada
(`index.html`, scripts, estilos), tal como la publica su repositorio: un paquete
(`node_modules/@acme/web/dist`) o una carpeta junto a este proyecto (`../web/dist`). Las rutas son
relativas a este proyecto. Vale cualquier framework (React, Vue, Angular…): compílala antes de
desplegar.

Con un API, la web recibe `/config.json` con `apiUrl`, distinto en cada entorno: así la misma
compilación vale para todos.

### Tu API

Rellena `api` en `config/environments.ts`:

- `contract`: el contrato OpenAPI 3, en JSON o YAML. Las rutas salen de él.
- `services`: las funciones Lambda que atienden las operaciones, cada una con los tags de sus
  operaciones. Un servicio da su código fuente (`entry`, que esbuild empaqueta al desplegar) o su
  código ya compilado (`code`, una carpeta, con `handler`, por defecto `index.handler`).

```ts
api: {
  contract: 'node_modules/@acme/api-contract/openapi.json',
  services: {
    orders: { tags: ['Orders'], code: 'node_modules/@acme/orders-service/dist', handler: 'index.handler' },
  },
},
```

Con `--example`, para añadir una operación: añádela a `api/openapi.yaml` con el tag `Hello`,
atiéndela en `services/hello/handler.ts` (la ruta llega en `event.routeKey`, por ejemplo
`GET /hello`) y ejecuta `npm test` y `npm run deploy:dev`.

### Añadir piezas: tablas, colas, inicio de sesión, correo…

Cada una es un constructo de `@eager-minds/cdk`, seguro por defecto. Lo que guarda datos va en el
stack `base` y lo demás en `app`. Por ejemplo, una tabla que usan los servicios del API:

```ts
// En infra/environment.ts (añade Table al import de @eager-minds/cdk), después de crear el stack base:
const table = new Table(base, 'Orders');

// Y en el bucle que crea los servicios:
const handler = new ApiService(stack, constructId(service), { …, environment: { TABLE_NAME: table.tableName } });
table.grantReadWrite(handler);
```

Todas las piezas, con ejemplos, están en
[la referencia de @eager-minds/cdk](https://github.com/eagerminds/cdk/blob/main/docs/constructs.es.md).

### Tu dominio

Necesitas una zona de Route 53 de tu dominio en la misma cuenta. Descomenta `domain` en el entorno
de `config/environments.ts` y rellena sus datos. CloudFront exige el certificado de la web en
`us-east-1`, así que con web prepara también esa región (una vez):

```bash
npx cdk bootstrap aws://222222222222/us-east-1
```

Al desplegar se crean los certificados y las direcciones (`www.example.com` y `api.example.com` en
el ejemplo).

### Otro entorno

Añádelo en `environments` (por ejemplo, `staging`) y despliégalo con
`npx cdk deploy "staging/*"`. Si lo vas a usar a menudo, añade sus scripts en `package.json`, como
los de `dev`.

### Borrar un entorno

```bash
npx cdk destroy "dev/*"
```

Un entorno sin `protect` (como `dev`) es de prueba: se borra entero, también la web y los datos que
guarde, sin dejar nada en la cuenta. Con web y dominio quedan dos grupos de logs pequeños de CDK (los
de las funciones que comparten el certificado entre regiones): bórralos en CloudWatch si quieres.

En uno con `protect: true` (como `prod`), lo que guarda datos (el bucket de la web y, si las añades,
las tablas) se conserva para no perderlo por error, y su stack `base` no se deja borrar hasta que
quites `protect`.

### Mensajes en español

Los errores de la configuración y de `@eager-minds/cdk` salen en inglés. Para verlos en español,
añade `"@eager-minds/cdk:language": "es"` al `context` de `cdk.json` (`init --lang es` ya lo hace) o
define `EAGERMINDS_CDK_LANG=es`.

## Integración continua

`.github/workflows/ci-cd.yml` comprueba cada cambio con la CI de
[eagerminds/ci-cd](https://github.com/eagerminds/ci-cd): los tests (`npm test`) y que CDK genera
las plantillas (`npm run build`). Guarda `package-lock.json` en el repositorio: la CI lo necesita.
De momento, los despliegues se hacen desde tu ordenador.

## Si algo falla

| Mensaje | Qué pasa |
|---|---|
| `Hay que corregir config/environments.ts` (`Fix config/environments.ts` en inglés) | Debajo dice qué valor está mal y cómo tiene que ser |
| `Unable to resolve AWS account` o `ExpiredToken` | No hay sesión de AWS: `aws sso login` |
| `SSM parameter /cdk-bootstrap/… not found` o `the toolkit stack must be deployed` | Falta preparar la cuenta o la región: `npx cdk bootstrap` (paso 4) |
| `no existe el directorio de la web …` | Compila la web o revisa `web.directory` |
| La web de ejemplo dice que no ha podido llamar al API | Recién desplegado, CloudFront tarda unos minutos; si sigue, comprueba `ApiUrl` en la salida del despliegue |
| No llegan las alarmas | Confirma el correo de suscripción de AWS (paso 7) |

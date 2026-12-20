# __PROJECT_NAME__

La infraestructura en AWS de __PROJECT_NAME__, hecha con [@eager-minds/cdk](https://github.com/eagerminds/cdk).

Este proyecto describe en ficheros lo que la aplicación necesita en AWS (una web, un API, las
alarmas…) y lo crea o lo actualiza con un comando. Así, cada entorno es igual que los demás, los
cambios se revisan como cualquier otro código y nada depende de lo que alguien hizo a mano en la
consola de AWS.

Para empezar trae una web y un API de ejemplo. Si alguna palabra no te suena, está explicada en el
[glosario](https://github.com/eagerminds/cdk/blob/main/docs/conceptos.md).

## Qué hay en el proyecto

| Carpeta o fichero | Qué es | ¿Lo cambio? |
|---|---|---|
| `config/environments.ts` | La configuración: nombre, correos, cuentas de AWS y dominios | Sí, lo primero |
| `web/` | La web | Sí: es la tuya |
| `api/openapi.yaml` | El contrato del API: qué operaciones tiene | Al añadir operaciones |
| `services/` | El código que atiende el API | Sí |
| `infra/` | Qué se crea en AWS con todo lo anterior | Al añadir piezas (tablas, colas…) |
| `test/` | Comprueba que todo se genera bien, sin desplegar | Rara vez |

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

5. Despliega el entorno de pruebas. CDK enseña los permisos que va a crear y pide confirmación; la
   primera vez tarda unos minutos, sobre todo por CloudFront:

   ```bash
   npm run deploy:dev
   ```

6. Al terminar, la salida muestra `WebUrl` y `ApiUrl`. Abre `WebUrl`: la web dice que funciona y
   muestra la respuesta del API.

7. Te llegará un correo de AWS (*AWS Notification - Subscription Confirmation*): confírmalo para
   recibir las alarmas.

## El día a día

| Quiero… | Hago… |
|---|---|
| Ver qué va a cambiar en AWS antes de desplegar | `npm run diff:dev` |
| Cambiar la web | Edito `web/` y `npm run deploy:dev` |
| Comprobar que todo está bien sin desplegar | `npm test` |
| Pasar los cambios a producción | `npm run deploy:prod` |

### Una web hecha con React, Vue, Angular…

Compílala antes de desplegar y apunta `content.directory`, en `infra/environment.ts`, a la carpeta
que genera (por ejemplo, `join(root, 'web/dist')`). Lo que vaya en `config` llega a la web en
`/config.json`, distinto en cada entorno: así la misma compilación vale para todos.

### Añadir una operación al API

1. Añádela al contrato, `api/openapi.yaml`, con el tag `Hello` (o con otro tag y otra función:
   copia el bloque `new ApiService(…)` de `infra/environment.ts`).
2. Atiéndela en `services/hello/handler.ts`: la ruta llega en `event.routeKey`, por ejemplo
   `GET /hello`.
3. `npm test` y `npm run deploy:dev`.

### Añadir piezas: tablas, colas, inicio de sesión, correo…

Cada pieza es un constructo de `@eager-minds/cdk`, ya seguro por defecto. Lo que guarda datos va en
el stack `base` y lo demás en `app`. Por ejemplo, una tabla que usa el API:

```ts
// En infra/environment.ts (añade Table al import de @eager-minds/cdk), después de crear siteBucket:
const table = new Table(base, 'Orders');

// Y donde se crea el servicio:
const hello = new ApiService(stack, 'Hello', { …, environment: { TABLE_NAME: table.tableName } });
table.grantReadWrite(hello);
```

Todas las piezas, con ejemplos, están en
[la referencia de @eager-minds/cdk](https://github.com/eagerminds/cdk/blob/main/docs/piezas.md).

### Tu dominio

Necesitas una zona de Route 53 de tu dominio en la misma cuenta. Descomenta `domain` en el entorno
de `config/environments.ts` con sus datos. CloudFront exige el certificado de la web en
`us-east-1`, así que prepara también esa región (una vez):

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
guarde, sin dejar nada en la cuenta. Si tiene dominio, quedan dos grupos de logs pequeños de CDK (los
de las funciones que comparten el certificado entre regiones): bórralos en CloudWatch si quieres.

En uno con `protect: true` (como `prod`), lo que guarda datos (el bucket de la web y, si las añades,
las tablas) se conserva para no perderlo por error, y su stack `base` no se deja borrar hasta que
quites `protect`.

## Integración continua

`.github/workflows/ci-cd.yml` comprueba cada cambio con la CI de
[eagerminds/ci-cd](https://github.com/eagerminds/ci-cd): los tests (`npm test`) y que CDK genera
las plantillas (`npm run build`). Guarda `package-lock.json` en el repositorio: la CI lo necesita.
De momento, los despliegues se hacen desde tu ordenador.

## Si algo falla

| Mensaje | Qué pasa |
|---|---|
| `Hay que corregir config/environments.ts` | Debajo dice qué valor está mal y cómo tiene que ser |
| `Unable to resolve AWS account` o `ExpiredToken` | No hay sesión de AWS: `aws sso login` |
| `SSM parameter /cdk-bootstrap/… not found` o `the toolkit stack must be deployed` | Falta preparar la cuenta o la región: `npx cdk bootstrap` (paso 4) |
| La web dice que no ha podido llamar al API | Recién desplegado, CloudFront tarda unos minutos; si sigue, comprueba `ApiUrl` en la salida del despliegue |
| No llegan las alarmas | Confirma el correo de suscripción de AWS (paso 7) |

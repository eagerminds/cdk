# Desarrollo de la librería

[English](development.md) · Español

Las piezas siguen los [principios de la referencia](constructs.es.md#principios). Además, nada de la
librería depende de un proyecto concreto, tampoco los ejemplos ni la documentación.

## Idioma

El código, los comentarios, el JSDoc, los nombres de los tests, la ayuda y la salida de la CLI y los
errores van en inglés. Lo que lee una persona puede estar también en español:

- **Mensajes.** Cada módulo declara sus errores, avisos, descripciones de alarmas y títulos de
  paneles con `catalog({ en, es })` ([src/i18n/language.ts](../src/i18n/language.ts)), que exige las
  mismas claves y argumentos en los dos idiomas, y los elige con `messages(this)` (el scope del
  constructo) o `messages(language)` en las funciones sin scope. Las descripciones de los recursos
  (roles de IAM, reglas, máquinas de estados) van solo en inglés.
  [test/i18n.test.ts](../test/i18n.test.ts) comprueba cómo se elige el idioma y una muestra de
  mensajes en español.
- **CLI.** `init` acepta `--lang es` (también `--lang=es`, `-lang es`, `-lang=es`, `-es`); su ayuda,
  su salida y sus errores lo siguen, y con `es` escribe el contexto en el `cdk.json` del proyecto.
- **Documentación.** Cada `.md` tiene su versión en inglés (`nombre.md`) y en español
  (`nombre.es.md`), enlazadas entre sí en su primera línea. Al cambiar una, cambia la otra. El
  CHANGELOG va solo en inglés.

## Pruebas

Solo hace falta Docker (Node 26 en `compose.yaml`) o Node 26 en la máquina.

```bash
docker compose run --rm node npm ci
```

```bash
docker compose run --rm node npm run verify
```

| Script | Qué hace |
|---|---|
| `npm run typecheck` | Comprueba los tipos de la librería, de los tests y de la plantilla |
| `npm test` | Tests con `aws-cdk-lib/assertions` (vitest), sin *feature flags* y con los que activa `cdk init` |
| `npm run test:ci` | Lo que ejecuta la CI: tipos, tests, JUnit en `test-results/` y cobertura en `coverage/` |
| `npm run build` | Compila a `dist/` |
| `npm run verify` | Tipos, tests y compilación |

Los tests fallan si una pieza usa una API obsoleta de `aws-cdk-lib` (`JSII_DEPRECATED=fail`). Con
los *feature flags* recomendados, CDK valida además cada plantilla contra los esquemas de
CloudFormation. Un test genera una aplicación con todas las piezas repartidas en stacks
([test/example-app.ts](../test/example-app.ts)): comprueba que no hay referencias circulares y que
cumple las reglas de AWS Solutions de [cdk-nag](https://github.com/cdklabs/cdk-nag), con cada
excepción justificada en la pieza que la causa.

## La plantilla de proyecto

`npx @eager-minds/cdk init <carpeta>` copia [template/project](../template/project) (va en el
paquete) y, con `--example`, [template/example](../template/example) encima. Pone el nombre del
proyecto y la versión de la librería en lugar de `__PROJECT_NAME__` y `__EAGERMINDS_CDK_VERSION__`, y
activa en `cdk.json` los *feature flags* recomendados de la versión de `aws-cdk-lib` instalada. npm
no publica `.gitignore`, así que la plantilla lo guarda como `_gitignore` e `init` le cambia el
nombre. El código está en [src/cli](../src/cli).

El proyecto es solo infraestructura: `config/environments.ts` apunta a la web compilada, al contrato
del API y al código de los servicios, que viven en sus propios repositorios. El ejemplo añade una
web, un contrato y un servicio, y la configuración que apunta a ellos.

La plantilla se prueba con la librería: [test/template.test.ts](../test/template.test.ts) genera
proyectos con `init` (con y sin `--example`, en inglés y en español) y sintetiza sus entornos, con y
sin dominio propio, y la plantilla se comprueba con los tipos de la librería. Al cambiar una pieza
que usa la plantilla, cambia también la plantilla y su README en los dos idiomas (`README.md` y
`README.es.md`), que es la guía de quien la usa.

## Integración continua y publicación

La CI es la de [eagerminds/ci-cd](https://github.com/eagerminds/ci-cd), con sus workflows
reutilizables:

- **[ci-cd.yml](../.github/workflows/ci-cd.yml)**: en cada pull request, `cicd test` (`npm run
  test:ci`) y `cicd package` (el `.tgz`). En cada merge a `main` publica una versión de desarrollo,
  `X.Y.Z-dev.N` con el dist-tag `dev`; con un tag `vX.Y.Z`, la versión.
- **[release.yml](../.github/workflows/release.yml)**: se lanza a mano desde `main` (**Actions →
  release → Run workflow**). Fija la versión (la de `package.json` si aún no está publicada; si no,
  la siguiente según `increment`), exige su sección en [CHANGELOG.md](../CHANGELOG.md) y crea el
  commit y el tag, que publica la versión.

Para probar una versión antes de la release, instala la de desarrollo:

```bash
npm install @eager-minds/cdk@dev
```

Se publica en [npmjs](https://www.npmjs.com/package/@eager-minds/cdk), público y con la
procedencia firmada (`--provenance`), así que los proyectos instalan sin token. Hace falta el
secreto `NPM_TOKEN` en el repositorio o en la organización: un token de npmjs (*granular*, con
permiso de escritura sobre la organización `eager-minds`). npmjs solo firma la procedencia desde un
repositorio público.

Las pruebas con el mismo toolkit que la CI, en local:

```bash
docker run --rm -v "$PWD:/workspace" ghcr.io/eagerminds/cicd-node:26-1 cicd test
```

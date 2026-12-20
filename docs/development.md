# Developing the library

English · [Español](development.es.md)

The constructs follow the [principles of the reference](constructs.md#principles). Besides, nothing in
the library depends on a specific project, not the examples or the documentation either.

## Language

Code, comments, JSDoc, test names, CLI help and output, and errors are in English. What a person
reads can also be in Spanish:

- **Messages.** Each module declares its errors, warnings, alarm descriptions and dashboard titles
  with `catalog({ en, es })` ([src/i18n/language.ts](../src/i18n/language.ts)), which requires the same
  keys and arguments in both languages, and picks them with `messages(this)` (the construct's scope)
  or `messages(language)` in helpers without a scope. Resource descriptions (IAM roles, rules, state
  machines) are only in English. [test/i18n.test.ts](../test/i18n.test.ts) checks how the language is
  chosen and a sample of messages in Spanish.
- **CLI.** `init` takes `--lang es` (also `--lang=es`, `-lang es`, `-lang=es`, `-es`); its help, its
  output and its errors follow it, and with `es` it writes the context in the project's `cdk.json`.
- **Documentation.** Each `.md` has its English version (`name.md`) and its Spanish one
  (`name.es.md`), linked to each other in their first line. When you change one, change the other.
  The CHANGELOG is only in English.

## Tests

You only need Docker (Node 26 in `compose.yaml`) or Node 26 on the machine.

```bash
docker compose run --rm node npm ci
```

```bash
docker compose run --rm node npm run verify
```

| Script | What it does |
|---|---|
| `npm run typecheck` | Checks the types of the library, the tests and the template |
| `npm test` | Tests with `aws-cdk-lib/assertions` (vitest), without feature flags and with those `cdk init` turns on |
| `npm run test:ci` | What CI runs: types, tests, JUnit in `test-results/` and coverage in `coverage/` |
| `npm run build` | Compiles to `dist/` |
| `npm run verify` | Types, tests and build |

The tests fail if a construct uses a deprecated `aws-cdk-lib` API (`JSII_DEPRECATED=fail`). With the
recommended feature flags, CDK also validates each template against the CloudFormation schemas. One
test generates an application with every construct split into stacks
([test/example-app.ts](../test/example-app.ts)): it checks that there are no circular references and
that it meets the AWS Solutions rules of [cdk-nag](https://github.com/cdklabs/cdk-nag), with each
exception justified in the construct that causes it.

## The project template

`npx @eager-minds/cdk init <folder>` copies [template/project](../template/project) (it ships in the
package) and, with `--example`, [template/example](../template/example) on top of it. It puts the
project name and the library version in place of `__PROJECT_NAME__` and
`__EAGERMINDS_CDK_VERSION__`, and turns on in `cdk.json` the recommended feature flags of the
installed `aws-cdk-lib` version. npm does not publish `.gitignore`, so the template keeps it as
`_gitignore` and `init` renames it. The code is in [src/cli](../src/cli).

The project is only infrastructure: `config/environments.ts` points to the built website, the API
contract and the services' code, which live in their own repositories. The example adds a website, a
contract and a service, and the configuration that points to them.

The template is tested with the library: [test/template.test.ts](../test/template.test.ts) generates
projects with `init` (with and without `--example`, in English and in Spanish) and synthesizes their
environments, with and without a custom domain, and the template is type-checked with the library's
types. When you change a construct the template uses, change the template too, and its README in
both languages (`README.md` and `README.es.md`), which is the guide for whoever uses it.

## Continuous integration and publishing

CI is that of [eagerminds/ci-cd](https://github.com/eagerminds/ci-cd), with its reusable workflows:

- **[ci-cd.yml](../.github/workflows/ci-cd.yml)**: on every pull request, `cicd test`
  (`npm run test:ci`) and `cicd package` (the `.tgz`). On every merge to `main` it publishes a
  development version, `X.Y.Z-dev.N` with the `dev` dist-tag; with a `vX.Y.Z` tag, the version.
- **[release.yml](../.github/workflows/release.yml)**: run by hand from `main` (**Actions → release →
  Run workflow**). It sets the version (that of `package.json` if it is not published yet; otherwise
  the next one by `increment`), requires its section in [CHANGELOG.md](../CHANGELOG.md) and creates
  the commit and the tag, which publishes the version.

To try a version before the release, install the development one:

```bash
npm install @eager-minds/cdk@dev
```

It is published to [npmjs](https://www.npmjs.com/package/@eager-minds/cdk), public and with signed
provenance (`--provenance`), so projects install it without a token. It needs the `NPM_TOKEN` secret
in the repository or the organization: an npmjs token (*granular*, with write permission on the
`eager-minds` organization). npmjs only signs provenance from a public repository.

The tests with the same toolkit as CI, locally:

```bash
docker run --rm -v "$PWD:/workspace" ghcr.io/eagerminds/cicd-node:26-1 cicd test
```

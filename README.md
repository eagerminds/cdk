# @eager-minds/cdk

English · [Español](README.es.md)

Constructs to build an application's infrastructure on AWS without having to know every AWS
service: a website with its domain, an API, tables, queues, sign-in, mail, alarms… Each construct
comes secure already (encryption, least privilege, backups, alarms), so a project only says what it
needs and the library decides how to do it well.

It is built on [AWS CDK](https://aws.amazon.com/cdk/), AWS's tool to describe infrastructure with
code instead of creating it by hand in the console. If a word is new to you, it is in the
[glossary](docs/glossary.md).

## Start a project

```bash
npx @eager-minds/cdk init my-project
```

It creates an infrastructure project with a test environment and a production one, ready to deploy:
you point it to your website and your API in a single configuration file. Add `--example` to get a
sample website, API and service to try it all, and `--lang es` for the output, the project's
messages and its guide in Spanish. Its README explains, step by step, how to deploy and change it.
What you need first is in the [getting started guide](docs/getting-started.md).

## Which constructs there are

| I need… | Construct |
|---|---|
| A website, also a SPA (React, Vue, Angular…), with HTTPS and my domain | `StaticSite`, `SiteBucket`, `CloudFrontCertificate` |
| An API whose routes come from its OpenAPI contract | `HttpApi`, `ApiService` |
| A function that runs code (Lambda) | `NodeFunction` |
| To store data | `Table` |
| To do work in the background | `QueueConsumer` |
| Services that tell each other what happens (events) | `Outbox`, `EventSubscriptions`, `EventForwarding`, `AcceptEventsFrom` |
| People who sign in (with a password, Google, Apple or passkeys) | `LoginPool` |
| To send mail from my domain and handle unsubscribes | `MailIdentity`, `MailContactList`, `MailDnsRole` |
| Files that delete themselves, like exports | `TemporaryFilesBucket` |
| To change configuration without deploying | `AppConfiguration` |
| To sign licenses or tokens | `SigningKey` |
| To find out when something fails | `AlarmNotifications`, `ServiceDashboard` |
| A record of what is done in the account | `AccountTrail` |
| A test environment that is deleted entirely, leaving nothing | `makeDisposable` |

## Messages in English and Spanish

The library's errors, warnings, alarm descriptions and dashboard titles are in English. For Spanish,
set the `@eager-minds/cdk:language` context to `es` (in `cdk.json`, or with
`cdk synth -c @eager-minds/cdk:language=es`), or the `EAGERMINDS_CDK_LANG=es` environment variable.
The `init` command takes `--lang es` (also `-lang es`, `-lang=es` or `-es`).

## Documentation

- [Getting started](docs/getting-started.md): from zero to a website and an API on AWS.
- [Glossary](docs/glossary.md): the AWS and CDK words, without jargon.
- [Constructs reference](docs/constructs.md): what each one does, its options and examples.
- [Developing the library](docs/development.md): tests, the project template, CI and publishing.

## Requirements

- Node.js 26. The package is ESM, with TypeScript types.
- `aws-cdk-lib` 2 (2.278 or later) and `constructs` 10, which the template already installs.

## License

[Apache 2.0](LICENSE). To report a vulnerability, see [SECURITY.md](SECURITY.md).

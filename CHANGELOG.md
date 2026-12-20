# Changelog

This project follows [semantic versioning](https://semver.org/).

## 0.1.0

First version of `@eager-minds/cdk`: AWS CDK constructs that are secure by default and a template to
start projects without knowing AWS. Apache 2.0 license; it is published to npmjs from the CI of
[eagerminds/ci-cd](https://github.com/eagerminds/ci-cd) and installs without a token.

### Getting started

- `npx @eager-minds/cdk init <folder>` creates an infrastructure-only project: its environments in a
  single configuration file (the test one is deleted entirely; the production one keeps the data),
  which points to the built website, the API contract and the services' code that their repositories
  publish, with tests, CI and a step-by-step guide.
- `--example` adds a sample website, API contract and service, wired in the configuration and ready
  to deploy.
- `--lang es` (also `--lang=es`, `-lang es`, `-lang=es` or `-es`, or the `EAGERMINDS_CDK_LANG`
  variable) gives the command's help, output and errors, and the project's messages, in Spanish.
- Documentation for those who do not know AWS, in English and Spanish: getting started guide,
  glossary and constructs reference.

### Constructs

- **API and services:** `HttpApi`, `ApiService` and `NodeFunction`. A shared API and services with
  their routes taken from the OpenAPI contract; CORS with origins known later (`allowOrigins`) and
  SecureString parameters with their KMS key (`secureParameters`).
- **Data:** `Table` (DynamoDB with the protections of a table with data, and prefixes protected with
  `dynamodb:LeadingKeys`) and `TemporaryFilesBucket` (files that expire, with permissions by prefix
  and notifications through EventBridge).
- **Queues and events:** `QueueConsumer` (SQS with a DLQ and a Lambda with partial batch responses),
  `Outbox` (outbox with EventBridge Pipes and Step Functions Express), `EventSubscriptions`,
  `EventForwarding` and `AcceptEventsFrom` (bus rules from contractfirst's `subscriptions.json` and
  forwarding between accounts of the same environment).
- **Configuration and keys:** `AppConfiguration` (AppConfig with JSON Schema and gradual deployment
  with rollback) and `SigningKey` (an Ed25519 KMS key that only the given roles can sign with).
- **Mail:** `MailIdentity`, `MailContactList` and `MailDnsRole`. SES with DKIM, *MAIL FROM* and
  DMARC, also in hosted zones of another account; deliveries, bounces, complaints and unsubscribes to
  the event bus, and a contact list with one topic per product.
- **Sign-in:** `LoginPool`. Cognito Essentials with managed login, applications from files, optional
  Google and Apple, passkeys and rotating tokens.
- **Websites:** `SiteBucket`, `StaticSite` and `CloudFrontCertificate`. Static websites on
  CloudFront with their address (`url`), each environment's `config.json` and a CSP built from the
  origins of each directive.
- **Monitoring and auditing:** `AlarmNotifications` (alarms by email), `ServiceDashboard` (a
  dashboard per service), `AccountTrail` (the account's CloudTrail) and `apiCallEventPattern` (AWS
  calls as events for a queue).
- **Test environments:** `makeDisposable`. Everything in an environment is deleted with its stacks:
  buckets are emptied, tables, user pools and keys lose their protection, and CDK's Lambdas write to
  log groups that are deleted with them.

### Messages in English and Spanish

- Errors, warnings, alarm descriptions and dashboard titles are in English, or in Spanish with the
  `@eager-minds/cdk:language` context or the `EAGERMINDS_CDK_LANG` variable.
- `catalog` lets a project declare its own messages in both languages, with the same keys and
  arguments.

### Quality

- No deprecated `aws-cdk-lib` APIs.
- Tested with and without CDK's recommended feature flags.
- Checked with the AWS Solutions rules of cdk-nag; the exceptions are justified.

# Getting started

English · [Español](getting-started.es.md)

This guide takes you from zero to a website and an API running on AWS, with a test environment and
a production one. You do not need to know AWS: the steps say what to do and why. New words are in
the [glossary](glossary.md).

## What you will have

```text
        your computer                                AWS (one account per environment)
┌─────────────────────────────┐   npm run deploy   ┌─────────────────────────────────────┐
│ config/environments.ts      │ ─────────────────► │ website: CloudFront + S3 (your      │
│   web: your built website   │                    │          domain)                    │
│   api: contract + services  │                    │ API: API Gateway + Lambda           │
│ infra/ (what is created)    │                    │ alarms by email                     │
└─────────────────────────────┘                    └─────────────────────────────────────┘
```

Everything is in files: the configuration of each environment and what is created in AWS. The
website and the services live in their own repositories; the project points to what they publish.
One command creates or updates it all, so two environments are always the same and a change is
reviewed like any other code.

## 1. What you need (only once)

| What | What for | How |
|---|---|---|
| An AWS account and access to it | Where everything is created | Ask whoever manages the accounts for a user; on your computer, the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) and `aws configure sso` |
| Node.js 26 | Runs CDK and the tests | [nodejs.org](https://nodejs.org) or [mise](https://mise.jdx.dev) |

The library is on [npmjs](https://www.npmjs.com/package/@eager-minds/cdk): it installs without
accounts or tokens.

## 2. Create the project

```bash
npx @eager-minds/cdk init my-project --example
```

The name goes in lowercase, with numbers and hyphens: it is the prefix of everything created in AWS.
`--example` adds a sample website, API and service, so you can deploy something that works before
connecting your own; without it, the project only deploys the alarms until you configure the website
and the API. Add `--lang es` for the output, the project's messages and its guide in Spanish.

The project is a normal repository: push it to GitHub like any other.

## 3. Configure and deploy

Follow the project's README. In short:

1. `npm install`.
2. In `config/environments.ts`, your email and the AWS accounts of each environment.
3. `npm test`, which checks everything without connecting to AWS.
4. `npx cdk bootstrap aws://<account>/<region>`, once per account and region, which prepares the
   account for CDK.
5. `npm run deploy:dev`. When it finishes, it shows the website's address.

## 4. And then

- **Your website.** Point `web.directory` to the folder with your built website, as its repository
  publishes it (a package or a folder next to the project).
- **Your API.** Point `api.contract` to your OpenAPI contract and list the services that handle its
  operations, each one with its tags and its code.
- **Your domain.** Fill in `domain` in the environment; the certificates and the addresses are
  created automatically.
- **More constructs.** Tables, queues, sign-in, mail…: they are added in `infra/environment.ts`,
  with the examples in the [constructs reference](constructs.md).
- **Production.** `npm run diff:prod` to see what is going to change and `npm run deploy:prod` to
  apply it.
- **Review of every change.** The project brings the CI of
  [eagerminds/ci-cd](https://github.com/eagerminds/ci-cd), which runs the tests on every pull
  request.

## If you already have a CDK project

Install the library and use the constructs in your stacks:

```bash
npm install @eager-minds/cdk
```

```ts
import { HttpApi, SiteBucket, StaticSite } from '@eager-minds/cdk';
```

One idea guides the split into stacks: what stores data (tables, buckets, the user pool) goes in a
stack that is kept, and the rest in stacks that can be created again and point to the first one,
never the other way round. The [reference](constructs.md#example-split-into-stacks) has an example.

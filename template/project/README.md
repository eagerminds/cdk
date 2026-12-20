# __PROJECT_NAME__

English · [Español](README.es.md)

The AWS infrastructure of __PROJECT_NAME__, built with [@eager-minds/cdk](https://github.com/eagerminds/cdk).

This project describes in files what the application needs in AWS (a website, an API, alarms…) and
creates or updates it with one command. That way every environment is the same as the others,
changes are reviewed like any other code and nothing depends on what someone did by hand in the AWS
console.

It is only infrastructure. The website and the services live in their own repositories: this
project points to what they publish (the built website, the API contract, the services' code) and
deploys it. Out of the box it deploys the alarms; you add the website and the API in
`config/environments.ts`. If you created it with `init --example`, it brings a sample website, API
and service, already configured, to try everything before connecting your own.

If a word is new to you, it is explained in the
[glossary](https://github.com/eagerminds/cdk/blob/main/docs/glossary.md).

## What is in the project

| Folder or file | What it is | Do I change it? |
|---|---|---|
| `config/environments.ts` | The configuration: name, emails, AWS accounts, domains, website and API | Yes, first |
| `infra/` | What is created in AWS from the configuration | When you add constructs (tables, queues…) |
| `test/` | Checks that everything is generated well, without deploying | Rarely |
| `web/`, `api/`, `services/` | Only with `--example`: a sample website, API contract and service | Replace them with yours |

## Before you start (only once)

1. **Node.js 26.** If you use [mise](https://mise.jdx.dev) or asdf, the `.tool-versions` file
   already says the version.
2. **Access to the AWS account** from your computer, with the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html).
   Usually you sign in with your organization user: ask whoever manages the accounts for the details
   and run `aws configure sso`. To check that it works:

   ```bash
   aws sts get-caller-identity
   ```

## First steps

1. Install the dependencies:

   ```bash
   npm install
   ```

2. Open `config/environments.ts` and change the alarm email and the AWS account of each environment
   (12 digits; yours is in the output of `aws sts get-caller-identity`). To start, the same account
   works for both environments.

3. Check that everything is generated well. It does not connect to AWS or create anything:

   ```bash
   npm test
   ```

4. Prepare the account for CDK. It is done once per account and region, with your account instead
   of `111111111111`:

   ```bash
   npx cdk bootstrap aws://111111111111/eu-west-1
   ```

5. Deploy the test environment. CDK shows the permissions it is going to create and asks for
   confirmation; with a website, the first time takes a few minutes, mostly because of CloudFront:

   ```bash
   npm run deploy:dev
   ```

6. When it finishes, the output shows `WebUrl` and `ApiUrl` if the project has a website and an API.
   With `--example`, open `WebUrl`: the website says it works and shows the API's answer.

7. You will get an email from AWS (*AWS Notification - Subscription Confirmation*): confirm it to
   receive the alarms.

## Day to day

| I want to… | I do… |
|---|---|
| See what is going to change in AWS before deploying | `npm run diff:dev` |
| Check that everything is fine without deploying | `npm test` |
| Deploy to the test environment | `npm run deploy:dev` |
| Move the changes to production | `npm run diff:prod` and `npm run deploy:prod` |

### Your website

Point `web.directory`, in `config/environments.ts`, to the folder with the built website
(`index.html`, scripts, styles), as its repository publishes it: a package (`node_modules/@acme/web/dist`)
or a folder next to this project (`../web/dist`). Paths are relative to this project. It works with
any framework (React, Vue, Angular…): build it before deploying.

With an API, the website gets `/config.json` with `apiUrl`, different in each environment: so the
same build works for all of them.

### Your API

Fill in `api` in `config/environments.ts`:

- `contract`: the OpenAPI 3 contract, in JSON or YAML. The routes come from it.
- `services`: the Lambda functions that handle the operations, each one with the tags of its
  operations. A service gives its source (`entry`, bundled with esbuild on deploy) or its built code
  (`code`, a folder, with `handler`, by default `index.handler`).

```ts
api: {
  contract: 'node_modules/@acme/api-contract/openapi.json',
  services: {
    orders: { tags: ['Orders'], code: 'node_modules/@acme/orders-service/dist', handler: 'index.handler' },
  },
},
```

With `--example`, to add an operation: add it to `api/openapi.yaml` with the `Hello` tag, handle it
in `services/hello/handler.ts` (the route arrives in `event.routeKey`, for example `GET /hello`), and
run `npm test` and `npm run deploy:dev`.

### Adding constructs: tables, queues, sign-in, mail…

Each one is a construct of `@eager-minds/cdk`, secure by default. What stores data goes in the
`base` stack and the rest in `app`. For example, a table the API services use:

```ts
// In infra/environment.ts (add Table to the @eager-minds/cdk import), after creating the base stack:
const table = new Table(base, 'Orders');

// And in the loop that creates the services:
const handler = new ApiService(stack, constructId(service), { …, environment: { TABLE_NAME: table.tableName } });
table.grantReadWrite(handler);
```

Every construct, with examples, is in the
[@eager-minds/cdk reference](https://github.com/eagerminds/cdk/blob/main/docs/constructs.md).

### Your domain

You need a Route 53 hosted zone of your domain in the same account. Uncomment `domain` in the
environment in `config/environments.ts` and fill in its details. CloudFront requires the website's
certificate in `us-east-1`, so with a website prepare that region too (once):

```bash
npx cdk bootstrap aws://222222222222/us-east-1
```

Deploying creates the certificates and the addresses (`www.example.com` and `api.example.com` in the
example).

### Another environment

Add it to `environments` (for example, `staging`) and deploy it with
`npx cdk deploy "staging/*"`. If you are going to use it often, add its scripts to `package.json`,
like the `dev` ones.

### Deleting an environment

```bash
npx cdk destroy "dev/*"
```

An environment without `protect` (like `dev`) is a test one: it is deleted entirely, the website and
any data included, leaving nothing in the account. With a website and a domain, two small CDK log
groups are left (those of the functions that share the certificate between regions): delete them in
CloudWatch if you want.

In one with `protect: true` (like `prod`), what stores data (the website's bucket and, if you add
them, the tables) is kept so it is not lost by mistake, and its `base` stack cannot be deleted until
you remove `protect`.

### Messages in Spanish

The errors of the configuration and of `@eager-minds/cdk` are in English. For Spanish, add
`"@eager-minds/cdk:language": "es"` to the `context` of `cdk.json` (`init --lang es` already does
it), or set `EAGERMINDS_CDK_LANG=es`.

## Continuous integration

`.github/workflows/ci-cd.yml` checks every change with the CI of
[eagerminds/ci-cd](https://github.com/eagerminds/ci-cd): the tests (`npm test`) and that CDK
generates the templates (`npm run build`). Keep `package-lock.json` in the repository: CI needs it.
For now, deployments are done from your computer.

## If something fails

| Message | What is going on |
|---|---|
| `Fix config/environments.ts` | Below, it says which value is wrong and how it must be |
| `Unable to resolve AWS account` or `ExpiredToken` | There is no AWS session: `aws sso login` |
| `SSM parameter /cdk-bootstrap/… not found` or `the toolkit stack must be deployed` | The account or the region is not prepared: `npx cdk bootstrap` (step 4) |
| `the website directory … does not exist` | Build the website, or check `web.directory` |
| The example website says it could not call the API | Right after deploying, CloudFront takes a few minutes; if it goes on, check `ApiUrl` in the deployment output |
| The alarms do not arrive | Confirm the AWS subscription email (step 7) |

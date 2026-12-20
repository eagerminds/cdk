import type { ProjectConfig } from '../infra/config.ts';

/**
 * The project configuration. To start, this is the only file to change: your email, the AWS account
 * of each environment, what the project deploys (web, api) and, if you want, your domain. The guide
 * is in README.md.
 */
export const config: ProjectConfig = {
  // Short project name, lowercase and with hyphens. It goes into the name of everything created in
  // AWS, so do not change it after the first deployment.
  name: '__PROJECT_NAME__',

  // Who gets an email when something fails (for example, if the API returns errors).
  alarmEmails: ['ops@example.com'],

  // The environments: one to test (dev) and one for your users (prod). You can add more.
  environments: {
    // Without protect: a test environment, deleted entirely when destroyed, data included.
    dev: {
      account: '111111111111', // the AWS account: 12 digits
      region: 'eu-west-1', // where the resources are created (eu-west-1 is Ireland)
    },
    prod: {
      account: '222222222222',
      region: 'eu-west-1',
      protect: true, // keeps the data even if the environment is destroyed
      // Your domain (optional). It needs a Route 53 hosted zone in the same account.
      // domain: {
      //   hostedZoneId: 'Z0123456789ABCDEFGHIJ',
      //   hostedZoneName: 'example.com',
      //   web: 'www.example.com',
      //   api: 'api.example.com',
      // },
    },
  },

  // The website: the folder with the built site, as its repository publishes it. Paths are relative
  // to this project: a package ('node_modules/@acme/web/dist') or a folder next to it ('../web/dist').
  // web: { directory: 'node_modules/@acme/web/dist' },

  // The HTTP API: its OpenAPI contract and the services that handle its operations, by tag. A service
  // gives its source (entry, bundled on deploy) or its built code (code, a folder).
  // api: {
  //   contract: 'node_modules/@acme/api-contract/openapi.json',
  //   services: {
  //     orders: { tags: ['Orders'], code: 'node_modules/@acme/orders-service/dist', handler: 'index.handler' },
  //   },
  // },
};

import { App } from 'aws-cdk-lib';
import { config } from '../config/environments.ts';
import { createEnvironment } from './environment.ts';

// The entry point that CDK runs (see cdk.json): creates the stacks of every environment.
const app = new App();
for (const name of Object.keys(config.environments)) createEnvironment(app, config, name);

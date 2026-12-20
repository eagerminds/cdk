import { App } from 'aws-cdk-lib';
import { config } from '../config/environments.ts';
import { createEnvironment } from './environment.ts';

// El punto de entrada, que ejecuta CDK (ver cdk.json): crea los stacks de cada entorno.
const app = new App();
for (const name of Object.keys(config.environments)) createEnvironment(app, config, name);

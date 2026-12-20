import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { config } from '../config/environments.ts';
import { createEnvironment } from '../infra/environment.ts';

// Comprueba, sin desplegar nada ni conectarse a AWS, que cada entorno se genera bien.
describe.each(Object.keys(config.environments))('el entorno %s', (name) => {
  it('tiene la web, el API con su función y las alarmas', () => {
    // Sin empaquetar las funciones, que es lo lento.
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const stage = createEnvironment(app, config, name);
    const template = Template.fromStack(stage.node.findChild('App') as Stack);
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);
    template.resourceCountIs('AWS::ApiGatewayV2::Api', 1);
    template.resourceCountIs('AWS::Lambda::Function', 2); // la del API y la que sube la web
    expect(template.findResources('AWS::SNS::Subscription')).not.toEqual({});
  });

  const protect = config.environments[name]?.protect === true;
  it(protect ? 'conserva los datos aunque se borre el entorno' : 'se borra entero, datos incluidos', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const stage = createEnvironment(app, config, name);
    const base = Template.fromStack(stage.node.findChild('Base') as Stack);
    base.hasResource('AWS::S3::Bucket', { DeletionPolicy: protect ? 'Retain' : 'Delete' });
  });
});

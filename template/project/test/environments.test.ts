import { App, Stack, type Stage } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { config } from '../config/environments.ts';
import { createEnvironment } from '../infra/environment.ts';

// Checks, without deploying anything or connecting to AWS, that every environment is generated well.
describe.each(Object.keys(config.environments))('the %s environment', (name) => {
  // Without bundling the functions, which is the slow part.
  const synthesize = (): Stage => createEnvironment(new App({ context: { 'aws:cdk:bundling-stacks': [] } }), config, name);
  const resources = (stack: Stack) => Object.values(Template.fromStack(stack).toJSON().Resources ?? {}) as { Type: string; DeletionPolicy?: string }[];

  it('has the alarms, and the website and the API when they are configured', () => {
    const template = Template.fromStack(synthesize().node.findChild('App') as Stack);
    expect(template.findResources('AWS::SNS::Subscription')).not.toEqual({});
    template.resourceCountIs('AWS::CloudFront::Distribution', config.web === undefined ? 0 : 1);
    template.resourceCountIs('AWS::ApiGatewayV2::Api', config.api === undefined ? 0 : 1);
  });

  const protect = config.environments[name]?.protect === true;
  it(protect ? 'keeps the data even if the environment is destroyed' : 'is deleted entirely, data included', () => {
    const stage = synthesize();
    const base = stage.node.findChild('Base') as Stack;
    expect(base.terminationProtection).toBe(protect);
    const retained = [base, stage.node.findChild('App') as Stack].flatMap(resources).filter((resource) => resource.DeletionPolicy === 'Retain');
    if (protect) expect(resources(base).filter((resource) => resource.Type === 'AWS::S3::Bucket' && resource.DeletionPolicy !== 'Retain')).toEqual([]);
    else expect(retained).toEqual([]);
  });
});

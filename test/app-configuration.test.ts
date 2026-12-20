import { Match, Template } from 'aws-cdk-lib/assertions';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import { describe, expect, it } from 'vitest';
import { AppConfiguration } from '../src/index.js';
import { actions, fixture, testStack } from './helpers.js';

function configuration() {
  const stack = testStack();
  const config = new AppConfiguration(stack, 'Config', {
    applicationName: 'shop',
    environments: ['production'],
    profiles: {
      catalog: { schema: fixture('catalog.schema.json'), initialContent: fixture('catalog.json') },
      campaigns: { schema: { type: 'array' }, initialContent: [], strategy: 'immediate' },
    },
  });
  return { stack, config };
}

describe('AppConfiguration', () => {
  it('creates the application, the environment and the hosted profiles with their JSON Schema validator', () => {
    const { stack } = configuration();
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::AppConfig::Application', { Name: 'shop' });
    template.hasResourceProperties('AWS::AppConfig::Environment', { Name: 'production' });
    template.hasResourceProperties('AWS::AppConfig::ConfigurationProfile', {
      Name: 'catalog',
      LocationUri: 'hosted',
      Type: 'AWS.Freeform',
      Validators: [{ Type: 'JSON_SCHEMA', Content: Match.stringLikeRegexp('"required": \\["plans"\\]') }],
    });
    template.hasResourceProperties('AWS::AppConfig::ConfigurationProfile', { Name: 'campaigns', Validators: [{ Type: 'JSON_SCHEMA', Content: '{"type":"array"}' }] });
  });

  it('has a gradual strategy and an immediate one that neither waits nor bakes', () => {
    const { stack } = configuration();
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::AppConfig::DeploymentStrategy', {
      Name: 'shop-immediate',
      GrowthFactor: 100,
      DeploymentDurationInMinutes: 0,
      FinalBakeTimeInMinutes: 0,
      ReplicateTo: 'NONE',
    });
    template.hasResourceProperties('AWS::AppConfig::DeploymentStrategy', {
      Name: 'shop-gradual',
      GrowthFactor: 20,
      DeploymentDurationInMinutes: 10,
      FinalBakeTimeInMinutes: 10,
    });
  });

  it('creates and deploys the first version, which is kept, and chains the environment deployments', () => {
    const { stack } = configuration();
    const template = Template.fromStack(stack);
    template.hasResource('AWS::AppConfig::HostedConfigurationVersion', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({ Content: '{ "plans": [] }\n', ContentType: 'application/json' }),
    });
    template.hasResourceProperties('AWS::AppConfig::HostedConfigurationVersion', { Content: '[]', ContentType: 'application/json' });
    const deployments = template.findResources('AWS::AppConfig::Deployment');
    expect(Object.keys(deployments)).toHaveLength(2);
    const [first, second] = Object.entries(deployments);
    expect(second?.[1].DependsOn).toContain(first?.[0]);
    for (const [, deployment] of Object.entries(deployments)) {
      expect(deployment.Properties.DeploymentStrategyId.Ref).toMatch(/ImmediateStrategy/);
    }
  });

  it('rolls back with the environment alarms', () => {
    const stack = testStack();
    const alarm = new cloudwatch.Alarm(stack, 'Errors', {
      metric: new cloudwatch.Metric({ namespace: 'AWS/Lambda', metricName: 'Errors' }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    const config = new AppConfiguration(stack, 'Config', { applicationName: 'app', environments: { production: { monitors: [alarm] } } });
    config.addMonitor('production', 'arn:aws:cloudwatch:eu-west-1:123456789012:alarm:other');
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::AppConfig::Environment', {
      Monitors: [
        { AlarmArn: { 'Fn::GetAtt': [Match.stringLikeRegexp('Errors'), 'Arn'] }, AlarmRoleArn: Match.anyValue() },
        { AlarmArn: 'arn:aws:cloudwatch:eu-west-1:123456789012:alarm:other', AlarmRoleArn: Match.anyValue() },
      ],
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({ Statement: [Match.objectLike({ Principal: { Service: 'appconfig.amazonaws.com' } })] }),
    });
  });

  it('grants read access to a profile', () => {
    const { stack, config } = configuration();
    const role = new iam.Role(stack, 'Reader', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    config.profile('catalog').grantRead(role);
    Template.fromStack(stack).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: actions('appconfig:StartConfigurationSession', 'appconfig:GetLatestConfiguration'),
            Resource: { 'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp('/configuration/')])] },
          }),
        ],
      },
    });
  });

  it('grants write access to a profile: versions, deployment with its strategy and deployment lookups', () => {
    const { stack, config } = configuration();
    const role = new iam.Role(stack, 'Writer', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    config.profile('campaigns').grantWrite(role);
    const template = Template.fromStack(stack);
    const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    const actions = statements.flatMap((statement: { Action: string | string[] }) => statement.Action);
    for (const action of [
      'appconfig:CreateHostedConfigurationVersion',
      'appconfig:ListHostedConfigurationVersions',
      'appconfig:GetHostedConfigurationVersion',
      'appconfig:DeleteHostedConfigurationVersion',
      'appconfig:StartDeployment',
      'appconfig:GetDeployment',
    ]) {
      expect(actions).toContain(action);
    }
    const deploy = statements.find((statement: { Action: string | string[] }) => statement.Action === 'appconfig:StartDeployment');
    expect(JSON.stringify(deploy.Resource)).toContain('ImmediateStrategy');
    expect(JSON.stringify(deploy.Resource)).not.toContain('GradualStrategy');
  });

  it('gives the path of the AppConfig extension', () => {
    const { config } = configuration();
    expect(config.profile('catalog').extensionPath('production')).toBe('/applications/shop/environments/production/configurations/catalog');
  });

  it('fails with environments or profiles that do not exist', () => {
    const { config } = configuration();
    expect(() => config.profile('flags')).toThrow(/the profile "flags" does not exist/);
    expect(() => config.profile('catalog').extensionPath('staging')).toThrow(/the environment "staging" does not exist/);
    expect(() => config.addProfile('catalog')).toThrow(/already exists/);
  });
});

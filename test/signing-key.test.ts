import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { describe, expect, it } from 'vitest';
import { SigningKey } from '../src/index.js';
import { testStack } from './helpers.js';

function keyPolicy(template: Template) {
  return Object.values(template.findResources('AWS::KMS::Key'))[0]?.Properties.KeyPolicy.Statement as {
    Sid?: string;
    Effect: string;
    Action: string | string[];
    Condition?: Record<string, Record<string, unknown>>;
  }[];
}

describe('SigningKey', () => {
  it('creates an Ed25519 signing key, with a 30-day waiting period and retention', () => {
    const stack = testStack();
    new SigningKey(stack, 'Key', { alias: 'license-signing' });
    const template = Template.fromStack(stack);
    template.hasResource('AWS::KMS::Key', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({ KeySpec: 'ECC_NIST_EDWARDS25519', KeyUsage: 'SIGN_VERIFY', PendingWindowInDays: 30 }),
    });
    template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/license-signing' });
  });

  it('anyone in the account reads the public key, and only the signers sign', () => {
    const stack = testStack();
    new SigningKey(stack, 'Key', { signers: ['arn:aws:iam::123456789012:role/entitlements-*'] });
    const statements = keyPolicy(Template.fromStack(stack));
    const read = statements.find((statement) => statement.Sid === 'ReadPublicKeyFromAccount');
    expect(read?.Condition).toEqual({ StringEquals: { 'kms:CallerAccount': '123456789012' } });
    const deny = statements.find((statement) => statement.Sid === 'OnlySignersCanSign');
    expect(deny?.Effect).toBe('Deny');
    expect(deny?.Action).toBe('kms:Sign');
    expect(deny?.Condition).toEqual({ ArnNotLike: { 'aws:PrincipalArn': ['arn:aws:iam::123456789012:role/entitlements-*'] } });
  });

  it('a role in the same stack with permission to sign is added to the signers', () => {
    const stack = testStack();
    const key = new SigningKey(stack, 'Key');
    const role = new iam.Role(stack, 'Signer', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    key.grantSign(role);
    const template = Template.fromStack(stack);
    const deny = keyPolicy(template).find((statement) => statement.Sid === 'OnlySignersCanSign');
    const signers = deny?.Condition?.ArnNotLike?.['aws:PrincipalArn'] as { 'Fn::GetAtt': [string, string] }[];
    expect(signers).toHaveLength(1);
    expect(signers[0]?.['Fn::GetAtt'][0]).toMatch(/^Signer/);
    template.hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: [Match.objectLike({ Action: 'kms:Sign' })] } });
  });

  it('without signers, the deny leaves out everyone but the root user', () => {
    const stack = testStack();
    new SigningKey(stack, 'Key');
    const deny = keyPolicy(Template.fromStack(stack)).find((statement) => statement.Sid === 'OnlySignersCanSign');
    expect(JSON.stringify(deny?.Condition)).toContain(':iam::123456789012:root');
  });

  it('a role in another stack is not added automatically: it warns that it must go in signers', () => {
    const app = new App();
    const core = testStack({ app, id: 'Core' });
    const service = testStack({ app, id: 'Service' });
    const key = new SigningKey(core, 'Key');
    key.grantSign(new iam.Role(service, 'Signer', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') }));
    Annotations.fromStack(core).hasInfo('*', Match.stringLikeRegexp('can only sign if its ARN is in `signers`'));
    expect(core.dependencies).not.toContain(service);
  });
});

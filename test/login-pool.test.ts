import { App, SecretValue, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { describe, expect, it } from 'vitest';
import { LoginPool, NodeFunction } from '../src/index.js';
import { actions, fixture, handlerEntry, testStack } from './helpers.js';

function certificate(stack: Stack) {
  return acm.Certificate.fromCertificateArn(stack, 'Cert', 'arn:aws:acm:us-east-1:123456789012:certificate/abc');
}

describe('LoginPool', () => {
  it('creates an Essentials pool with passkeys, optional TOTP, open sign-up and deletion protection', () => {
    const stack = testStack();
    new LoginPool(stack, 'People', { domain: { domainName: 'login.example.com', certificate: certificate(stack) } });
    const template = Template.fromStack(stack);
    template.hasResource('AWS::Cognito::UserPool', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        UserPoolTier: 'ESSENTIALS',
        DeletionProtection: 'ACTIVE',
        MfaConfiguration: 'OPTIONAL',
        EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
        AdminCreateUserConfig: { AllowAdminCreateUserOnly: false },
        Policies: Match.objectLike({ SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] } }),
        WebAuthnRelyingPartyID: 'login.example.com',
        UsernameAttributes: ['email'],
      }),
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', { Domain: 'login.example.com', ManagedLoginVersion: 2 });
  });

  it('the administrators variant has no open sign-up and requires a second factor', () => {
    const stack = testStack();
    new LoginPool(stack, 'Admins', { variant: 'admins', cognitoDomainPrefix: 'acme-admin' });
    Template.fromStack(stack).hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      MfaConfiguration: 'ON',
      WebAuthnUserVerification: 'required',
      WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
    });
  });

  it('creates the custom domain alias to its CloudFront distribution, without deprecated APIs', () => {
    const stack = testStack();
    const hostedZone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    new LoginPool(stack, 'People', { domain: { domainName: 'login.example.com', certificate: certificate(stack), hostedZone } });
    const template = Template.fromStack(stack);
    for (const type of ['A', 'AAAA']) {
      template.hasResourceProperties('AWS::Route53::RecordSet', {
        Name: 'login.example.com.',
        Type: type,
        AliasTarget: {
          DNSName: { 'Fn::GetAtt': [Match.stringLikeRegexp('^PeopleUserPoolDomain'), 'CloudFrontDistribution'] },
          HostedZoneId: Match.anyValue(),
        },
      });
    }
    const zoneIds = Object.values(template.findResources('AWS::Route53::RecordSet')).map((record) => JSON.stringify(stack.resolve(record.Properties.AliasTarget.HostedZoneId)));
    expect(zoneIds.every((id) => id.includes('Z2FDTNDATAQYW2') || id.includes('Fn::FindInMap'))).toBe(true);
  });

  it('a branding without settings uses the Cognito values, and one with images and no settings is rejected on synthesis', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People', { cognitoDomainPrefix: 'acme' });
    login.addApplications({ product: 'acme', branding: {}, applications: [{ id: 'web', platform: 'WEB', callbackUrls: ['https://acme.com/cb'] }] });
    Template.fromStack(stack).hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      UseCognitoProvidedValues: true,
      Settings: Match.absent(),
      Assets: Match.absent(),
    });
    expect(() =>
      login.addApplications(
        {
          product: 'other',
          applications: [
            { id: 'web', platform: 'WEB', callbackUrls: ['https://other.example.com/cb'], branding: { assets: [{ category: 'PAGE_HEADER_LOGO', colorMode: 'LIGHT', file: 'logo.svg' }] } },
          ],
        },
        fixture('branding'),
      ),
    ).toThrow(/the branding has images and no settings/);
  });

  it('administrators do not accept Google or Apple', () => {
    const stack = testStack();
    expect(
      () => new LoginPool(stack, 'Admins', { variant: 'admins', google: { clientId: 'id', clientSecret: SecretValue.unsafePlainText('s') } }),
    ).toThrow(/does not accept Google or Apple/);
  });

  it('adds Google and Apple to the applications', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People', {
      cognitoDomainPrefix: 'acme',
      google: { clientId: 'google-id', clientSecret: SecretValue.unsafePlainText('secret') },
      apple: { clientId: 'com.acme.signin', teamId: 'TEAM', keyId: 'KEY', privateKey: SecretValue.unsafePlainText('key') },
    });
    login.addApplications({ product: 'acme', applications: [{ id: 'web', platform: 'WEB', callbackUrls: ['https://acme.com/cb'] }] });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::Cognito::UserPoolIdentityProvider', { ProviderType: 'Google' });
    template.hasResourceProperties('AWS::Cognito::UserPoolIdentityProvider', { ProviderType: 'SignInWithApple' });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', { SupportedIdentityProviders: ['COGNITO', 'Google', 'SignInWithApple'] });
  });

  it('reads the applications from a file, with their URLs, their branding and rotating tokens', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People', {
      domain: { domainName: 'login.example.com', certificate: certificate(stack) },
      resourceServers: [{ identifier: 'platform', scopes: [{ name: 'entitlements.read', description: 'Read entitlements' }] }],
    });
    const applications = login.addApplicationsFromFile(fixture('acme.yaml'));
    const template = Template.fromStack(stack);

    expect(applications.map((application) => [application.id, application.product, application.platform])).toEqual([
      ['web', 'acme', 'WEB'],
      ['macos', 'acme', 'MACOS'],
      ['backend', 'acme', 'SERVER'],
    ]);
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'acme-web',
      CallbackURLs: ['https://acme.example.com/auth/callback'],
      LogoutURLs: ['https://acme.example.com/'],
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: ['openid', 'email', 'profile'],
      GenerateSecret: false,
      RefreshTokenRotation: { Feature: 'ENABLED', RetryGracePeriodSeconds: 10 },
      ExplicitAuthFlows: ['ALLOW_USER_SRP_AUTH', 'ALLOW_USER_AUTH'],
      EnableTokenRevocation: true,
      PreventUserExistenceErrors: 'ENABLED',
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'acme-macos',
      CallbackURLs: ['acme://auth/callback', 'https://acme.example.com/app/callback'],
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'acme-backend',
      AllowedOAuthFlows: ['client_credentials'],
      AllowedOAuthScopes: ['platform/entitlements.read'],
      GenerateSecret: true,
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolResourceServer', { Identifier: 'platform' });
    template.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      UseCognitoProvidedValues: false,
      Settings: { components: { pageBackground: { lightMode: { color: 'ffffffff' } } } },
      Assets: [Match.objectLike({ Category: 'PAGE_HEADER_LOGO', ColorMode: 'LIGHT', Extension: 'SVG', Bytes: Match.stringLikeRegexp('^PHN2Zy') })],
    });
    template.resourceCountIs('AWS::Cognito::ManagedLoginBranding', 1);
  });

  it('returns CLIENTS and CLIENT_PLATFORMS as JSON with the client ids, also for applications registered later', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People', { cognitoDomainPrefix: 'acme' });
    login.addApplications({ product: 'acme', applications: [{ id: 'macos', platform: 'MACOS', callbackUrls: ['acme://cb'] }] });
    const fn = new NodeFunction(stack, 'Fn', { entry: handlerEntry, environment: login.clientEnvironment() });
    login.addApplications({ product: null, applications: [{ id: 'account', platform: 'WEB', callbackUrls: ['https://account.example.com/cb'] }] });
    expect(fn).toBeDefined();
    const variables = Object.values(Template.fromStack(stack).findResources('AWS::Lambda::Function'))[0]?.Properties.Environment.Variables;
    expect(JSON.stringify(variables.CLIENTS)).toMatch(/PeopleUserPoolClientAcmeMacos/);
    expect(JSON.stringify(variables.CLIENT_PLATFORMS)).toContain('MACOS');
    // With sample ids, the resolved value is JSON.
    const resolved = (variables.CLIENTS as { 'Fn::Join': [string, (string | { Ref: string })[]] })['Fn::Join'][1]
      .map((part) => (typeof part === 'string' ? part : `id-${part.Ref.slice(-8)}`))
      .join('');
    expect(Object.values(JSON.parse(resolved))).toEqual(['acme', null]);
  });

  it('adds the triggers, with the token generation one in V2_0 and the permission to invoke them', () => {
    const stack = testStack();
    const trigger = new NodeFunction(stack, 'Trigger', { entry: handlerEntry });
    new LoginPool(stack, 'People', { triggers: { preTokenGeneration: trigger, postConfirmation: trigger } });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      LambdaConfig: {
        PreTokenGenerationConfig: { LambdaArn: Match.anyValue(), LambdaVersion: 'V2_0' },
        PostConfirmation: Match.anyValue(),
      },
    });
    template.hasResourceProperties('AWS::Lambda::Permission', { Principal: 'cognito-idp.amazonaws.com', Action: 'lambda:InvokeFunction' });
  });

  it('accepts triggers from another stack by ARN, with the permission created in the function stack', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const core = testStack({ app, id: 'Core' });
    const service = testStack({ app, id: 'Service' });
    const arn = 'arn:aws:lambda:eu-west-1:123456789012:function:accounts-pre-token';
    const login = new LoginPool(core, 'People', { triggers: { preTokenGeneration: arn, preSignUp: arn } });
    login.allowInvoke(new NodeFunction(service, 'Trigger', { entry: handlerEntry }));

    Template.fromStack(core).hasResourceProperties('AWS::Cognito::UserPool', {
      LambdaConfig: { PreTokenGenerationConfig: { LambdaArn: arn, LambdaVersion: 'V2_0' }, PreSignUp: arn },
    });
    Template.fromStack(service).hasResourceProperties('AWS::Lambda::Permission', { Principal: 'cognito-idp.amazonaws.com' });
    expect(core.dependencies).not.toContain(service);
  });

  it('limits an application to some providers and marks it for linking, with LINK_CLIENTS for the pre sign-up trigger of another stack', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const core = testStack({ app, id: 'Core' });
    const accounts = testStack({ app, id: 'Accounts' });
    const login = new LoginPool(core, 'People', {
      cognitoDomainPrefix: 'acme',
      google: { clientId: 'google-id', clientSecret: SecretValue.unsafePlainText('secret') },
      apple: { clientId: 'com.acme.signin', teamId: 'TEAM', keyId: 'KEY', privateKey: SecretValue.unsafePlainText('key') },
      triggers: { preSignUp: 'arn:aws:lambda:eu-west-1:123456789012:function:accounts-pre-signup' },
    });
    const preSignUp = new NodeFunction(accounts, 'PreSignUp', { entry: handlerEntry, environment: { LINK_CLIENTS: login.linkClientsJson() } });
    login.allowInvoke(preSignUp);
    const [account, link] = login.addApplications({
      product: null,
      baseUrl: 'https://account.example.com',
      applications: [
        { id: 'account', platform: 'WEB', callbackUrls: ['/callback', '/security'] },
        { id: 'link', platform: 'WEB', providers: ['google', 'apple'], link: true, scopes: ['openid', 'email'], callbackUrls: ['/security/link'], logoutUrls: ['/security/link'] },
      ],
    });

    expect([account?.link, link?.link]).toEqual([false, true]);
    const template = Template.fromStack(core);
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', { ClientName: 'common-account', SupportedIdentityProviders: ['COGNITO', 'Google', 'SignInWithApple'] });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'common-link',
      SupportedIdentityProviders: ['Google', 'SignInWithApple'],
      AllowedOAuthScopes: ['openid', 'email'],
      CallbackURLs: ['https://account.example.com/security/link'],
    });
    const variables = Object.values(Template.fromStack(accounts).findResources('AWS::Lambda::Function'))[0]?.Properties.Environment.Variables;
    const linkClients = JSON.stringify(variables.LINK_CLIENTS);
    expect(linkClients).toMatch(/PeopleUserPoolClientCommonLink/);
    expect(linkClients).not.toMatch(/PeopleUserPoolClientCommonAccount/);
    expect(accounts.dependencies).toContain(core);
    expect(core.dependencies).not.toContain(accounts);
  });

  it('rejects a provider the pool does not have or that does not exist, and providers or linking in client credentials', () => {
    const login = new LoginPool(testStack(), 'People', { google: { clientId: 'google-id', clientSecret: SecretValue.unsafePlainText('secret') } });
    const web = { id: 'web', platform: 'WEB' as const, callbackUrls: ['https://x.example.com/cb'] };
    expect(() => login.addApplications({ applications: [{ ...web, providers: ['apple'] }] })).toThrow(/asks for apple, which the pool does not have/);
    expect(() => login.addApplications({ applications: [{ ...web, providers: ['facebook' as 'google'] }] })).toThrow(/provider "facebook" is not supported/);
    expect(() => login.addApplications({ applications: [{ ...web, providers: [] }] })).toThrow(/at least one provider/);
    const backend = { id: 'backend', platform: 'SERVER' as const, clientCredentials: true, scopes: ['platform/read'] };
    expect(() => login.addApplications({ applications: [{ ...backend, providers: ['cognito'] }] })).toThrow(/remove `providers`/);
    expect(() => login.addApplications({ applications: [{ ...backend, link: true }] })).toThrow(/cannot be for linking/);
  });

  it('grants user administration: look up, sign out, disable, enable, delete and link a provider', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People');
    login.grantManageUsers(new iam.Role(stack, 'Accounts', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') }));
    Template.fromStack(stack).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: actions(
              'cognito-idp:AdminGetUser',
              'cognito-idp:AdminUserGlobalSignOut',
              'cognito-idp:AdminDisableUser',
              'cognito-idp:AdminEnableUser',
              'cognito-idp:AdminDeleteUser',
              'cognito-idp:AdminLinkProviderForUser',
            ),
          }),
        ],
      },
    });
  });

  it('rejects applications without a callback URL, with an unknown platform or with a relative URL without baseUrl', () => {
    const login = new LoginPool(testStack(), 'People');
    expect(() => login.addApplications({ applications: [{ id: 'web', platform: 'WEB' }] })).toThrow(/at least one callback URL/);
    expect(() => login.addApplications({ applications: [{ id: 'tv', platform: 'TVOS' as 'WEB', callbackUrls: ['https://x'] }] })).toThrow(/platform "TVOS"/);
    expect(() => login.addApplications({ applications: [{ id: 'web', platform: 'WEB', callbackUrls: ['/cb'] }] })).toThrow(/has no `baseUrl`/);
  });

  it('accepts another file format with a mapper', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People');
    const applications = login.addApplicationsFromFile(fixture('acme.yaml'), (document) => {
      const { product, baseUrl, applications: list } = document as { product: string; baseUrl: string; applications: { id: string; platform: string; callbackUrls?: string[] }[] };
      return {
        product: `${product}-mapped`,
        baseUrl,
        applications: list.filter((application) => application.platform !== 'SERVER').map(({ id, platform, callbackUrls }) => ({ id, platform: platform as 'WEB', callbackUrls })),
      };
    });
    expect(applications.map((application) => application.product)).toEqual(['acme-mapped', 'acme-mapped']);
  });
});

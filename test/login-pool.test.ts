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
  it('crea un grupo Essentials con llaves de acceso, TOTP opcional, registro abierto y protección contra borrado', () => {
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

  it('la variante de administradores no tiene registro abierto y exige segundo factor', () => {
    const stack = testStack();
    new LoginPool(stack, 'Admins', { variant: 'admins', cognitoDomainPrefix: 'acme-admin' });
    Template.fromStack(stack).hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      MfaConfiguration: 'ON',
      WebAuthnUserVerification: 'required',
      WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
    });
  });

  it('crea el alias del dominio propio hacia su distribución de CloudFront, sin APIs obsoletas', () => {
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

  it('una marca sin ajustes usa los valores de Cognito, y con imágenes y sin ajustes se rechaza al generar', () => {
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
          product: 'otro',
          applications: [
            { id: 'web', platform: 'WEB', callbackUrls: ['https://otro.com/cb'], branding: { assets: [{ category: 'PAGE_HEADER_LOGO', colorMode: 'LIGHT', file: 'logo.svg' }] } },
          ],
        },
        fixture('branding'),
      ),
    ).toThrow(/la marca tiene imágenes y no tiene ajustes/);
  });

  it('los administradores no admiten Google ni Apple', () => {
    const stack = testStack();
    expect(
      () => new LoginPool(stack, 'Admins', { variant: 'admins', google: { clientId: 'id', clientSecret: SecretValue.unsafePlainText('s') } }),
    ).toThrow(/no admite Google ni Apple/);
  });

  it('añade Google y Apple a las aplicaciones', () => {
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

  it('lee las aplicaciones de un fichero, con sus direcciones, su marca y tokens que rotan', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People', {
      domain: { domainName: 'login.example.com', certificate: certificate(stack) },
      resourceServers: [{ identifier: 'platform', scopes: [{ name: 'entitlements.read', description: 'Leer permisos' }] }],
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

  it('devuelve CLIENTS y CLIENT_PLATFORMS como JSON con los identificadores de cliente, también de las aplicaciones registradas después', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People', { cognitoDomainPrefix: 'acme' });
    login.addApplications({ product: 'acme', applications: [{ id: 'macos', platform: 'MACOS', callbackUrls: ['acme://cb'] }] });
    const fn = new NodeFunction(stack, 'Fn', { entry: handlerEntry, environment: login.clientEnvironment() });
    login.addApplications({ product: null, applications: [{ id: 'account', platform: 'WEB', callbackUrls: ['https://account.example.com/cb'] }] });
    expect(fn).toBeDefined();
    const variables = Object.values(Template.fromStack(stack).findResources('AWS::Lambda::Function'))[0]?.Properties.Environment.Variables;
    expect(JSON.stringify(variables.CLIENTS)).toMatch(/PeopleUserPoolClientAcmeMacos/);
    expect(JSON.stringify(variables.CLIENT_PLATFORMS)).toContain('MACOS');
    // Con identificadores de ejemplo, el valor resuelto es JSON.
    const resolved = (variables.CLIENTS as { 'Fn::Join': [string, (string | { Ref: string })[]] })['Fn::Join'][1]
      .map((part) => (typeof part === 'string' ? part : `id-${part.Ref.slice(-8)}`))
      .join('');
    expect(Object.values(JSON.parse(resolved))).toEqual(['acme', null]);
  });

  it('añade los triggers, con el de generación de tokens en V2_0 y el permiso para invocarlos', () => {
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

  it('acepta triggers de otro stack por ARN, con el permiso creado en el stack de la Lambda', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const core = testStack({ app, id: 'Core' });
    const service = testStack({ app, id: 'Service' });
    const arn = 'arn:aws:lambda:eu-west-1:123456789012:function:cuentas-pre-token';
    const login = new LoginPool(core, 'People', { triggers: { preTokenGeneration: arn, preSignUp: arn } });
    login.allowInvoke(new NodeFunction(service, 'Trigger', { entry: handlerEntry }));

    Template.fromStack(core).hasResourceProperties('AWS::Cognito::UserPool', {
      LambdaConfig: { PreTokenGenerationConfig: { LambdaArn: arn, LambdaVersion: 'V2_0' }, PreSignUp: arn },
    });
    Template.fromStack(service).hasResourceProperties('AWS::Lambda::Permission', { Principal: 'cognito-idp.amazonaws.com' });
    expect(core.dependencies).not.toContain(service);
  });

  it('limita una aplicación a unos proveedores y la marca para vincular, con LINK_CLIENTS para el trigger de prealta de otro stack', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const core = testStack({ app, id: 'Core' });
    const cuentas = testStack({ app, id: 'Cuentas' });
    const login = new LoginPool(core, 'People', {
      cognitoDomainPrefix: 'acme',
      google: { clientId: 'google-id', clientSecret: SecretValue.unsafePlainText('secret') },
      apple: { clientId: 'com.acme.signin', teamId: 'TEAM', keyId: 'KEY', privateKey: SecretValue.unsafePlainText('key') },
      triggers: { preSignUp: 'arn:aws:lambda:eu-west-1:123456789012:function:cuentas-pre-signup' },
    });
    const preSignUp = new NodeFunction(cuentas, 'PreSignUp', { entry: handlerEntry, environment: { LINK_CLIENTS: login.linkClientsJson() } });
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
    const variables = Object.values(Template.fromStack(cuentas).findResources('AWS::Lambda::Function'))[0]?.Properties.Environment.Variables;
    const linkClients = JSON.stringify(variables.LINK_CLIENTS);
    expect(linkClients).toMatch(/PeopleUserPoolClientCommonLink/);
    expect(linkClients).not.toMatch(/PeopleUserPoolClientCommonAccount/);
    expect(cuentas.dependencies).toContain(core);
    expect(core.dependencies).not.toContain(cuentas);
  });

  it('rechaza un proveedor que el grupo no tiene o que no existe, y proveedores o vincular en las credenciales de aplicación', () => {
    const login = new LoginPool(testStack(), 'People', { google: { clientId: 'google-id', clientSecret: SecretValue.unsafePlainText('secret') } });
    const web = { id: 'web', platform: 'WEB' as const, callbackUrls: ['https://x.example.com/cb'] };
    expect(() => login.addApplications({ applications: [{ ...web, providers: ['apple'] }] })).toThrow(/pide apple, que el grupo no tiene/);
    expect(() => login.addApplications({ applications: [{ ...web, providers: ['facebook' as 'google'] }] })).toThrow(/proveedor "facebook" no admitido/);
    expect(() => login.addApplications({ applications: [{ ...web, providers: [] }] })).toThrow(/al menos un proveedor/);
    const backend = { id: 'backend', platform: 'SERVER' as const, clientCredentials: true, scopes: ['platform/read'] };
    expect(() => login.addApplications({ applications: [{ ...backend, providers: ['cognito'] }] })).toThrow(/quita `providers`/);
    expect(() => login.addApplications({ applications: [{ ...backend, link: true }] })).toThrow(/no pueden ser para vincular/);
  });

  it('da permiso de administrar usuarios: consultar, cerrar sesiones, desactivar, activar, borrar y vincular un proveedor', () => {
    const stack = testStack();
    const login = new LoginPool(stack, 'People');
    login.grantManageUsers(new iam.Role(stack, 'Cuentas', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') }));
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

  it('rechaza aplicaciones sin dirección de retorno, con plataforma desconocida o con una dirección relativa sin baseUrl', () => {
    const login = new LoginPool(testStack(), 'People');
    expect(() => login.addApplications({ applications: [{ id: 'web', platform: 'WEB' }] })).toThrow(/al menos una dirección de retorno/);
    expect(() => login.addApplications({ applications: [{ id: 'tv', platform: 'TVOS' as 'WEB', callbackUrls: ['https://x'] }] })).toThrow(/plataforma "TVOS"/);
    expect(() => login.addApplications({ applications: [{ id: 'web', platform: 'WEB', callbackUrls: ['/cb'] }] })).toThrow(/no tiene `baseUrl`/);
  });

  it('acepta otro formato de fichero con un conversor', () => {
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

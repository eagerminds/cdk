import { Duration, Lazy, RemovalPolicy, SecretValue, Stack } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { NodeFunction } from '../lambda/node-function.js';
import {
  readApplicationsFile,
  resolveApplications,
  type ApplicationsFile,
  type ApplicationsFileMapper,
  type IdentityProviderName,
  type Platform,
  type ResolvedApplication,
} from './applications.js';
import { pascal, upperFirst } from '../internal/names.js';

const messages = catalog({
  en: {
    adminProviders: (path: string) => `${path}: the administrators pool does not accept Google or Apple.`,
    domainOrPrefix: (path: string) => `${path}: give \`domain\` or \`cognitoDomainPrefix\`, not both.`,
    unknownApplication: (path: string, id: string, product: string | null) =>
      `${path}: there is no application "${id}" ${product === null ? 'without a product' : `of ${product}`}.`,
    missingProviders: (path: string, id: string, missing: readonly string[], available: readonly string[]) =>
      `${path}: the application "${id}" asks for ${missing.join(' and ')}, which the pool does not have (${available.join(', ')}).`,
    brandingDomain: (path: string, id: string) => `${path}: the branding of "${id}" needs a domain (\`domain\` or \`cognitoDomainPrefix\`).`,
  },
  es: {
    adminProviders: (path: string) => `${path}: el grupo de administradores no admite Google ni Apple.`,
    domainOrPrefix: (path: string) => `${path}: indica \`domain\` o \`cognitoDomainPrefix\`, no los dos.`,
    unknownApplication: (path: string, id: string, product: string | null) => `${path}: no hay aplicación "${id}" de ${product ?? 'sin producto'}.`,
    missingProviders: (path: string, id: string, missing: readonly string[], available: readonly string[]) =>
      `${path}: la aplicación "${id}" pide ${missing.join(' y ')}, que el grupo no tiene (${available.join(', ')}).`,
    brandingDomain: (path: string, id: string) => `${path}: la marca de "${id}" necesita un dominio (\`domain\` o \`cognitoDomainPrefix\`).`,
  },
});

/** Cognito triggers. Each one is a function of this stack, or the ARN of one in another stack. */
export interface LoginTriggers {
  readonly preSignUp?: TriggerFunction;
  readonly postConfirmation?: TriggerFunction;
  readonly preAuthentication?: TriggerFunction;
  readonly postAuthentication?: TriggerFunction;
  /** Token generation, in its version 2 (`V2_0`, which needs the Essentials plan): it also customizes the access token. */
  readonly preTokenGeneration?: TriggerFunction;
  readonly customMessage?: TriggerFunction;
  readonly userMigration?: TriggerFunction;
}

/**
 * A function for a trigger. If it is in another stack (for example, a service's), pass its ARN and
 * give the permission to invoke it in that stack with {@link LoginPool.allowInvoke}: that way there is
 * no circular reference between the pool's stack and the service's.
 */
export type TriggerFunction = lambda.IFunction | NodeFunction | string;

export interface GoogleProviderOptions {
  readonly clientId: string;
  readonly clientSecret: SecretValue;
}

export interface AppleProviderOptions {
  /** The Services ID. */
  readonly clientId: string;
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: SecretValue;
}

export interface LoginDomainOptions {
  /** For example, `login.example.com`. The parent domain must resolve (an A record). */
  readonly domainName: string;
  /** Certificate in `us-east-1`, which is where Cognito requires it. */
  readonly certificate: acm.ICertificate;
  /** Zone the alias is created in. */
  readonly hostedZone?: route53.IHostedZone;
}

export interface ResourceServerOptions {
  /** Identifier, which is the prefix of its scopes (`orders` in `orders/orders.read`). */
  readonly identifier: string;
  readonly name?: string;
  readonly scopes: readonly { readonly name: string; readonly description: string }[];
}

export interface LoginEmailOptions {
  /** Sender, verified in SES. */
  readonly from: string;
  readonly fromName?: string;
  readonly replyTo?: string;
  /** SES configuration set. */
  readonly configurationSetName?: string;
  /** SES region. Default: the stack's. */
  readonly sesRegion?: string;
}

export interface LoginPoolProps {
  /**
   * `people`: open sign-up, optional Google and Apple, optional second factor.
   * `admins`: no open sign-up or external providers, and a required second factor (TOTP or a passkey
   * with user verification). Default: `people`.
   */
  readonly variant?: 'people' | 'admins';
  readonly userPoolName?: string;
  /** Custom domain of the managed login. */
  readonly domain?: LoginDomainOptions;
  /** Cognito domain prefix (`<prefix>.auth.<region>.amazoncognito.com`), if there is no custom domain. */
  readonly cognitoDomainPrefix?: string;
  /** Mail from SES. Default: Cognito's (with a low daily limit). */
  readonly email?: LoginEmailOptions;
  readonly google?: GoogleProviderOptions;
  readonly apple?: AppleProviderOptions;
  /** Relying party id of the passkeys. Default: the custom domain. */
  readonly passkeyRelyingPartyId?: string;
  readonly triggers?: LoginTriggers;
  /** Resource servers, with the scopes of the client credentials. */
  readonly resourceServers?: readonly ResourceServerOptions[];
  /** Token validity. Default: 1 hour (access and id) and 30 days (refresh). */
  readonly tokenValidity?: { readonly access?: Duration; readonly id?: Duration; readonly refresh?: Duration };
  /** Window in which the previous refresh token is still valid after rotating. Default: 10 seconds. */
  readonly refreshTokenRotationGracePeriod?: Duration;
  /** Default: 12 characters with uppercase, lowercase and digits. */
  readonly passwordPolicy?: cognito.PasswordPolicy;
  /** Deletion protection. Default: on. */
  readonly deletionProtection?: boolean;
  /** Default: kept. */
  readonly removalPolicy?: RemovalPolicy;
}

/** A registered application, with what the services need. */
export interface LoginApplication {
  readonly id: string;
  readonly product: string | null;
  readonly platform: Platform;
  readonly client: cognito.UserPoolClient;
  readonly clientId: string;
  /** It is for linking a provider to an existing account (`LINK_CLIENTS`). */
  readonly link: boolean;
}

/**
 * Actions to administer users: look up, sign out, disable and enable, delete and link a provider.
 */
const MANAGE_USER_ACTIONS = [
  'cognito-idp:AdminGetUser',
  'cognito-idp:AdminUserGlobalSignOut',
  'cognito-idp:AdminDisableUser',
  'cognito-idp:AdminEnableUser',
  'cognito-idp:AdminDeleteUser',
  'cognito-idp:AdminLinkProviderForUser',
];

const CLIENT_PROVIDERS: Record<IdentityProviderName, cognito.UserPoolClientIdentityProvider> = {
  cognito: cognito.UserPoolClientIdentityProvider.COGNITO,
  google: cognito.UserPoolClientIdentityProvider.GOOGLE,
  apple: cognito.UserPoolClientIdentityProvider.APPLE,
};

const TRIGGER_OPERATIONS: Record<keyof LoginTriggers, cognito.UserPoolOperation> = {
  preSignUp: cognito.UserPoolOperation.PRE_SIGN_UP,
  postConfirmation: cognito.UserPoolOperation.POST_CONFIRMATION,
  preAuthentication: cognito.UserPoolOperation.PRE_AUTHENTICATION,
  postAuthentication: cognito.UserPoolOperation.POST_AUTHENTICATION,
  preTokenGeneration: cognito.UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG,
  customMessage: cognito.UserPoolOperation.CUSTOM_MESSAGE,
  userMigration: cognito.UserPoolOperation.USER_MIGRATION,
};

/** The `LambdaConfig` property of each trigger, for those given by ARN. */
const TRIGGER_CONFIG_KEYS: Record<keyof LoginTriggers, string> = {
  preSignUp: 'preSignUp',
  postConfirmation: 'postConfirmation',
  preAuthentication: 'preAuthentication',
  postAuthentication: 'postAuthentication',
  preTokenGeneration: 'preTokenGenerationConfig',
  customMessage: 'customMessage',
  userMigration: 'userMigration',
};

/**
 * A Cognito user pool (Essentials plan) with managed login and a branding style per application,
 * optional Google and Apple, passkeys and TOTP, rotating refresh tokens, triggers and deletion
 * protection. The applications (app clients) are read from files, for example one per product.
 *
 * ```ts
 * const login = new LoginPool(this, 'People', {
 *   domain: { domainName: 'login.example.com', certificate, hostedZone: zone },
 *   email: { from: 'no-reply@example.com' },
 * });
 * login.addApplicationsFromFile('infra/products/acme.yaml');
 * service.addEnvironment('CLIENTS', login.clientsJson());
 * ```
 *
 * The application lists ({@link clientsJson}, {@link clientPlatformsJson} and
 * {@link linkClientsJson}) are computed when the template is synthesized: they include the
 * applications registered after asking for them.
 */
export class LoginPool extends Construct {
  readonly userPool: cognito.UserPool;
  readonly domain?: cognito.UserPoolDomain;
  readonly resourceServers: Record<string, cognito.UserPoolResourceServer> = {};
  readonly variant: 'people' | 'admins';
  private readonly applicationList: LoginApplication[] = [];
  private readonly providers: IdentityProviderName[] = ['cognito'];
  private readonly providerConstructs: Construct[] = [];
  private readonly props: LoginPoolProps;

  constructor(scope: Construct, id: string, props: LoginPoolProps = {}) {
    super(scope, id);
    this.props = props;
    this.variant = props.variant ?? 'people';
    const admins = this.variant === 'admins';
    const text = messages(this);
    if (admins && (props.google !== undefined || props.apple !== undefined)) throw new Error(text.adminProviders(this.node.path));
    if (props.domain !== undefined && props.cognitoDomainPrefix !== undefined) throw new Error(text.domainOrPrefix(this.node.path));

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: props.userPoolName,
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: !admins,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      keepOriginal: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      passwordPolicy: props.passwordPolicy ?? {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
        passwordHistorySize: 5,
      },
      mfa: admins ? cognito.Mfa.REQUIRED : cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false, email: false },
      signInPolicy: { allowedFirstAuthFactors: { password: true, passkey: true } },
      passkeyRelyingPartyId: props.passkeyRelyingPartyId ?? props.domain?.domainName,
      passkeyUserVerification: admins ? cognito.PasskeyUserVerification.REQUIRED : cognito.PasskeyUserVerification.PREFERRED,
      email:
        props.email === undefined
          ? undefined
          : cognito.UserPoolEmail.withSES({
              fromEmail: props.email.from,
              fromName: props.email.fromName,
              replyTo: props.email.replyTo,
              configurationSetName: props.email.configurationSetName,
              sesRegion: props.email.sesRegion ?? Stack.of(this).region,
              sesVerifiedDomain: props.email.from.split('@')[1],
            }),
      deletionProtection: props.deletionProtection ?? true,
      removalPolicy: props.removalPolicy ?? RemovalPolicy.RETAIN,
    });
    if (admins) {
      // With a required second factor, a passkey that verifies the user counts as both.
      (this.userPool.node.defaultChild as cognito.CfnUserPool).webAuthnFactorConfiguration = 'MULTI_FACTOR_WITH_USER_VERIFICATION';
    }

    if (props.google !== undefined) {
      this.providerConstructs.push(
        new cognito.UserPoolIdentityProviderGoogle(this, 'Google', {
          userPool: this.userPool,
          clientId: props.google.clientId,
          clientSecretValue: props.google.clientSecret,
          scopes: ['openid', 'email', 'profile'],
          attributeMapping: {
            email: cognito.ProviderAttribute.GOOGLE_EMAIL,
            emailVerified: cognito.ProviderAttribute.GOOGLE_EMAIL_VERIFIED,
            givenName: cognito.ProviderAttribute.GOOGLE_GIVEN_NAME,
            familyName: cognito.ProviderAttribute.GOOGLE_FAMILY_NAME,
          },
        }),
      );
      this.providers.push('google');
    }
    if (props.apple !== undefined) {
      this.providerConstructs.push(
        new cognito.UserPoolIdentityProviderApple(this, 'Apple', {
          userPool: this.userPool,
          clientId: props.apple.clientId,
          teamId: props.apple.teamId,
          keyId: props.apple.keyId,
          privateKeyValue: props.apple.privateKey,
          scopes: ['email', 'name'],
          attributeMapping: {
            email: cognito.ProviderAttribute.APPLE_EMAIL,
            emailVerified: cognito.ProviderAttribute.APPLE_EMAIL_VERIFIED,
            givenName: cognito.ProviderAttribute.APPLE_FIRST_NAME,
            familyName: cognito.ProviderAttribute.APPLE_LAST_NAME,
          },
        }),
      );
      this.providers.push('apple');
    }

    this.addTriggers(props.triggers ?? {});

    for (const server of props.resourceServers ?? []) {
      this.resourceServers[server.identifier] = this.userPool.addResourceServer(`ResourceServer${pascal(server.identifier)}`, {
        identifier: server.identifier,
        userPoolResourceServerName: server.name,
        scopes: server.scopes.map((scope) => new cognito.ResourceServerScope({ scopeName: scope.name, scopeDescription: scope.description })),
      });
    }

    if (props.domain !== undefined) {
      this.domain = this.userPool.addDomain('Domain', {
        customDomain: { domainName: props.domain.domainName, certificate: props.domain.certificate },
        managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
      });
      if (props.domain.hostedZone !== undefined) {
        // Alias to the domain's CloudFront distribution (`UserPoolDomainTarget` uses a deprecated API).
        const domain = this.domain;
        const target = route53.RecordTarget.fromAlias({
          bind: () => ({ dnsName: domain.cloudFrontEndpoint, hostedZoneId: targets.CloudFrontTarget.getHostedZoneId(this) }),
        });
        new route53.ARecord(this, 'AliasIpv4', { zone: props.domain.hostedZone, recordName: props.domain.domainName, target });
        new route53.AaaaRecord(this, 'AliasIpv6', { zone: props.domain.hostedZone, recordName: props.domain.domainName, target });
      }
    } else if (props.cognitoDomainPrefix !== undefined) {
      this.domain = this.userPool.addDomain('Domain', {
        cognitoDomain: { domainPrefix: props.cognitoDomainPrefix },
        managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
      });
    }
  }

  get userPoolId(): string {
    return this.userPool.userPoolId;
  }

  get userPoolArn(): string {
    return this.userPool.userPoolArn;
  }

  /** The registered applications. */
  get applications(): readonly LoginApplication[] {
    return this.applicationList;
  }

  /** Registers the applications of a file (JSON or YAML). With `mapper`, the file can have another format. */
  addApplicationsFromFile(file: string, mapper?: ApplicationsFileMapper): LoginApplication[] {
    return readApplicationsFile(file, mapper, this).map((application) => this.addApplication(application));
  }

  /** Registers the applications of an already-read definition. Branding images are relative to `baseDirectory`. */
  addApplications(definition: ApplicationsFile, baseDirectory = process.cwd()): LoginApplication[] {
    return resolveApplications(definition, baseDirectory, undefined, this).map((application) => this.addApplication(application));
  }

  /** The application of a product (or without a product, with `null`) by its id. */
  application(product: string | null, id: string): LoginApplication {
    const found = this.applicationList.find((candidate) => candidate.product === product && candidate.id === id);
    if (found === undefined) throw new Error(messages(this).unknownApplication(this.node.path, id, product));
    return found;
  }

  /** `{ clientId: product }` as JSON, with `null` for the applications without a product (`CLIENTS`). */
  clientsJson(): string {
    return this.jsonOf((application) => application.product);
  }

  /** `{ clientId: platform }` as JSON (`CLIENT_PLATFORMS`). */
  clientPlatformsJson(): string {
    return this.jsonOf((application) => application.platform);
  }

  /**
   * `[clientId, ...]` as JSON with the applications for linking (`LINK_CLIENTS`).
   * It goes in the environment of the pre sign-up trigger, which must be in another stack (by ARN): a
   * function in the same stack that reads the client ids would be a circular reference.
   */
  linkClientsJson(): string {
    const stack = Stack.of(this);
    return Lazy.string({
      produce: () => stack.toJsonString(this.applicationList.filter((application) => application.link).map((application) => application.clientId)),
    });
  }

  /** `CLIENTS`, `CLIENT_PLATFORMS` and `LINK_CLIENTS`, for a service's environment variables. */
  clientEnvironment(): { CLIENTS: string; CLIENT_PLATFORMS: string; LINK_CLIENTS: string } {
    return { CLIENTS: this.clientsJson(), CLIENT_PLATFORMS: this.clientPlatformsJson(), LINK_CLIENTS: this.linkClientsJson() };
  }

  /**
   * Permission to administer the pool's users: look up (`AdminGetUser`), sign out
   * (`AdminUserGlobalSignOut`), disable and enable (`AdminDisableUser`, `AdminEnableUser`), delete
   * (`AdminDeleteUser`) and link a provider (`AdminLinkProviderForUser`).
   */
  grantManageUsers(grantee: iam.IGrantable): iam.Grant {
    return iam.Grant.addToPrincipal({ grantee, actions: MANAGE_USER_ACTIONS, resourceArns: [this.userPool.userPoolArn] });
  }

  /**
   * Permission for Cognito to invoke a trigger given by ARN. Call it in the function's stack: it
   * creates the permission there and only points to the pool, without a circular reference.
   */
  allowInvoke(fn: lambda.IFunction | NodeFunction, id = 'CognitoInvoke'): void {
    const target = fn instanceof NodeFunction ? fn.function : fn;
    target.addPermission(id, {
      principal: new iam.ServicePrincipal('cognito-idp.amazonaws.com'),
      sourceArn: this.userPool.userPoolArn,
      sourceAccount: Stack.of(this).account,
    });
  }

  private addApplication(application: ResolvedApplication): LoginApplication {
    const product = application.product ?? 'common';
    const id = `Client${pascal(product)}${pascal(application.id)}`;
    const providers = application.providers ?? this.providers;
    const missing = providers.filter((provider) => !this.providers.includes(provider));
    if (missing.length > 0) throw new Error(messages(this).missingProviders(this.node.path, application.id, missing, this.providers));
    const validity = this.props.tokenValidity ?? {};
    const client = this.userPool.addClient(id, {
      userPoolClientName: `${product}-${application.id}`,
      generateSecret: application.secret,
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      authFlows: application.clientCredentials ? undefined : { user: true, userSrp: true },
      refreshTokenRotationGracePeriod: application.clientCredentials ? undefined : (this.props.refreshTokenRotationGracePeriod ?? Duration.seconds(10)),
      accessTokenValidity: validity.access ?? Duration.hours(1),
      idTokenValidity: validity.id ?? Duration.hours(1),
      refreshTokenValidity: validity.refresh ?? Duration.days(30),
      supportedIdentityProviders: application.clientCredentials ? [cognito.UserPoolClientIdentityProvider.COGNITO] : providers.map((provider) => CLIENT_PROVIDERS[provider]),
      oAuth: application.clientCredentials
        ? { flows: { clientCredentials: true }, scopes: (application.scopes ?? []).map((scope) => cognito.OAuthScope.custom(scope)) }
        : {
            flows: { authorizationCodeGrant: true },
            callbackUrls: application.callbackUrls,
            logoutUrls: application.logoutUrls.length === 0 ? undefined : application.logoutUrls,
            scopes: (application.scopes ?? ['openid', 'email', 'profile']).map((scope) => cognito.OAuthScope.custom(scope)),
          },
    });
    for (const provider of this.providerConstructs) client.node.addDependency(provider);
    for (const server of Object.values(this.resourceServers)) client.node.addDependency(server);

    if (application.branding !== undefined) {
      if (this.domain === undefined) throw new Error(messages(this).brandingDomain(this.node.path, application.id));
      const branding = new cognito.CfnManagedLoginBranding(this, `${id}Branding`, {
        userPoolId: this.userPool.userPoolId,
        clientId: client.userPoolClientId,
        // With Cognito's values there are no settings or images (resolveApplications rejects images without settings).
        useCognitoProvidedValues: application.branding.settings === undefined,
        settings: application.branding.settings,
        assets: application.branding.settings === undefined || application.branding.assets.length === 0 ? undefined : application.branding.assets,
      });
      branding.node.addDependency(this.domain);
    }

    const registered = {
      id: application.id,
      product: application.product,
      platform: application.platform,
      client,
      clientId: client.userPoolClientId,
      link: application.link,
    };
    this.applicationList.push(registered);
    return registered;
  }

  private addTriggers(triggers: LoginTriggers): void {
    const config = this.userPool.node.defaultChild as cognito.CfnUserPool;
    for (const [name, trigger] of Object.entries(triggers) as [keyof LoginTriggers, TriggerFunction | undefined][]) {
      if (trigger === undefined) continue;
      const preTokenGeneration = name === 'preTokenGeneration';
      if (typeof trigger === 'string') {
        // From another stack: only the ARN, and the permission with allowInvoke in the function's stack.
        config.addPropertyOverride(
          `LambdaConfig.${upperFirst(TRIGGER_CONFIG_KEYS[name])}`,
          preTokenGeneration ? { LambdaArn: trigger, LambdaVersion: 'V2_0' } : trigger,
        );
      } else {
        const fn = trigger instanceof NodeFunction ? trigger.function : trigger;
        this.userPool.addTrigger(TRIGGER_OPERATIONS[name], fn, preTokenGeneration ? cognito.LambdaVersion.V2_0 : undefined);
      }
    }
  }

  /** A JSON object `{ clientId: value }`, computed on synthesis to include every application. */
  private jsonOf(value: (application: LoginApplication) => string | null): string {
    const stack = Stack.of(this);
    return Lazy.string({
      produce: () => {
        // The keys are client ids, which are only known on deployment.
        const parts = this.applicationList.map((application) => `${stack.toJsonString(application.clientId)}:${JSON.stringify(value(application))}`);
        return `{${parts.join(',')}}`;
      },
    });
  }
}

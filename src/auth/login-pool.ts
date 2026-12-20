import { Duration, Lazy, RemovalPolicy, SecretValue, Stack } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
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

/** Triggers de Cognito. Cada uno es una Lambda de este stack, o el ARN de una de otro stack. */
export interface LoginTriggers {
  readonly preSignUp?: TriggerFunction;
  readonly postConfirmation?: TriggerFunction;
  readonly preAuthentication?: TriggerFunction;
  readonly postAuthentication?: TriggerFunction;
  /** Generación de tokens, en su versión 2 (`V2_0`, que pide el plan Essentials): personaliza también el token de acceso. */
  readonly preTokenGeneration?: TriggerFunction;
  readonly customMessage?: TriggerFunction;
  readonly userMigration?: TriggerFunction;
}

/**
 * Una Lambda para un trigger. Si es de otro stack (por ejemplo, la de un servicio), pasa su ARN y da
 * el permiso de invocarla en ese stack con {@link LoginPool.allowInvoke}: así no hay una referencia
 * circular entre el stack del grupo y el del servicio.
 */
export type TriggerFunction = lambda.IFunction | NodeFunction | string;

export interface GoogleProviderOptions {
  readonly clientId: string;
  readonly clientSecret: SecretValue;
}

export interface AppleProviderOptions {
  /** El Services ID. */
  readonly clientId: string;
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: SecretValue;
}

export interface LoginDomainOptions {
  /** Por ejemplo, `login.example.com`. El dominio padre tiene que resolver (un registro A). */
  readonly domainName: string;
  /** Certificado en `us-east-1`, que es donde Cognito lo exige. */
  readonly certificate: acm.ICertificate;
  /** Zona en la que se crea el alias. */
  readonly hostedZone?: route53.IHostedZone;
}

export interface ResourceServerOptions {
  /** Identificador, que es el prefijo de sus ámbitos (`orders` en `orders/orders.read`). */
  readonly identifier: string;
  readonly name?: string;
  readonly scopes: readonly { readonly name: string; readonly description: string }[];
}

export interface LoginEmailOptions {
  /** Remitente, verificado en SES. */
  readonly from: string;
  readonly fromName?: string;
  readonly replyTo?: string;
  /** Conjunto de configuración de SES. */
  readonly configurationSetName?: string;
  /** Región de SES. Por defecto, la del stack. */
  readonly sesRegion?: string;
}

export interface LoginPoolProps {
  /**
   * `people`: registro abierto, Google y Apple opcionales, segundo factor opcional.
   * `admins`: sin registro abierto ni proveedores externos, y segundo factor obligatorio (TOTP o llave
   * de acceso con verificación del usuario). Por defecto, `people`.
   */
  readonly variant?: 'people' | 'admins';
  readonly userPoolName?: string;
  /** Dominio propio del inicio de sesión gestionado. */
  readonly domain?: LoginDomainOptions;
  /** Prefijo del dominio de Cognito (`<prefijo>.auth.<región>.amazoncognito.com`), si no hay dominio propio. */
  readonly cognitoDomainPrefix?: string;
  /** Correo desde SES. Por defecto, el de Cognito (con límite diario bajo). */
  readonly email?: LoginEmailOptions;
  readonly google?: GoogleProviderOptions;
  readonly apple?: AppleProviderOptions;
  /** Identificador del sitio de las llaves de acceso. Por defecto, el dominio propio. */
  readonly passkeyRelyingPartyId?: string;
  readonly triggers?: LoginTriggers;
  /** Servidores de recursos, con los ámbitos de las credenciales de aplicación. */
  readonly resourceServers?: readonly ResourceServerOptions[];
  /** Validez de los tokens. Por defecto, 1 hora (acceso e identidad) y 30 días (renovación). */
  readonly tokenValidity?: { readonly access?: Duration; readonly id?: Duration; readonly refresh?: Duration };
  /** Margen en el que vale el token de renovación anterior tras rotar. Por defecto, 10 segundos. */
  readonly refreshTokenRotationGracePeriod?: Duration;
  /** Por defecto, 12 caracteres con mayúsculas, minúsculas y números. */
  readonly passwordPolicy?: cognito.PasswordPolicy;
  /** Protección contra borrado. Por defecto, activa. */
  readonly deletionProtection?: boolean;
  /** Por defecto, se conserva. */
  readonly removalPolicy?: RemovalPolicy;
}

/** Una aplicación registrada, con lo que necesitan los servicios. */
export interface LoginApplication {
  readonly id: string;
  readonly product: string | null;
  readonly platform: Platform;
  readonly client: cognito.UserPoolClient;
  readonly clientId: string;
  /** Es para vincular un proveedor a una cuenta que ya existe (`LINK_CLIENTS`). */
  readonly link: boolean;
}

/**
 * Acciones para administrar usuarios: consultar, cerrar sus sesiones, desactivar y activar, borrar
 * y vincular un proveedor.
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

/** Propiedad de `LambdaConfig` de cada trigger, para los que se dan por ARN. */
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
 * Grupo de usuarios de Cognito (plan Essentials) con inicio de sesión gestionado y un estilo de marca
 * por aplicación, Google y Apple opcionales, llaves de acceso y TOTP, tokens de renovación que rotan,
 * triggers y protección contra borrado. Las aplicaciones (app clients) se leen de ficheros, por
 * ejemplo uno por producto.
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
 * Las listas de aplicaciones ({@link clientsJson}, {@link clientPlatformsJson} y
 * {@link linkClientsJson}) se calculan al generar la plantilla: incluyen las aplicaciones que se
 * registren después de pedirlas.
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
    if (admins && (props.google !== undefined || props.apple !== undefined)) {
      throw new Error(`${this.node.path}: el grupo de administradores no admite Google ni Apple.`);
    }
    if (props.domain !== undefined && props.cognitoDomainPrefix !== undefined) {
      throw new Error(`${this.node.path}: indica \`domain\` o \`cognitoDomainPrefix\`, no los dos.`);
    }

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
      // Con segundo factor obligatorio, una llave de acceso que verifica al usuario cuenta como los dos.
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
        // Alias a la distribución de CloudFront del dominio (`UserPoolDomainTarget` usa una API obsoleta).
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

  /** Las aplicaciones registradas. */
  get applications(): readonly LoginApplication[] {
    return this.applicationList;
  }

  /** Registra las aplicaciones de un fichero (JSON o YAML). Con `mapper`, el fichero puede tener otro formato. */
  addApplicationsFromFile(file: string, mapper?: ApplicationsFileMapper): LoginApplication[] {
    return readApplicationsFile(file, mapper).map((application) => this.addApplication(application));
  }

  /** Registra las aplicaciones de una definición ya leída. Las imágenes de marca son relativas a `baseDirectory`. */
  addApplications(definition: ApplicationsFile, baseDirectory = process.cwd()): LoginApplication[] {
    return resolveApplications(definition, baseDirectory).map((application) => this.addApplication(application));
  }

  /** La aplicación de un producto (o sin producto, con `null`) por su identificador. */
  application(product: string | null, id: string): LoginApplication {
    const found = this.applicationList.find((candidate) => candidate.product === product && candidate.id === id);
    if (found === undefined) throw new Error(`${this.node.path}: no hay aplicación "${id}" de ${product ?? 'sin producto'}.`);
    return found;
  }

  /** `{ clientId: producto }` en JSON, con `null` en las aplicaciones sin producto (`CLIENTS`). */
  clientsJson(): string {
    return this.jsonOf((application) => application.product);
  }

  /** `{ clientId: plataforma }` en JSON (`CLIENT_PLATFORMS`). */
  clientPlatformsJson(): string {
    return this.jsonOf((application) => application.platform);
  }

  /**
   * `[clientId, ...]` en JSON con las aplicaciones para vincular (`LINK_CLIENTS`).
   * Va en el entorno del trigger de prealta, que tiene que ser de otro stack (por ARN): una Lambda del
   * mismo stack que lee los identificadores de cliente sería una referencia circular.
   */
  linkClientsJson(): string {
    const stack = Stack.of(this);
    return Lazy.string({
      produce: () => stack.toJsonString(this.applicationList.filter((application) => application.link).map((application) => application.clientId)),
    });
  }

  /** `CLIENTS`, `CLIENT_PLATFORMS` y `LINK_CLIENTS`, para las variables de entorno de un servicio. */
  clientEnvironment(): { CLIENTS: string; CLIENT_PLATFORMS: string; LINK_CLIENTS: string } {
    return { CLIENTS: this.clientsJson(), CLIENT_PLATFORMS: this.clientPlatformsJson(), LINK_CLIENTS: this.linkClientsJson() };
  }

  /**
   * Permiso para administrar los usuarios del grupo: consultar (`AdminGetUser`), cerrar sus sesiones
   * (`AdminUserGlobalSignOut`), desactivar y activar (`AdminDisableUser`, `AdminEnableUser`), borrar
   * (`AdminDeleteUser`) y vincular un proveedor (`AdminLinkProviderForUser`).
   */
  grantManageUsers(grantee: iam.IGrantable): iam.Grant {
    return iam.Grant.addToPrincipal({ grantee, actions: MANAGE_USER_ACTIONS, resourceArns: [this.userPool.userPoolArn] });
  }

  /**
   * Permiso para que Cognito invoque un trigger dado por ARN. Llámalo en el stack de la Lambda:
   * crea el permiso allí y solo apunta al grupo, sin referencia circular.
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
    if (missing.length > 0) {
      throw new Error(`${this.node.path}: la aplicación "${application.id}" pide ${missing.join(' y ')}, que el grupo no tiene (${this.providers.join(', ')}).`);
    }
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
      if (this.domain === undefined) throw new Error(`${this.node.path}: la marca de "${application.id}" necesita un dominio (\`domain\` o \`cognitoDomainPrefix\`).`);
      const branding = new cognito.CfnManagedLoginBranding(this, `${id}Branding`, {
        userPoolId: this.userPool.userPoolId,
        clientId: client.userPoolClientId,
        // Con los valores de Cognito no van ni ajustes ni imágenes (resolveApplications rechaza imágenes sin ajustes).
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
        // De otro stack: solo el ARN, y el permiso con allowInvoke en el stack de la Lambda.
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

  /** Un objeto JSON `{ clientId: valor }`, calculado al generar para incluir todas las aplicaciones. */
  private jsonOf(value: (application: LoginApplication) => string | null): string {
    const stack = Stack.of(this);
    return Lazy.string({
      produce: () => {
        // Las claves son identificadores de cliente, que solo se conocen al desplegar.
        const parts = this.applicationList.map((application) => `${stack.toJsonString(application.clientId)}:${JSON.stringify(value(application))}`);
        return `{${parts.join(',')}}`;
      },
    });
  }
}

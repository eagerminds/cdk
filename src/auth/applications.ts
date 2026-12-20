import { readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, resolve } from 'node:path';
import type { IConstruct } from 'constructs';
import { catalog, type Language } from '../i18n/language.js';
import { isRecord, readStructuredFile } from '../internal/files.js';

const messages = catalog({
  en: {
    theFile: 'the applications file',
    application: (where: string, id: string) => `${where}: application "${id}"`,
    noApplications: (where: string) => `${where}: the \`applications\` list is missing.`,
    noId: (where: string) => `${where}: every application needs \`id\`.`,
    duplicate: (label: string) => `${label} is repeated.`,
    platform: (label: string, platform: string, known: readonly string[]) => `${label}: platform "${platform}" is not supported (${known.join(', ')}).`,
    noCallbacks: (label: string) => `${label}: it needs at least one callback URL (\`callbackUrls\`).`,
    noScopes: (label: string) => `${label}: client credentials need \`scopes\`.`,
    credentialsProviders: (label: string) => `${label}: client credentials do not sign in with providers; remove \`providers\`.`,
    credentialsLink: (label: string) => `${label}: client credentials cannot be for linking (\`link\`).`,
    noProviders: (label: string, known: readonly string[]) => `${label}: \`providers\` needs at least one provider (${known.join(', ')}).`,
    unknownProvider: (label: string, provider: string, known: readonly string[]) => `${label}: provider "${provider}" is not supported (${known.join(', ')}).`,
    repeatedProvider: (label: string) => `${label}: \`providers\` repeats a provider.`,
    relativeUrl: (label: string, url: string) => `${label}: the URL "${url}" is relative and the file has no \`baseUrl\`.`,
    settingsObject: (label: string) => `${label}: the branding settings must be an object.`,
    imageType: (label: string, file: string) => `${label}: the image ${file} is not SVG, PNG, JPEG, ICO or WEBP.`,
    assetsWithoutSettings: (label: string) =>
      `${label}: the branding has images and no settings. Cognito only accepts images together with settings (\`settings\`): ` +
      'with its default values it does not accept images. Add the settings (the JSON the Cognito branding editor exports) or remove the images.',
  },
  es: {
    theFile: 'el fichero de aplicaciones',
    application: (where: string, id: string) => `${where}: aplicación "${id}"`,
    noApplications: (where: string) => `${where}: falta la lista \`applications\`.`,
    noId: (where: string) => `${where}: cada aplicación necesita \`id\`.`,
    duplicate: (label: string) => `${label} repetida.`,
    platform: (label: string, platform: string, known: readonly string[]) => `${label}: plataforma "${platform}" no admitida (${known.join(', ')}).`,
    noCallbacks: (label: string) => `${label}: necesita al menos una dirección de retorno (\`callbackUrls\`).`,
    noScopes: (label: string) => `${label}: las credenciales de aplicación necesitan \`scopes\`.`,
    credentialsProviders: (label: string) => `${label}: las credenciales de aplicación no inician sesión con proveedores; quita \`providers\`.`,
    credentialsLink: (label: string) => `${label}: las credenciales de aplicación no pueden ser para vincular (\`link\`).`,
    noProviders: (label: string, known: readonly string[]) => `${label}: \`providers\` necesita al menos un proveedor (${known.join(', ')}).`,
    unknownProvider: (label: string, provider: string, known: readonly string[]) => `${label}: proveedor "${provider}" no admitido (${known.join(', ')}).`,
    repeatedProvider: (label: string) => `${label}: \`providers\` repite un proveedor.`,
    relativeUrl: (label: string, url: string) => `${label}: la dirección "${url}" es relativa y el fichero no tiene \`baseUrl\`.`,
    settingsObject: (label: string) => `${label}: los ajustes de marca tienen que ser un objeto.`,
    imageType: (label: string, file: string) => `${label}: la imagen ${file} no es SVG, PNG, JPEG, ICO ni WEBP.`,
    assetsWithoutSettings: (label: string) =>
      `${label}: la marca tiene imágenes y no tiene ajustes. Cognito solo acepta imágenes junto con unos ajustes (\`settings\`): ` +
      'con sus valores por defecto no admite imágenes. Añade los ajustes (el JSON que exporta el editor de marca de Cognito) o quita las imágenes.',
  },
});

type Messages = ReturnType<typeof messages>;

/** The platforms of an application. */
export const PLATFORMS = ['WEB', 'MACOS', 'IOS', 'IPADOS', 'ANDROID', 'WINDOWS', 'LINUX', 'SERVER'] as const;
export type Platform = (typeof PLATFORMS)[number];

/**
 * The providers of an application: `cognito` (email and password, and passkeys), `google` and
 * `apple`, if the pool has them.
 */
export const IDENTITY_PROVIDERS = ['cognito', 'google', 'apple'] as const;
export type IdentityProviderName = (typeof IDENTITY_PROVIDERS)[number];

/** An image of the managed login branding. */
export interface BrandingAsset {
  /** For example, `PAGE_HEADER_LOGO`, `FORM_LOGO`, `FAVICON_ICO` or `PAGE_BACKGROUND`. */
  readonly category: string;
  /** `LIGHT`, `DARK` or `DYNAMIC`. */
  readonly colorMode: 'LIGHT' | 'DARK' | 'DYNAMIC';
  /** Path of the file (SVG, PNG, JPEG, ICO or WEBP), relative to the applications file. */
  readonly file: string;
}

/**
 * The branding style of an application in the managed login. Without settings or images, Cognito's
 * values. Images need the settings: Cognito does not accept them with its own values.
 */
export interface Branding {
  /** Style settings (the JSON of the Cognito branding editor): the path of a file or the object. */
  readonly settings?: string | Readonly<Record<string, unknown>>;
  /** Style images. Only with `settings`. */
  readonly assets?: readonly BrandingAsset[];
}

/** An application (Cognito app client): a website or an app people sign in from, or a backend. */
export interface ApplicationDefinition {
  /** Id within the product, for example `web` or `macos`. */
  readonly id: string;
  readonly platform: Platform;
  /** Callback URLs after signing in. Relative ones (`/auth/callback`) are completed with `baseUrl`. */
  readonly callbackUrls?: readonly string[];
  /** Callback URLs after signing out. */
  readonly logoutUrls?: readonly string[];
  /** OAuth scopes. Default: `openid`, `email` and `profile`; in a backend, those of `resourceScopes`. */
  readonly scopes?: readonly string[];
  /**
   * Client credentials (no person): the backend asks for tokens with its secret and the scopes of a
   * resource server (`orders/orders.read`).
   */
  readonly clientCredentials?: boolean;
  /** Generates a secret (confidential application). Default: only with `clientCredentials`. */
  readonly secret?: boolean;
  /** Only these providers (for example, `[google, apple]`). Default: all the pool's. */
  readonly providers?: readonly IdentityProviderName[];
  /**
   * An application to link Google or Apple to an existing account: it goes in the list of
   * {@link LoginPool.linkClientsJson} (`LINK_CLIENTS`), which the pre sign-up trigger receives to know
   * it is not a sign-up. For example, the customer area's, only with Google and Apple.
   */
  readonly link?: boolean;
  readonly branding?: Branding;
}

/** An applications file: those of a product (or of something without a product, like a customer area). */
export interface ApplicationsFile {
  /** The applications' product. `null` or missing if they do not belong to a product. */
  readonly product?: string | null;
  /** To complete relative URLs, for example `https://example.com`. */
  readonly baseUrl?: string;
  /** Default branding of its applications. */
  readonly branding?: Branding;
  readonly applications: readonly ApplicationDefinition[];
}

/** Converts a file in another format (for example, a project's product registry) to this library's. */
export type ApplicationsFileMapper = (document: unknown, file: string) => ApplicationsFile;

/** A resolved application: absolute URLs and branding with the images read. */
export interface ResolvedApplication {
  readonly id: string;
  readonly product: string | null;
  readonly platform: Platform;
  readonly callbackUrls: string[];
  readonly logoutUrls: string[];
  readonly scopes?: string[];
  readonly clientCredentials: boolean;
  readonly secret: boolean;
  /** The requested providers, or `undefined` if they are all the pool's. */
  readonly providers?: IdentityProviderName[];
  readonly link: boolean;
  readonly branding?: { readonly settings?: Record<string, unknown>; readonly assets: { category: string; colorMode: string; extension: string; bytes: string }[] };
}

const IMAGE_EXTENSIONS: Record<string, string> = { '.svg': 'SVG', '.png': 'PNG', '.jpg': 'JPEG', '.jpeg': 'JPEG', '.ico': 'ICO', '.webp': 'WEBP' };

/** Reads an applications file (JSON or YAML) and resolves it. Errors are in the language of `scope`. */
export function readApplicationsFile(file: string, mapper?: ApplicationsFileMapper, scope?: IConstruct | Language): ResolvedApplication[] {
  const document = readStructuredFile(file, scope);
  const definition = mapper === undefined ? document : mapper(document, file);
  return resolveApplications(definition as ApplicationsFile, dirname(resolve(file)), file, scope);
}

/**
 * Resolves the applications of an already-read file. Image paths are relative to `baseDirectory`.
 * Errors start with `where` and are in the language of `scope`.
 */
export function resolveApplications(
  definition: ApplicationsFile,
  baseDirectory: string,
  where?: string,
  scope?: IConstruct | Language,
): ResolvedApplication[] {
  const text = messages(scope);
  const file = where ?? text.theFile;
  if (!isRecord(definition) || !Array.isArray(definition.applications)) throw new Error(text.noApplications(file));
  const product = definition.product ?? null;
  const seen = new Set<string>();
  return definition.applications.map((application) => {
    if (!isRecord(application as unknown) || typeof application.id !== 'string' || application.id.length === 0) throw new Error(text.noId(file));
    const label = text.application(file, application.id);
    if (seen.has(application.id)) throw new Error(text.duplicate(label));
    seen.add(application.id);
    if (!PLATFORMS.includes(application.platform)) throw new Error(text.platform(label, String(application.platform), PLATFORMS));
    const clientCredentials = application.clientCredentials === true;
    const urls = (list: readonly string[] | undefined) => (list ?? []).map((url) => absoluteUrl(url, definition.baseUrl, label, text));
    const callbackUrls = urls(application.callbackUrls);
    if (!clientCredentials && callbackUrls.length === 0) throw new Error(text.noCallbacks(label));
    if (clientCredentials && (application.scopes ?? []).length === 0) throw new Error(text.noScopes(label));
    const providers = resolveProviders(application.providers, label, text);
    if (clientCredentials && providers !== undefined) throw new Error(text.credentialsProviders(label));
    if (clientCredentials && application.link === true) throw new Error(text.credentialsLink(label));
    const branding = application.branding ?? definition.branding;
    return {
      id: application.id,
      product,
      platform: application.platform,
      callbackUrls,
      logoutUrls: urls(application.logoutUrls),
      scopes: application.scopes === undefined ? undefined : [...application.scopes],
      clientCredentials,
      secret: application.secret ?? clientCredentials,
      providers,
      link: application.link === true,
      branding: branding === undefined || clientCredentials ? undefined : resolveBranding(branding, baseDirectory, label, text, scope),
    };
  });
}

function resolveProviders(providers: readonly IdentityProviderName[] | undefined, label: string, text: Messages): IdentityProviderName[] | undefined {
  if (providers === undefined) return undefined;
  if (!Array.isArray(providers) || providers.length === 0) throw new Error(text.noProviders(label, IDENTITY_PROVIDERS));
  for (const provider of providers) {
    if (!IDENTITY_PROVIDERS.includes(provider)) throw new Error(text.unknownProvider(label, String(provider), IDENTITY_PROVIDERS));
  }
  if (new Set(providers).size !== providers.length) throw new Error(text.repeatedProvider(label));
  return [...providers];
}

function absoluteUrl(url: string, baseUrl: string | undefined, label: string, text: Messages): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (baseUrl === undefined) throw new Error(text.relativeUrl(label, url));
  return new URL(url, baseUrl).toString();
}

function resolveBranding(
  branding: Branding,
  baseDirectory: string,
  label: string,
  text: Messages,
  scope: IConstruct | Language | undefined,
): NonNullable<ResolvedApplication['branding']> {
  const path = (file: string) => (isAbsolute(file) ? file : resolve(baseDirectory, file));
  let settings: Record<string, unknown> | undefined;
  if (typeof branding.settings === 'string') {
    const parsed = readStructuredFile(path(branding.settings), scope);
    if (!isRecord(parsed)) throw new Error(text.settingsObject(label));
    settings = parsed;
  } else if (branding.settings !== undefined) {
    settings = { ...branding.settings };
  }
  const assets = (branding.assets ?? []).map((asset) => {
    const extension = IMAGE_EXTENSIONS[extname(asset.file).toLowerCase()];
    if (extension === undefined) throw new Error(text.imageType(label, asset.file));
    return { category: asset.category, colorMode: asset.colorMode, extension, bytes: readFileSync(path(asset.file)).toString('base64') };
  });
  if (settings === undefined && assets.length > 0) {
    // With Cognito's values (`UseCognitoProvidedValues: true`), Cognito accepts neither `Settings` nor `Assets`.
    throw new Error(text.assetsWithoutSettings(label));
  }
  return { settings, assets };
}

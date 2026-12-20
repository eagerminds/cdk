import { readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, resolve } from 'node:path';
import { isRecord, readStructuredFile } from '../internal/files.js';

/** Plataformas de una aplicación. */
export const PLATFORMS = ['WEB', 'MACOS', 'IOS', 'IPADOS', 'ANDROID', 'WINDOWS', 'LINUX', 'SERVER'] as const;
export type Platform = (typeof PLATFORMS)[number];

/**
 * Proveedores de una aplicación: `cognito` (email y contraseña, y llaves de acceso), `google` y
 * `apple`, si el grupo los tiene.
 */
export const IDENTITY_PROVIDERS = ['cognito', 'google', 'apple'] as const;
export type IdentityProviderName = (typeof IDENTITY_PROVIDERS)[number];

/** Una imagen de la marca del inicio de sesión gestionado. */
export interface BrandingAsset {
  /** Por ejemplo, `PAGE_HEADER_LOGO`, `FORM_LOGO`, `FAVICON_ICO` o `PAGE_BACKGROUND`. */
  readonly category: string;
  /** `LIGHT`, `DARK` o `DYNAMIC`. */
  readonly colorMode: 'LIGHT' | 'DARK' | 'DYNAMIC';
  /** Ruta del fichero (SVG, PNG, JPEG, ICO o WEBP), relativa al fichero de aplicaciones. */
  readonly file: string;
}

/**
 * Estilo de marca de una aplicación en el inicio de sesión gestionado. Sin ajustes ni imágenes, los
 * valores de Cognito. Las imágenes necesitan los ajustes: Cognito no las admite con sus valores.
 */
export interface Branding {
  /** Ajustes del estilo (el JSON del editor de marca de Cognito): la ruta de un fichero o el objeto. */
  readonly settings?: string | Readonly<Record<string, unknown>>;
  /** Imágenes del estilo. Solo con `settings`. */
  readonly assets?: readonly BrandingAsset[];
}

/** Una aplicación (app client de Cognito): una web o una app desde la que se inicia sesión, o un backend. */
export interface ApplicationDefinition {
  /** Identificador dentro del producto, por ejemplo `web` o `macos`. */
  readonly id: string;
  readonly platform: Platform;
  /** Direcciones de retorno tras iniciar sesión. Las relativas (`/auth/callback`) se completan con `baseUrl`. */
  readonly callbackUrls?: readonly string[];
  /** Direcciones de retorno tras cerrar sesión. */
  readonly logoutUrls?: readonly string[];
  /** Ámbitos OAuth. Por defecto, `openid`, `email` y `profile`; en un backend, los de `resourceScopes`. */
  readonly scopes?: readonly string[];
  /**
   * Credenciales de aplicación (sin persona): el backend pide tokens con su secreto y los ámbitos de
   * un servidor de recursos (`orders/orders.read`).
   */
  readonly clientCredentials?: boolean;
  /** Genera un secreto (aplicación confidencial). Por defecto, solo con `clientCredentials`. */
  readonly secret?: boolean;
  /** Solo estos proveedores (por ejemplo, `[google, apple]`). Por defecto, todos los del grupo. */
  readonly providers?: readonly IdentityProviderName[];
  /**
   * Aplicación para vincular Google o Apple a una cuenta que ya existe: va en la lista de
   * {@link LoginPool.linkClientsJson} (`LINK_CLIENTS`), que recibe el trigger de
   * prealta para saber que no es un alta. Por ejemplo, la del área de cliente, solo con Google y Apple.
   */
  readonly link?: boolean;
  readonly branding?: Branding;
}

/** Un fichero de aplicaciones: las de un producto (o de algo sin producto, como un área de cliente). */
export interface ApplicationsFile {
  /** El producto de las aplicaciones. `null` o ausente si no son de un producto. */
  readonly product?: string | null;
  /** Para completar las direcciones relativas, por ejemplo `https://example.com`. */
  readonly baseUrl?: string;
  /** Marca por defecto de sus aplicaciones. */
  readonly branding?: Branding;
  readonly applications: readonly ApplicationDefinition[];
}

/** Convierte un fichero con otro formato (por ejemplo, el registro de productos de un proyecto) al de esta librería. */
export type ApplicationsFileMapper = (document: unknown, file: string) => ApplicationsFile;

/** Una aplicación ya resuelta: direcciones absolutas y marca con las imágenes leídas. */
export interface ResolvedApplication {
  readonly id: string;
  readonly product: string | null;
  readonly platform: Platform;
  readonly callbackUrls: string[];
  readonly logoutUrls: string[];
  readonly scopes?: string[];
  readonly clientCredentials: boolean;
  readonly secret: boolean;
  /** Los proveedores pedidos, o `undefined` si son todos los del grupo. */
  readonly providers?: IdentityProviderName[];
  readonly link: boolean;
  readonly branding?: { readonly settings?: Record<string, unknown>; readonly assets: { category: string; colorMode: string; extension: string; bytes: string }[] };
}

const IMAGE_EXTENSIONS: Record<string, string> = { '.svg': 'SVG', '.png': 'PNG', '.jpg': 'JPEG', '.jpeg': 'JPEG', '.ico': 'ICO', '.webp': 'WEBP' };

/** Lee un fichero de aplicaciones (JSON o YAML) y lo resuelve. */
export function readApplicationsFile(file: string, mapper?: ApplicationsFileMapper): ResolvedApplication[] {
  const document = readStructuredFile(file);
  const definition = mapper === undefined ? document : mapper(document, file);
  return resolveApplications(definition as ApplicationsFile, dirname(resolve(file)), file);
}

/** Resuelve las aplicaciones de un fichero ya leído. Las rutas de las imágenes son relativas a `baseDirectory`. */
export function resolveApplications(definition: ApplicationsFile, baseDirectory: string, where = 'el fichero de aplicaciones'): ResolvedApplication[] {
  if (!isRecord(definition) || !Array.isArray(definition.applications)) throw new Error(`${where}: falta la lista \`applications\`.`);
  const product = definition.product ?? null;
  const seen = new Set<string>();
  return definition.applications.map((application) => {
    if (!isRecord(application as unknown) || typeof application.id !== 'string' || application.id.length === 0) {
      throw new Error(`${where}: cada aplicación necesita \`id\`.`);
    }
    const label = `${where}: aplicación "${application.id}"`;
    if (seen.has(application.id)) throw new Error(`${label} repetida.`);
    seen.add(application.id);
    if (!PLATFORMS.includes(application.platform)) throw new Error(`${label}: plataforma "${String(application.platform)}" no admitida (${PLATFORMS.join(', ')}).`);
    const clientCredentials = application.clientCredentials === true;
    const urls = (list: readonly string[] | undefined) => (list ?? []).map((url) => absoluteUrl(url, definition.baseUrl, label));
    const callbackUrls = urls(application.callbackUrls);
    if (!clientCredentials && callbackUrls.length === 0) throw new Error(`${label}: necesita al menos una dirección de retorno (\`callbackUrls\`).`);
    if (clientCredentials && (application.scopes ?? []).length === 0) throw new Error(`${label}: las credenciales de aplicación necesitan \`scopes\`.`);
    const providers = resolveProviders(application.providers, label);
    if (clientCredentials && providers !== undefined) throw new Error(`${label}: las credenciales de aplicación no inician sesión con proveedores; quita \`providers\`.`);
    if (clientCredentials && application.link === true) throw new Error(`${label}: las credenciales de aplicación no pueden ser para vincular (\`link\`).`);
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
      branding: branding === undefined || clientCredentials ? undefined : resolveBranding(branding, baseDirectory, label),
    };
  });
}

function resolveProviders(providers: readonly IdentityProviderName[] | undefined, label: string): IdentityProviderName[] | undefined {
  if (providers === undefined) return undefined;
  if (!Array.isArray(providers) || providers.length === 0) throw new Error(`${label}: \`providers\` necesita al menos un proveedor (${IDENTITY_PROVIDERS.join(', ')}).`);
  for (const provider of providers) {
    if (!IDENTITY_PROVIDERS.includes(provider)) throw new Error(`${label}: proveedor "${String(provider)}" no admitido (${IDENTITY_PROVIDERS.join(', ')}).`);
  }
  if (new Set(providers).size !== providers.length) throw new Error(`${label}: \`providers\` repite un proveedor.`);
  return [...providers];
}

function absoluteUrl(url: string, baseUrl: string | undefined, label: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (baseUrl === undefined) throw new Error(`${label}: la dirección "${url}" es relativa y el fichero no tiene \`baseUrl\`.`);
  return new URL(url, baseUrl).toString();
}

function resolveBranding(branding: Branding, baseDirectory: string, label: string): NonNullable<ResolvedApplication['branding']> {
  const path = (file: string) => (isAbsolute(file) ? file : resolve(baseDirectory, file));
  let settings: Record<string, unknown> | undefined;
  if (typeof branding.settings === 'string') {
    const parsed = readStructuredFile(path(branding.settings));
    if (!isRecord(parsed)) throw new Error(`${label}: los ajustes de marca tienen que ser un objeto.`);
    settings = parsed;
  } else if (branding.settings !== undefined) {
    settings = { ...branding.settings };
  }
  const assets = (branding.assets ?? []).map((asset) => {
    const extension = IMAGE_EXTENSIONS[extname(asset.file).toLowerCase()];
    if (extension === undefined) throw new Error(`${label}: la imagen ${asset.file} no es SVG, PNG, JPEG, ICO ni WEBP.`);
    return { category: asset.category, colorMode: asset.colorMode, extension, bytes: readFileSync(path(asset.file)).toString('base64') };
  });
  if (settings === undefined && assets.length > 0) {
    // Con los valores de Cognito (`UseCognitoProvidedValues: true`), Cognito no admite ni `Settings` ni `Assets`.
    throw new Error(
      `${label}: la marca tiene imágenes y no tiene ajustes. Cognito solo acepta imágenes junto con unos ajustes (\`settings\`): ` +
        'con sus valores por defecto no admite imágenes. Añade los ajustes (el JSON que exporta el editor de marca de Cognito) o quita las imágenes.',
    );
  }
  return { settings, assets };
}

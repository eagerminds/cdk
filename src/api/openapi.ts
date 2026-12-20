import type { IConstruct } from 'constructs';
import { catalog, type Language } from '../i18n/language.js';
import { isRecord, readStructuredFile } from '../internal/files.js';

/** An OpenAPI 3 document, already read. Only `paths`, `security` and each operation's tags are used. */
export interface OpenApiDocument {
  readonly openapi: string;
  readonly paths?: Readonly<Record<string, unknown>>;
  readonly security?: readonly Readonly<Record<string, readonly string[]>>[];
  readonly [key: string]: unknown;
}

/** A contract operation, turned into a route of an API Gateway HTTP API. */
export interface ContractOperation {
  /** Uppercase method, for example `GET`. */
  readonly method: string;
  /** The contract path, for example `/me/products/{productId}`. */
  readonly path: string;
  /** The route key in API Gateway: `GET /me/products/{productId}`. */
  readonly routeKey: string;
  readonly operationId?: string;
  readonly tags: readonly string[];
  /** Whether the operation requires authentication (its `security`, or the document's, is not empty). */
  readonly secured: boolean;
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
/** The methods an HTTP API supports. */
const SUPPORTED_METHODS = new Set(['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH']);

const messages = catalog({
  en: {
    theContract: 'the contract',
    notOpenApi: (where: string) => `${where} is not an OpenAPI 3 document.`,
    pathsNotObject: (where: string) => `${where}: \`paths\` must be an object.`,
    unsupportedMethod: (where: string, method: string) => `${where}: an API Gateway HTTP API does not support the ${method} method.`,
    leadingSlash: (where: string) => `${where}: the path must start with "/".`,
    wholeSegment: (where: string, segment: string) => `${where}: API Gateway only supports parameters that take a whole segment, such as "{id}"; not "${segment}".`,
    greedyLast: (where: string, segment: string) => `${where}: the greedy parameter "${segment}" can only be at the end of the path.`,
  },
  es: {
    theContract: 'el contrato',
    notOpenApi: (where: string) => `${where} no es un documento OpenAPI 3.`,
    pathsNotObject: (where: string) => `${where}: \`paths\` tiene que ser un objeto.`,
    unsupportedMethod: (where: string, method: string) => `${where}: un HTTP API de API Gateway no admite el método ${method}.`,
    leadingSlash: (where: string) => `${where}: la ruta tiene que empezar por "/".`,
    wholeSegment: (where: string, segment: string) => `${where}: API Gateway solo admite parámetros que ocupan un segmento entero, como "{id}"; no "${segment}".`,
    greedyLast: (where: string, segment: string) => `${where}: el parámetro voraz "${segment}" solo puede ir al final de la ruta.`,
  },
});

/**
 * Reads an OpenAPI 3 contract in JSON or YAML (for example, the `openapi.json` packaged by the library
 * that apifirst generates), or takes it already read. Errors are in the language of `scope`.
 */
export function readContract(source: string | OpenApiDocument, scope?: IConstruct | Language): OpenApiDocument {
  const text = messages(scope);
  const document = typeof source === 'string' ? readStructuredFile(source, scope) : source;
  const where = typeof source === 'string' ? source : text.theContract;
  if (!isRecord(document) || typeof document.openapi !== 'string' || !document.openapi.startsWith('3.')) {
    throw new Error(text.notOpenApi(where));
  }
  if (document.paths !== undefined && !isRecord(document.paths)) throw new Error(text.pathsNotObject(where));
  return document as OpenApiDocument;
}

/** Every operation in the contract, as API Gateway routes. Rejects what an HTTP API does not support. */
export function contractOperations(document: OpenApiDocument, pathPrefix = '', scope?: IConstruct | Language): ContractOperation[] {
  const text = messages(scope);
  const operations: ContractOperation[] = [];
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (!isRecord(item)) continue;
    for (const method of METHODS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      const upper = method.toUpperCase();
      const where = `${upper} ${path}${typeof operation.operationId === 'string' ? ` (${operation.operationId})` : ''}`;
      if (!SUPPORTED_METHODS.has(upper)) throw new Error(text.unsupportedMethod(where, upper));
      const routePath = `${pathPrefix}${path}`;
      validateRoutePath(routePath, where, scope);
      const security = Array.isArray(operation.security) ? operation.security : document.security;
      operations.push({
        method: upper,
        path: routePath,
        routeKey: `${upper} ${routePath}`,
        operationId: typeof operation.operationId === 'string' ? operation.operationId : undefined,
        tags: Array.isArray(operation.tags) ? operation.tags.filter((tag): tag is string => typeof tag === 'string') : [],
        secured: Array.isArray(security) && security.length > 0 && !security.some((requirement) => isRecord(requirement) && Object.keys(requirement).length === 0),
      });
    }
  }
  return operations;
}

/** The operations with any of the given tags. */
export function operationsWithTags(operations: readonly ContractOperation[], tags: readonly string[]): ContractOperation[] {
  const wanted = new Set(tags);
  return operations.filter((operation) => operation.tags.some((tag) => wanted.has(tag)));
}

/**
 * Checks that the path is valid in API Gateway: every parameter takes a whole segment (`{id}`), and
 * only the last one can be greedy (`{proxy+}`).
 */
function validateRoutePath(path: string, where: string, scope?: IConstruct | Language): void {
  const text = messages(scope);
  if (!path.startsWith('/')) throw new Error(text.leadingSlash(where));
  const segments = path.split('/').slice(1);
  segments.forEach((segment, index) => {
    if (!segment.includes('{') && !segment.includes('}')) return;
    const parameter = /^\{([A-Za-z0-9_.-]+)(\+?)\}$/.exec(segment);
    if (parameter === null) throw new Error(text.wholeSegment(where, segment));
    if (parameter[2] === '+' && index !== segments.length - 1) throw new Error(text.greedyLast(where, segment));
  });
}

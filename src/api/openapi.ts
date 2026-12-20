import { isRecord, readStructuredFile } from '../internal/files.js';

/** Un documento OpenAPI 3, ya leído. Solo se usan `paths`, `security` y los tags de cada operación. */
export interface OpenApiDocument {
  readonly openapi: string;
  readonly paths?: Readonly<Record<string, unknown>>;
  readonly security?: readonly Readonly<Record<string, readonly string[]>>[];
  readonly [key: string]: unknown;
}

/** Una operación del contrato, convertida en una ruta de un HTTP API de API Gateway. */
export interface ContractOperation {
  /** Método en mayúsculas, por ejemplo `GET`. */
  readonly method: string;
  /** Ruta del contrato, por ejemplo `/me/products/{productId}`. */
  readonly path: string;
  /** Clave de la ruta en API Gateway: `GET /me/products/{productId}`. */
  readonly routeKey: string;
  readonly operationId?: string;
  readonly tags: readonly string[];
  /** Si la operación pide autenticación (su `security`, o la del documento, no está vacía). */
  readonly secured: boolean;
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
/** Métodos que admite un HTTP API. */
const SUPPORTED_METHODS = new Set(['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH']);

/**
 * Lee un contrato OpenAPI 3 en JSON o YAML (por ejemplo, el `openapi.json` que empaqueta la librería
 * que genera apifirst), o lo toma ya leído.
 */
export function readContract(source: string | OpenApiDocument): OpenApiDocument {
  const document = typeof source === 'string' ? readStructuredFile(source) : source;
  const where = typeof source === 'string' ? source : 'el contrato';
  if (!isRecord(document) || typeof document.openapi !== 'string' || !document.openapi.startsWith('3.')) {
    throw new Error(`${where} no es un documento OpenAPI 3.`);
  }
  if (document.paths !== undefined && !isRecord(document.paths)) {
    throw new Error(`${where}: \`paths\` tiene que ser un objeto.`);
  }
  return document as OpenApiDocument;
}

/** Todas las operaciones del contrato, como rutas de API Gateway. Rechaza lo que un HTTP API no admite. */
export function contractOperations(document: OpenApiDocument, pathPrefix = ''): ContractOperation[] {
  const operations: ContractOperation[] = [];
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (!isRecord(item)) continue;
    for (const method of METHODS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      const upper = method.toUpperCase();
      const where = `${upper} ${path}${typeof operation.operationId === 'string' ? ` (${operation.operationId})` : ''}`;
      if (!SUPPORTED_METHODS.has(upper)) throw new Error(`${where}: un HTTP API de API Gateway no admite el método ${upper}.`);
      const routePath = `${pathPrefix}${path}`;
      validateRoutePath(routePath, where);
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

/** Las operaciones con alguno de los tags indicados. */
export function operationsWithTags(operations: readonly ContractOperation[], tags: readonly string[]): ContractOperation[] {
  const wanted = new Set(tags);
  return operations.filter((operation) => operation.tags.some((tag) => wanted.has(tag)));
}

/**
 * Comprueba que la ruta vale en API Gateway: cada parámetro ocupa un segmento entero (`{id}`), y solo
 * el último puede ser voraz (`{proxy+}`).
 */
function validateRoutePath(path: string, where: string): void {
  if (!path.startsWith('/')) throw new Error(`${where}: la ruta tiene que empezar por "/".`);
  const segments = path.split('/').slice(1);
  segments.forEach((segment, index) => {
    if (!segment.includes('{') && !segment.includes('}')) return;
    const parameter = /^\{([A-Za-z0-9_.-]+)(\+?)\}$/.exec(segment);
    if (parameter === null) {
      throw new Error(`${where}: API Gateway solo admite parámetros que ocupan un segmento entero, como "{id}"; no "${segment}".`);
    }
    if (parameter[2] === '+' && index !== segments.length - 1) {
      throw new Error(`${where}: el parámetro voraz "${segment}" solo puede ir al final de la ruta.`);
    }
  });
}

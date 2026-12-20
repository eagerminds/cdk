import { describe, expect, it } from 'vitest';
import { contractOperations, operationsWithTags, readContract, type OpenApiDocument } from '../src/index.js';
import { fixture } from './helpers.js';

const doc = (paths: Record<string, unknown>, extra: Record<string, unknown> = {}): OpenApiDocument => ({ openapi: '3.1.0', paths, ...extra });

describe('contrato OpenAPI', () => {
  it('lee el contrato en YAML y convierte cada operación en una ruta', () => {
    const operations = contractOperations(readContract(fixture('openapi.yaml')));
    expect(operations.map((operation) => operation.routeKey)).toEqual([
      'GET /entitlements',
      'GET /me/products/{productId}',
      'DELETE /me/products/{productId}',
      'GET /products',
      'GET /me',
    ]);
    expect(operations.find((operation) => operation.operationId === 'listProducts')?.secured).toBe(false);
    expect(operations.find((operation) => operation.operationId === 'getMe')?.secured).toBe(true);
  });

  it('se queda con las operaciones de los tags del servicio', () => {
    const operations = operationsWithTags(contractOperations(readContract(fixture('openapi.yaml'))), ['Permisos']);
    expect(operations.map((operation) => operation.operationId)).toEqual(['getEntitlements', 'getMyProduct', 'releaseProduct']);
  });

  it('añade el prefijo a las rutas', () => {
    const [operation] = contractOperations(doc({ '/a': { get: { tags: ['T'] } } }), '/internal');
    expect(operation?.routeKey).toBe('GET /internal/a');
  });

  it('una operación con un requisito vacío en security es pública', () => {
    const [operation] = contractOperations(doc({ '/a': { get: { security: [{}, { account: [] }] } } }));
    expect(operation?.secured).toBe(false);
  });

  it('rechaza lo que no es OpenAPI 3', () => {
    expect(() => readContract({ swagger: '2.0' } as unknown as OpenApiDocument)).toThrow(/no es un documento OpenAPI 3/);
  });

  it('rechaza parámetros que no ocupan un segmento entero', () => {
    expect(() => contractOperations(doc({ '/files/{name}.json': { get: {} } }))).toThrow(/segmento entero/);
  });

  it('rechaza un parámetro voraz que no va al final', () => {
    expect(() => contractOperations(doc({ '/{proxy+}/x': { get: {} } }))).toThrow(/solo puede ir al final/);
  });

  it('rechaza TRACE, que un HTTP API no admite', () => {
    expect(() => contractOperations(doc({ '/a': { trace: {} } }))).toThrow(/no admite el método TRACE/);
  });
});

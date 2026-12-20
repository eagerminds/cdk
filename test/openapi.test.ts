import { describe, expect, it } from 'vitest';
import { contractOperations, operationsWithTags, readContract, type OpenApiDocument } from '../src/index.js';
import { fixture } from './helpers.js';

const doc = (paths: Record<string, unknown>, extra: Record<string, unknown> = {}): OpenApiDocument => ({ openapi: '3.1.0', paths, ...extra });

describe('OpenAPI contract', () => {
  it('reads the YAML contract and turns each operation into a route', () => {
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

  it('keeps the operations of the service tags', () => {
    const operations = operationsWithTags(contractOperations(readContract(fixture('openapi.yaml'))), ['Entitlements']);
    expect(operations.map((operation) => operation.operationId)).toEqual(['getEntitlements', 'getMyProduct', 'releaseProduct']);
  });

  it('adds the prefix to the routes', () => {
    const [operation] = contractOperations(doc({ '/a': { get: { tags: ['T'] } } }), '/internal');
    expect(operation?.routeKey).toBe('GET /internal/a');
  });

  it('an operation with an empty requirement in security is public', () => {
    const [operation] = contractOperations(doc({ '/a': { get: { security: [{}, { account: [] }] } } }));
    expect(operation?.secured).toBe(false);
  });

  it('rejects what is not OpenAPI 3', () => {
    expect(() => readContract({ swagger: '2.0' } as unknown as OpenApiDocument)).toThrow(/is not an OpenAPI 3 document/);
  });

  it('rejects parameters that do not take a whole segment', () => {
    expect(() => contractOperations(doc({ '/files/{name}.json': { get: {} } }))).toThrow(/whole segment/);
  });

  it('rejects a greedy parameter that is not at the end', () => {
    expect(() => contractOperations(doc({ '/{proxy+}/x': { get: {} } }))).toThrow(/can only be at the end/);
  });

  it('rejects TRACE, which an HTTP API does not support', () => {
    expect(() => contractOperations(doc({ '/a': { trace: {} } }))).toThrow(/does not support the TRACE method/);
  });
});

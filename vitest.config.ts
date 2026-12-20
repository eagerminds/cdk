import { fileURLToPath } from 'node:url';
import { CURRENTLY_RECOMMENDED_FLAGS } from 'aws-cdk-lib/cx-api';
import { defineConfig } from 'vitest/config';

/**
 * Los tests se ejecutan dos veces: sin *feature flags* (una app que no los fija) y con los que activa
 * `cdk init` en un proyecto nuevo, que cambian cómo se generan las políticas, los ARN y las
 * referencias entre stacks. CDK lee el contexto de `CDK_CONTEXT_JSON` al crear cada `App`.
 */
export default defineConfig({
  // La plantilla de proyecto importa la librería por su nombre: aquí, el código fuente.
  resolve: { alias: { '@eager-minds/cdk': fileURLToPath(new URL('./src/index.ts', import.meta.url)) } },
  test: {
    include: ['test/**/*.test.ts'],
    // Sintetizar un stack con Lambdas empaquetadas por esbuild lleva unos segundos.
    testTimeout: 60_000,
    // Una API obsoleta de aws-cdk-lib hace fallar el test, en lugar de solo avisar al sintetizar.
    env: { JSII_DEPRECATED: 'fail' },
    projects: [
      { extends: true, test: { name: 'default' } },
      { extends: true, test: { name: 'recommended-flags', env: { CDK_CONTEXT_JSON: JSON.stringify(CURRENTLY_RECOMMENDED_FLAGS) } } },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'lcov'],
    },
  },
});

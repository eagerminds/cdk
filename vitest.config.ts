import { fileURLToPath } from 'node:url';
import { CURRENTLY_RECOMMENDED_FLAGS } from 'aws-cdk-lib/cx-api';
import { defineConfig } from 'vitest/config';

/**
 * The tests run twice: without *feature flags* (an app that does not set them) and with the ones
 * `cdk init` turns on in a new project, which change how policies, ARNs and cross-stack references
 * are generated. CDK reads the context from `CDK_CONTEXT_JSON` when it creates each `App`.
 */
export default defineConfig({
  // The project template imports the library by its name: here, the source code.
  resolve: { alias: { '@eager-minds/cdk': fileURLToPath(new URL('./src/index.ts', import.meta.url)) } },
  test: {
    include: ['test/**/*.test.ts'],
    // Synthesizing a stack with functions bundled by esbuild takes a few seconds.
    testTimeout: 60_000,
    // A deprecated aws-cdk-lib API makes the test fail, instead of only warning on synthesis.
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

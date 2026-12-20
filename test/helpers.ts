import { App, Stack, type StackProps } from 'aws-cdk-lib';
import { Matcher, MatchResult } from 'aws-cdk-lib/assertions';
import { fileURLToPath } from 'node:url';

/** Ruta de un fichero de test/fixtures. */
export function fixture(name: string): string {
  return fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
}

/**
 * Un stack de pruebas en eu-west-1. Sin empaquetar las Lambdas (`bundling: false`), que es lo lento;
 * un test aparte comprueba el empaquetado de verdad.
 */
export function testStack(options: { bundling?: boolean; id?: string; app?: App } & StackProps = {}): Stack {
  const { bundling = false, id = 'Test', app, ...props } = options;
  const scope = app ?? new App({ context: bundling ? {} : { 'aws:cdk:bundling-stacks': [] } });
  return new Stack(scope, id, { env: { account: '123456789012', region: 'eu-west-1' }, ...props });
}

export const handlerEntry = fixture('handler.ts');

/** Un matcher de `aws-cdk-lib/assertions` con una función que dice qué falla, o `undefined` si nada. */
class CheckMatcher extends Matcher {
  constructor(
    readonly name: string,
    private readonly check: (actual: unknown) => string | undefined,
  ) {
    super();
  }

  test(actual: unknown): MatchResult {
    const result = new MatchResult(actual);
    const message = this.check(actual);
    if (message !== undefined) result.recordFailure({ matcher: this, path: [], message });
    return result;
  }
}

/**
 * Las acciones de una sentencia, en cualquier orden y como lista o como texto si es una sola: con
 * `minimizePolicies` (de los feature flags recomendados), CDK las ordena y las junta.
 */
export function actions(...expected: string[]): Matcher {
  return new CheckMatcher('actions', (actual) => {
    const list = typeof actual === 'string' ? [actual] : actual;
    if (!Array.isArray(list)) return `Se esperaban acciones y llegó ${JSON.stringify(actual)}`;
    const missing = expected.filter((action) => !list.includes(action));
    const extra = list.filter((action) => !expected.includes(action as string));
    return missing.length === 0 && extra.length === 0 ? undefined : `Faltan [${missing.join(', ')}] y sobran [${extra.join(', ')}] en ${JSON.stringify(list)}`;
  });
}

/**
 * Un texto que cumple el patrón, literal o como `Fn::Join` (las partes que no son texto cuentan
 * como `${...}`): según los feature flags, CDK escribe un ARN de otra cuenta de una forma o de otra.
 */
export function joined(pattern: RegExp): Matcher {
  return new CheckMatcher('joined', (actual) => {
    let text: string | undefined;
    if (typeof actual === 'string') {
      text = actual;
    } else if (isJoin(actual)) {
      const [separator, parts] = actual['Fn::Join'];
      text = parts.map((part) => (typeof part === 'string' ? part : '${...}')).join(separator);
    }
    if (text === undefined) return `Se esperaba un texto o un Fn::Join y llegó ${JSON.stringify(actual)}`;
    return pattern.test(text) ? undefined : `"${text}" no cumple ${pattern}`;
  });
}

/** Una referencia a una salida de otro stack (`Fn::ImportValue` o `Fn::GetStackOutput`, según los feature flags). */
export function crossStackReference(pattern: RegExp): Matcher {
  return new CheckMatcher('crossStackReference', (actual) => {
    const keys = typeof actual === 'object' && actual !== null ? Object.keys(actual) : [];
    if (keys.length !== 1 || !['Fn::ImportValue', 'Fn::GetStackOutput'].includes(keys[0]!)) {
      return `Se esperaba una referencia a otro stack y llegó ${JSON.stringify(actual)}`;
    }
    return pattern.test(JSON.stringify(actual)) ? undefined : `${JSON.stringify(actual)} no cumple ${pattern}`;
  });
}

function isJoin(value: unknown): value is { 'Fn::Join': [string, unknown[]] } {
  return typeof value === 'object' && value !== null && Array.isArray((value as Record<string, unknown>)['Fn::Join']);
}

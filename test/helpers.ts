import { App, Stack, type StackProps } from 'aws-cdk-lib';
import { Matcher, MatchResult } from 'aws-cdk-lib/assertions';
import { fileURLToPath } from 'node:url';

/** Path of a file in test/fixtures. */
export function fixture(name: string): string {
  return fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
}

/**
 * A test stack in eu-west-1. Without bundling the functions (`bundling: false`), which is the slow part;
 * a separate test checks the real bundling.
 */
export function testStack(options: { bundling?: boolean; id?: string; app?: App } & StackProps = {}): Stack {
  const { bundling = false, id = 'Test', app, ...props } = options;
  const scope = app ?? new App({ context: bundling ? {} : { 'aws:cdk:bundling-stacks': [] } });
  return new Stack(scope, id, { env: { account: '123456789012', region: 'eu-west-1' }, ...props });
}

export const handlerEntry = fixture('handler.ts');

/** An `aws-cdk-lib/assertions` matcher with a function that says what fails, or `undefined` if nothing does. */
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
 * The actions of a statement, in any order and as a list, or as a string if there is only one: with
 * `minimizePolicies` (from the recommended feature flags), CDK sorts and merges them.
 */
export function actions(...expected: string[]): Matcher {
  return new CheckMatcher('actions', (actual) => {
    const list = typeof actual === 'string' ? [actual] : actual;
    if (!Array.isArray(list)) return `Expected actions and got ${JSON.stringify(actual)}`;
    const missing = expected.filter((action) => !list.includes(action));
    const extra = list.filter((action) => !expected.includes(action as string));
    return missing.length === 0 && extra.length === 0 ? undefined : `Missing [${missing.join(', ')}] and extra [${extra.join(', ')}] in ${JSON.stringify(list)}`;
  });
}

/**
 * A string that matches the pattern, literal or as `Fn::Join` (the parts that are not strings count
 * as `${...}`): depending on the feature flags, CDK writes another account's ARN one way or another.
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
    if (text === undefined) return `Expected a string or an Fn::Join and got ${JSON.stringify(actual)}`;
    return pattern.test(text) ? undefined : `"${text}" does not match ${pattern}`;
  });
}

/** A reference to an output of another stack (`Fn::ImportValue` or `Fn::GetStackOutput`, depending on the feature flags). */
export function crossStackReference(pattern: RegExp): Matcher {
  return new CheckMatcher('crossStackReference', (actual) => {
    const keys = typeof actual === 'object' && actual !== null ? Object.keys(actual) : [];
    if (keys.length !== 1 || !['Fn::ImportValue', 'Fn::GetStackOutput'].includes(keys[0]!)) {
      return `Expected a reference to another stack and got ${JSON.stringify(actual)}`;
    }
    return pattern.test(JSON.stringify(actual)) ? undefined : `${JSON.stringify(actual)} does not match ${pattern}`;
  });
}

function isJoin(value: unknown): value is { 'Fn::Join': [string, unknown[]] } {
  return typeof value === 'object' && value !== null && Array.isArray((value as Record<string, unknown>)['Fn::Join']);
}

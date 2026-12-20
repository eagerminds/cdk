import type { IConstruct } from 'constructs';

/** The languages the library writes its messages in. English is the default. */
export type Language = 'en' | 'es';

export const LANGUAGES: readonly Language[] = ['en', 'es'];

/**
 * The CDK context key that sets the language of the library's messages (errors, warnings), for
 * example `cdk synth -c @eager-minds/cdk:language=es`, or `"@eager-minds/cdk:language": "es"` in the
 * `context` of `cdk.json`.
 */
export const LANGUAGE_CONTEXT = '@eager-minds/cdk:language';

/** The environment variable that sets the language when the context does not: `EAGERMINDS_CDK_LANG=es`. */
export const LANGUAGE_ENV = 'EAGERMINDS_CDK_LANG';

/** Reads a language code such as `es`, `ES`, `es-ES` or `es_ES.UTF-8`. Anything else is `undefined`. */
export function parseLanguage(value: unknown): Language | undefined {
  if (typeof value !== 'string') return undefined;
  const code = value.trim().toLowerCase().split(/[-_.]/)[0];
  return LANGUAGES.find((language) => language === code);
}

/**
 * The language of the messages about `scope`: the `@eager-minds/cdk:language` context, then the
 * `EAGERMINDS_CDK_LANG` environment variable, then English. Without a scope, the context comes from
 * what the CDK CLI passes to the app (`CDK_CONTEXT_JSON`). An unknown language counts as unset.
 */
export function languageOf(scope?: IConstruct): Language {
  return parseLanguage(scope?.node.tryGetContext(LANGUAGE_CONTEXT)) ?? parseLanguage(cliContext()) ?? parseLanguage(process.env[LANGUAGE_ENV]) ?? 'en';
}

/** The messages of a module in every language, picked by {@link languageOf}. */
export type Catalog<T> = (scope?: IConstruct | Language) => T;

/**
 * Declares the messages of a module in English and Spanish, with the same keys and arguments, and
 * returns the function that picks them for a scope or a language.
 *
 * ```ts
 * const messages = catalog({
 *   en: { empty: (path: string) => `${path}: \`origins\` cannot be empty.` },
 *   es: { empty: (path: string) => `${path}: \`origins\` no puede estar vacío.` },
 * });
 * throw new Error(messages(this).empty(this.node.path));
 * ```
 */
export function catalog<T>(translations: { readonly en: T; readonly es: NoInfer<T> }): Catalog<T> {
  return (scope) => translations[typeof scope === 'string' ? scope : languageOf(scope)];
}

function cliContext(): unknown {
  const json = process.env.CDK_CONTEXT_JSON;
  if (json === undefined) return undefined;
  try {
    return (JSON.parse(json) as Record<string, unknown>)[LANGUAGE_CONTEXT];
  } catch {
    return undefined;
  }
}

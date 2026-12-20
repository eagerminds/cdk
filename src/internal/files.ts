import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { IConstruct } from 'constructs';
import { parse as parseYaml } from 'yaml';
import { catalog, type Language } from '../i18n/language.js';

const messages = catalog({
  en: {
    unreadable: (file: string, reason: string) => `Cannot read ${file}: ${reason}`,
    invalid: (file: string, reason: string) => `${file} is not valid JSON or YAML: ${reason}`,
  },
  es: {
    unreadable: (file: string, reason: string) => `No se puede leer ${file}: ${reason}`,
    invalid: (file: string, reason: string) => `${file} no es JSON ni YAML válido: ${reason}`,
  },
});

/**
 * Reads a JSON or YAML file (by its extension: `.yaml` or `.yml` is YAML; anything else, JSON). Fails
 * with the file name if it does not exist or cannot be read, in the language of `scope`.
 */
export function readStructuredFile(path: string, scope?: IConstruct | Language): unknown {
  const file = resolve(path);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(messages(scope).unreadable(file, (error as Error).message));
  }
  try {
    const extension = extname(file).toLowerCase();
    return extension === '.yaml' || extension === '.yml' ? parseYaml(text) : JSON.parse(text);
  } catch (error) {
    throw new Error(messages(scope).invalid(file, (error as Error).message));
  }
}

/** A file (path) or its already-read content. */
export function structured<T>(source: string | T, scope?: IConstruct | Language): T {
  return (typeof source === 'string' ? readStructuredFile(source, scope) : source) as T;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

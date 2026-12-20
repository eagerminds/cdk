import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

/**
 * Lee un fichero JSON o YAML (por la extensión: `.yaml` o `.yml` es YAML; el resto, JSON). Falla con
 * el nombre del fichero si no existe o no se puede leer.
 */
export function readStructuredFile(path: string): unknown {
  const file = resolve(path);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`No se puede leer ${file}: ${(error as Error).message}`);
  }
  try {
    const extension = extname(file).toLowerCase();
    return extension === '.yaml' || extension === '.yml' ? parseYaml(text) : JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} no es JSON ni YAML válido: ${(error as Error).message}`);
  }
}

/** Un fichero (ruta) o su contenido ya leído. */
export function structured<T>(source: string | T): T {
  return (typeof source === 'string' ? readStructuredFile(source) : source) as T;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

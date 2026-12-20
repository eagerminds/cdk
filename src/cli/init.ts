import { cpSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENTLY_RECOMMENDED_FLAGS } from 'aws-cdk-lib/cx-api';

/** La carpeta del paquete: dos niveles por encima de este fichero, en `src/cli` o en `dist/cli`. */
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Ficheros que npm no publica con su nombre, así que la plantilla los guarda con otro. */
const RENAMED: Readonly<Record<string, string>> = { _gitignore: '.gitignore' };

const NAME = /^[a-z][a-z0-9-]{0,39}$/;

export interface InitOptions {
  /** La carpeta del proyecto. Tiene que no existir o estar vacía. */
  readonly directory: string;
  /** Nombre del proyecto. Por defecto, el de la carpeta. */
  readonly name?: string;
}

export interface InitResult {
  readonly directory: string;
  readonly name: string;
}

/**
 * Crea un proyecto de CDK desde la plantilla (`template/`): copia sus ficheros, pone el nombre del
 * proyecto y la versión de la librería, y activa en `cdk.json` los *feature flags* recomendados de
 * la versión de `aws-cdk-lib` instalada, como `cdk init`.
 */
export function initProject(options: InitOptions): InitResult {
  const directory = resolve(options.directory);
  const name = options.name ?? basename(directory);
  if (!NAME.test(name)) {
    throw new Error(`"${name}" no vale como nombre de proyecto: usa minúsculas, números y guiones, empezando por una letra (40 caracteres como mucho).`);
  }
  if (existsSync(directory) && readdirSync(directory).length > 0) throw new Error(`La carpeta ${directory} ya existe y no está vacía.`);

  const { version } = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string };
  cpSync(join(PACKAGE_ROOT, 'template'), directory, { recursive: true });
  for (const [from, to] of Object.entries(RENAMED)) renameSync(join(directory, from), join(directory, to));

  const values: Readonly<Record<string, string>> = { PROJECT_NAME: name, EAGERMINDS_CDK_VERSION: version };
  for (const file of files(directory)) {
    const text = readFileSync(file, 'utf8');
    const replaced = text.replace(/__([A-Z_]+)__/g, (match, key: string) => values[key] ?? match);
    if (replaced !== text) writeFileSync(file, replaced);
  }

  const cdkJson = join(directory, 'cdk.json');
  const cdk = JSON.parse(readFileSync(cdkJson, 'utf8')) as { context?: Record<string, unknown> };
  cdk.context = { ...CURRENTLY_RECOMMENDED_FLAGS, ...cdk.context };
  writeFileSync(cdkJson, `${JSON.stringify(cdk, null, 2)}\n`);
  return { directory, name };
}

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

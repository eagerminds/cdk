import { cpSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENTLY_RECOMMENDED_FLAGS } from 'aws-cdk-lib/cx-api';
import { catalog, LANGUAGE_CONTEXT, type Language } from '../i18n/language.js';

/** The package folder: two levels above this file, in `src/cli` or in `dist/cli`. */
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Files npm does not publish under their own name, so the template keeps them under another one. */
const RENAMED: Readonly<Record<string, string>> = { _gitignore: '.gitignore' };

const NAME = /^[a-z][a-z0-9-]{0,39}$/;

const messages = catalog({
  en: {
    invalidName: (name: string) => `"${name}" is not a valid project name: use lowercase letters, numbers and hyphens, starting with a letter (40 characters at most).`,
    notEmpty: (directory: string) => `The directory ${directory} already exists and is not empty.`,
  },
  es: {
    invalidName: (name: string) => `"${name}" no vale como nombre de proyecto: usa minúsculas, números y guiones, empezando por una letra (40 caracteres como mucho).`,
    notEmpty: (directory: string) => `La carpeta ${directory} ya existe y no está vacía.`,
  },
});

export interface InitOptions {
  /** The project directory. It must not exist or be empty. */
  readonly directory: string;
  /** The project name. Default: the directory's name. */
  readonly name?: string;
  /**
   * Adds an example website, API contract and service (`web/`, `api/`, `services/`), wired in
   * `config/environments.ts`, so the project deploys something that works right away. Default: no;
   * the project has only its infrastructure and points to what other repositories publish.
   */
  readonly example?: boolean;
  /**
   * The language of the errors and of the project's messages: with `es`, `cdk.json` sets the
   * `@eager-minds/cdk:language` context. Default: English.
   */
  readonly language?: Language;
}

export interface InitResult {
  readonly directory: string;
  readonly name: string;
}

/**
 * Creates a CDK project from the template: copies `template/project` (and `template/example` on top
 * of it with `example`), sets the project name and the library version, and turns on in `cdk.json`
 * the recommended feature flags of the installed `aws-cdk-lib`, like `cdk init`.
 */
export function initProject(options: InitOptions): InitResult {
  const language = options.language ?? 'en';
  const directory = resolve(options.directory);
  const name = options.name ?? basename(directory);
  if (!NAME.test(name)) throw new Error(messages(language).invalidName(name));
  if (existsSync(directory) && readdirSync(directory).length > 0) throw new Error(messages(language).notEmpty(directory));

  const { version } = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string };
  cpSync(join(PACKAGE_ROOT, 'template', 'project'), directory, { recursive: true });
  if (options.example === true) cpSync(join(PACKAGE_ROOT, 'template', 'example'), directory, { recursive: true, force: true });
  for (const [from, to] of Object.entries(RENAMED)) renameSync(join(directory, from), join(directory, to));

  const values: Readonly<Record<string, string>> = { PROJECT_NAME: name, EAGERMINDS_CDK_VERSION: version };
  for (const file of files(directory)) {
    const text = readFileSync(file, 'utf8');
    const replaced = text.replace(/__([A-Z_]+)__/g, (match, key: string) => values[key] ?? match);
    if (replaced !== text) writeFileSync(file, replaced);
  }

  const cdkJson = join(directory, 'cdk.json');
  const cdk = JSON.parse(readFileSync(cdkJson, 'utf8')) as { context?: Record<string, unknown> };
  cdk.context = { ...CURRENTLY_RECOMMENDED_FLAGS, ...cdk.context, ...(language === 'en' ? {} : { [LANGUAGE_CONTEXT]: language }) };
  writeFileSync(cdkJson, `${JSON.stringify(cdk, null, 2)}\n`);
  return { directory, name };
}

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

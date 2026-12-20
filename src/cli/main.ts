import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { catalog, LANGUAGE_ENV, LANGUAGES, parseLanguage, type Language } from '../i18n/language.js';
import { initProject } from './init.js';

const messages = catalog({
  en: {
    help: `Usage: npx @eager-minds/cdk init <directory> [options]

Creates an AWS CDK project with @eager-minds/cdk: the infrastructure of an application, with its
environments (dev and prod) in config/environments.ts. The website, the API contract and the
services live in their own repositories, and the project points to what they publish.

Options:
  --name <name>    Project name: lowercase letters, numbers and hyphens, starting with a letter.
                   Default: the directory's name.
  --example        Adds an example website, API contract and service, ready to deploy.
  --lang <en|es>   Language of this command and of the project's messages. Also --lang=es,
                   -lang es and -es. Default: ${LANGUAGE_ENV}, or English.
  -h, --help       Shows this help.`,
    unknownLanguage: (value: string) => `Unknown language "${value}": use ${LANGUAGES.join(' or ')}.`,
    created: (name: string, where: string, example: boolean) => `Project ${name} created in ${where}. Next steps (the guide is in its README.md):

  cd ${where}
  npm install
  # set your email and your AWS accounts in config/environments.ts${example ? '' : '\n  # and point web and api to your website and your services'}
  npm test
  npx cdk bootstrap aws://<account>/<region>   # once per account and region
  npm run deploy:dev`,
  },
  es: {
    help: `Uso: npx @eager-minds/cdk init <carpeta> [opciones]

Crea un proyecto de AWS CDK con @eager-minds/cdk: la infraestructura de una aplicación, con sus
entornos (dev y prod) en config/environments.ts. La web, el contrato del API y los servicios viven
en sus propios repositorios, y el proyecto apunta a lo que publican.

Opciones:
  --name <nombre>  Nombre del proyecto: minúsculas, números y guiones, empezando por una letra.
                   Por defecto, el de la carpeta.
  --example        Añade una web, un contrato de API y un servicio de ejemplo, listos para desplegar.
  --lang <en|es>   Idioma de este comando y de los mensajes del proyecto. También --lang=es,
                   -lang es y -es. Por defecto, ${LANGUAGE_ENV} o inglés.
  -h, --help       Muestra esta ayuda.`,
    unknownLanguage: (value: string) => `Idioma desconocido "${value}": usa ${LANGUAGES.join(' o ')}.`,
    created: (name: string, where: string, example: boolean) => `Proyecto ${name} creado en ${where}. Siguientes pasos (la guía está en su README.es.md):

  cd ${where}
  npm install
  # pon tu correo y tus cuentas de AWS en config/environments.ts${example ? '' : '\n  # y apunta web y api a tu web y tus servicios'}
  npm test
  npx cdk bootstrap aws://<cuenta>/<región>   # una vez por cuenta y región
  npm run deploy:dev`,
  },
});

/**
 * Accepts the language also as `-lang es`, `-lang=es`, `-es` or `--es`, besides `--lang es` and
 * `--lang=es`, which are what `parseArgs` understands.
 */
function normalize(args: readonly string[]): string[] {
  return args.map((arg) => {
    if (arg === '-lang') return '--lang';
    if (arg.startsWith('-lang=')) return `-${arg}`;
    const flag = /^--?([a-z]{2})$/.exec(arg)?.[1];
    return flag !== undefined && parseLanguage(flag) === flag ? `--lang=${flag}` : arg;
  });
}

/** What the `eagerminds-cdk` command does, without exiting the process: returns the exit code. */
export function run(args: readonly string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
  const fallback: Language = parseLanguage(process.env[LANGUAGE_ENV]) ?? 'en';
  let parsed;
  try {
    parsed = parseArgs({
      args: normalize(args),
      allowPositionals: true,
      options: { name: { type: 'string' }, example: { type: 'boolean' }, lang: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (error) {
    err((error as Error).message);
    err(messages(fallback).help);
    return 1;
  }
  const { values, positionals } = parsed;
  const language = values.lang === undefined ? fallback : parseLanguage(values.lang);
  if (language === undefined) {
    err(messages(fallback).unknownLanguage(values.lang ?? ''));
    return 1;
  }
  const text = messages(language);
  const [command, directory, ...rest] = positionals;
  if (values.help === true || command === undefined) {
    out(text.help);
    return 0;
  }
  if (command !== 'init' || directory === undefined || rest.length > 0) {
    err(text.help);
    return 1;
  }
  try {
    const example = values.example === true;
    const result = initProject({ directory, name: values.name, example, language });
    out(text.created(result.name, relative(process.cwd(), result.directory) || '.', example));
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

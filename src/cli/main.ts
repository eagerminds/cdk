import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { initProject } from './init.js';

const HELP = `Uso: npx @eager-minds/cdk init <carpeta> [--name <nombre>]

Crea un proyecto de AWS CDK con @eager-minds/cdk: una web y un API de ejemplo, con sus entornos
(dev y prod) en config/environments.ts. El nombre, por defecto el de la carpeta, va en minúsculas,
con números y guiones.`;

/** Lo que hace el comando `eagerminds-cdk`, sin salir del proceso: devuelve el código de salida. */
export function run(args: readonly string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: { name: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    err((error as Error).message);
    err(HELP);
    return 1;
  }
  const [command, directory, ...rest] = parsed.positionals;
  if (parsed.values.help === true || command === undefined) {
    out(HELP);
    return 0;
  }
  if (command !== 'init' || directory === undefined || rest.length > 0) {
    err(HELP);
    return 1;
  }
  try {
    const result = initProject({ directory, name: parsed.values.name });
    const where = relative(process.cwd(), result.directory) || '.';
    out(`Proyecto ${result.name} creado en ${where}. Siguientes pasos (la guía está en su README.md):

  cd ${where}
  npm install
  # pon tu correo y tus cuentas de AWS en config/environments.ts
  npm test
  npx cdk bootstrap aws://<cuenta>/<región>   # una vez por cuenta y región
  npm run deploy:dev`);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

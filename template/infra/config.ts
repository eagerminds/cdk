/** La configuración de un proyecto (ver config/environments.ts). */
export interface ProjectConfig {
  /** Nombre corto: minúsculas, números y guiones, empezando por una letra. */
  readonly name: string;
  /** Correos que reciben las alarmas. */
  readonly alarmEmails: readonly string[];
  /** Los entornos, por su nombre (`dev`, `prod`…). */
  readonly environments: Readonly<Record<string, EnvironmentConfig>>;
}

/** Un entorno: dónde se despliega y con qué dominio. */
export interface EnvironmentConfig {
  /** Cuenta de AWS, 12 cifras. */
  readonly account: string;
  /** Región de AWS, por ejemplo `eu-west-1`. */
  readonly region: string;
  /**
   * Para un entorno con datos de verdad: lo que guarda datos se conserva aunque se borre el entorno, y
   * su stack `base` no se deja borrar. Sin `protect`, el entorno es de prueba y borrarlo lo borra
   * entero, datos incluidos. Por defecto, no.
   */
  readonly protect?: boolean;
  /** Dominio propio. Por defecto, las direcciones que da AWS. */
  readonly domain?: DomainConfig;
}

/** El dominio de un entorno, con su zona de Route 53 en la misma cuenta. */
export interface DomainConfig {
  readonly hostedZoneId: string;
  /** El dominio de la zona, por ejemplo `example.com`. */
  readonly hostedZoneName: string;
  /** Dirección de la web, por ejemplo `www.example.com`. */
  readonly web: string;
  /** Dirección del API, por ejemplo `api.example.com`. */
  readonly api: string;
}

/** Comprueba la configuración y explica qué está mal, antes de crear nada. */
export function checkConfig(config: ProjectConfig): void {
  const problems: string[] = [];
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(config.name)) {
    problems.push(`name: "${config.name}" tiene que ir en minúsculas, con números y guiones, empezar por una letra y tener 40 caracteres como mucho.`);
  }
  if (config.alarmEmails.length === 0) problems.push('alarmEmails: indica al menos un correo.');
  for (const email of config.alarmEmails) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) problems.push(`alarmEmails: "${email}" no parece un correo.`);
  }
  const names = Object.keys(config.environments);
  if (names.length === 0) problems.push('environments: indica al menos un entorno.');
  for (const name of names) {
    const environment = config.environments[name];
    if (environment === undefined) continue;
    if (!/^[a-z][a-z0-9-]{0,19}$/.test(name)) problems.push(`environments: el nombre "${name}" tiene que ir en minúsculas, con números y guiones.`);
    if (!/^\d{12}$/.test(environment.account)) problems.push(`environments.${name}.account: "${environment.account}" tiene que ser una cuenta de AWS de 12 cifras.`);
    if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(environment.region)) problems.push(`environments.${name}.region: "${environment.region}" no es una región de AWS (por ejemplo, eu-west-1).`);
  }
  if (problems.length > 0) throw new Error(`Hay que corregir config/environments.ts:\n- ${problems.join('\n- ')}`);
}

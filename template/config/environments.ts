import type { ProjectConfig } from '../infra/config.ts';

/**
 * La configuración del proyecto. Para empezar, solo hay que cambiar este fichero: tu correo, las
 * cuentas de AWS de cada entorno y, si quieres, tu dominio. La guía está en el README.md.
 */
export const config: ProjectConfig = {
  // Nombre corto del proyecto, en minúsculas y con guiones. Va en el nombre de todo lo que se crea en
  // AWS, así que no lo cambies después del primer despliegue.
  name: '__PROJECT_NAME__',

  // Quién recibe un correo cuando algo falla (por ejemplo, si el API da errores).
  alarmEmails: ['ops@example.com'],

  // Los entornos: uno para probar (dev) y otro para tus usuarios (prod). Puedes añadir más.
  environments: {
    // Sin protect: un entorno de prueba, que se borra entero, datos incluidos.
    dev: {
      account: '111111111111', // la cuenta de AWS: 12 cifras
      region: 'eu-west-1', // dónde se crean los recursos (eu-west-1 es Irlanda)
    },
    prod: {
      account: '222222222222',
      region: 'eu-west-1',
      protect: true, // conserva los datos aunque se borre el entorno
      // Tu dominio (opcional). Necesita una zona de Route 53 en la misma cuenta.
      // domain: {
      //   hostedZoneId: 'Z0123456789ABCDEFGHIJ',
      //   hostedZoneName: 'example.com',
      //   web: 'www.example.com',
      //   api: 'api.example.com',
      // },
    },
  },
};

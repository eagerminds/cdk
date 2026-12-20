# Seguridad

[English](SECURITY.md) · Español

Los proyectos que usan `@eager-minds/cdk` despliegan con ella sus permisos, sus claves y sus datos,
así que un fallo de seguridad aquí les afecta a todos. Gracias por avisar.

## Versiones con soporte

Solo la última versión publicada recibe correcciones de seguridad. Mientras la librería esté en
`0.x`, actualiza a la última `0.y.z`.

## Cómo informar de una vulnerabilidad

**No abras un issue público ni una pull request.** Usa el aviso privado de GitHub:
[**Security → Report a vulnerability**](https://github.com/eagerminds/cdk/security/advisories/new).

Incluye, si puedes:

- qué constructo afecta y en qué versión;
- la plantilla o el código con el que se reproduce, y su impacto (por ejemplo, un permiso más amplio
  de lo que dice su documentación, o un recurso que queda público);
- una propuesta de corrección, si la tienes.

Confirmaremos la recepción en un plazo de 5 días laborables y te mantendremos informado hasta la
corrección, que se publicará como versión con su aviso de seguridad (GitHub Security Advisory).

## Fuera de alcance

- Vulnerabilidades de `aws-cdk-lib`, `constructs` o `esbuild`: infórmalas a su proyecto.
- Lo que cada proyecto relaja explícitamente (por ejemplo, `deletionProtection: false` o una CSP
  propia), y los permisos que concede con sus propios `grant*`.

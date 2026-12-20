/** `PascalCase` de un nombre con guiones, puntos o espacios (`acme-web` → `AcmeWeb`), para los identificadores de los constructos. */
export function pascal(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => upperFirst(part))
    .join('');
}

/** El texto con la primera letra en mayúscula. */
export function upperFirst(text: string): string {
  return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
}

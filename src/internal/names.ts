/** `PascalCase` of a name with hyphens, dots or spaces (`acme-web` → `AcmeWeb`), for construct ids. */
export function pascal(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => upperFirst(part))
    .join('');
}

/** The text with its first letter in uppercase. */
export function upperFirst(text: string): string {
  return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
}

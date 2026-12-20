// Lambda mínima para los tests: esbuild la empaqueta como cualquier entrada de un servicio.
export async function handler(event: unknown): Promise<{ statusCode: number; body: string }> {
  return { statusCode: 200, body: JSON.stringify({ received: event !== undefined }) };
}

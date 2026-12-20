// Minimal function for the tests: esbuild bundles it like any service entry.
export async function handler(event: unknown): Promise<{ statusCode: number; body: string }> {
  return { statusCode: 200, body: JSON.stringify({ received: event !== undefined }) };
}

/** The function that handles `GET /hello`: returns a greeting in JSON. */
export async function handler(): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'Hello from the __PROJECT_NAME__ API' }),
  };
}

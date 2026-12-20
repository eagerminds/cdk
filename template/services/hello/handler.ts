/** La función que atiende `GET /hello`: devuelve un saludo en JSON. */
export async function handler(): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'Hola desde el API de __PROJECT_NAME__' }),
  };
}

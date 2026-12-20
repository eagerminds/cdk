// Lee la configuración del entorno (config.json, que se crea al desplegar) y llama al API.
const output = document.querySelector('#api');
try {
  const config = await (await fetch('/config.json')).json();
  const response = await fetch(`${config.apiUrl}/hello`);
  const body = await response.json();
  output.textContent = body.message;
} catch (error) {
  output.textContent = `no se ha podido llamar al API (${error.message})`;
}

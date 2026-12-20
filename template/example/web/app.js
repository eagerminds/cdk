// Reads the environment's configuration (config.json, created on deploy) and calls the API.
const output = document.querySelector('#api');
try {
  const config = await (await fetch('/config.json')).json();
  const response = await fetch(`${config.apiUrl}/hello`);
  const body = await response.json();
  output.textContent = body.message;
} catch (error) {
  output.textContent = `could not call the API (${error.message})`;
}

import http from 'node:http';

export const CANARY_URL = 'http://offline-check.invalid/browser-cpp-canary';
export const HTTPS_CANARY_AUTHORITY = 'offline-check.invalid:443';
export const HTTPS_CANARY_URL = `https://${HTTPS_CANARY_AUTHORITY}/browser-cpp-canary`;

export async function startOfflineProxy() {
  let canarySeen = false;
  let httpsCanarySeen = false;
  const server = http.createServer((request, response) => {
    if (request.url === CANARY_URL) canarySeen = true;
    response.writeHead(503, { Connection: 'close' });
    response.end('Network unavailable');
  });
  server.on('connection', (socket) => {
    socket.on('error', () => {});
  });
  server.on('connect', (request, socket) => {
    if (request.url === HTTPS_CANARY_AUTHORITY) httpsCanarySeen = true;
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    sawCanary: () => canarySeen,
    sawHttpsCanary: () => httpsCanarySeen,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

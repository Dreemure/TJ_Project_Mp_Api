/**
 * Minimal Java gateway contract used only by CI integration jobs.
 *
 * The BFF keeps treating the Java gateway as a critical readiness dependency.
 * CI does not run the Java Spring Cloud project, so it starts this local server
 * and verifies the same /actuator/health contract. This is not a business mock:
 * any request other than the health endpoint deliberately returns 404.
 */
import { createServer } from 'node:http';

const port = Number(process.env.MOCK_GATEWAY_PORT ?? 10010);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`MOCK_GATEWAY_PORT must be a valid TCP port, got "${process.env.MOCK_GATEWAY_PORT}"`);
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  });
  response.end(body);
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`);

  if (request.method === 'GET' && url.pathname === '/actuator/health') {
    sendJson(response, 200, { status: 'UP' });
    return;
  }

  sendJson(response, 404, {
    code: 404,
    msg: 'CI mock gateway only implements /actuator/health',
    requestId: 'ci-mock-gateway',
  });
});

server.on('error', (error) => {
  console.error(`[mock-gateway] ${error.message}`);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[mock-gateway] listening on http://127.0.0.1:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}

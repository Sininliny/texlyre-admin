import http from 'node:http';

function status(socket, code, message) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${code} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function syncServer(config, editorSession) {
  const server = http.createServer({ requestTimeout: 10_000 }, (_, res) => res.writeHead(401).end());
  const connections = new Set();

  server.on('upgrade', async (req, downstream, initial) => {
    downstream.on('error', () => downstream.destroy());
    if (req.headers.origin !== config.editorOrigin) return status(downstream, 403, 'Forbidden');
    if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !req.url?.startsWith('/')) {
      return status(downstream, 400, 'Bad Request');
    }
    downstream.pause();
    const session = await editorSession(req).catch(() => null);
    if (!session) return status(downstream, 401, 'Unauthorized');
    if (downstream.destroyed) return;

    const headers = { host: config.yjsUpstream.host, connection: 'Upgrade', upgrade: 'websocket' };
    for (const [key, value] of Object.entries(req.headers)) {
      if (key.startsWith('sec-websocket-') || key === 'origin') headers[key] = value;
    }
    const request = http.request({
      hostname: config.yjsUpstream.hostname, port: config.yjsUpstream.port,
      path: req.url, headers, timeout: 5000,
    });
    let upstream;
    let connection;
    downstream.once('close', () => {
      if (connection) connections.delete(connection);
      request.destroy();
      upstream?.destroy();
    });
    request.once('timeout', () => request.destroy(new Error('Upgrade timed out')));
    request.once('response', response => {
      response.resume();
      status(downstream, 502, 'Bad Gateway');
    });
    request.once('error', () => status(downstream, 502, 'Bad Gateway'));
    request.once('upgrade', (response, socket, head) => {
      upstream = socket;
      upstream.setTimeout(0);
      if (downstream.destroyed) return upstream.destroy();
      upstream.on('error', () => downstream.destroy());
      upstream.once('close', () => downstream.end());
      downstream.write('HTTP/1.1 101 Switching Protocols\r\n');
      downstream.write(response.rawHeaders.reduce((result, value, index) =>
        result + value + (index % 2 ? '\r\n' : ': '), '') + '\r\n');
      if (head.length) downstream.write(head);
      if (initial.length) upstream.write(initial);
      connection = { req, downstream };
      connections.add(connection);
      upstream.pipe(downstream);
      downstream.pipe(upstream);
      downstream.resume();
    });
    request.end();
  });

  // Traefik ForwardAuth evaluates only the handshake. Recheck established tunnels here.
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      await Promise.all([...connections].map(async ({ req, downstream }) => {
        if (!await editorSession(req).catch(() => null)) downstream.destroy();
      }));
    } finally {
      checking = false;
    }
  }, 15_000);
  timer.unref();
  server.once('close', () => clearInterval(timer));
  return server;
}

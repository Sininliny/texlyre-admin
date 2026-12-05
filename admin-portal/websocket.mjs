import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { roomProject } from './projects.mjs';

function status(socket, code, message) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${code} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

const maxPayload = 100 * 1024 * 1024;
const canWrite = role => role === 'owner' || role === 'editor';

function isReadRequest(message, binary) {
  // Only a Yjs SyncStep1 is read-only. Check its length prefix and reject
  // trailing data before passing the packet to the upstream protocol parser.
  if (!binary || message.length < 3 || message[0] !== 0 || message[1] !== 0) return false;
  let length = 0;
  for (let index = 2; index < Math.min(5, message.length); index++) {
    length += (message[index] & 127) * 2 ** (7 * (index - 2));
    if (message[index] < 128) return length > 0 && length <= 512 * 1024 && index + 1 + length === message.length;
  }
  return false;
}

export function syncServer(config, editorSession, projects) {
  const server = http.createServer({ requestTimeout: 10_000 }, (_, res) => res.writeHead(401).end());
  const connections = new Set();
  const ws = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload });
  const currentRole = ({ project, subject }) => project ? projects.role(project, subject) : 'legacy';
  projects.subscribe(id => {
    for (const connection of connections) {
      if (connection.project === id && currentRole(connection) !== connection.access) connection.downstream.destroy();
    }
  });

  function relay(req, downstream, initial, connection) {
    const url = new URL(config.yjsUpstream);
    url.protocol = 'ws:';
    const path = req.url.split('?', 1)[0];
    const target = new URL(url.origin + path);
    if (target.hash || target.pathname !== path) return status(downstream, 400, 'Bad Request');
    const upstream = new WebSocket(target, {
      origin: config.editorOrigin, perMessageDeflate: false, maxPayload, handshakeTimeout: 5000,
    });
    let bridged = false;
    upstream.on('error', () => bridged ? downstream.destroy() : status(downstream, 502, 'Bad Gateway'));
    downstream.once('close', () => {
      connections.delete(connection);
      upstream.terminate();
    });
    upstream.once('open', () => {
      if (downstream.destroyed || currentRole(connection) !== connection.access) {
        downstream.destroy();
        return;
      }
      ws.handleUpgrade(req, downstream, initial, client => {
        bridged = true;
        connections.add(connection);
        downstream.resume();
        const close = () => downstream.destroy();
        client.on('error', close);
        upstream.once('close', close);
        function forward(socket, bytes, binary) {
          if (currentRole(connection) !== connection.access || socket.bufferedAmount > maxPayload) return close();
          if (socket.readyState === WebSocket.OPEN) socket.send(bytes, { binary });
        }
        client.on('message', (bytes, binary) => {
          if (canWrite(connection.access) || isReadRequest(bytes, binary)) forward(upstream, bytes, binary);
        });
        upstream.on('message', (bytes, binary) => forward(client, bytes, binary));
      });
    });
  }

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
    const project = roomProject(req.url);
    if (project === null) return status(downstream, 400, 'Bad Request');
    const connection = { req, downstream, project, subject: session.subject };
    connection.access = currentRole(connection);
    if (!connection.access) return status(downstream, 403, 'Forbidden');
    if (connection.access !== 'legacy') {
      const room = req.url.split('?', 1)[0].split('/').at(-1);
      if (!canWrite(connection.access) && !/^(?:yjs_[\w-]+|files_v1)$/.test(room.slice(project.length + 1))) {
        return status(downstream, 403, 'Forbidden');
      }
      return relay(req, downstream, initial, connection);
    }

    const headers = { host: config.yjsUpstream.host, connection: 'Upgrade', upgrade: 'websocket' };
    for (const [key, value] of Object.entries(req.headers)) {
      if (key.startsWith('sec-websocket-') || key === 'origin') headers[key] = value;
    }
    const request = http.request({
      hostname: config.yjsUpstream.hostname, port: config.yjsUpstream.port,
      path: req.url, headers, timeout: 5000,
    });
    let upstream;
    downstream.once('close', () => {
      connections.delete(connection);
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
      if (currentRole(connection) !== connection.access) return downstream.destroy();
      upstream.on('error', () => downstream.destroy());
      upstream.once('close', () => downstream.end());
      downstream.write('HTTP/1.1 101 Switching Protocols\r\n');
      downstream.write(response.rawHeaders.reduce((result, value, index) =>
        result + value + (index % 2 ? '\r\n' : ': '), '') + '\r\n');
      if (head.length) downstream.write(head);
      if (initial.length) upstream.write(initial);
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
      await Promise.all([...connections].map(async connection => {
        if (currentRole(connection) !== connection.access || !await editorSession(connection.req).catch(() => null)) {
          connection.downstream.destroy();
        }
      }));
    } finally {
      checking = false;
    }
  }, 15_000);
  timer.unref();
  server.once('close', () => clearInterval(timer));
  return server;
}

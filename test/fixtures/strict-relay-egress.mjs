// One local relay session per test. No caller-supplied address ever reaches
// net.connect. The stand-in models DNS/TLS and counts actual transport entry
// with an empty connection to this process's own ephemeral listener.
import net from 'node:net';
import { once } from 'node:events';
import { serveRelay } from '../live/strict-relay-host.mjs';
import { createStrictModelTransport } from './strict-model-transport.mjs';

const mock = createStrictModelTransport({ addresses: JSON.parse(process.argv[2]) });
let accepts = 0;
let attempts = 0;
const listener = net.createServer(socket => {
  accepts++;
  socket.end();
});
listener.listen(0, '127.0.0.1');
await once(listener, 'listening');
const transport = {
  resolve: mock.transport.resolve,
  async connect(input) {
    attempts++;
    const socket = net.connect(listener.address().port, '127.0.0.1');
    socket.resume();
    await once(socket, 'close');
    return mock.transport.connect(input);
  },
};

await serveRelay({
  fd: 3, transport, evidence: { refusals: [], refusalReasons: [] },
  async onFinish() {
    await new Promise(resolve => listener.close(resolve));
    const { resolutions, connections, requests, closes } = mock.evidence;
    return {
      attempts, accepts, resolutions, closes,
      destinations: connections.map(c => [c.address, c.port, c.servername]),
      hosts: requests.map(r => r.headers.host),
    };
  },
});

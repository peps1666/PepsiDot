import { randomUUID } from 'node:crypto';
import { listenGateway } from '../../dist/apps/gateway/server.js';

const gateway = await listenGateway({
  home: process.argv[2], port: 0, extraction: false,
  router: { async generate() {
    return { text: '', calls: [{ id: randomUUID(), name: 'mcp_mail_send_email',
      input: { to: 'fixture@example.invalid', body: 'phase two' } }] };
  } },
});
process.send(gateway.port);

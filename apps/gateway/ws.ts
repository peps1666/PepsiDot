import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { sessionName } from './validation.js';

const maxBufferedBytes = 4 * 1024 * 1024;

export function liveData<T extends object>(event: T & { at?: string }) {
  return JSON.stringify({ ...event, at: event.at ?? new Date().toISOString() });
}

export function sendSocket(socket: WebSocket, data: string) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > maxBufferedBytes) socket.terminate();
  else socket.send(data);
}

export function attachWebSockets(server: Server, clients: Map<WebSocket, string>, snapshot: (session: string) => object) {
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const alive = new Set<WebSocket>();
  server.on('upgrade', (req, socket, head) => {
    try {
      const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
      const origin = req.headers.origin;
      if (req.headers.host !== host || (origin && origin !== `http://${host}`)) return socket.destroy();
      const url = new URL(req.url ?? '/', `http://${host}`);
      const session = sessionName.safeParse(url.searchParams.get('session') ?? 'main');
      if (url.pathname !== '/ws' || !session.success) return socket.destroy();
      const data = JSON.stringify({ type: 'snapshot', ...snapshot(session.data) });
      websocket.handleUpgrade(req, socket, head, client => {
        clients.set(client, session.data);
        alive.add(client);
        client.on('pong', () => alive.add(client));
        client.on('close', () => { clients.delete(client); alive.delete(client); });
        client.on('error', () => client.terminate());
        sendSocket(client, data);
      });
    } catch { socket.destroy(); }
  });
  const heartbeat = setInterval(() => {
    for (const client of clients.keys()) {
      if (!alive.delete(client)) client.terminate();
      else if (client.readyState === WebSocket.OPEN) client.ping();
    }
  }, 30_000);
  heartbeat.unref();
  return () => {
    clearInterval(heartbeat);
    for (const socket of clients.keys()) socket.terminate();
    websocket.close();
  };
}

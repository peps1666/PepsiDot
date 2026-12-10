import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Event, MailNotification, Mutation, Privacy, SessionSummary, Ticket } from '../../../packages/shared/protocol.js';
import type { MailDigest } from '../apps-panel.js';

export type HistoryPage = {
  events: Event[];
  mutations: Mutation[];
  tickets: Ticket[];
  workspace: string;
  privacy: Privacy;
  nextBeforeSeq: number | null;
  session?: SessionSummary;
  mail?: MailDigest;
};
type Snapshot = HistoryPage & { type: 'snapshot' };
type SystemNotification = { type: 'notification'; source: 'system'; urgency: 'normal' | 'urgent'; text: string; turn: string | null };
type GatewayMessage = Event | Snapshot | MailNotification | SystemNotification;

export function mergeSnapshot(previous: Event[], snapshot: Event[]) {
  const incoming = new Map<string, Event[]>();
  for (const event of snapshot) {
    const turn = incoming.get(event.turn) ?? [];
    turn.push(event);
    incoming.set(event.turn, turn);
  }
  const emitted = new Set<string>();
  const merged = previous.flatMap(event => {
    const turn = incoming.get(event.turn);
    if (!turn) return [event];
    if (emitted.has(event.turn)) return [];
    emitted.add(event.turn);
    return turn;
  });
  for (const [id, turn] of incoming) if (!emitted.has(id)) merged.push(...turn);
  return merged;
}

export function useGatewayWs(session: string, receive: (message: GatewayMessage, firstSnapshot: boolean) => void) {
  const receiver = useRef(receive);
  useLayoutEffect(() => { receiver.current = receive; });
  const [readySession, setReadySession] = useState<string>();
  useEffect(() => {
    let stopped = false;
    let hydrated = false;
    let attempt = 0;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const retry = () => {
      if (stopped) return;
      setReadySession(undefined);
      const delay = Math.min(30_000, 600 * 2 ** Math.min(attempt++, 6));
      timer = setTimeout(connect, delay * (0.75 + Math.random() * 0.5));
    };

    function connect() {
      clearTimeout(timer);
      if (stopped || socket || !navigator.onLine) return;
      const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${scheme}//${location.host}/ws?${new URLSearchParams({ session })}`;
      let connection: WebSocket;
      try { connection = new WebSocket(url); }
      catch { retry(); return; }
      socket = connection;
      connection.onmessage = ({ data }) => {
        if (stopped || socket !== connection) return;
        let message: GatewayMessage;
        try { message = JSON.parse(data); } catch { return; }
        if (typeof message?.type !== 'string') return;
        if (message.type === 'snapshot') {
          if (!Array.isArray(message.events) || !Array.isArray(message.tickets) || !Array.isArray(message.mutations)) return;
          receiver.current(message, !hydrated);
          hydrated = true;
          attempt = 0;
          setReadySession(session);
        } else if (hydrated) {
          receiver.current(message, false);
        }
      };
      connection.onclose = () => {
        if (socket !== connection) return;
        socket = undefined;
        retry();
      };
    }

    const wake = () => { if (!document.hidden) connect(); };
    connect();
    window.addEventListener('online', connect);
    document.addEventListener('visibilitychange', wake);
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (socket) {
        socket.onmessage = null;
        socket.onclose = null;
        socket.close();
      }
      window.removeEventListener('online', connect);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [session]);
  return readySession === session;
}

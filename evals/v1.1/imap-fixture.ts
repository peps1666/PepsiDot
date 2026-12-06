import { createServer, type TLSSocket } from 'node:tls';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { imapClient, type MailClientFactory } from '../../packages/connectors/mail-watcher.js';

const cert = readFileSync(new URL('./fixture-cert.pem',import.meta.url));
const key = readFileSync(new URL('./fixture-key.pem',import.meta.url));
type FixtureMail = { subject: string; body: string; id?: string; from?: string; ad?: boolean; html?: boolean };

export async function openImapFixture(history = 0, advertiseIdle = true) {
  const mails: FixtureMail[] = Array.from({ length:history },(_,i) => ({ subject:'旧邮件 '+i,body:'旧邮件内容' }));
  const sessions = new Map<TLSSocket, { selected:boolean; idle?:string }>();
  const commands: string[] = [];
  let available = true;
  let validity = 101;
  const server = createServer({ key,cert },socket => {
    socket.on('error',() => {});
    if (!available) { socket.destroy(); return; }
    const state: { selected:boolean; idle?:string } = { selected:false };
    sessions.set(socket,state);
    socket.on('close',() => sessions.delete(socket));
    socket.write('* OK IMAP fixture ready\r\n');
    const capability = 'IMAP4rev1' + (advertiseIdle ? ' IDLE' : '');
    let buffer = '';
    socket.on('data',chunk => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0,end);
        buffer = buffer.slice(end+2);
        if (line === 'DONE' && state.idle) {
          socket.write(state.idle + ' OK Idle complete\r\n');
          state.idle = undefined;
          continue;
        }
        const [tag,op] = line.split(' ');
        const input = line.slice(tag.length+1);
        commands.push(op === 'UID' ? input : op);
        let ok = true;
        switch(op) {
          case 'CAPABILITY': socket.write('* CAPABILITY ' + capability + '\r\n'); break;
          case 'LOGIN': break;
          case 'LIST': socket.write('* LIST () "/" "INBOX"\r\n'); break;
          case 'EXAMINE': {
            state.selected = true;
            socket.write('* FLAGS (\\Seen)\r\n* ' + mails.length + ' EXISTS\r\n* 0 RECENT\r\n' +
              '* OK [UIDVALIDITY '+validity+']\r\n* OK [UIDNEXT '+(mails.length+1)+']\r\n');
            socket.write(tag+' OK [READ-ONLY] EXAMINE complete\r\n'); continue;
          }
          case 'STATUS': socket.write('* STATUS "INBOX" (UIDNEXT '+(mails.length+1)+' UIDVALIDITY '+validity+')\r\n'); break;
          case 'IDLE': state.idle = tag; socket.write('+ idling\r\n'); continue;
          case 'NOOP': break;
          case 'UID': {
            const range = /^UID FETCH (\d+)(?::(\d+))? /i.exec(input);
            if (!range) { ok = false; break; }
            const literal = (text: string) => '{' + Buffer.byteLength(text) + '}\r\n' + text;
            const quote = (text: string) => '"' + text.replaceAll('\\','\\\\').replaceAll('"','\\"') + '"';
            for (let uid = Number(range[1]); uid <= Number(range[2] ?? range[1]) && uid <= mails.length; uid++) {
              const item = mails[uid-1];
              const from = (item.from ?? 'client@example.test').split('@');
              const body = item.body;
              const envelope = '(' + [quote('Tue, 02 Dec 2025 10:00:00 +0000'),quote(item.subject),
                '((NIL NIL '+quote(from[0])+' '+quote(from[1])+'))','NIL','NIL','NIL','NIL','NIL','NIL',quote(item.id ?? '<fixture-'+uid+'@mail.test>')].join(' ') + ')';
              const entries = ['UID '+uid];
              if (/ENVELOPE/i.test(input)) entries.push('ENVELOPE '+envelope);
              if (/INTERNALDATE/i.test(input)) entries.push('INTERNALDATE "02-Dec-2025 10:00:00 +0000"');
              if (/BODYSTRUCTURE/i.test(input)) entries.push('BODYSTRUCTURE ("TEXT" "'+(item.html?'HTML':'PLAIN')+
                '" ("CHARSET" "UTF-8") NIL NIL "8BIT" '+Buffer.byteLength(body)+' 1)');
              if (/HEADER.FIELDS/i.test(input)) entries.push('BODY[HEADER.FIELDS (LIST-UNSUBSCRIBE)] ' +
                literal(item.ad ? 'List-Unsubscribe: <mailto:stop@example.test>\r\n\r\n' : '\r\n'));
              const section = /BODY\.PEEK\[(TEXT|1)\]/i.exec(input);
              if (section) entries.push('BODY['+section[1]+']<0> '+literal(body));
              socket.write('* '+uid+' FETCH ('+entries.join(' ')+')\r\n');
            }
            break;
          }
          default: ok = false;
        }
        socket.write(tag + (ok ? ' OK ' : ' BAD ') + op + ' completed\r\n');
      }
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port = (server.address() as AddressInfo).port;
  const factory: MailClientFactory = (account,credential) => imapClient(account,credential,{ ca:cert });
  return {
    port,factory,commands,
    add: (...messages: FixtureMail[]) => {
      mails.push(...messages);
      for (const [socket,state] of sessions) if (state.selected && state.idle) socket.write('* '+mails.length+' EXISTS\r\n');
    },
    disconnect() { available = false; for (const socket of sessions.keys()) socket.destroy(); },
    reconnect() { available = true; },
    reset(...messages: FixtureMail[]) { validity++; mails.splice(0,mails.length,...messages); },
    async close() {
      for (const socket of sessions.keys()) socket.destroy();
      await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

import http from 'node:http';
import pino from 'pino';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import makeWASocket, { DisconnectReason, normalizeMessageContent, sendButtons, sendList, getButtonReplyId, getListReplyId } from '@tristancage/baileys';
import { useUpstashAuth } from './store.js';
import { seed, listCommands, answer, saveCommand, removeCommand } from './commands.js';

const OWNER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const PASSWORD = process.env.ADMIN_PASSWORD || '';
const sent = new Set(); // ids of the bot's own replies, to prevent loops
const track = (r) => { const id = r?.key?.id || r?.id; if (id) sent.add(id); if (sent.size > 500) sent.delete(sent.values().next().value); return r; };
let sock, auth, ready = false, online = false;

async function start() {
  auth = await useUpstashAuth();
  sock = makeWASocket({
    auth: auth.state,
    logger: pino({ level: 'error' }),
    shouldIgnoreJid: (jid) => jid === 'status@broadcast',
  });
  sock.ev.on('creds.update', () => auth.saveCreds().catch(console.error));

  sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
    if (qr) ready = true;
    if (connection === 'open') { online = true; console.log('STACY XMD is online'); }
    if (connection === 'close') {
      console.log('Connection closed, code', lastDisconnect?.error?.output?.statusCode);
      online = ready = false;
      if (lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut) {
        await auth.clear().catch(console.error);
      }
      setTimeout(run, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages) {
      const fresh = Date.now() / 1000 - Number(msg.messageTimestamp) < 60;
      if (type !== 'notify' && !(msg.key.fromMe && fresh)) continue;
      if (sent.has(msg.key.id)) continue;
      const content = normalizeMessageContent(msg.message);
      if (!content) continue;
      const tapped = getButtonReplyId(content) || getListReplyId(content);
      const text = (content.conversation || content.extendedTextMessage?.text || '').trim();
      if (!tapped && !text.startsWith('!')) continue;
      const jid = msg.key.remoteJid;
      try {
        const [first = '', ...rest] = (tapped || text.slice(1)).trim().split(/\s+/);
        const name = first.toLowerCase();
        if (!/^[a-z0-9_-]{1,30}$/.test(name)) continue;
        console.log('Command received:', name);
        if (name === 'menu') { await sendMenu(jid); continue; }
        const reply = await answer(name, rest.join(' '))
          ?? (msg.key.fromMe ? `No command !${name}. Send !menu.` : null);
        if (reply) track(await sock.sendMessage(jid, { text: reply }, { quoted: msg }));
      } catch (err) {
        console.error('Command failed:', err);
      }
    }
  });
}
async function sendMenu(jid) {
  const names = (await listCommands()).map((c) => c.name).filter((n) => n !== 'menu');
  const title = await answer('menu');
  // Plain text first: it shows even when WhatsApp hides buttons
  track(await sock.sendMessage(jid, { text: `${title}\n${names.map((n) => `!${n}`).join('\n')}` }));
  try {
    for (let i = 0; i < names.length; i += 10) {
      track(await sendList(sock, jid, {
        text: 'Or tap to choose',
        buttonText: 'Open menu',
        sections: [{ title: 'Commands', rows: names.slice(i, i + 10).map((n) => ({ id: n, title: `!${n}`.slice(0, 24) })) }],
      }));
    }
  } catch (err) {
    console.error('Buttons failed:', err);
  }
}
const run = () => start().catch((e) => { console.error(e); setTimeout(run, 5000); });

const send = (res, code, data) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
};
const allowed = (req) => {
  const given = Buffer.from(String(req.headers['x-password'] || ''));
  const real = Buffer.from(PASSWORD);
  return real.length > 0 && given.length === real.length && timingSafeEqual(given, real);
};
async function body(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10000) throw new Error('Too large');
  }
  return JSON.parse(raw || '{}');
}

const pages = { '/': 'pair.html', '/commands': 'commands.html' };

http.createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && pages[path]) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(await readFile(new URL(`./public/${pages[path]}`, import.meta.url)));
    }
    if (path === '/api/status') return send(res, 200, { online });
    if (path === '/api/pair' && req.method === 'POST') {
      if (auth?.state.creds.registered || online) return send(res, 409, { error: 'Already linked.' });
      if (!OWNER) return send(res, 500, { error: 'Set OWNER_NUMBER on the server.' });
      if (!ready) return send(res, 503, { error: 'Still starting. Try again in a few seconds.' });
      return send(res, 200, { code: await sock.requestPairingCode(OWNER) });
    }
    if (path === '/api/commands') {
      if (!allowed(req)) return send(res, 401, { error: 'Wrong password, or ADMIN_PASSWORD is not set.' });
      if (req.method === 'GET') return send(res, 200, await listCommands());
      const { name = '', reply = '' } = await body(req);
      if (!/^[a-z0-9_-]{1,30}$/.test(name)) {
        return send(res, 400, { error: 'Use letters, numbers, - or _.' });
      }
      if (req.method === 'DELETE') await removeCommand(name);
      else if (req.method === 'POST' && reply.trim()) await saveCommand(name, reply);
      else return send(res, 400, { error: 'Write a reply first.' });
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: 'Something went wrong. Check the server logs.' });
  }
}).listen(process.env.PORT || 3000);

seed().catch(console.error).finally(run);

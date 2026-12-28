import http from 'node:http';
import pino from 'pino';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import makeWASocket, { DisconnectReason, sendButtons, sendList, getButtonReplyId, getListReplyId } from '@tristancage/baileys';
import { redis, useUpstashAuth } from './store.js';

const OWNER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const PASSWORD = process.env.ADMIN_PASSWORD || '';
const CMDS = 'stacy:commands';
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
      if (!msg.message) continue;
      const tapped = getButtonReplyId(msg.message) || getListReplyId(msg.message);
      const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
      if (!tapped && !text.startsWith('!')) continue;
      try {
        const jid = msg.key.remoteJid;
        const name = tapped || text.slice(1).trim().split(/\s+/)[0].toLowerCase();
        if (name === 'menu') { await sendMenu(jid); continue; }
        const reply = await redis('HGET', CMDS, name);
        if (reply) track(await sock.sendMessage(jid, { text: reply }, { quoted: msg }));
      } catch (err) { console.error(err); }
    }
  });
}
async function sendMenu(jid) {
  const names = (await redis('HKEYS', CMDS)).sort();
  if (!names.length) return track(await sock.sendMessage(jid, { text: 'No commands yet.' }));
  try {
    if (names.length <= 3) {
      return track(await sendButtons(sock, jid, {
        text: '*STACY XMD*\nTap a command',
        buttons: names.map((n) => ({ id: n, displayText: `!${n}` })),
      }));
    }
    for (let i = 0; i < names.length; i += 10) {
      track(await sendList(sock, jid, {
        text: '*STACY XMD*\nChoose a command',
        buttonText: 'Open menu',
        sections: [{ title: 'Commands', rows: names.slice(i, i + 10).map((n) => ({ id: n, title: `!${n}`.slice(0, 24) })) }],
      }));
    }
  } catch (err) {
    console.error(err);
    track(await sock.sendMessage(jid, { text: 'Commands:\n' + names.map((n) => `!${n}`).join('\n') }));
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
      if (req.method === 'GET') {
        const flat = await redis('HGETALL', CMDS);
        const list = [];
        for (let i = 0; i < flat.length; i += 2) list.push({ name: flat[i], reply: flat[i + 1] });
        return send(res, 200, list);
      }
      const { name = '', reply = '' } = await body(req);
      if (!/^[a-z0-9_-]{1,30}$/.test(name) || name === 'menu') {
        return send(res, 400, { error: 'Use letters, numbers, - or _ (not "menu").' });
      }
      if (req.method === 'DELETE') await redis('HDEL', CMDS, name);
      else if (req.method === 'POST' && reply.trim()) await redis('HSET', CMDS, name, reply);
      else return send(res, 400, { error: 'Write a reply first.' });
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: 'Something went wrong. Check the server logs.' });
  }
}).listen(process.env.PORT || 3000);

run();

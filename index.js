import http from 'node:http';
import pino from 'pino';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import makeWASocket, { DisconnectReason, normalizeMessageContent, sendButtons, sendList, sendUrlButtons, getButtonReplyId, getListReplyId } from '@tristancage/baileys';
import { useUpstashAuth } from './store.js';
import { seed, listCommands, answer, writeCommand, removeCommand } from './commands.js';
import { shopCommand, handleChat, groupJoin, getShop, saveShop } from './shop.js';
import { ctx, sendLinks, runCommand, getExtras, setExtras } from './extras.js';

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
  ctx.sock = sock;
  ctx.alert = async (text) => OWNER && track(await sock.sendMessage(`${OWNER}@s.whatsapp.net`, { text }));
  ctx.links = async (jid, text, buttons) => track(await sendUrlButtons(sock, jid, { text, buttons }));
  ctx.list = async (jid, rows) => track(await sendList(sock, jid, { text: 'Tap to buy', buttonText: 'Choose item', sections: [{ title: 'Items', rows }] }));
  sock.ev.on('group-participants.update', (u) => groupJoin(u).catch(console.error));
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
      const jid = msg.key.remoteJid;
      const say = async (out) => track(await sock.sendMessage(jid, out, { quoted: msg }));
      if (!tapped && !text.startsWith('!')) {
        await handleChat(msg, text, say).catch(console.error);
        continue;
      }
      try {
        const [first = '', ...rest] = (tapped || text.slice(1)).trim().split(/\s+/);
        const name = first.toLowerCase();
        if (!/^[a-z0-9_-]{1,30}$/.test(name)) continue;
        console.log('Command received:', name);
        if (name === 'menu' && (msg.key.fromMe || !(await getExtras()).ownerOnly)) { await sendMenu(jid); continue; }
        if (!(await shopCommand(msg, name, rest, say))) await runCommand(msg, name, rest, say);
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
    // Menu links go last; with no links saved this sends nothing
    await sendLinks(jid, 'menu', '', async (out) => track(await sock.sendMessage(jid, out)));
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
async function body(req, limit = 10000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw new Error('Too large');
  }
  return JSON.parse(raw || '{}');
}

const pages = { '/': 'pair.html', '/commands': 'commands.html', '/shop': 'shop.html' };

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
    if (path === '/api/shop') {
      if (!allowed(req)) return send(res, 401, { error: 'Wrong password.' });
      if (req.method === 'POST') await saveShop(await body(req, 3000000));
      return send(res, 200, await getShop(online));
    }
    if (path === '/api/extras') {
      if (!allowed(req)) return send(res, 401, { error: 'Wrong password.' });
      if (req.method === 'POST') await setExtras(await body(req));
      return send(res, 200, await getExtras());
    }
    if (path === '/api/commands') {
      if (!allowed(req)) return send(res, 401, { error: 'Wrong password, or ADMIN_PASSWORD is not set.' });
      if (req.method === 'GET') return send(res, 200, await listCommands());
      const data = await body(req, 3000000);
      const { name = '', reply = '', file } = data;
      if (!/^[a-z0-9_-]{1,30}$/.test(name)) return send(res, 400, { error: 'Use letters, numbers, - or _.' });
      if (req.method === 'DELETE') await removeCommand(name);
      else if (['pay', 'payments', 'shop', 'buy', 'agent', 'bot'].includes(name)) return send(res, 400, { error: 'This command cannot be edited.' });
      else if (req.method === 'POST' && (reply.trim() || file || data.hasFile || data.links?.trim())) {
        try { await writeCommand(data); } catch { return send(res, 400, { error: 'Links: up to 3 lines like Title | https://example.com' }); }
      }
      else return send(res, 400, { error: 'Write a reply or attach a file.' });
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: 'Something went wrong. Check the server logs.' });
  }
}).listen(process.env.PORT || 3000);

seed().catch(console.error).finally(run);

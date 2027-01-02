import { logChat, readConsole } from './console.js';
import http from 'node:http';
import pino from 'pino';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import makeWASocket, { DisconnectReason, normalizeMessageContent, sendButtons, sendList, sendUrlButtons, sendInteractive, ctaUrl, ctaCopy, ctaCall, sendPoll, downloadMediaMessage, sendRequestPhoneNumber, getAggregateVotesInPollMessage, StatusHelper, getButtonReplyId, getListReplyId } from '@tristancage/baileys';
import { useUpstashAuth } from './store.js';
import { seed, listCommands, answer, writeCommand, removeCommand, parseCommand } from './commands.js';
import { shopCommand, numberReply, handleChat, groupJoin, getShop, saveShop } from './shop.js';
import { gate, featureCommand, loadStaff, remind, sendLater, warnOwner, getAdmin, saveAdmin, backup } from './features.js';
import { deliveryReply, moreCommand, dailySummary } from './more.js';
import { mediaCommand, onReceipt, trackRead } from './media.js';
import { sendMenu, menuCommand } from './menu.js';
import { makeSessionId, useSessionId, isActive } from './session.js';
import { extraCommand, rememberPoll, pollMessage, pollVotes, EXTRA_NAMES } from './extra.js';
import { dash, staffLogin, customerWords } from './dash.js';
import { ctx, sendLinks, runCommand, isOwner, getExtras, setExtras, resumePayments } from './extras.js';

const OWNER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const PASSWORD = process.env.ADMIN_PASSWORD || '';
const sent = new Set(); // ids of the bot's own replies, to prevent loops
const track = (r) => { const id = r?.key?.id || r?.id; if (id) sent.add(id); if (sent.size > 500) sent.delete(sent.values().next().value); return r; };
let sock, auth, ready = false, online = false;
// The id is recorded before sending, so the bot never reads its own reply as a command
let nextSend = 0;
const send = async (jid, out, options = {}) => {
  // Spaces messages out; bursts are one of the things that get numbers banned
  const wait = Math.max(0, nextSend - Date.now());
  nextSend = Date.now() + wait + 600;
  if (wait) await new Promise((r) => setTimeout(r, wait));
  const messageId = `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
  sent.add(messageId);
  if (!out.react && !out.delete) logChat(jid, true, out.text || out.caption || '[media]');
  return track(await sock.sendMessage(jid, out, { ...options, messageId }));
};

let active = false, timer, firstOpen = true, sentId = false, downSince = 0;

// A linked bot stays silent until its session ID has been entered
async function opened() {
  online = true;
  console.log('WhatsApp paired and connected.');
  active = await isActive(auth.state.creds);
  if (!active) {
    console.log('Linked. Waiting for the session ID.');
    if (!sentId && OWNER) {
      await ctx.alert('🔗 STACY XMD is paired. To activate it, copy the next message and paste it on the pairing page. Never share it with anyone.');
      await ctx.alert(makeSessionId(auth.state.creds));
      console.log('Session ID generated and sent to your WhatsApp.');
      sentId = true;
    }
    return;
  }
  console.log('STACY XMD is online');
  const minutes = downSince ? Math.round((Date.now() - downSince) / 60000) : 0;
  const note = firstOpen ? '🔄 STACY XMD restarted and is online.' : minutes >= 5 ? `📶 STACY XMD is back after ${minutes} minutes offline.` : '';
  firstOpen = false;
  downSince = 0;
  if (note) await ctx.alert(note);
  await resumePayments();
}

async function activate() {
  active = true;
  firstOpen = false;
  console.log('Session ID accepted. Bot activated.');
  await sock.sendPresenceUpdate('available').catch(() => {});
  await ctx.alert('✅ STACY XMD is activated and online.');
  await resumePayments();
}

// Closes the current connection without letting it save or reconnect
function reconnect() {
  clearTimeout(timer);
  for (const event of ['creds.update', 'connection.update', 'messages.upsert']) sock?.ev.removeAllListeners?.(event);
  try { sock?.end?.(); } catch (e) { console.error(e.message); }
  online = ready = false;
  timer = setTimeout(run, 1000);
}

async function start() {
  auth = await useUpstashAuth();
  active = await isActive(auth.state.creds);
  sock = makeWASocket({
    auth: auth.state,
    logger: pino({ level: 'error' }),
    markOnlineOnConnect: active,
    getMessage: async (key) => pollMessage(key),
    shouldIgnoreJid: (jid) => jid === 'status@broadcast',
  });
  ctx.sock = sock;
  ctx.isOnline = () => online && active;
  ctx.reconnect = reconnect;
  ctx.logout = async () => { await sock.logout(); };
  ctx.alert = async (text) => OWNER && send(`${OWNER}@s.whatsapp.net`, { text });
  ctx.send = send;
  ctx.receipt = async (jid, text, url, code) => {
    const sentKey = await sendInteractive(sock, jid, { text, buttons: [ctaUrl('View receipt', url), ctaCopy('Copy code', code)] });
    trackRead(sentKey?.key?.id || sentKey?.id, code);
    return track(sentKey);
  };
  sock.ev.on('message-receipt.update', (u) => onReceipt(u).catch(console.error));
  ctx.callUs = async (jid) => OWNER && track(await sendInteractive(sock, jid, { text: 'Or call us now:', buttons: [ctaCall('Call us', `+${OWNER}`)] }));
  ctx.buttons = async (jid, text, list) => track(await sendButtons(sock, jid, { text, buttons: list.map(([id, displayText]) => ({ id, displayText })) }));
  ctx.poll = async (jid, name, options) => {
    const poll = await sendPoll(sock, jid, { name, options, selectableOptionsCount: 1 });
    rememberPoll(jid, poll);
    return track(poll);
  };
  ctx.askPhone = async (jid) => track(await sendRequestPhoneNumber(sock, jid));
  ctx.tally = (message, pollUpdates) => getAggregateVotesInPollMessage({ message, pollUpdates }, sock.user?.id);
  sock.ev.on('messages.update', pollVotes);
  ctx.status = (content, caption, kind, people) => sock.sendStatus(kind ? StatusHelper[kind](content, caption) : StatusHelper.text(content, '#25D366', 0), people);
  ctx.download = (msg) => downloadMediaMessage(msg, 'buffer', {});
  ctx.links = async (jid, text, buttons) => track(await sendUrlButtons(sock, jid, { text, buttons }));
  ctx.list = async (jid, rows, text = 'Tap to buy', buttonText = 'Choose item') => track(await sendList(sock, jid, { text, buttonText, sections: Array.from({ length: Math.ceil(rows.length / 10) }, (_, i) => ({ title: `Options ${i + 1}`, rows: rows.slice(i * 10, i * 10 + 10) })) }));
  sock.ev.on('group-participants.update', (u) => active && groupJoin(u).catch(console.error));
  sock.ev.on('creds.update', () => auth.saveCreds().catch(console.error));

  sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
    if (qr) ready = true;
    if (connection === 'open') opened().catch(console.error);
    if (connection === 'close') {
      console.log('Connection closed, code', lastDisconnect?.error?.output?.statusCode);
      if (online) downSince = Date.now();
      online = ready = false;
      if (lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut) {
        await auth.clear().catch(console.error);
        sentId = active = false;
      }
      timer = setTimeout(run, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!active) return;
    for (const msg of messages) {
      const fresh = Date.now() / 1000 - Number(msg.messageTimestamp) < 60;
      if (type !== 'notify' && !(msg.key.fromMe && fresh)) continue;
      if (sent.has(msg.key.id)) continue;
      const content = normalizeMessageContent(msg.message);
      if (!content) continue;
      let tapped = getButtonReplyId(content) || getListReplyId(content);
      let text = (content.conversation || content.extendedTextMessage?.text || '').trim();
      // A tap on an AI button counts as the customer typing that option
      if (tapped?.startsWith('ai:')) { text = tapped.slice(3); tapped = null; }
      const jid = msg.key.remoteJid;
      const media = ['image', 'video', 'audio', 'document', 'sticker', 'location'].find((k) => content[`${k}Message`]);
      const shown = text || (tapped && `[tapped ${tapped}]`) || (media && `[${media}] ${content[`${media}Message`].caption || ''}`);
      if (shown) logChat(jid, !!msg.key.fromMe, shown, msg.key.participant);
      const say = async (out) => {
        // Blue ticks and "typing..." are cosmetic, so failures are ignored
        if (!msg.key.fromMe) await (async () => {
          await sock.readMessages([msg.key]);
          await sock.sendPresenceUpdate('composing', jid);
        })().catch(() => {});
        return send(jid, out, { quoted: msg });
      };
      try {
        if (await gate(msg, text)) continue;
        if (await deliveryReply(msg, text, say)) continue;
        if (await customerWords(msg, tapped || text, say)) continue;
        if (await extraCommand(msg, tapped || text.replace(/^!/, ''), say)) continue;
        if (await menuCommand(msg, tapped || text.replace(/^!/, ''), say)) continue;
        if (await mediaCommand(msg, tapped || text.replace(/^!/, ''), say)) continue;
        if (await moreCommand(msg, tapped || text.replace(/^!/, ''), say)) continue;
        if (await featureCommand(msg, tapped || text.replace(/^!/, ''), say)) continue;
        if ((!tapped || ['cancel', 'usemine', 'newnumber', 'prevnumber'].includes(tapped)) && await numberReply(msg, tapped || text, say)) continue;
        const command = tapped ? { name: tapped.toLowerCase(), args: [] } : await parseCommand(text);
        // In owner-only mode, other people's words are treated as normal chat
        const blocked = command && command.name !== 'agent' && !isOwner(msg.key) && (await getExtras()).ownerOnly;
        if (!command || blocked) {
          await handleChat(msg, text, say);
          continue;
        }
        const { name, args: rest } = command;
        console.log('Command received:', name);
        if (name === 'menu') { await sendMenu(msg, say); continue; }
        if (!(await shopCommand(msg, name, rest, say))) await runCommand(msg, name, rest, say);
      } catch (err) {
        console.error('Command failed:', err);
      }
    }
  });
}
const run = () => start().catch((e) => { console.error(e); setTimeout(run, 5000); });

const json = (res, code, data) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
};
const fails = new Map(); // wrong guesses per visitor
const visitor = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
const locked = (req) => {
  const f = fails.get(visitor(req));
  return !!f && f.count >= 10 && Date.now() - f.since < 900000;
};
function countFail(req) {
  let f = fails.get(visitor(req));
  if (!f || Date.now() - f.since > 900000) f = { count: 0, since: Date.now() };
  f.count++;
  fails.set(visitor(req), f);
}
const allowed = (req) => {
  if (locked(req)) return false;
  const given = Buffer.from(String(req.headers['x-password'] || ''));
  const real = Buffer.from(PASSWORD);
  const ok = real.length > 0 && given.length === real.length && timingSafeEqual(given, real);
  if (ok) fails.delete(visitor(req));
  else countFail(req);
  return ok;
};
async function body(req, limit = 10000) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw new Error('Too large');
  }
  return JSON.parse(raw || '{}');
}

const pages = { '/': 'pair.html', '/commands': 'commands.html', '/shop': 'shop.html', '/admin': 'admin.html' };

http.createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && pages[path]) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(await readFile(new URL(`./public/${pages[path]}`, import.meta.url)));
    }
    if (path === '/api/status') return json(res, 200, { online: online && active });
    if (path.startsWith('/api/') && locked(req)) return json(res, 429, { error: 'Too many wrong passwords. Try again in 15 minutes.' });
    if (path === '/api/pair' && req.method === 'POST') {
      if (!allowed(req)) return json(res, 401, { error: 'Wrong password.' });
      if (auth?.state.creds.registered || online) return json(res, 409, { error: 'Already linked.' });
      if (!OWNER) return json(res, 500, { error: 'Set OWNER_NUMBER on the server.' });
      if (!ready) return json(res, 503, { error: 'Still starting. Try again in a few seconds.' });
      return json(res, 200, { code: await sock.requestPairingCode(OWNER) });
    }
    if (path === '/api/session' && req.method === 'POST') {
      if (!allowed(req)) return json(res, 401, { error: 'Wrong password.' });
      const changed = await useSessionId((await body(req, 30000)).sessionId);
      if (changed || !online) { reconnect(); return json(res, 200, { message: 'Session saved. Connecting now.' }); }
      if (!active) await activate();
      return json(res, 200, { message: 'STACY XMD is connected.' });
    }
    if (path === '/api/dash' && req.method === 'POST') {
      const name = String(req.headers['x-user'] || '');
      let role;
      if (name) {
        if (await staffLogin(name, String(req.headers['x-password'] || ''))) role = 'staff';
        else countFail(req);
      } else if (allowed(req)) role = 'owner';
      if (!role) return json(res, 401, { error: 'Wrong name or password.' });
      return json(res, 200, await dash(await body(req), role));
    }
    if (path === '/api/console') {
      if (!allowed(req)) return json(res, 401, { error: 'Wrong password.' });
      return json(res, 200, { ...readConsole(), online: online && active });
    }
    if (path === '/api/admin') {
      if (!allowed(req)) return json(res, 401, { error: 'Wrong password.' });
      if (req.method === 'POST') await saveAdmin(await body(req, 8000000));
      else if (req.url.endsWith('?backup')) return json(res, 200, await backup());
      return json(res, 200, await getAdmin());
    }
    if (path === '/api/shop') {
      if (!allowed(req)) return json(res, 401, { error: 'Wrong password.' });
      if (req.method === 'POST') await saveShop(await body(req, 3000000));
      return json(res, 200, await getShop(online));
    }
    if (path === '/api/extras') {
      if (!allowed(req)) return json(res, 401, { error: 'Wrong password.' });
      if (req.method === 'POST') await setExtras(await body(req));
      return json(res, 200, await getExtras());
    }
    if (path === '/api/commands') {
      if (!allowed(req)) return json(res, 401, { error: 'Wrong password, or ADMIN_PASSWORD is not set.' });
      if (req.method === 'GET') return json(res, 200, await listCommands());
      const data = await body(req, 3000000);
      const { name = '', reply = '', file } = data;
      if (!/^[a-z0-9_-]{1,30}$/.test(name)) return json(res, 400, { error: 'Use letters, numbers, - or _.' });
      if (req.method === 'DELETE') await removeCommand(name);
      else if ([...EXTRA_NAMES, 'pay', 'payments', 'receipt', 'book', 'unbook', 'bookings', 'tagall', 'add', 'promote', 'demote', 'open', 'close', 'grouplink', 'soldout', 'instock', 'mynumber', 'forget', 'again', 'progress', 'setchannel', 'channelpost', 'grid', 'stickers', 'event', 'card', 'setname', 'setdesc', 'newgroup', 'del', 'groupinfo', 'admins', 'theme', 'cleartheme', 'groupstatus', 'address', 'poll', 'poststatus', 'remind', 'panel', 'delivered', 'pausebot', 'resumebot', 'block', 'unblock', 'addstaff', 'delstaff', 'shop', 'buy', 'agent', 'bot'].includes(name)) return json(res, 400, { error: 'This command cannot be edited.' });
      else if (req.method === 'POST' && (reply.trim() || file || data.hasFile || data.links?.trim())) {
        try { await writeCommand(data); } catch { return json(res, 400, { error: 'Links: up to 3 lines like Title | https://example.com' }); }
      }
      else return json(res, 400, { error: 'Write a reply or attach a file.' });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    json(res, err.status || 500, { error: err.status ? err.message : 'Something went wrong. Check the server logs.' });
  }
}).listen(process.env.PORT || 3000);

process.on('unhandledRejection', (e) => warnOwner(e?.message || String(e)));
setInterval(() => online && active && remind().then(sendLater).then(dailySummary).catch((e) => warnOwner(e.message)), 60000);
// SESSION_ID connects a fresh server; it never overwrites a newer saved login
const restore = async () => process.env.SESSION_ID && useSessionId(process.env.SESSION_ID, { replace: false });
seed().then(loadStaff).catch(console.error).then(restore).catch((e) => console.error(e.message)).finally(run);

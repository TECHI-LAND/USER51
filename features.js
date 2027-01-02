import { redis } from './store.js';
import { ctx, hash, isOwner, phoneOf, staff } from './extras.js';

import { setProgress } from './menu.js';

const TZ = process.env.TIME_ZONE || 'Africa/Nairobi';
const get = (f) => redis('HGET', 'stacy:settings', f);
const stamp = (ms = Date.now()) => new Date(ms).toLocaleString('sv-SE', { timeZone: TZ }).slice(0, 16);
const intl = (n = '') => n.replace(/\D/g, '').replace(/^0(?=\d{9}$)/, '254').replace(/^(?=[17]\d{8}$)/, '254');
const recent = new Map();
// True when "key" already happened "max" times within the window
function tooMany(key, max, ms) {
  const times = (recent.get(key) || []).filter((t) => Date.now() - t < ms);
  if (times.length >= max) return true;
  recent.set(key, [...times, Date.now()]);
  return false;
}
export function warnOwner(problem) {
  console.error(problem);
  if (!tooMany('error', 1, 600000)) ctx.alert?.(`⚠️ Bot problem: ${problem}`)?.catch(console.error);
}
export async function loadStaff() {
  for (const n of Object.keys(await hash('stacy:staff'))) staff.add(n);
}
const isAdmin = async (jid, sender) => (await ctx.sock.groupMetadata(jid)).participants
  .some((p) => p.admin && (p.id === sender || p.lid === sender));

// Buttons are an extra: the typed command still works if WhatsApp hides them
export const choose = (jid, text, rows) => ctx.list(jid, rows.slice(0, 10).map(([id, title]) => ({ id, title })), text, 'Choose')
  .catch((e) => console.error('Buttons failed:', e));

// Returns true when the message must be ignored
export async function gate(msg, text) {
  if (isOwner(msg.key)) return false;
  const jid = msg.key.remoteJid, sender = msg.key.participant || jid;
  const phone = phoneOf(msg.key);
  if (phone && await redis('HGET', 'stacy:blocked', phone)) return true;
  if ((await get('botPaused')) === '1') return true;
  if (jid.endsWith('@g.us') && text) {
    const low = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
    const banned = ((await get('banned')) || '').toLowerCase().split(',').map((w) => w.trim()).filter(Boolean);
    const link = (await get('antilink')) === '1' && /(https?:\/\/|www\.|chat\.whatsapp\.com)/i.test(text);
    if ((link || banned.some((w) => low.includes(` ${w} `))) && !(await isAdmin(jid, sender))) {
      await ctx.sock.sendMessage(jid, { delete: msg.key });
      const n = await redis('HINCRBY', 'stacy:warnings', `${jid}|${sender}`, 1);
      await ctx.send(jid, { text: `@${sender.split('@')[0]} warning ${Math.min(n, 3)} of 3.`, mentions: [sender] });
      if (n >= 3) {
        await ctx.sock.groupParticipantsUpdate(jid, [sender], 'remove');
        await redis('HDEL', 'stacy:warnings', `${jid}|${sender}`);
      }
      return true;
    }
  }
  return tooMany(`flood|${sender}`, 30, 60000);
}

export async function featureCommand(msg, text, say) {
  const [first = '', ...args] = text.trim().split(/\s+/);
  const name = first.toLowerCase(), jid = msg.key.remoteJid, owner = isOwner(msg.key);
  if (owner && !args.length && (name === 'pausebot' || name === 'resumebot')) {
    await redis('HSET', 'stacy:settings', 'botPaused', name === 'pausebot' ? '1' : '0');
    await say({ text: name === 'pausebot' ? 'Bot paused for customers.' : 'Bot is on.' });
    return true;
  }
  if (owner && args.length === 1 && /^(block|unblock|addstaff|delstaff)$/.test(name)) {
    const number = intl(args[0]);
    if (number.length < 9) return false;
    const isStaffChange = name.endsWith('staff');
    // Only the main owner manages staff
    if (isStaffChange && !msg.key.fromMe && phoneOf(msg.key) !== intl(process.env.OWNER_NUMBER)) return true;
    const key = isStaffChange ? 'stacy:staff' : 'stacy:blocked';
    const add = name === 'block' || name === 'addstaff';
    await redis(add ? 'HSET' : 'HDEL', key, number, ...(add ? ['1'] : []));
    if (isStaffChange) add ? staff.add(number) : staff.delete(number);
    await say({ text: `${name}: ${number} saved.` });
    return true;
  }
  if (name === 'panel' && !args.length && owner) {
    await say({ text: 'Owner: pausebot, resumebot, bookings, payments. Also: block, unblock, addstaff, delstaff + number.' });
    await choose(jid, 'Owner controls', ['pausebot', 'resumebot', 'bookings', 'payments'].map((c) => [c, c]));
    return true;
  }
  if (name === 'delivered' && args.length === 1 && owner) {
    await saveAdmin({ delivered: args[0] });
    await say({ text: 'Marked as delivered.' });
    return true;
  }
  if (name === 'poll' && owner && text.includes('|')) {
    const [question, ...options] = text.slice(first.length).split('|').map((p) => p.trim()).filter(Boolean);
    if (options.length < 2 || options.length > 12) await say({ text: 'Use: poll Question | Choice 1 | Choice 2' });
    else await ctx.poll(jid, question, options);
    return true;
  }
  if (name === 'poststatus' && owner && args.length) {
    // Only people who have ordered or booked are sent the status
    const rows = [...Object.values(await hash('stacy:orders')), ...Object.values(await hash('stacy:bookings'))];
    const people = [...new Set(rows.map((v) => JSON.parse(v).jid).filter((j) => !j.endsWith('@g.us')))];
    if (people.length) await ctx.status(text.trim().slice(first.length).trim(), '', '', people);
    await say({ text: people.length ? `Status sent to ${people.length} customer(s).` : 'No customers yet to show it to.' });
    return true;
  }
  if (name === 'remind' && owner && args.length > 1 && /^\d{1,5}$/.test(args[0])) {
    const message = text.trim().slice(first.length).trim().slice(args[0].length).trim();
    await redis('HSET', 'stacy:later', msg.key.id, JSON.stringify({ jid, message, at: Date.now() + Number(args[0]) * 60000 }));
    await say({ text: `I will send that here in ${args[0]} minute(s).` });
    return true;
  }
  if (name === 'tagall' && jid.endsWith('@g.us')) {
    if (!owner && !(await isAdmin(jid, msg.key.participant))) return true;
    const people = (await ctx.sock.groupMetadata(jid)).participants.map((p) => p.id);
    await say({ text: `${args.join(' ') || 'Attention'}\n${people.map((p) => '@' + p.split('@')[0]).join(' ')}`, mentions: people });
    return true;
  }
  const booking = name === 'book' && (!args.length || /^\d{4}-/.test(args[0]));
  if (!booking && !(name === 'unbook' && !args.length) && !(name === 'bookings' && !args.length)) return false;
  if (!owner && (await get('ownerOnly')) === '1') return true;
  const all = Object.entries(await hash('stacy:bookings')).map(([when, v]) => ({ when, ...JSON.parse(v) }))
    .filter((b) => b.when > stamp()).sort((a, b) => a.when.localeCompare(b.when));
  const mine = all.filter((b) => b.jid === jid);
  if (name === 'bookings') {
    const list = owner ? all : mine;
    await say({ text: list.map((b) => `${b.when}${owner ? ` - ${b.phone || 'chat'}` : ''}`).join('\n') || 'No bookings.' });
  } else if (name === 'unbook') {
    for (const b of mine) await redis('HDEL', 'stacy:bookings', b.when);
    await say({ text: mine.length ? 'Your bookings are cancelled.' : 'You have no bookings.' });
  } else {
    const [date, time = ''] = args;
    if (!date) { // step 1: pick a day
      await say({ text: 'Pick a day below, or send: book YYYY-MM-DD HH:MM' });
      await choose(jid, 'Choose a day', Array.from({ length: 7 }, (_, i) => stamp(Date.now() + i * 86400000).slice(0, 10)).map((d) => [`book ${d}`, d]));
      return true;
    }
    if (!time) { // step 2: pick a free hour
      const [from, to] = [Number((await get('open')) || 8), Number((await get('close')) || 18)];
      const taken = new Set(all.map((b) => b.when));
      const free = Array.from({ length: 24 }, (_, h) => h)
        .filter((h) => (from <= to ? h >= from && h < to : h >= from || h < to))
        .map((h) => `${date} ${String(h).padStart(2, '0')}:00`)
        .filter((w) => w > stamp() && !taken.has(w));
      if (!free.length) { await say({ text: 'No free times that day. Send book to pick another.' }); return true; }
      for (let i = 0; i < free.length; i += 10) await choose(jid, 'Choose a time', free.slice(i, i + 10).map((w) => [`book ${w}`, w.slice(11)]));
      await say({ text: `Or send: book ${date} HH:MM` });
      return true;
    }
    const when = `${date} ${time}`, check = new Date(`${date}T${time}:00Z`);
    const [open, close, hour] = [await get('open'), await get('close'), Number(time.slice(0, 2))];
    const closed = open && close && (Number(open) <= Number(close) ? hour < open || hour >= close : hour >= close && hour < open);
    let reply;
    if (isNaN(check) || check.toISOString().slice(0, 16) !== `${date}T${time}` || when <= stamp()) reply = 'To book, send: book YYYY-MM-DD HH:MM (a future time), e.g. book 2027-01-05 14:00';
    else if (await redis('HGET', 'stacy:closed', date)) reply = 'We are closed that day. Send book to pick another.';
    else if (closed) reply = `We are open from ${open}:00 to ${close}:00.`;
    else if (mine.length >= 2) reply = 'You already have 2 bookings. Send unbook to cancel them.';
    else if (!(await redis('HSETNX', 'stacy:bookings', when, JSON.stringify({ jid, phone: phoneOf(msg.key) })))) reply = 'That time is taken. Try another.';
    else { reply = `✅ Booked for ${when}.`; await ctx.alert(`📅 New booking ${when}: ${phoneOf(msg.key) || 'see chat'}`); }
    await say({ text: reply });
    if (reply.startsWith('✅')) await choose(jid, 'Manage booking', [['bookings', 'My bookings'], ['unbook', 'Cancel booking']]);
  }
  return true;
}

// Sends a reminder about an hour before each booking
export async function remind() {
  for (const [when, v] of Object.entries(await hash('stacy:bookings'))) {
    const b = JSON.parse(v);
    if (b.reminded || when <= stamp() || when > stamp(Date.now() + 3600000)) continue;
    await ctx.send(b.jid, { text: `⏰ Reminder: your booking is at ${when}.` });
    await redis('HSET', 'stacy:bookings', when, JSON.stringify({ ...b, reminded: true }));
  }
}

// Messages scheduled with "remind"
export async function sendLater() {
  for (const [id, v] of Object.entries(await hash('stacy:later'))) {
    const job = JSON.parse(v);
    if (job.at > Date.now()) continue;
    await ctx.send(job.jid, { text: job.message });
    await redis('HDEL', 'stacy:later', id);
  }
}

async function ask(s, messages) {
  const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.nvidiaKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: s.nvidiaModel || 'nvidia/nemotron-3-super-120b-a12b', messages }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  // Some models include their reasoning, which customers should not see
  const answer = data.choices?.[0]?.message?.content?.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!answer) throw new Error(data.error?.message || data.detail || `NVIDIA replied with status ${res.status}`);
  return answer;
}

const instructions = (s) => `You answer customers of a business on WhatsApp, briefly. Use only these facts:\n${s.aiInfo || '(none)'}\nNever confirm payments, orders or bookings. If the facts do not answer the question, reply with exactly HANDOVER.`;
export async function aiTest(question) {
  const s = await hash('stacy:settings');
  if (!s.nvidiaKey) throw new Error('Save an API key first.');
  return ask(s, [{ role: 'system', content: instructions(s) }, { role: 'user', content: question }]);
}

const history = new Map();
export async function aiReply(msg, text, say, handover) {
  const s = await hash('stacy:settings'), jid = msg.key.remoteJid;
  if (s.aiOn !== '1' || !s.nvidiaKey || tooMany(`ai|${jid}`, 20, 3600000)) return;
  const past = history.get(jid) || [], ask_ = { role: 'user', content: text.slice(0, 1000) };
  try {
    const answer = await ask(s, [
      { role: 'system', content: `You answer customers of a business on WhatsApp, briefly. Use only these facts:\n${s.aiInfo || '(none)'}\nNever confirm payments, orders or bookings. If the facts do not answer the question, reply with exactly HANDOVER. When the customer has to choose, end your reply with one line like: BUTTONS: Shop | Book | Agent (2 to 5 choices, 20 characters each at most). Use the words shop, book, agent or menu for those actions.` },
      ...past, ask_]);
    if (answer.includes('HANDOVER')) return handover();
    history.set(jid, [...past, ask_, { role: 'assistant', content: answer }].slice(-6));
    const line = answer.match(/^BUTTONS:(.*)$/im);
    const choices = [...new Set((line?.[1] || '').split('|').map((c) => c.trim().slice(0, 20)).filter(Boolean))].slice(0, 5);
    const body = answer.replace(/^BUTTONS:.*$/im, '').trim() || 'Choose one:';
    // The options are also written out, in case WhatsApp hides the buttons
    const sent = await say({ text: choices.length ? `${body}\n\nOptions: ${choices.join(', ')}` : body });
    if (choices.length) await ctx.buttons(jid, 'Tap to choose', choices.map((c) => [`ai:${c}`, c]))?.catch((e) => console.error('Buttons failed:', e));
    return sent;
  } catch (err) { warnOwner(`AI: ${err.message}`); }
}

const PUBLIC = ['bizName', 'nvidiaModel', 'aiInfo', 'aiOn', 'banned'];
export async function getAdmin() {
  const s = await hash('stacy:settings');
  const rows = async (key, field) => Object.entries(await hash(key)).map(([k, v]) => ({ [field]: k, ...JSON.parse(v) }));
  return {
    ...Object.fromEntries(PUBLIC.map((f) => [f, s[f] || ''])),
    keyHint: s.nvidiaKey ? `…${s.nvidiaKey.slice(-4)}` : '',
    orders: (await rows('stacy:orders', 'id')).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50),
    bookings: (await rows('stacy:bookings', 'when')).filter((b) => b.when > stamp()),
  };
}
export async function saveAdmin({ settings = {}, nvidiaKey, delivered, restore }) {
  // Puts a downloaded backup back; API keys and the WhatsApp session are never touched
  for (const k of restore ? ['commands', 'files', 'links', 'products', 'auto', 'orders', 'bookings', 'settings'] : []) {
    for (const [field, value] of Object.entries(restore[k] || {})) {
      if (typeof value === 'string' && !/^(apiKey|aiKey|geminiKey|nvidiaKey)$/.test(field)) await redis('HSET', `stacy:${k}`, field, value);
    }
  }
  for (const f of PUBLIC) if (typeof settings[f] === 'string') await redis('HSET', 'stacy:settings', f, settings[f].trim());
  if (nvidiaKey) {
    await redis('HSET', 'stacy:settings', 'nvidiaKey', nvidiaKey.trim());
    // Removes the Gemini and Groq keys saved by earlier versions
    await redis('HDEL', 'stacy:settings', 'aiKey', 'geminiKey', 'aiModel', 'geminiModel');
  }
  if (delivered) await setProgress(delivered, 'delivered');
}
// Everything you typed in, without API keys or the WhatsApp session
export async function backup() {
  const out = {};
  for (const k of ['commands', 'files', 'links', 'products', 'auto', 'orders', 'bookings', 'settings']) out[k] = await hash(`stacy:${k}`);
  delete out.settings.apiKey; delete out.settings.aiKey; delete out.settings.geminiKey; delete out.settings.nvidiaKey;
  return out;
}
export const saveOrder = (id, order) => redis('HSETNX', 'stacy:orders', String(id), JSON.stringify({ ...order, at: stamp() }));

import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { redis } from './store.js';
import { ctx, hash, today } from './extras.js';
import { chatLog } from './console.js';
import { setProgress } from './menu.js';
import { aiTest } from './features.js';
import { pauseChat } from './shop.js';

const get = (f) => redis('HGET', 'stacy:settings', f);
const rows = async (key) => Object.entries(await hash(key)).map(([id, v]) => ({ id, ...JSON.parse(v) }));
const put = (key, id, v) => redis('HSET', key, id, JSON.stringify(v));
const edit = async (key, id, change) => {
  const raw = await redis('HGET', key, id);
  if (!raw) fail('Not found.');
  const next = { ...JSON.parse(raw), ...change };
  await put(key, id, next);
  return next;
};
const fail = (message) => { throw Object.assign(new Error(message), { status: 400 }); };
const day = (ago = 0) => new Date(Date.parse(`${today()}T12:00:00Z`) - ago * 86400000).toISOString().slice(0, 10);
const keepDays = async () => Math.min(30, Number((await get('keepDays')) ?? 7) || 0);

// Saved chats: one list per day, which storage deletes by itself
chatLog.save = async (entry) => {
  const days = await keepDays();
  if (!days) return;
  await redis('RPUSH', `stacy:history:${today()}`, JSON.stringify(entry));
  await redis('EXPIRE', `stacy:history:${today()}`, days * 86400);
};

export const savePayment = async (id, change) => put('stacy:payments', String(id),
  { ...JSON.parse((await redis('HGET', 'stacy:payments', String(id))) || '{}'), at: new Date().toISOString(), ...change });

// Runs once for each successful payment: counts down stock and discount code uses
export async function afterSale(id, job) {
  if (!(await redis('HSETNX', 'stacy:sold', String(id), '1'))) return;
  if (job.code) {
    const raw = await redis('HGET', 'stacy:codes', job.code);
    if (raw) { const c = JSON.parse(raw); await put('stacy:codes', job.code, { ...c, uses: Math.max(0, c.uses - 1) }); }
    await redis('HDEL', 'stacy:applied', job.jid);
  }
  const raw = job.product && await redis('HGET', 'stacy:products', job.product);
  if (!raw) return;
  const p = JSON.parse(raw);
  if (!Number.isInteger(p.stock)) return;
  const stock = Math.max(0, p.stock - job.qty);
  await put('stacy:products', job.product, { ...p, stock, soldOut: stock === 0 });
  if (stock <= 3) await ctx.alert(`📦 Low stock: ${p.name}, ${stock} left.`);
}

export async function discountFor(jid) {
  const code = await redis('HGET', 'stacy:applied', jid);
  const raw = code && await redis('HGET', 'stacy:codes', code);
  const c = raw && JSON.parse(raw);
  return c && c.uses > 0 && c.expires >= today() ? { code, percent: c.percent } : null;
}

// Customer words: "stop", "start" and "code NAME"
export async function customerWords(msg, text, say) {
  const jid = msg.key.remoteJid;
  if (msg.key.fromMe || jid.endsWith('@g.us')) return false;
  const word = text.toLowerCase();
  if (word === 'stop' || word === 'start') {
    await redis(word === 'stop' ? 'HSET' : 'HDEL', 'stacy:optout', jid, ...(word === 'stop' ? ['1'] : []));
    await say({ text: word === 'stop' ? 'You will not get our offers. Send start to get them again.' : 'You will get our offers again.' });
    return true;
  }
  const code = word.match(/^code ([a-z0-9]{3,20})$/)?.[1]?.toUpperCase();
  if (!code || !(await redis('HGET', 'stacy:codes', code))) return false;
  await redis('HSET', 'stacy:applied', jid, code);
  const d = await discountFor(jid);
  await say({ text: d ? `🎉 ${d.percent}% off your next shop item.` : 'That code has expired or is used up.' });
  return true;
}

const hashPassword = (password, salt) => scryptSync(password, salt, 32).toString('hex');
export async function staffLogin(name, password) {
  const saved = name && await redis('HGET', 'stacy:logins', name);
  if (!saved) return false;
  const [salt, digest] = saved.split(':');
  return timingSafeEqual(Buffer.from(digest), Buffer.from(hashPassword(password, salt)));
}

async function audience() {
  const out = await hash('stacy:optout');
  const all = [...await rows('stacy:orders'), ...await rows('stacy:bookings')].map((r) => r.jid);
  return [...new Set(all)].filter((j) => j && !j.endsWith('@g.us') && !out[j]);
}

const STAFF = ['chats', 'reply', 'orders', 'progress', 'bookings', 'booking', 'quick'];

export async function dash({ action, ...d }, role) {
  if (role !== 'owner' && !STAFF.includes(action)) fail('Your login cannot do that.');
  const done = { ok: true };
  if (action === 'home') {
    const orders = await rows('stacy:orders');
    const total = (from) => {
      const list = orders.filter((o) => o.at.slice(0, 10) >= from);
      return `${list.length} sale(s), KES ${list.reduce((n, o) => n + Number(o.amount), 0)}`;
    };
    const sold = {};
    for (const o of orders) if (o.item && o.item !== 'Payment') sold[o.item.replace(/^\d+ x /, '')] = (sold[o.item.replace(/^\d+ x /, '')] || 0) + Number(o.item.match(/^(\d+) x /)?.[1] || 1);
    let storage = 'working';
    try { await redis('GET', 'stacy:active'); } catch { storage = 'NOT working'; }
    return {
      sales: { Today: total(day()), 'Last 7 days': total(day(6)), 'This month': total(`${today().slice(0, 7)}-01`) },
      best: Object.entries(sold).sort((a, b) => b[1] - a[1]).slice(0, 5),
      health: { WhatsApp: ctx.isOnline() ? 'online' : 'NOT online', Storage: storage,
        'Payments key': (await get('apiKey')) ? 'saved' : 'missing', 'AI key': (await get('nvidiaKey')) ? 'saved (use the AI test)' : 'missing',
        Bot: (await get('botPaused')) === '1' ? 'paused' : 'running' },
    };
  }
  if (action === 'control') {
    if (d.do === 'pause' || d.do === 'resume') await redis('HSET', 'stacy:settings', 'botPaused', d.do === 'pause' ? '1' : '0');
    else if (d.do === 'restart') ctx.reconnect();
    else if (d.do === 'disconnect') await ctx.logout();
    return done;
  }
  if (action === 'chats') {
    const days = await keepDays(), list = [];
    for (let i = Math.min(days, 7) - 1; i >= 0; i--) list.push(...(await redis('LRANGE', `stacy:history:${day(i)}`, -150, -1)) || []);
    return { chats: days ? list.slice(-200).map((v) => JSON.parse(v)) : chatLog.memory };
  }
  if (action === 'reply') {
    if (!/@(s\.whatsapp\.net|lid|g\.us)$/.test(d.jid) || !d.text?.trim()) fail('Choose a chat and type a message.');
    if (!ctx.isOnline()) fail('The bot is not online.');
    await ctx.send(d.jid, { text: d.text.trim().slice(0, 2000) });
    pauseChat(d.jid);
    return done;
  }
  if (action === 'orders') return { orders: (await rows('stacy:orders')).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100) };
  if (action === 'progress') { if (!(await setProgress(d.id, d.stage))) fail('Order not found.'); return done; }
  if (action === 'payments') return { payments: (await rows('stacy:payments')).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 500) };
  if (action === 'bookings') return { bookings: (await rows('stacy:bookings')).sort((a, b) => a.id.localeCompare(b.id)), closed: Object.keys(await hash('stacy:closed')) };
  if (action === 'booking') {
    const raw = await redis('HGET', 'stacy:bookings', d.id);
    if (!raw) fail('Booking not found.');
    const b = JSON.parse(raw);
    let message = `✅ Your booking on ${d.id} is confirmed.`;
    if (d.do === 'confirm') await put('stacy:bookings', d.id, { ...b, confirmed: true });
    else if (d.do === 'cancel') { await redis('HDEL', 'stacy:bookings', d.id); message = `Your booking on ${d.id} was cancelled. Send book to choose another time.`; }
    else {
      if (!/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(d.to)) fail('Use YYYY-MM-DD HH:MM');
      if (!(await redis('HSETNX', 'stacy:bookings', d.to, JSON.stringify({ ...b, reminded: false })))) fail('That time is taken.');
      await redis('HDEL', 'stacy:bookings', d.id);
      message = `Your booking moved from ${d.id} to ${d.to}.`;
    }
    await ctx.send(b.jid, { text: message });
    return done;
  }
  if (action === 'closed') {
    if (!/^\d{4}-\d\d-\d\d$/.test(d.date)) fail('Use YYYY-MM-DD');
    await redis(d.open ? 'HDEL' : 'HSET', 'stacy:closed', d.date, ...(d.open ? [] : ['1']));
    return done;
  }
  if (action === 'customers') {
    const people = {};
    const person = (r) => (people[r.jid] ??= { jid: r.jid, phone: r.phone || '', orders: 0, spent: 0, bookings: 0 });
    for (const o of await rows('stacy:orders')) { const p = person(o); p.orders++; p.spent += Number(o.amount); p.phone ||= o.phone; }
    for (const b of await rows('stacy:bookings')) person(b).bookings++;
    return { customers: Object.values(people).sort((a, b) => b.spent - a.spent) };
  }
  if (action === 'block') {
    const phone = String(d.phone).replace(/\D/g, '').replace(/^0/, '254');
    if (phone.length < 9) fail('No phone number for this customer.');
    await redis('HSET', 'stacy:blocked', phone, '1');
    return done;
  }
  if (action === 'stock') {
    const stock = Number(d.stock);
    if (!Number.isInteger(stock) || stock < 0) fail('Enter a whole number.');
    await edit('stacy:products', d.id, { stock, soldOut: stock === 0 });
    return done;
  }
  if (action === 'products') return { products: (await rows('stacy:products')).map(({ photo, ...p }) => p), codes: await rows('stacy:codes') };
  if (action === 'code') {
    const code = String(d.code).toUpperCase(), percent = Number(d.percent), uses = Number(d.uses);
    if (!/^[A-Z0-9]{3,20}$/.test(code) || !(percent >= 1 && percent <= 90) || !(uses >= 0) || !/^\d{4}-\d\d-\d\d$/.test(d.expires)) fail('Code: 3-20 letters or numbers. Percent: 1-90. Date: YYYY-MM-DD.');
    await put('stacy:codes', code, { percent, uses, expires: d.expires });
    return done;
  }
  if (action === 'quick') {
    if (d.name) await redis(d.text ? 'HSET' : 'HDEL', 'stacy:quick', d.name.slice(0, 30), ...(d.text ? [d.text.slice(0, 1000)] : []));
    return { quick: await hash('stacy:quick') };
  }
  if (action === 'broadcast') {
    const text = d.text?.trim(), people = (await audience()).slice(0, 50);
    if (!text) return { count: people.length };
    if (!ctx.isOnline() || !people.length) fail('The bot must be online and have customers.');
    if (!(await redis('HSETNX', 'stacy:broadcasts', today(), '1'))) fail('One broadcast a day, to protect your number.');
    (async () => {
      for (const jid of people) {
        await ctx.send(jid, { text: `${text.slice(0, 1000)}\n\nSend stop to opt out.` }).catch(console.error);
        await new Promise((r) => setTimeout(r, 5000));
      }
      console.log(`Broadcast finished: ${people.length} customer(s).`);
    })();
    return { message: `Sending to ${people.length} customer(s), slowly.` };
  }
  if (action === 'staff') {
    if (d.name) {
      if (!/^[a-z0-9]{3,20}$/.test(d.name)) fail('Name: 3-20 small letters or numbers.');
      if (!d.password) await redis('HDEL', 'stacy:logins', d.name);
      else {
        if (d.password.length < 8) fail('Password: at least 8 characters.');
        const salt = randomBytes(16).toString('hex');
        await redis('HSET', 'stacy:logins', d.name, `${salt}:${hashPassword(d.password, salt)}`);
      }
    }
    return { staff: Object.keys(await hash('stacy:logins')) };
  }
  if (action === 'keep') { await redis('HSET', 'stacy:settings', 'keepDays', String(Math.max(0, Math.min(30, Number(d.days) || 0)))); return done; }
  if (action === 'aitest') return { message: await aiTest(String(d.question || '').slice(0, 1000)).catch((e) => fail(e.message)) };
  fail('Unknown action.');
}

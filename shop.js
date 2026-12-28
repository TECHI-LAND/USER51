import { redis } from './store.js';
import { ctx, pay, autoReply, isOwner, hash, today } from './extras.js';
import { aiReply, choose } from './features.js';

const TZ = process.env.TIME_ZONE || 'Africa/Nairobi';
const paused = new Map(), awaySent = new Map();
const settings = () => hash('stacy:settings');

const waiting = new Map(); // buyers who still have to send their M-Pesa number
const prompts = new Map(); // recent prompt times, to stop someone spamming other numbers
const buyer = (key) => `${key.remoteJid}|${key.participant || ''}|${key.fromMe ? 'me' : ''}`;

// Returns true when the message was an answer to "send your number"
export async function numberReply(msg, text, say) {
  const who = buyer(msg.key), order = waiting.get(who);
  if (!order) return false;
  if (Date.now() > order.until) { waiting.delete(who); return false; }
  if (text.toLowerCase() === 'cancel') {
    waiting.delete(who);
    await say({ text: 'Order cancelled.' });
    return true;
  }
  const phone = text.replace(/[\s-]/g, '');
  if (!/^\+?\d{6,15}$/.test(phone)) return false; // normal chat or another command
  if (!/^(\+?254|0)?[17]\d{8}$/.test(phone)) {
    await say({ text: 'That number is not valid. Send it like 0712345678, or send cancel.' });
    return true;
  }
  waiting.delete(who);
  const recent = (prompts.get(who) || []).filter((t) => Date.now() - t < 600000);
  if (!isOwner(msg.key) && recent.length >= 3) {
    await say({ text: 'Too many payment requests. Try again in 10 minutes.' });
    return true;
  }
  prompts.set(who, [...recent, Date.now()]);
  await pay(msg, [String(order.price)], say, phone, order.item);
  return true;
}

// Returns true when the shop handled the command
export async function shopCommand(msg, name, args, say) {
  const jid = msg.key.remoteJid;
  await redis('HINCRBY', 'stacy:stats', name.startsWith('buy_') ? 'buy' : name, 1);
  if (name === 'agent') {
    paused.set(jid, Date.now() + 3600000);
    await say({ text: 'A person will reply to you soon.' });
    await ctx.alert(`🙋 Someone asked for you: ${jid.split('@')[0]}`);
    return true;
  }
  if (name === 'bot') {
    if (isOwner(msg.key)) { paused.delete(jid); await say({ text: 'Auto replies are on again.' }); }
    return true;
  }
  const buying = name === 'buy' || name.startsWith('buy_');
  if (name !== 'shop' && !buying) return false;
  if ((await settings()).ownerOnly === '1' && !isOwner(msg.key)) return true;
  const products = await hash('stacy:products');
  if (buying) {
    const id = name === 'buy' ? String(args[0]).toLowerCase() : name.slice(4);
    if (!products[id]) await say({ text: 'Item not found. Send shop.' });
    else {
      const { name: item, price } = JSON.parse(products[id]);
      waiting.set(buyer(msg.key), { item, price, until: Date.now() + 600000 });
      await say({ text: `You chose *${item}*, KES ${price}.\nSend the M-Pesa number to pay with, e.g. 0712345678. Send cancel to stop.` });
      await choose(jid, 'Changed your mind?', [['cancel', 'Cancel order']]);
    }
    return true;
  }
  const items = Object.entries(products).map(([id, v]) => ({ id, ...JSON.parse(v) }));
  if (!items.length) { await say({ text: 'The shop is empty for now.' }); return true; }
  for (const p of items.slice(0, 10)) {
    const caption = `*${p.name}*\nKES ${p.price}\nTo buy: buy ${p.id}`;
    await say(p.photo ? { image: Buffer.from(p.photo, 'base64'), caption } : { text: caption });
  }
  await ctx.list(jid, items.slice(0, 10).map((p) => ({ id: `buy_${p.id}`, title: `${p.name} - ${p.price}`.slice(0, 24) })))
    .catch(console.error);
  return true;
}

// Everything that is not a command
export async function handleChat(msg, text, say) {
  const jid = msg.key.remoteJid;
  const s = await settings();
  if (msg.key.fromMe) {
    // You are chatting yourself, so keep the AI quiet here for an hour
    if (text && s.aiOn === '1') paused.set(jid, Date.now() + 3600000);
    return;
  }
  if (jid.endsWith('@g.us')) return;
  if ((paused.get(jid) || 0) > Date.now() || !text) return;
  if (s.welcome && (await redis('SADD', 'stacy:seen', jid))) return say({ text: s.welcome });
  const hour = Number(new Date().toLocaleString('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }));
  const open = Number(s.open), close = Number(s.close);
  // close < open means the business stays open past midnight
  const outside = open <= close ? (open !== close && (hour < open || hour >= close)) : (hour >= close && hour < open);
  const closed = s.away && s.open && s.close && outside;
  if (closed && Date.now() - (awaySent.get(jid) || 0) > 21600000) {
    awaySent.set(jid, Date.now());
    return say({ text: s.away });
  }
  if (await autoReply(msg, text, say)) return;
  return aiReply(msg, text, say, async () => {
    paused.set(jid, Date.now() + 3600000);
    await say({ text: 'A person will reply to you soon.' });
    await ctx.alert(`🙋 AI needs help with: ${jid.split('@')[0]}`);
  });
}

export async function groupJoin({ id, participants, action }) {
  const { groupwelcome } = await settings();
  if (action !== 'add' || !groupwelcome) return;
  const people = participants.map((p) => p.id || p);
  await ctx.sock.sendMessage(id, { text: `${people.map((p) => '@' + p.split('@')[0]).join(' ')} ${groupwelcome}`, mentions: people });
}

const FIELDS = ['welcome', 'away', 'open', 'close', 'groupwelcome', 'antilink'];

export async function getShop(online) {
  const s = await settings();
  return {
    online,
    uptime: Math.floor(process.uptime() / 60),
    today: await hash(`stacy:day:${today()}`),
    top: Object.entries(await hash('stacy:stats')).sort((a, b) => b[1] - a[1]).slice(0, 5),
    settings: Object.fromEntries(FIELDS.map((f) => [f, s[f] || ''])),
    products: Object.entries(await hash('stacy:products')).map(([id, v]) => {
      const { name, price } = JSON.parse(v);
      return { id, name, price };
    }),
  };
}

export async function saveShop({ settings: s, product, remove }) {
  if (s) for (const f of FIELDS) if (typeof s[f] === 'string') await redis('HSET', 'stacy:settings', f, s[f].trim());
  if (remove) await redis('HDEL', 'stacy:products', remove);
  if (!product) return;
  const { id, name, photo } = product, price = Number(product.price);
  if (!/^[a-z0-9-]{1,20}$/.test(id) || !name || !Number.isInteger(price) || price < 1 || price > 250000) {
    const message = 'Check the item: code uses a-z, 0-9 or -, a name is needed, and price is a whole number from 1 to 250000.';
    throw Object.assign(new Error(message), { status: 400 });
  }
  const old = JSON.parse((await redis('HGET', 'stacy:products', id)) || '{}');
  await redis('HSET', 'stacy:products', id, JSON.stringify({ name, price, photo: photo || old.photo }));
}

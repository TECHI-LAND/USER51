import { redis } from './store.js';
import { ctx, pay, autoReply, isOwner, hash, today } from './extras.js';

const TZ = process.env.TIME_ZONE || 'Africa/Nairobi';
const paused = new Map(), awaySent = new Map();
const settings = () => hash('stacy:settings');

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
    if (!products[id]) await say({ text: 'Item not found. Send !shop.' });
    else await pay(msg, [String(JSON.parse(products[id]).price)], say);
    return true;
  }
  const items = Object.entries(products).map(([id, v]) => ({ id, ...JSON.parse(v) }));
  if (!items.length) { await say({ text: 'The shop is empty for now.' }); return true; }
  for (const p of items.slice(0, 10)) {
    const caption = `*${p.name}*\nKES ${p.price}\nTo buy: !buy ${p.id}`;
    await say(p.photo ? { image: Buffer.from(p.photo, 'base64'), caption } : { text: caption });
  }
  await ctx.list(jid, items.slice(0, 10).map((p) => ({ id: `buy_${p.id}`, title: `${p.name} - ${p.price}`.slice(0, 24) })))
    .catch(console.error);
  return true;
}

// Everything that is not a command
export async function handleChat(msg, text, say) {
  const jid = msg.key.remoteJid;
  if (msg.key.fromMe) return;
  const s = await settings();
  if (jid.endsWith('@g.us')) {
    if (s.antilink !== '1' || !/(https?:\/\/|www\.|chat\.whatsapp\.com)/i.test(text)) return;
    const { participants } = await ctx.sock.groupMetadata(jid);
    const sender = msg.key.participant;
    if (participants.some((p) => p.admin && (p.id === sender || p.lid === sender))) return;
    return ctx.sock.sendMessage(jid, { delete: msg.key });
  }
  if ((paused.get(jid) || 0) > Date.now() || !text) return;
  if (s.welcome && (await redis('SADD', 'stacy:seen', jid))) return say({ text: s.welcome });
  const hour = Number(new Date().toLocaleString('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }));
  const closed = s.away && s.open && s.close && (hour < Number(s.open) || hour >= Number(s.close));
  if (closed && Date.now() - (awaySent.get(jid) || 0) > 21600000) {
    awaySent.set(jid, Date.now());
    return say({ text: s.away });
  }
  return autoReply(msg, text, say);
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
    throw new Error('Check the item code, name and price.');
  }
  const old = JSON.parse((await redis('HGET', 'stacy:products', id)) || '{}');
  await redis('HSET', 'stacy:products', id, JSON.stringify({ name, price, photo: photo || old.photo }));
}

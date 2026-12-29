import { redis } from './store.js';
import { ctx, hash, isOwner } from './extras.js';

const owner = () => (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const receipts = new Map(); // receipt message id -> M-Pesa code

export const trackRead = (id, code) => id && receipts.set(id, code);
export async function onReceipt(updates) {
  for (const { key, receipt } of updates) {
    if (!receipt.readTimestamp || !receipts.has(key.id)) continue;
    const code = receipts.get(key.id);
    receipts.delete(key.id);
    await ctx.alert(`👁️ Receipt ${code} was read.`);
  }
}

async function customers() {
  const rows = [...Object.values(await hash('stacy:orders')), ...Object.values(await hash('stacy:bookings'))];
  return [...new Set(rows.map((v) => JSON.parse(v).jid).filter((j) => !j.endsWith('@g.us')))];
}

// Owner commands that send pictures, channel posts and events
export async function mediaCommand(msg, text, say) {
  if (!isOwner(msg.key)) return false;
  const image = msg.message?.imageMessage, video = msg.message?.videoMessage;
  const full = (image?.caption || video?.caption || text).trim();
  const [first = '', ...args] = full.split(/\s+/);
  const name = first.toLowerCase(), rest = full.slice(first.length).trim();
  const jid = msg.key.remoteJid;
  try {
    if (name === 'poststatus' && (image || video)) {
      const people = await customers();
      if (people.length) {
        const file = await ctx.download(msg);
        await ctx.status(file, rest, image ? 'image' : 'video', people);
      }
      await say({ text: people.length ? `Status sent to ${people.length} customer(s).` : 'No customers yet to show it to.' });
    } else if (name === 'setchannel' && args.length === 1) {
      const code = args[0].match(/whatsapp\.com\/channel\/([\w-]+)/)?.[1];
      if (!code) return false;
      const { id } = await ctx.sock.newsletterMetadata('invite', code);
      await redis('HSET', 'stacy:settings', 'channel', id);
      await say({ text: 'Channel saved. Post with: channelpost Your offer' });
    } else if (name === 'channelpost' && (rest || image)) {
      const channel = await redis('HGET', 'stacy:settings', 'channel');
      if (!channel) await say({ text: 'First send: setchannel followed by your channel link.' });
      else {
        await ctx.send(channel, image ? { image: await ctx.download(msg), caption: rest } : { text: rest });
        await say({ text: 'Posted to your channel.' });
      }
    } else if (name === 'grid' && args.length > 1 && args.every((a) => a.startsWith('https://'))) {
      await ctx.sock.sendGridImage(jid, args.slice(0, 10));
    } else if (name === 'stickers' && !args.length) {
      const stickers = Object.values(await hash('stacy:products')).map((v) => JSON.parse(v)).filter((p) => p.photo)
        .slice(0, 30).map((p) => ({ data: Buffer.from(p.photo, 'base64'), emojis: ['🛍️'] }));
      if (!stickers.length) await say({ text: 'Add product photos first.' });
      else await ctx.sock.sendStickerPack(jid, { name: 'Our shop', publisher: 'STACY XMD', stickers });
    } else if (name === 'event' && /^\d{4}-\d\d-\d\d$/.test(args[0]) && /^\d\d:\d\d$/.test(args[1]) && args[2]) {
      // Times are read as East Africa Time
      const startDate = new Date(`${args[0]}T${args[1]}:00+03:00`);
      if (isNaN(startDate) || startDate < Date.now()) await say({ text: 'Give a real date and time in the future.' });
      else await ctx.send(jid, { event: { name: args.slice(2).join(' ').slice(0, 100), startDate } });
    } else return false;
  } catch (err) {
    console.error(`${name} failed:`, err);
    await say({ text: `${name} did not work on this account.` });
  }
  return true;
}

// A photo sent after paying (for example a screenshot) is passed on to you
export async function forwardPhoto(msg, item) {
  if (!owner()) return;
  await ctx.send(`${owner()}@s.whatsapp.net`, { image: await ctx.download(msg), caption: `📎 Photo from the buyer of ${item}` });
}

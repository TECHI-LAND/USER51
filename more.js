import { redis } from './store.js';
import { ctx, hash, isOwner, today } from './extras.js';

const TZ = process.env.TIME_ZONE || 'Africa/Nairobi';
const delivery = new Map(); // chats that have just paid for an item

export const react = (key, text) => key && ctx.send(key.remoteJid, { react: { text, key } })?.catch(() => {});
export const pin = (jid, on) => ctx.sock?.chatModify?.({ pin: on }, jid)?.catch((e) => console.error('Pin failed:', e.message));

export async function askDelivery(jid, orderId) {
  delivery.set(jid, { orderId, until: Date.now() + 1800000 });
  await ctx.send(jid, { text: '📍 For delivery, share your location (📎 then Location), or send: address Your street and house' });
}

export async function deliveryReply(msg, text, say) {
  const jid = msg.key.remoteJid, wait = delivery.get(jid), pinned = msg.message?.locationMessage;
  if (!wait || msg.key.fromMe || Date.now() > wait.until) return false;
  const address = pinned ? `https://maps.google.com/?q=${pinned.degreesLatitude},${pinned.degreesLongitude}`
    : /^address\s+\S/i.test(text) ? text.replace(/^address\s+/i, '').slice(0, 300) : '';
  if (!address) return false;
  const order = await redis('HGET', 'stacy:orders', wait.orderId);
  if (order) await redis('HSET', 'stacy:orders', wait.orderId, JSON.stringify({ ...JSON.parse(order), address }));
  delivery.delete(jid);
  await ctx.alert(`📍 Delivery for ${order ? JSON.parse(order).item : 'order'}: ${address}`);
  await say({ text: 'Thank you, we have your delivery details.' });
  return true;
}

// Group admin commands, and stock control for the owner
export async function moreCommand(msg, text, say) {
  const [first = '', ...args] = text.trim().split(/\s+/);
  const name = first.toLowerCase(), jid = msg.key.remoteJid;

  if ((name === 'soldout' || name === 'instock') && args.length === 1 && isOwner(msg.key)) {
    const id = args[0].toLowerCase(), product = await redis('HGET', 'stacy:products', id);
    if (product) await redis('HSET', 'stacy:products', id, JSON.stringify({ ...JSON.parse(product), soldOut: name === 'soldout' }));
    await say({ text: product ? `${id}: ${name}` : 'Item not found.' });
    return true;
  }

  if ((name === 'mynumber' || name === 'forget') && !args.length) {
    const key = `${jid}|${msg.key.participant || ''}`;
    const saved = await redis('HGET', 'stacy:numbers', key);
    if (name === 'forget') await redis('HDEL', 'stacy:numbers', key);
    await say({ text: !saved ? 'I have no number saved for you.' : name === 'forget' ? 'Your saved number is deleted.' : `Saved number: ${saved.slice(0, 4)}***${saved.slice(-3)}. Send forget to delete it.` });
    return true;
  }
  const owner = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
  if (name === 'card' && !args.length && owner) {
    const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:Our business\nTEL;type=CELL;waid=${owner}:+${owner}\nEND:VCARD`;
    await say({ contacts: { displayName: 'Our business', contacts: [{ vcard }] } });
    return true;
  }

  if (!jid.endsWith('@g.us')) return false;
  const rest = text.trim().slice(first.length).trim();
  if (['setname', 'setdesc', 'groupstatus'].includes(name) && rest) {
    const by = msg.key.participant;
    if (!isOwner(msg.key) && !(await ctx.sock.groupMetadata(jid)).participants.some((p) => p.admin && (p.id === by || p.lid === by))) return false;
    try {
      if (name === 'setname') await ctx.sock.groupUpdateSubject(jid, rest.slice(0, 100));
      else if (name === 'setdesc') await ctx.sock.groupUpdateDescription(jid, rest.slice(0, 2000));
      else await ctx.sock.sendGroupStatus(jid, { text: rest });
      await react(msg.key, '✅');
    } catch {
      await say({ text: 'That did not work. Check that the bot is a group admin.' });
    }
    return true;
  }
  const single = ['open', 'close', 'grouplink'].includes(name) && !args.length;
  const info = msg.message?.extendedTextMessage?.contextInfo || {};
  const number = args.length === 1 && /^\+?\d{9,15}$/.test(args[0]) ? args[0].replace(/\D/g, '').replace(/^0/, '254') : '';
  const targets = number ? [`${number}@s.whatsapp.net`]
    : info.mentionedJid?.length ? info.mentionedJid
    : !args.length && info.participant ? [info.participant] : [];
  if (!single && !(['add', 'promote', 'demote'].includes(name) && targets.length)) return false;

  const sender = msg.key.participant;
  const allowed = isOwner(msg.key) || (await ctx.sock.groupMetadata(jid)).participants
    .some((p) => p.admin && (p.id === sender || p.lid === sender));
  if (!allowed) return false;
  try {
    if (name === 'grouplink') await say({ text: `https://chat.whatsapp.com/${await ctx.sock.groupInviteCode(jid)}` });
    else {
      if (single) await ctx.sock.groupSettingUpdate(jid, name === 'close' ? 'announcement' : 'not_announcement');
      else await ctx.sock.groupParticipantsUpdate(jid, targets, name);
      await react(msg.key, '✅');
    }
  } catch {
    await say({ text: 'That did not work. Check that the bot is a group admin.' });
  }
  return true;
}

// One sales message to you each evening
export async function dailySummary() {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: TZ }).format(new Date()));
  if (hour < 20 || !(await redis('HSETNX', 'stacy:summaries', today(), '1'))) return;
  const day = await hash(`stacy:day:${today()}`);
  await ctx.alert(`📊 Today: ${day.count || 0} payment(s), KES ${day.total || 0}.`);
}

import { redis } from './store.js';
import { ctx, hash, isOwner, today } from './extras.js';
import { forwardPhoto } from './media.js';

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
  if (msg.message?.imageMessage) {
    const raw = await redis('HGET', 'stacy:orders', wait.orderId);
    await forwardPhoto(msg, raw ? JSON.parse(raw).item : 'an order');
    await say({ text: 'Photo received, thank you.' });
    return true;
  }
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

  if (name === 'newgroup' && args.length && isOwner(msg.key)) {
    // Starts with just you in it; share the link to invite others
    try {
      const group = await ctx.sock.groupCreate(args.join(' ').slice(0, 100), owner ? [`${owner}@s.whatsapp.net`] : []);
      await say({ text: `Group created: https://chat.whatsapp.com/${await ctx.sock.groupInviteCode(group.id)}` });
    } catch { await say({ text: 'I could not create the group.' }); }
    return true;
  }

  if (!jid.endsWith('@g.us')) return false;
  // "del" as a reply removes that message
  const quoted = msg.message?.extendedTextMessage?.contextInfo;
  const tool = (!args.length && (['groupinfo', 'admins', 'cleartheme'].includes(name) || (name === 'del' && quoted?.stanzaId)))
    || (name === 'theme' && args.length === 1 && /^[a-z]+-[a-z-]+$/.test(args[0]));
  if (tool) {
    const group = await ctx.sock.groupMetadata(jid), by = msg.key.participant;
    const admins = group.participants.filter((p) => p.admin);
    if (name === 'admins') {
      await say({ text: admins.map((p) => `@${p.id.split('@')[0]}`).join(' '), mentions: admins.map((p) => p.id) });
      return true;
    }
    if (!isOwner(msg.key) && !admins.some((p) => p.id === by || p.lid === by)) return false;
    try {
      if (name === 'groupinfo') await say({ text: `${group.subject}\nMembers: ${group.participants.length}\nAdmins: ${admins.length}` });
      else if (name === 'del') {
        const bare = (id) => String(id || '').split(/[:@]/)[0];
        const fromMe = [ctx.sock.user?.id, ctx.sock.user?.lid].map(bare).includes(bare(quoted.participant));
        await ctx.sock.sendMessage(jid, { delete: { remoteJid: jid, id: quoted.stanzaId, participant: quoted.participant, fromMe } });
      } else {
        if (name === 'theme') await ctx.sock.setChatTheme(jid, args[0]);
        else await ctx.sock.clearChatTheme(jid);
        await react(msg.key, '✅');
      }
    } catch {
      await say({ text: 'That did not work. Check that the bot is a group admin.' });
    }
    return true;
  }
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

import { redis } from './store.js';
import { ctx, isOwner, sendLinks } from './extras.js';
import { listCommands, isBuiltin } from './commands.js';
import { shopCommand, numberKey } from './shop.js';

const TZ = process.env.TIME_ZONE || 'Africa/Nairobi';
const get = (f) => redis('HGET', 'stacy:settings', f);
export const businessName = async () => (await get('bizName')) || 'STACY XMD';

const STAGES = {
  preparing: '👨‍🍳 We are preparing your order',
  onway: '🛵 Your order is on the way',
  delivered: '✅ Your order has been delivered. Thank you',
};

// Updates an order and tells the customer
export async function setProgress(id, stage) {
  const raw = await redis('HGET', 'stacy:orders', id);
  if (!raw || !Object.hasOwn(STAGES, stage)) return false;
  const order = JSON.parse(raw);
  await redis('HSET', 'stacy:orders', id, JSON.stringify({ ...order, stage, delivered: stage === 'delivered' }));
  if (order.stage !== stage) await ctx.send(order.jid, { text: `${STAGES[stage]} (${order.item}).` });
  return true;
}
export const progressButtons = (jid, id, code) => ctx.buttons(jid, `Order ${code}: update the customer`, [
  [`progress preparing ${id}`, 'Preparing'], [`progress onway ${id}`, 'On the way'], [`progress delivered ${id}`, 'Delivered'],
])?.catch((e) => console.error('Buttons failed:', e));

export async function sendMenu(msg, say) {
  const jid = msg.key.remoteJid;
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: TZ }).format(new Date()));
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const who = !msg.key.fromMe && msg.pushName ? `, ${msg.pushName.slice(0, 30)}` : '';
  const last = await redis('HGET', 'stacy:last', numberKey(msg.key));
  const custom = (await listCommands()).map((c) => c.name).filter((n) => !isBuiltin(n));
  const owner = isOwner(msg.key), group = jid.endsWith('@g.us');
  const lines = [
    '🛍️ *Shop*: shop, buy CODE, pay AMOUNT, receipt' + (last ? ', again' : ''),
    '📅 *Bookings*: book, bookings, unbook',
    '💬 *Help*: agent, card, mynumber, forget',
    '🧰 *Tools*: ping, time, uptime, weather CITY',
    ...(custom.length ? [`✨ *More*: ${custom.join(', ')}`] : []),
    ...(owner ? [
      '⚙️ *Owner*: panel, payments, bot, pausebot, resumebot, block, unblock, addstaff, delstaff, soldout, instock, remind, poll',
      '📣 *Posting*: poststatus, setchannel, channelpost, grid, stickers, event',
    ] : []),
    ...(group ? ['👥 *Group*: tagall, admins, add, promote, demote, open, close, grouplink, groupinfo, setname, setdesc, groupstatus, del, theme, cleartheme'] : []),
  ];
  const text = `${greeting}${who} 👋\nWelcome to *${await businessName()}*\n\n${lines.join('\n\n')}`;
  // Buttons hold only commands that work with a single tap
  const taps = ['shop', 'book', 'receipt', 'agent', ...(last ? ['again'] : []), 'bookings', 'unbook', 'card', 'mynumber', 'forget',
    'ping', 'time', 'uptime', ...custom,
    ...(owner ? ['panel', 'payments', 'pausebot', 'resumebot', 'bot', 'stickers'] : []),
    ...(group ? ['tagall', 'admins', 'groupinfo', 'grouplink', 'open', 'close'] : [])];
  const logo = await redis('HGET', 'stacy:files', 'menu');
  const file = logo && JSON.parse(logo);
  await say(file?.mimetype.startsWith('image/') ? { image: Buffer.from(file.data, 'base64'), caption: text } : { text });
  await ctx.list(jid, taps.map((c) => ({ id: c, title: c.slice(0, 24) })), 'Tap a command', 'Open commands')?.catch((e) => console.error('Buttons failed:', e));
  await sendLinks(jid, 'menu', '', say);
}

export async function menuCommand(msg, text, say) {
  const [first = '', ...args] = text.trim().split(/\s+/);
  const name = first.toLowerCase();
  if (name === 'progress' && args.length === 2 && isOwner(msg.key)) {
    const ok = await setProgress(args[1], args[0]);
    await say({ text: ok ? 'Order updated.' : 'Order not found.' });
    return true;
  }
  if (name !== 'again' || args.length) return false;
  if (!isOwner(msg.key) && (await get('ownerOnly')) === '1') return false;
  const raw = await redis('HGET', 'stacy:last', numberKey(msg.key));
  if (!raw) return false;
  const last = JSON.parse(raw);
  await shopCommand(msg, 'buy', [last.id, String(last.qty)], say);
  return true;
}

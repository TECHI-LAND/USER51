import { redis } from './store.js';
import { answer } from './commands.js';
import { progressButtons } from './menu.js';
import { savePayment, afterSale } from './dash.js';
import { react, askDelivery } from './more.js';
import { saveOrder, warnOwner, choose } from './features.js';

const API = 'https://techland-stk.vercel.app/api/v1/payments';
const OWNER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '');
const lastAuto = new Map();

export const ctx = {}; // filled in by index.js
export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: process.env.TIME_ZONE || 'Africa/Nairobi' });
export const hash = async (key) => {
  const flat = await redis('HGETALL', key);
  const out = {};
  for (let i = 0; i < flat.length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
};
// WhatsApp may hide the number behind a LID, so check the alternate ids too
export const staff = new Set();
export const phoneOf = (key) => [key.participantAlt, key.remoteJidAlt, key.participant, key.remoteJid]
  .find((j) => j?.endsWith('@s.whatsapp.net'))?.split(/[@:]/)[0];
export const isOwner = (key) => key.fromMe || (!!OWNER && phoneOf(key) === OWNER) || staff.has(phoneOf(key));

async function techland(path, options = {}) {
  const apiKey = await redis('HGET', 'stacy:settings', 'apiKey');
  if (!apiKey) throw new Error('Payments are not set up yet.');
  const res = await fetch(API + path, {
    ...options,
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...options.headers },
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Payment service error');
  return data;
}

const PENDING = 'stacy:pending';
const receiptUrl = (id) => `https://techland-stk.vercel.app/receipt/${encodeURIComponent(id)}`;
const watching = new Set();

// Adds a payment to the daily total only once, however often this is called
const COUNT_ONCE = `if redis.call('SADD', KEYS[1], ARGV[1]) == 1 then
  redis.call('HINCRBY', KEYS[2], 'count', 1)
  redis.call('HINCRBY', KEYS[2], 'total', ARGV[2])
end`;

// Checks every 5 s at first, then every 5 min for about a day
async function watch(job, tries = 0) {
  const { id, jid } = job;
  watching.add(id);
  const done = async () => { await redis('HDEL', PENDING, id); watching.delete(id); };
  try {
    const { payment: p } = await techland(`/${encodeURIComponent(id)}`);
    if (p.status === 'SUCCESS') {
      await redis('EVAL', COUNT_ONCE, 2, 'stacy:counted', `stacy:day:${today()}`, String(id), p.amount);
      await savePayment(id, { status: 'SUCCESS', receipt: p.receipt });
      await afterSale(id, job);
      const saved = { id, amount: p.amount, receipt: p.receipt };
      await redis('HSET', 'stacy:receipts', jid, JSON.stringify(saved));
      await saveOrder(id, { item: job.item || 'Payment', phone: job.phone, amount: p.amount, receipt: p.receipt, jid });
      const text = `✅ Received KES ${p.amount}. Receipt: ${p.receipt}`, url = receiptUrl(id);
      await ctx.receipt(jid, text, url, String(p.receipt))
        .catch(() => ctx.send(jid, { text: `${text}\n${url}` }));
      await done();
      await react(job.key, '✅');
      if (job.item) await askDelivery(jid, String(id)).catch(console.error);
      await ctx.alert(`💰 ${job.item || 'Payment'}: KES ${p.amount} from ${job.phone}. Receipt: ${p.receipt}`);
      return job.item && await progressButtons(`${OWNER}@s.whatsapp.net`, String(id), p.receipt);
    }
    if (p.status !== 'PENDING') {
      await ctx.send(jid, { text: `❌ Payment ${p.status.toLowerCase()}. ${p.message || ''}` });
      await savePayment(id, { status: p.status });
      await react(job.key, '❌');
      return await done();
    }
  } catch (err) { warnOwner(`Payment check: ${err.message}`); }
  if (tries === 18) await ctx.send(jid, { text: 'Payment is still unconfirmed. Check your M-Pesa messages before paying again.' }).catch(console.error);
  if (tries >= 306) return done().catch(console.error);
  setTimeout(() => watch(job, tries + 1).catch(console.error), tries < 18 ? 5000 : 300000);
}

// Picks up payments that were still open when the bot stopped
export async function resumePayments() {
  for (const value of Object.values(await hash(PENDING))) {
    const job = JSON.parse(value);
    if (!watching.has(job.id)) watch(job).catch(console.error);
  }
}

export async function pay(msg, [amountText, typed], say, buyerPhone, item, sale = {}) {
  const amount = Number(amountText);
  if (!Number.isInteger(amount) || amount < 1 || amount > 250000) {
    return say({ text: 'Use: pay 100  (whole shillings, 1 to 250000)' });
  }
  // Only the owner may send a prompt to another number. When the owner types
  // "pay 100" in a customer's chat, the prompt goes to that customer.
  const ownInGroup = msg.key.fromMe && msg.key.remoteJid.endsWith('@g.us');
  const phone = buyerPhone ? buyerPhone : isOwner(msg.key) && typed ? typed : ownInGroup ? OWNER : phoneOf(msg.key);
  if (!/^(\+?254|0)?[17]\d{8}$/.test(phone || '')) return say({ text: 'I could not read a valid M-Pesa number for this chat.' });
  let made;
  try {
    made = await techland('', {
      method: 'POST',
      headers: { 'Idempotency-Key': msg.key.id },
      body: JSON.stringify({ phone, amount, reference: 'STACYXMD', external_ref: msg.key.id.slice(0, 64) }),
    });
  } catch (err) {
    return say({ text: `Payment failed: ${err.message}` });
  }
  // Save and start watching before replying, so a failed reply cannot lose the payment
  const job = { id: made.id, jid: msg.key.remoteJid, phone, item, key: msg.key, ...sale };
  await savePayment(made.id, { status: 'PENDING', amount, phone, item: item || 'Payment' }).catch(console.error);
  react(msg.key, '👀');
  await redis('HSET', PENDING, job.id, JSON.stringify(job)).catch(console.error);
  watch(job).catch(console.error);
  await say({ text: `📲 Prompt for KES ${amount} sent. Enter your M-Pesa PIN on the phone.` });
}

export async function sendLinks(jid, name, text, say) {
  const saved = await redis('HGET', 'stacy:links', name);
  if (!saved) return text ? say({ text }) : undefined;
  const buttons = JSON.parse(saved);
  try {
    return await ctx.links(jid, text || 'Links', buttons);
  } catch (err) {
    console.error('Link buttons failed:', err);
    return say({ text: [text, ...buttons.map((b) => `${b.displayText}: ${b.url}`)].filter(Boolean).join('\n') });
  }
}

export async function runCommand(msg, name, args, say) {
  const ownerOnly = (await redis('HGET', 'stacy:settings', 'ownerOnly')) === '1';
  if (ownerOnly && !isOwner(msg.key)) return;
  if (name === 'pay') return pay(msg, args, say);
  if (name === 'payments') {
    if (!isOwner(msg.key)) return say({ text: 'Only the owner can see payments.' });
    try {
      const { payments = [] } = await techland('?limit=5');
      return say({ text: payments.map((p) => `KES ${p.amount} ${p.status} ${p.receipt || ''}`).join('\n') || 'No payments yet.' });
    } catch (err) { return say({ text: err.message }); }
  }
  if (name === 'receipt') {
    const saved = await redis('HGET', 'stacy:receipts', msg.key.remoteJid);
    // A group shares one chat, so only the owner may repeat a receipt there
    if (!saved || (msg.key.remoteJid.endsWith('@g.us') && !isOwner(msg.key))) return say({ text: 'No receipt found for this chat.' });
    const r = JSON.parse(saved);
    return say({ text: `Receipt ${r.receipt}, KES ${r.amount}\n${receiptUrl(r.id)}` });
  }
  const text = await answer(name, args.join(' '));
  const file = await redis('HGET', 'stacy:files', name);
  if (file) {
    const { fileName, mimetype, data } = JSON.parse(file);
    const media = Buffer.from(data, 'base64');
    await say(mimetype === 'application/pdf'
      ? { document: media, mimetype, fileName, caption: text || undefined }
      : { image: media, caption: text || undefined });
    return sendLinks(msg.key.remoteJid, name, '', say);
  }
  if (text || (await redis('HGET', 'stacy:links', name))) return sendLinks(msg.key.remoteJid, name, text, say);
}

export async function autoReply(msg, text, say) {
  const jid = msg.key.remoteJid;
  if (msg.key.fromMe || jid.endsWith('@g.us') || !text) return;
  const padded = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  for (const [word, reply] of Object.entries(await hash('stacy:auto'))) {
    if (!padded.includes(` ${word} `)) continue;
    if (Date.now() - (lastAuto.get(jid + word) || 0) < 60000) return true;
    lastAuto.set(jid + word, Date.now());
    return say({ text: reply });
  }
}

export async function getExtras() {
  const s = await hash('stacy:settings');
  return { auto: await hash('stacy:auto'), ownerOnly: s.ownerOnly === '1', keyHint: s.apiKey ? `…${s.apiKey.slice(-4)}` : '' };
}

export async function setExtras({ apiKey, ownerOnly, word = '', reply = '' }) {
  if (apiKey) await redis('HSET', 'stacy:settings', 'apiKey', apiKey.trim());
  if (typeof ownerOnly === 'boolean') await redis('HSET', 'stacy:settings', 'ownerOnly', ownerOnly ? '1' : '0');
  const key = word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (key) await (reply.trim() ? redis('HSET', 'stacy:auto', key, reply) : redis('HDEL', 'stacy:auto', key));
}

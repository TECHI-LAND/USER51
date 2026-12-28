import { redis } from './store.js';
import { answer } from './commands.js';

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
const phoneOf = (key) => [key.participantAlt, key.remoteJidAlt, key.participant, key.remoteJid]
  .find((j) => j?.endsWith('@s.whatsapp.net'))?.split(/[@:]/)[0];
export const isOwner = (key) => key.fromMe || (!!OWNER && phoneOf(key) === OWNER);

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

async function watch(id, say, tries = 0) {
  try {
    const { payment: p } = await techland(`/${encodeURIComponent(id)}`);
    if (p.status === 'SUCCESS') {
      await redis('HINCRBY', `stacy:day:${today()}`, 'count', 1);
      await redis('HINCRBY', `stacy:day:${today()}`, 'total', p.amount);
      await say({ text: `✅ Received KES ${p.amount}. Receipt: ${p.receipt}\nhttps://techland-stk.vercel.app/receipt/${encodeURIComponent(id)}` });
      return ctx.alert(`💰 KES ${p.amount} received. Receipt: ${p.receipt}`);
    }
    if (p.status !== 'PENDING') return say({ text: `❌ Payment ${p.status.toLowerCase()}. ${p.message || ''}` });
  } catch (err) { console.error('Status check failed:', err.message); }
  if (tries < 18) setTimeout(() => watch(id, say, tries + 1).catch(console.error), 5000);
  else await say({ text: 'Payment is still unconfirmed. Check your M-Pesa messages before paying again.' });
}

export async function pay(msg, [amountText, typed], say) {
  const amount = Number(amountText);
  if (!Number.isInteger(amount) || amount < 1 || amount > 250000) {
    return say({ text: 'Use: !pay 100  (whole shillings, 1 to 250000)' });
  }
  // Only the owner may send a prompt to another number
  const phone = isOwner(msg.key) && typed ? typed : msg.key.fromMe ? OWNER : phoneOf(msg.key);
  if (!/^(\+?254|0)?[17]\d{8}$/.test(phone || '')) return say({ text: 'I could not read a valid M-Pesa number for this chat.' });
  try {
    const made = await techland('', {
      method: 'POST',
      headers: { 'Idempotency-Key': msg.key.id },
      body: JSON.stringify({ phone, amount, reference: 'STACYXMD', external_ref: msg.key.id.slice(0, 64) }),
    });
    await say({ text: `📲 Prompt for KES ${amount} sent. Enter your M-Pesa PIN on the phone.` });
    watch(made.id, say).catch(console.error);
  } catch (err) {
    await say({ text: `Payment failed: ${err.message}` });
  }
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
  if (msg.key.fromMe) return say({ text: `No command !${name}. Send !menu.` });
}

export async function autoReply(msg, text, say) {
  const jid = msg.key.remoteJid;
  if (msg.key.fromMe || jid.endsWith('@g.us') || !text) return;
  const padded = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  for (const [word, reply] of Object.entries(await hash('stacy:auto'))) {
    if (!padded.includes(` ${word} `)) continue;
    if (Date.now() - (lastAuto.get(jid + word) || 0) < 60000) return;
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

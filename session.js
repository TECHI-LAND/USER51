import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { BufferJSON } from '@tristancage/baileys';
import { redis } from './store.js';

const PREFIX = 'stacy-xmd:~';
const stored = async () => {
  const raw = await redis('HGET', 'stacy:auth', 'creds');
  return raw ? JSON.parse(raw, BufferJSON.reviver) : null;
};
const print = (creds) => creds?.noiseKey?.public
  ? createHash('sha256').update(Buffer.from(creds.noiseKey.public)).digest('hex') : '';

// A session ID is full access to the WhatsApp account, so it is never logged
export const makeSessionId = (creds) => PREFIX + gzipSync(JSON.stringify(creds, BufferJSON.replacer)).toString('base64');

function readSessionId(value) {
  const clean = String(value || '').replace(/\s/g, '');
  try {
    if (!clean.startsWith(PREFIX)) throw new Error('prefix');
    const json = gunzipSync(Buffer.from(clean.slice(PREFIX.length), 'base64'), { maxOutputLength: 200000 });
    const creds = JSON.parse(json, BufferJSON.reviver);
    if (!creds.me?.id || !creds.noiseKey?.private || !creds.signedIdentityKey?.private) throw new Error('fields');
    return creds;
  } catch {
    throw Object.assign(new Error('That is not a valid STACY XMD session ID.'), { status: 400 });
  }
}

export const isActive = async (creds) => !!print(creds) && (await redis('GET', 'stacy:active')) === print(creds);

// Returns true when the saved login was replaced, so the connection must restart
export async function useSessionId(value, { replace = true } = {}) {
  const creds = readSessionId(value);
  const current = await stored();
  const same = print(current) === print(creds);
  if (!same && current?.me && !replace) return false;
  if (!same) {
    await redis('DEL', 'stacy:auth');
    await redis('HSET', 'stacy:auth', 'creds', JSON.stringify(creds, BufferJSON.replacer));
  }
  await redis('SET', 'stacy:active', print(creds));
  return !same;
}

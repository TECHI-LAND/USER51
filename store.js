import { initAuthCreds, BufferJSON, proto } from '@tristancage/baileys';

const URL_ = process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
if (!URL_ || !TOKEN) throw new Error('Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN');

export async function redis(...cmd) {
  const res = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(cmd),
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data.result;
}

const AUTH = 'stacy:auth';
const pack = (v) => JSON.stringify(v, BufferJSON.replacer);
const unpack = (s) => (s ? JSON.parse(s, BufferJSON.reviver) : null);

export async function useUpstashAuth() {
  const creds = unpack(await redis('HGET', AUTH, 'creds')) || initAuthCreds();
  const keys = {
    async get(type, ids) {
      const out = {};
      if (!ids.length) return out;
      const values = await redis('HMGET', AUTH, ...ids.map((id) => `${type}:${id}`));
      ids.forEach((id, i) => {
        let v = unpack(values[i]);
        if (v && type === 'app-state-sync-key') v = proto.Message.AppStateSyncKeyData.fromObject(v);
        if (v) out[id] = v;
      });
      return out;
    },
    async set(data) {
      const save = [], drop = [];
      for (const [type, items] of Object.entries(data)) {
        for (const [id, v] of Object.entries(items)) {
          if (v) save.push(`${type}:${id}`, pack(v));
          else drop.push(`${type}:${id}`);
        }
      }
      if (save.length) await redis('HSET', AUTH, ...save);
      if (drop.length) await redis('HDEL', AUTH, ...drop);
    },
  };
  return {
    state: { creds, keys },
    saveCreds: () => redis('HSET', AUTH, 'creds', pack(creds)),
    clear: () => redis('DEL', AUTH),
  };
}

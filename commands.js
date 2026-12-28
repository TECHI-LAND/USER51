import { redis } from './store.js';

const KEY = 'stacy:commands';
const TZ = process.env.TIME_ZONE || 'Africa/Nairobi';
const DEFAULTS = {
  hello: 'Hello! Welcome to STACY XMD. Send !menu to see commands.',
  about: 'STACY XMD is a WhatsApp bot.',
  contact: 'Edit this reply with your contact details.',
  hours: 'Edit this reply with your opening hours.',
};

async function weather(city = 'Nairobi') {
  const get = async (url) => (await fetch(url, { signal: AbortSignal.timeout(8000) })).json();
  const geo = await get(`https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(city)}`);
  const place = geo.results?.[0];
  if (!place) return `City not found: ${city}`;
  const w = (await get(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current_weather=true`)).current_weather;
  return `${place.name}: ${w.temperature}°C, wind ${w.windspeed} km/h`;
}

export const BUILTINS = {
  menu: { about: 'Shows all commands. Editing changes its heading.', run: () => '*STACY XMD*' },
  ping: { about: 'Checks that the bot is alive.', run: () => 'Pong' },
  time: { about: 'Current date and time.', run: () => new Date().toLocaleString('en-GB', { timeZone: TZ }) },
  uptime: { about: 'Minutes since the last restart.', run: () => `Up for ${Math.floor(process.uptime() / 60)} min` },
  weather: { about: 'Use !weather followed by a city.', run: (arg) => weather(arg || undefined) },
};

// Adds the starter commands once, so deleted ones stay deleted
export async function seed() {
  if (!(await redis('SET', 'stacy:seeded', '1', 'NX'))) return;
  for (const [name, reply] of Object.entries(DEFAULTS)) await redis('HSETNX', KEY, name, reply);
}

export async function listCommands() {
  const flat = await redis('HGETALL', KEY);
  const saved = {};
  for (let i = 0; i < flat.length; i += 2) saved[flat[i]] = flat[i + 1];
  const names = [...new Set([...Object.keys(BUILTINS), ...Object.keys(saved)])].sort();
  return names.map((name) => ({
    name,
    reply: saved[name] ?? '',
    builtin: name in BUILTINS,
    about: BUILTINS[name]?.about ?? '',
  }));
}

export async function answer(name, arg) {
  return (await redis('HGET', KEY, name)) ?? (await BUILTINS[name]?.run(arg)) ?? null;
}
export const saveCommand = (name, reply) => redis('HSET', KEY, name, reply);
export const removeCommand = (name) => redis('HDEL', KEY, name);

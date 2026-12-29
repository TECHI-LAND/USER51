import { redis } from './store.js';

const KEY = 'stacy:commands';
const TZ = process.env.TIME_ZONE || 'Africa/Nairobi';
const DEFAULTS = {
  hello: 'Hello! Welcome to STACY XMD. Send menu to see commands.',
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
  pay: { about: 'pay 100 sends an M-Pesa prompt.' },
  payments: { about: 'Owner: last 5 payments.' },
  shop: { about: 'Shows items for sale.' },
  buy: { about: 'buy CODE pays for an item.' },
  book: { about: 'Reserves a day and time.' },
  unbook: { about: 'Cancels your bookings.' },
  bookings: { about: 'Lists upcoming bookings.' },
  poll: { about: 'Owner: poll Question | Yes | No' },
  poststatus: { about: 'Owner: poststatus New stock is in' },
  remind: { about: 'Owner: remind 30 Your order is ready' },
  panel: { about: 'Owner: control buttons.' },
  tagall: { about: 'Group admins: tags everyone.' },
  receipt: { about: 'Sends your last payment receipt again.' },
  agent: { about: 'Asks for a person.' },
  bot: { about: 'Owner: resumes auto replies.' },
  weather: { about: 'Use weather followed by a city.', run: (arg) => weather(arg || undefined) },
};

// Adds the starter commands once, so deleted ones stay deleted
export async function seed() {
  // Older installs still have the "!menu" greeting saved
  if ((await redis('HGET', KEY, 'hello')) === DEFAULTS.hello.replace('menu', '!menu')) await redis('HSET', KEY, 'hello', DEFAULTS.hello);
  if (!(await redis('SET', 'stacy:seeded', '1', 'NX'))) return;
  for (const [name, reply] of Object.entries(DEFAULTS)) await redis('HSETNX', KEY, name, reply);
}

export async function listCommands() {
  const flat = await redis('HGETALL', KEY);
  const saved = {};
  for (let i = 0; i < flat.length; i += 2) saved[flat[i]] = flat[i + 1];
  const files = await redis('HKEYS', 'stacy:files');
  const rows = await redis('HGETALL', 'stacy:links');
  const links = {};
  for (let i = 0; i < rows.length; i += 2) links[rows[i]] = rows[i + 1];
  const names = [...new Set([...Object.keys(BUILTINS), ...Object.keys(saved), ...files, ...Object.keys(links)])].sort();
  return names.map((name) => ({
    name,
    reply: saved[name] ?? '',
    file: files.includes(name),
    links: links[name] ? JSON.parse(links[name]).map((l) => `${l.displayText} | ${l.url}`).join('\n') : '',
    builtin: name in BUILTINS,
    about: BUILTINS[name]?.about ?? '',
  }));
}

// Without a prefix, only react when the whole message looks like a command,
// so ordinary sentences such as "time to go" are left alone
export async function parseCommand(input) {
  const [first = '', ...args] = input.trim().replace(/^!/, '').split(/\s+/);
  const name = first.toLowerCase();
  if (!/^[a-z0-9_-]{1,30}$/.test(name)) return null;
  const has = async (key, field) => (await redis('HEXISTS', key, field)) === 1;
  let ok;
  if (name === 'pay') ok = !args.length || (args.length <= 2 && args.every((a) => /^\+?\d+$/.test(a)));
  else if (name === 'buy') ok = (args.length === 1 || (args.length === 2 && /^\d{1,3}$/.test(args[1]))) && await has('stacy:products', args[0].toLowerCase());
  else if (name === 'weather') ok = args.length <= 3 && !/https?:|www\./i.test(input);
  else ok = !args.length && (Object.hasOwn(BUILTINS, name) || await has(KEY, name) || await has('stacy:files', name) || await has('stacy:links', name));
  return ok ? { name, args } : null;
}

export const isBuiltin = (name) => Object.hasOwn(BUILTINS, name);
export async function answer(name, arg) {
  return (await redis('HGET', KEY, name)) ?? (await BUILTINS[name]?.run?.(arg)) ?? null;
}
export const saveCommand = (name, reply) => redis('HSET', KEY, name, reply);
export async function removeCommand(name) {
  await redis('HDEL', KEY, name);
  await redis('HDEL', 'stacy:files', name);
  await redis('HDEL', 'stacy:links', name);
}

// One link per line: Title | https://address
function parseLinks(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > 3) throw new Error('Up to 3 links');
  return lines.map((line) => {
    const cut = line.lastIndexOf('|');
    const displayText = line.slice(0, cut).trim(), url = line.slice(cut + 1).trim();
    if (cut < 1 || !displayText || !/^https?:\/\/\S+$/.test(url)) throw new Error('Bad link line');
    return { displayText, url };
  });
}

export async function writeCommand({ name, reply = '', file, from, links = '' }) {
  const buttons = parseLinks(links);
  if (name === 'pay' || name === 'payments') throw new Error('reserved');
  if (from && from !== name) {
    const old = await redis('HGET', 'stacy:files', from);
    if (old) await redis('HSET', 'stacy:files', name, old);
    await removeCommand(from);
  }
  await (buttons.length ? redis('HSET', 'stacy:links', name, JSON.stringify(buttons)) : redis('HDEL', 'stacy:links', name));
  if (file) await redis('HSET', 'stacy:files', name, JSON.stringify(file));
  await (reply.trim() ? redis('HSET', KEY, name, reply) : redis('HDEL', KEY, name));
}

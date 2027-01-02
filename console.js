// Recent activity for the admin page. Kept in memory only, so a restart clears it.
const events = [], chats = [];
const hide = (v) => String(v).replace(/stacy-xmd:~\S+/g, '[session ID hidden]');
function keep(list, entry) {
  list.push({ at: new Date().toISOString(), ...entry });
  if (list.length > 200) list.shift();
}
for (const level of ['log', 'error']) {
  const print = console[level].bind(console);
  console[level] = (...args) => {
    print(...args);
    keep(events, { text: hide(args.map((a) => a?.message || String(a)).join(' ')).slice(0, 300), error: level === 'error' });
  };
}
export const chatLog = { memory: chats, save: null };
export function logChat(jid, out, text, sender) {
  const entry = { jid, chat: jid.split('@')[0] + (sender ? ` · ${sender.split('@')[0]}` : ''), out, text: hide(text).slice(0, 500) };
  keep(chats, entry);
  chatLog.save?.({ at: new Date().toISOString(), ...entry }).catch(() => {});
}
export const readConsole = () => ({ events, chats });

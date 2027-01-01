import { redis } from './store.js';
import { ctx, isOwner, phoneOf } from './extras.js';

const polls = new Map(); // last poll sent to each chat
export const rememberPoll = (jid, sent) => sent?.message && polls.set(jid, { sent, updates: [] });
export const pollMessage = (key) => [...polls.values()].find((p) => p.sent.key.id === key.id)?.sent.message;
export function pollVotes(changes) {
  for (const { key, update } of changes) {
    const poll = [...polls.values()].find((p) => p.sent.key.id === key.id);
    if (poll && update.pollUpdates) poll.updates.push(...update.pollUpdates);
  }
}

const NAMES = ['username', 'newchannel', 'follow', 'unfollow', 'mute', 'unmute', 'channelinfo', 'channelname', 'channeldesc',
  'channelstatus', 'channelreact', 'deletechannel', 'newcommunity', 'themecolor', 'wallpaper', 'askphone', 'rich', 'pollresults'];
export const EXTRA_NAMES = NAMES;

// Account-wide tools, so only the main owner may use them (not staff)
export async function extraCommand(msg, text, say) {
  const image = msg.message?.imageMessage;
  const full = (image?.caption || text).trim();
  const [first = '', ...args] = full.split(/\s+/);
  const name = first.toLowerCase(), rest = full.slice(first.length).trim(), jid = msg.key.remoteJid;
  const main = msg.key.fromMe || (isOwner(msg.key) && phoneOf(msg.key) === (process.env.OWNER_NUMBER || '').replace(/\D/g, ''));
  if (!NAMES.includes(name) || !main) return false;
  const s = ctx.sock, group = jid.endsWith('@g.us');
  const channel = () => redis('HGET', 'stacy:settings', 'channel');
  const linked = async () => {
    const code = rest.match(/whatsapp\.com\/channel\/([\w-]+)/)?.[1];
    return code ? (await s.newsletterMetadata('invite', code)).id : null;
  };
  const done = () => say({ text: `✅ ${name} done.` });
  try {
    if (name === 'username') {
      const [action, value] = args;
      if (action === 'set' && value) { await s.setUsername(value); await done(); }
      else if (action === 'delete') { await s.deleteUsername(); await done(); }
      else if (action === 'pin' && /^\d{4}$/.test(value)) { await s.setUsernamePin(value); await done(); }
      else if (action === 'ideas') await say({ text: JSON.stringify(await s.getUsernameRecommendations()).slice(0, 1000) });
      else if (action === 'find' && value) await say({ text: JSON.stringify(await s.findUserByUsername(value)).slice(0, 1000) });
      else await say({ text: 'Use: username set NAME, find NAME, ideas, pin 1234 or delete' });
    } else if (name === 'newchannel' && rest) {
      const [title, about = ''] = rest.split('|').map((p) => p.trim());
      const made = await s.newsletterCreate(title, about);
      if (made?.id) await redis('HSET', 'stacy:settings', 'channel', made.id);
      await done();
    } else if (['follow', 'unfollow', 'mute', 'unmute'].includes(name)) {
      const id = await linked();
      if (!id) return false;
      await s[`newsletter${name[0].toUpperCase()}${name.slice(1)}`](id);
      await done();
    } else if (name.startsWith('channel') || name === 'deletechannel') {
      const id = await channel();
      if (!id) await say({ text: 'First send: setchannel followed by your channel link.' });
      else if (name === 'channelinfo') {
        const info = await s.newsletterMetadata('jid', id);
        await say({ text: `${info?.name || 'Channel'}\nSubscribers: ${info?.subscribers ?? 'unknown'}` });
      } else if (name === 'channelname' && rest) { await s.newsletterUpdateName(id, rest); await done(); }
      else if (name === 'channeldesc' && rest) { await s.newsletterUpdateDescription(id, rest); await done(); }
      else if (name === 'channelstatus' && rest) { await s.sendChannelStatus(id, { text: rest }); await done(); }
      else if (name === 'channelreact' && args.length === 2) { await s.newsletterReactMessage(id, args[0], args[1]); await done(); }
      else if (name === 'deletechannel') {
        if (rest !== 'confirm') await say({ text: 'This cannot be undone. Send: deletechannel confirm' });
        else { await s.newsletterDelete(id); await redis('HDEL', 'stacy:settings', 'channel'); await done(); }
      } else return false;
    } else if (name === 'newcommunity' && rest) { await s.communityCreate(rest, ''); await done(); }
    else if (name === 'themecolor' && group && /^#[0-9a-f]{6}$/i.test(rest)) {
      await s.setChatThemeColor(jid, { colorLight: rest, colorDark: rest, isDoodleEnabled: true }); await done();
    } else if (name === 'wallpaper' && group && image) { await s.setChatWallpaper(jid, await ctx.download(msg), { dimLevel: 0.3 }); await done(); }
    else if (name === 'askphone' && !args.length && !group) await ctx.askPhone(jid);
    else if (name === 'rich' && rest.includes('|')) {
      const [headerText, ...body] = rest.split('|').map((p) => p.trim());
      await s.sendRichResponse(jid, { headerText: `# ${headerText}`, contentText: body.join('\n'), footerText: 'STACY XMD' });
    } else if (name === 'pollresults' && !args.length) {
      const poll = polls.get(jid);
      if (!poll) await say({ text: 'No poll found here since the last restart.' });
      else {
        const votes = ctx.tally(poll.sent.message, poll.updates);
        await say({ text: votes.map((v) => `${v.name}: ${v.voters.length}`).join('\n') });
      }
    } else return false;
  } catch (err) {
    console.error(`${name} failed:`, err.message);
    await say({ text: `${name} did not work on this account.` });
  }
  return true;
}

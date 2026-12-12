// diag-membership.mjs — checks whether the bot is actually a member of the
// target guild, what voice channels/states exist there, and whether the test
// channel is a real voice channel in that guild. Read-only REST diagnostics.
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

const API = 'https://discord.com/api/v10';
const TARGET_GUILD = process.env.LIVE_GUILD_ID || '1543695949862277150';
const TARGET_CHANNEL = process.env.LIVE_CHANNEL_ID || '1543695951041011887';

function readToken() {
  if (process.env.DISCORD_TOKEN) return process.env.DISCORD_TOKEN;
  const home = process.env.USERPROFILE || process.env.HOME;
  const yaml = readFileSync(resolvePath(home, '.dsh', '.credentials.yaml'), 'utf8');
  const m = yaml.match(/agent-discord\/bot:[\s\S]*?key:\s*(\S+)/);
  if (!m) throw new Error('no agent-discord/bot key in credential store');
  return m[1];
}

const token = readToken();
const headers = { authorization: 'Bot ' + token };
async function api(path) {
  const res = await fetch(API + path, { headers });
  if (!res.ok) throw new Error('api ' + res.status + ' on ' + path + ': ' + (await res.text().catch(() => '')).slice(0, 200));
  return res.json();
}

const me = await api('/users/@me');
console.log('bot identity:', me.username, '(' + me.id + ')');

const guilds = await api('/users/@me/guilds');
console.log('\nbot is in ' + guilds.length + ' guild(s):');
for (const g of guilds) console.log('  -', g.id, JSON.stringify(g.name));

const inTarget = guilds.find((g) => g.id === TARGET_GUILD);
console.log('\nis bot a member of target guild ' + TARGET_GUILD + '?', inTarget ? 'YES — ' + JSON.stringify(inTarget.name) : 'NO');

if (inTarget) {
  try {
    const states = await api('/guilds/' + TARGET_GUILD + '/voice-states');
    const humans = (states || []).filter((s) => s.user_id !== me.id && s.channel_id);
    console.log('voice-states in target guild:', (states || []).length, 'total,', humans.length, 'human(s) in voice');
    for (const s of humans) console.log('  - user', s.user_id, 'in channel', s.channel_id);
  } catch (e) {
    console.log('voice-states fetch failed:', e.message);
  }
}

try {
  const ch = await api('/channels/' + TARGET_CHANNEL);
  console.log('\ntest channel ' + TARGET_CHANNEL + ':', 'type=' + ch.type, JSON.stringify(ch.name), 'guild_id=' + (ch.guild_id || '(none)'));
  console.log('  type 2 = guild voice channel; expected guild_id =', TARGET_GUILD);
} catch (e) {
  console.log('\nchannel fetch failed:', e.message);
}
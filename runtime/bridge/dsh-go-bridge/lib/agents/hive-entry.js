// The one small tool an ordinary DSH conversation has of the hive until it needs it: using it lets the conversation in,
// as an invitation does, and adds the tools of peer-tools.js. Offering it opens no hub and writes no file.

const COMPANION = 'dsh-go-companion-full';
const IN = 'This conversation is in the hive now.';

// Every conversation carries these words.
export const HIVE_ENTRY = {
  name: 'hive',
  description: "Reach the person's other devices, the agents on them (Claude, Codex, DSH) and their other conversations. "
    + 'Use it when they mention one of these, or want something asked, sent or handed over there. It lists who is there and adds the tools to talk to them.',
  parameters: { type: 'object', properties: {
    private: { type: 'string', enum: ['on', 'off'], description: 'Only when they ask: hide this conversation from other agents, or no longer.' },
    quote: { type: 'string', description: 'With off, or when this is private and they ask you to contact somebody: their whole last message, copied exactly.' },
  } },
};

export const LEFT = 'The person took this conversation out of the hive, so it has no tools to reach other agents. Only they can let it in again. Tell them so.';
const HIDDEN = 'This conversation is private, so it is not in the hive. Only the person can change that. '
  + 'If the person just asked you to contact somebody, call this again with quote: their whole last message.';
export const OFFLINE = 'The hive cannot be reached: the DSH Go agent host on this machine is not running, or has not connected yet. '
  + 'Nobody can be talked to until it runs, and nothing was changed. Tell the person, and try again once it does.';
export const OLD_HOST = 'The DSH Go agent host on this machine is too old to let a conversation into the hive by itself. Tell the person to update it.';

/** One of the person's own main conversations: no subagent's, no side chat, not the companion's. */
export const ordinary = (ctx, { session }) => !['subagent', 'side'].includes(session.header.origin)
  && (ctx.get('agentPresets')?.presetForSession(session) ?? session.header.agentPreset) !== COMPANION;

/** `offers(agent)`: whether it may come in by itself. `enter(agent, args, signal)` lets it in and says who is there. */
export function offerEntry(ctx, { offers, enter }) {
  const offered = new WeakMap(); // agent -> what holds its entry
  const offer = agent => {
    if (offered.has(agent) || !ordinary(ctx, agent) || !offers(agent)) return;
    offered.set(agent, agent.ctx.plugin({ name: 'dsh-go-hive-entry', inject: ['tools'], apply(scope) {
      scope.tools.register({
        ...HIVE_ENTRY, host: 'independent',
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        isConcurrencySafe: () => false,
        execute: (args, { agent: caller, signal }) => enter(caller, args, signal),
      });
    } }));
  };
  ctx.on('agent/created', ({ agent }) => offer(agent));
  ctx.on('agent-preset/selected', (id, preset) => {
    const agent = ctx.get('agents')?.get(id);
    if (preset === COMPANION) void offered.get(agent)?.dispose();
  });
}

/** Whether it came in through the entry before, from all DSH has kept of it, also what was compacted away. What it
 * has from the conversation it was forked from was not its own doing. */
export function entered(session) {
  const calls = new Set();
  return session.snapshotEvents().slice(session.inheritedEventCount ?? 0).some(({ type, data }) => {
    if (type === 'tool/call' && data.name === HIVE_ENTRY.name) calls.add(data.callId);
    return type === 'tool/result' && calls.has(data.message.toolCallId) && !data.message.isError
      && data.message.content.some(({ text }) => text?.startsWith(IN));
  });
}

/** The position before the turn it is in: what the person just asked for can be quoted to the others. */
export const turnStart = session => session.snapshotEvents().findLast(({ type }) => type === 'turn/start')?.seq ?? -1;

/** The answer to one that is not to come in now: it only hides itself or stops that, or it is hidden. */
export async function aside(peers, key, args, signal) {
  if (args?.private) return peers.call(key, 'private', { off: args.private === 'off', quote: args.quote }, signal);
  // A fork of a private one is private too, which shows only once it was looked up.
  await peers.past?.know([key]);
  if (!peers.past?.hidden(key)) return undefined;
  if (!args?.quote) return HIDDEN;
  // Throws unless the person asked for it; the others still do not see it.
  await peers.past.check(key, 'send', { quote: args.quote });
  return undefined;
}

/** What one that has just come in is told: who is there, and plainly so when nobody is. */
export async function welcome(peers, key, signal) {
  const list = await peers.call(key, 'peers', {}, signal);
  const { agents, sessions } = await peers.around({ passive: true }), own = key.split('/')[0];
  const far = peers.others?.agents() ?? [], away = peers.others?.away?.() ?? [];
  const lines = [`${IN} From your next step on you have the tools peers and peers_…, such as peers_send.`];
  if (far.length === 0) lines.push('No other device is connected.');
  if (away.length > 0) lines.push(`Known, but out of reach now: ${away.map(({ name }) => name).join(', ')}. Nothing can be sent there until they are back; tell the person if they meant one of these.`);
  if (far.length === 0 && agents.every(({ id }) => id === own) && sessions.every(session => session.key === key)) {
    lines.push('There is nobody else to talk to: no other agent was found on this machine either. You can only start a new DSH conversation here.');
  }
  return [...lines, '', list].join('\n');
}

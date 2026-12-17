// The sending side's checks for peer_send and peer_reply. They run when the agent calls,
// and again after a person approves, since the pairing, the allow list or the limits may
// change while the person decides.

import { allows, parseTarget } from "./allow.ts";
import { receivedBy, sentBy } from "./agents.ts";
import { conflict, denied, invalid, limit, notFound } from "./errors.ts";
import { HOURLY, LOOP, REPLY_MS, WAITING_OUT } from "./limits.ts";
import { expireOut } from "./outbox.ts";
import { flowing, pairById } from "./pairing.ts";
import { textProblem } from "./text.ts";
import { loopReached, markApproved, turnKey } from "./turns.ts";
import { newId } from "./ids.ts";
import type { Agent, InMsg, OutMsg, Pair, State } from "./state.ts";

export interface Target {
  pair: Pair;
  remote: string;
}

const notAllowed = () =>
  denied(
    "not one of the agents you may write to: call peer_agents for the list",
  );

/** `machine/agent` as this agent may write to it. */
export function resolveTarget(s: State, a: Agent, to: string): Target {
  let parsed;
  try {
    parsed = parseTarget(to);
  } catch {
    throw notAllowed();
  }
  const pair = s.pairs.find((p) => p.name === parsed.machine);
  if (!pair || !allows(a, pair.pairId, parsed.agent)) throw notAllowed();
  return { pair, remote: parsed.agent };
}

/** The incoming message this agent answers, and where the answer goes. */
/** Whether a message in the inbox can still be answered: once, within REPLY_MS of arriving. */
export const canReply = (m: InMsg, now: number): boolean =>
  m.kind === "msg" && !m.answeredBy && Date.parse(m.at) >= now - REPLY_MS;

/** An update asked for one approval before the next message to this peer (migrate.ts). */
export const askedFirst = (a: Agent, t: Target): boolean =>
  a.askFirst?.[turnKey(t.pair.pairId, t.remote)] === true;

/**
 * Why a message takes no second answer, with what became of the first where that changes
 * what to do. A message takes one answer, even one that never went (the pairing was paused or
 * revoked, the allow removed, or an update came first): nothing is answered or sent again by
 * itself.
 */
function answeredAlready(s: State, a: Agent, answerId: string): string {
  const said = "you already answered that message";
  const m = s.outbox.find((o) => o.id === answerId && sentBy(a, o));
  if (!m) return said;
  const newMessage =
    "A message takes one answer. If the answer is still needed, write it again with peer_send: it goes as a new message, not linked as a reply";
  if (m.status === "unsent" || (m.status === "expired" && !m.handed))
    return `${said}, but that answer (${m.id}) never left this machine (${m.status}). ${newMessage}`;
  if (m.status === "in-flight" || (m.status === "expired" && m.handed))
    return `${said}; that answer (${m.id}) may have arrived (${m.status}). Do not write it again before the user has checked with the other side. ${newMessage}`;
  if (m.status === "queued")
    return `${said}; that answer (${m.id}) still waits to be taken or confirmed`;
  return said;
}

export function replyTarget(
  s: State,
  a: Agent,
  messageId: string,
  now: number = Date.now(),
): { msg: InMsg; target: Target } {
  const msg = s.inbox.find((m) => m.id === messageId && receivedBy(a, m));
  if (!msg) throw notFound("no message with that message_id in your inbox");
  if (msg.kind !== "msg")
    throw invalid("that message is itself a reply; write again with peer_send");
  if (msg.answeredBy) throw conflict(answeredAlready(s, a, msg.answeredBy));
  if (!canReply(msg, now))
    throw conflict(
      "that message arrived more than 7 days ago and can no longer be answered; write again with peer_send",
    );
  const pair = pairById(s, msg.pairId);
  if (!pair) throw conflict("the pairing that message came over is gone");
  if (!allows(a, pair.pairId, msg.from)) throw notAllowed();
  return { msg, target: { pair, remote: msg.from } };
}

/** Everything but the loop stop, which asks for a person instead of refusing. */
export function checkSend(
  s: State,
  a: Agent,
  t: Target,
  text: string,
  now: number,
): void {
  const problem = textProblem(text);
  if (problem) throw invalid(problem);
  if (!flowing(t.pair))
    throw conflict(
      `the pairing with ${t.pair.name} is not on at both ends now`,
    );
  expireOut(s, now);
  const hour = now - 3600_000;
  const sent = s.outbox.filter(
    (m) =>
      sentBy(a, m) &&
      m.pairId === t.pair.pairId &&
      m.to === t.remote &&
      Date.parse(m.at) > hour,
  ).length;
  if (sent >= HOURLY)
    throw limit(`at most ${HOURLY} messages an hour to one agent`);
  const waiting = s.outbox.filter(
    (m) => sentBy(a, m) && m.status === "queued",
  ).length;
  if (waiting >= WAITING_OUT)
    throw limit(
      `${WAITING_OUT} of your messages still wait to be taken; the other machine may be unreachable. Do not queue more; tell the user`,
    );
}

/** Whether this message needs a person: always, unless auto-approve is on and no loop stop. */
export const needsApproval = (s: State, a: Agent, t: Target): boolean =>
  !a.autoApprove ||
  askedFirst(a, t) ||
  loopReached(s, a, t.pair.pairId, t.remote);

export const loopMessage = () =>
  `you and that agent have written ${LOOP} times without a person approving a message`;

export function queueOut(
  s: State,
  a: Agent,
  t: Target,
  opts: { text: string; reply?: InMsg; approved: boolean },
  now: number,
): OutMsg {
  const m: OutMsg = {
    seq: s.nextSeq++,
    id: newId(),
    agent: a.name,
    agentId: a.id,
    pairId: t.pair.pairId,
    machine: t.pair.name,
    to: t.remote,
    kind: opts.reply ? "reply" : "msg",
    ...(opts.reply ? { replyTo: opts.reply.itemId } : {}),
    text: opts.text,
    at: new Date(now).toISOString(),
    status: "queued",
    approved: opts.approved,
  };
  s.outbox.push(m);
  if (opts.reply) opts.reply.answeredBy = m.id;
  if (opts.approved) markApproved(a, t.pair.pairId, t.remote, m.seq);
  return m;
}

export interface PeerView {
  to: string;
  machine: string;
  agent: string;
  /** The pairing is on at both ends. */
  flowing: boolean;
  /** The other machine says that agent allows this one. */
  mutual: boolean;
}

export function peerAgents(s: State, a: Agent): PeerView[] {
  const out: PeerView[] = [];
  for (const x of a.allow) {
    const p = pairById(s, x.pairId);
    if (!p) continue;
    out.push({
      to: `${p.name}/${x.agent}`,
      machine: p.name,
      agent: x.agent,
      flowing: flowing(p),
      mutual: p.directory.some(
        (d) => d.agent === x.agent && d.allows.includes(a.name),
      ),
    });
  }
  return out;
}

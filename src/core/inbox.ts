// What arrives for this machine's agents. Delivery checks this side's own rules, which
// the sending machine cannot change: the agent exists and allows the sender, the text
// fits, a reply answers a message of ours once, and the rate, waiting and loop limits.

import {
  HOURLY,
  INBOX_PAGE,
  KEEP_MS,
  KEEP_PER_AGENT,
  WAITING_IN,
} from "./limits.ts";
import { allows } from "./allow.ts";
import { receivedBy, sentBy } from "./agents.ts";
import { newId } from "./ids.ts";
import { keepTime, lastHour } from "./rate.ts";
import type { RefusalCode } from "./reasons.ts";
import { textProblem } from "./text.ts";
import { adoptableOut, NOBODY } from "./migrate.ts";
import { carryPruned, loopReached } from "./turns.ts";
import { mayHaveArrived, type WireItem } from "./outbox.ts";
import type { Agent, InMsg, Pair, State } from "./state.ts";

export type Delivery =
  { ok: true } | { ok: false; code: RefusalCode; retry?: boolean };

export const unread = (s: State, a: Agent): number =>
  s.inbox.filter((m) => receivedBy(a, m) && !m.read).length;

/**
 * Takes one item, or says why not. `behind`: an earlier one between the same two agents
 * waits (`not-yet`), so this one may not be taken before it: refused for now if nothing else
 * refuses it.
 */
export function deliver(
  s: State,
  p: Pair,
  it: WireItem,
  now: number,
  behind = false,
): Delivery {
  const a = s.agents.find((x) => x.name === it.to);
  if (!a || !allows(a, p.pairId, it.from))
    return { ok: false, code: "not-open" };
  const problem = textProblem(it.text);
  if (problem) return { ok: false, code: "bad-text" };
  let replyTo: string | undefined;
  let answered: { answered?: boolean } | undefined;
  if (it.kind === "reply") {
    // A reply answers something this agent sent that agent, once: a message still kept, or
    // what is left of it once removed (a reply link).
    const orig =
      s.outbox.find(
        (m) =>
          m.id === it.replyTo &&
          m.pairId === p.pairId &&
          sentBy(a, m) &&
          m.to === it.from &&
          // Only one that may have reached that side (handed over, not refused there).
          mayHaveArrived(m),
      ) ??
      s.replyLinks?.find(
        (l) =>
          l.id === it.replyTo &&
          l.pairId === p.pairId &&
          l.agentId === a.id &&
          l.to === it.from &&
          l.until >= now,
      );
    if (!orig) {
      // Its message is from before the update and waits for the user to adopt it
      // (`courier agent adopt`): not yet, rather than never. The other side tries again
      // until its own 24 hours are up. One whose agent of that name was removed after the
      // update can no longer be adopted, so it takes no reply.
      const waiting = s.outbox.find(
        (m) =>
          m.id === it.replyTo &&
          m.pairId === p.pairId &&
          adoptableOut(m, a.name) &&
          m.to === it.from &&
          mayHaveArrived(m),
      );
      if (!waiting) return { ok: false, code: "not-a-reply" };
      // One already answered before the update takes no reply, adopted or not.
      return waiting.answered
        ? { ok: false, code: "already-answered" }
        : { ok: false, code: "not-yet", retry: true };
    }
    if (
      orig.answered ||
      s.inbox.some(
        (m) => receivedBy(a, m) && m.kind === "reply" && m.replyTo === orig.id,
      )
    )
      return { ok: false, code: "already-answered" };
    replyTo = orig.id;
    answered = orig;
  }
  if (lastHour(s, a, "in", p.pairId, it.from, now) >= HOURLY)
    return { ok: false, code: "hourly", retry: true };
  if (unread(s, a) >= WAITING_IN)
    return {
      ok: false,
      code: "unread",
      retry: true,
    };
  if (loopReached(s, a, p.pairId, it.from))
    return {
      ok: false,
      code: "loop",
      retry: true,
    };
  // Last, so that one refused for good is told so at once, whether or not it would wait.
  if (behind) return { ok: false, code: "waits-behind", retry: true };
  const m: InMsg = {
    seq: s.nextSeq++,
    id: newId(),
    itemId: it.id,
    agent: a.name,
    agentId: a.id,
    pairId: p.pairId,
    machine: p.name,
    from: it.from,
    kind: it.kind,
    ...(replyTo ? { replyTo } : {}),
    text: it.text,
    sentAt: it.at,
    at: new Date(now).toISOString(),
  };
  s.inbox.push(m);
  if (answered) answered.answered = true;
  return { ok: true };
}

/** One page of the inbox after the cursor (default: what the agent has not been handed). */
export function readInbox(
  s: State,
  a: Agent,
  cursor: number | undefined,
): { messages: InMsg[]; cursor: number; more: boolean } {
  const mine = s.inbox.filter((m) => receivedBy(a, m));
  // Without a cursor: what has not been handed out yet. With one: everything after it; a
  // cursor beyond the newest number reads nothing and skips nothing.
  const after =
    cursor === undefined ? undefined : Math.min(cursor, s.nextSeq - 1);
  const all = mine.filter((m) =>
    after === undefined ? !m.read : m.seq > after,
  );
  const messages = all.slice(0, INBOX_PAGE);
  // Only what is handed out now counts as read.
  for (const m of messages) m.read = true;
  const last =
    messages.at(-1)?.seq ?? after ?? Math.max(0, ...mine.map((m) => m.seq));
  return { messages, cursor: last, more: all.length > messages.length };
}

/** Read messages older than KEEP_MS go, and beyond KEEP_PER_AGENT per agent. Unread stay. */
export function pruneIn(s: State, now: number): void {
  const kept: InMsg[] = [];
  const count = new Map<string, number>();
  for (let i = s.inbox.length - 1; i >= 0; i--) {
    const m = s.inbox[i]!;
    // Unread stays while its agent exists. One an update could not tie to an agent stays
    // unread on disk (nobody can read it) while an agent of its name exists, so an update
    // never deletes what was not read; it goes when that name is removed.
    // Messages from before an update that nobody adopted count per name they name.
    const owner =
      m.agentId === NOBODY ? `${NOBODY}:${m.agent}` : (m.agentId ?? m.agent);
    const isUnread =
      !m.read &&
      (s.agents.some((x) => receivedBy(x, m)) ||
        (m.agentId === NOBODY && s.agents.some((x) => x.name === m.agent)));
    const n = count.get(owner) ?? 0;
    if (
      !isUnread &&
      (Date.parse(m.at) < now - KEEP_MS || n >= KEEP_PER_AGENT)
    ) {
      carryPruned(s, { dir: "in", msg: m });
      keepTime(s, { dir: "in", msg: m }, now);
      continue;
    }
    count.set(owner, n + 1);
    kept.push(m);
  }
  s.inbox = kept.toReversed();
}

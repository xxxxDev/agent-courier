// The loop stop. Two agents may write back and forth LOOP times; then they stop until a
// person approves a message between them. An approval (an answered elicitation, not
// auto-approve) restarts the count.

import { LOOP } from "./limits.ts";
import type { Agent, InMsg, OutMsg, State } from "./state.ts";
import { receivedBy, sentBy } from "./agents.ts";

export const turnKey = (pairId: string, remote: string) =>
  `${pairId}/${remote}`;

/** Messages between a local agent and one remote agent since a person last approved one. */
export function turns(
  s: State,
  a: Agent,
  pairId: string,
  remote: string,
): number {
  const key = turnKey(pairId, remote);
  const since = a.approvedSeq[key] ?? 0;
  const inbound = s.inbox.filter(
    (m) =>
      receivedBy(a, m) &&
      m.pairId === pairId &&
      m.from === remote &&
      m.seq >= since,
  ).length;
  const outbound = s.outbox.filter(
    (m) =>
      sentBy(a, m) &&
      m.pairId === pairId &&
      m.to === remote &&
      countsOut(m.status) &&
      m.seq >= since,
  ).length;
  return inbound + outbound + (a.carried?.[key] ?? 0);
}

/** Whether an outbox message counts toward the loop stop. */
const countsOut = (status: OutMsg["status"]) =>
  status === "queued" || status === "in-flight" || status === "delivered";

/**
 * Called for each message pruning removes: if it counted toward the loop stop (it came or
 * went since the last approval), the count keeps it, so pruning never starts it again.
 */
export function carryPruned(
  s: State,
  m: { dir: "in"; msg: InMsg } | { dir: "out"; msg: OutMsg },
): void {
  const a =
    m.dir === "in"
      ? s.agents.find((x) => receivedBy(x, m.msg))
      : s.agents.find((x) => sentBy(x, m.msg));
  if (!a) return;
  if (m.dir === "out" && !countsOut(m.msg.status)) return;
  const key = turnKey(m.msg.pairId, m.dir === "in" ? m.msg.from : m.msg.to);
  if (m.msg.seq < (a.approvedSeq[key] ?? 0)) return;
  a.carried = { ...a.carried, [key]: (a.carried?.[key] ?? 0) + 1 };
}

export const loopReached = (
  s: State,
  a: Agent,
  pairId: string,
  remote: string,
) => turns(s, a, pairId, remote) >= LOOP;

/** A person approved this message between the two: the count starts again from it. */
export function markApproved(
  a: Agent,
  pairId: string,
  remote: string,
  seq: number,
): void {
  a.approvedSeq[turnKey(pairId, remote)] = seq;
  if (a.carried) delete a.carried[turnKey(pairId, remote)];
  if (a.askFirst) delete a.askFirst[turnKey(pairId, remote)];
}

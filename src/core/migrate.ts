// State from 2026.12.10 and earlier: agents without an id, messages that name only their
// agent. A name may have been removed and made again in between, and nothing in such a file
// tells the agents of one name apart. So the update trusts none of it:
//
// - An agent without an id gets one and its token stops working. The user makes a new one
//   with `courier agent token <name>` and gives it to the client again. Name, allow list and
//   auto-approve stay.
// - An idempotency key used before the update (no agent id in the ledger) stays used until
//   it lapses, but shows nothing: a retry with it sends nothing and gets no message_id or
//   status (ledger.ts). Adopting does not change that.
// - A message without its agent's id, sent or received, belongs to no agent: none lists it,
//   counts it, reads it or takes a reply to it. A sent message still waiting is settled as
//   unsent (or in flight, if it was handed over: a receipt still settles it).
// - The user gives the messages of a name to the agent now holding it with `courier agent
//   adopt <name>`, or leaves them.
//
// The same holds item by item for a current file that an older release wrote to in between
// (a downgrade and an update again): what already has an id keeps it and stays trusted.
//
// Run on every read until the result is written back. Ids, owners and statuses come out the
// same on every read of the same file, so a failed write and a retry change nothing of
// them (only the time shown as the outcome of a settled message is the time of the read).

import { createHash } from "node:crypto";
import { abandon } from "./outbox.ts";
import { turnKey } from "./turns.ts";
import type { Agent, OutMsg, State } from "./state.ts";

/** Marks a message from before the update that no agent has adopted. */
export const NOBODY = "legacy:nobody";

export function upgradeLegacy(s: State, now: number): void {
  for (const a of s.agents) {
    if (typeof a.id === "string") continue;
    // From its token hash: random per agent made (an older release always stored one), and
    // the same on every read of this file. An agent made again, by any release, has another
    // token and so another id.
    a.id = `legacy:${createHash("sha256").update(a.tokenHash).digest("hex").slice(0, 32)}`;
    a.tokenHash = "";
    a.newToken = true;
  }
  // Where an untrusted message counted toward the loop stop, the agent of its name asks a
  // person before its next send to that peer.
  const askFirst = (
    name: string,
    pairId: string,
    peer: string,
    seq: number,
  ) => {
    const a = s.agents.find((x) => x.name === name);
    if (!a) return;
    const key = turnKey(pairId, peer);
    if (seq >= (a.approvedSeq[key] ?? 0))
      a.askFirst = { ...a.askFirst, [key]: true };
  };
  for (const m of s.outbox) {
    if (m.agentId !== undefined) continue;
    m.agentId = NOBODY;
    if (
      m.status === "queued" ||
      m.status === "in-flight" ||
      m.status === "delivered"
    )
      askFirst(m.agent, m.pairId, m.to, m.seq);
    abandon(m, "agent-courier was updated before it went", now);
  }
  for (const m of s.inbox) {
    if (m.agentId !== undefined) continue;
    m.agentId = NOBODY;
    askFirst(m.agent, m.pairId, m.from, m.seq);
    // A reply answers its message once, whoever gets them later.
    if (m.kind !== "reply") continue;
    const orig =
      s.outbox.find(
        (o) =>
          o.id === m.replyTo &&
          o.pairId === m.pairId &&
          o.to === m.from &&
          o.kind === "msg",
      ) ??
      s.replyLinks?.find(
        (l) => l.id === m.replyTo && l.pairId === m.pairId && l.to === m.from,
      );
    if (orig) orig.answered = true;
  }
}

/**
 * A sent message from before the update that the agent of this name may still adopt: not one
 * whose agent of that name was removed after the update (removeAgent retires those).
 */
export const adoptableOut = (m: OutMsg, name: string): boolean =>
  m.agentId === NOBODY && m.agent === name && m.retired !== true;

/**
 * Gives the messages from before the update that name this agent to it: the user says this
 * agent is the one they were for. The approval asked for in their place stays: some of them
 * may be gone by now and no longer count.
 */
export function adopt(s: State, a: Agent): { sent: number; received: number } {
  let sent = 0;
  let received = 0;
  for (const m of s.outbox)
    if (adoptableOut(m, a.name)) {
      m.agentId = a.id;
      sent++;
    }
  for (const m of s.inbox)
    if (m.agentId === NOBODY && m.agent === a.name) {
      m.agentId = a.id;
      received++;
    }
  return { sent, received };
}

/** Messages from before the update that name this agent and wait to be adopted. */
export const unadopted = (s: State, name: string): number =>
  s.outbox.filter((m) => adoptableOut(m, name)).length +
  s.inbox.filter((m) => m.agentId === NOBODY && m.agent === name).length;

/** What the user still has to do for this agent after the update from 2026.12.10 or earlier. */
export function updateNotes(s: State, a: Agent): string[] {
  const notes: string[] = [];
  if (a.newToken)
    notes.push(
      `its token stopped working with the update: make a new one with courier agent token ${a.name}`,
    );
  const n = unadopted(s, a.name);
  if (n)
    notes.push(
      `${n} messages from before the update name ${a.name} and belong to no agent: courier agent adopt ${a.name} gives them to it`,
    );
  return notes;
}

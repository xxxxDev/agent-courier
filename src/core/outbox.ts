// What this machine's agents sent: queued until the other side takes it, then delivered,
// refused, expired or unsent. Each exchange leases what it carries, so a lost answer
// sends it again; the other side drops repeats by id.

import { remoteReason } from "./reasons.ts";
import {
  BATCH_BYTES,
  EXPIRE_MS,
  ITEM_BYTES,
  KEEP_MS,
  KEEP_PER_AGENT,
  LEASE_MS,
  MAX_ITEMS,
  REPLY_LINK_MS,
} from "./limits.ts";
import { NOBODY } from "./migrate.ts";
import { allows } from "./allow.ts";
import { sentBy } from "./agents.ts";
import { keepTime } from "./rate.ts";
import { carryPruned } from "./turns.ts";
import type { OutMsg, OutStatus, Refusal, State } from "./state.ts";

export interface WireItem {
  id: string;
  pairId: string;
  kind: "msg" | "reply";
  from: string;
  to: string;
  replyTo?: string;
  at: string;
  text: string;
}

export function settleOut(
  m: OutMsg,
  status: OutStatus,
  reason: string | null,
  now: number,
): void {
  m.status = status;
  m.resultAt = new Date(now).toISOString();
  delete m.leaseUntil;
  if (reason) m.reason = reason.slice(0, 200);
  else delete m.reason;
}

/** Queued for EXPIRE_MS and not out on a lease: it expires. */
export function expireOut(s: State, now: number): void {
  for (const m of s.outbox) expireOne(m, now);
}

/** Settles m as expired if its time is up at `now` (its 24 hours, and any lease, are over). */
function expireOne(m: OutMsg, now: number): void {
  if (
    m.status === "queued" &&
    !((m.leaseUntil ?? 0) > now) &&
    Date.parse(m.at) < now - EXPIRE_MS
  )
    settleOut(
      m,
      "expired",
      m.handed
        ? "not confirmed within 24 hours; it may have arrived"
        : "not taken within 24 hours",
      // When it expired, not when this ran: the same on every look, whether or not the
      // cleanup wrote it yet (its 24 hours, or the end of a lease still running then).
      Math.max(Date.parse(m.at) + EXPIRE_MS, m.leaseUntil ?? 0),
    );
}

/**
 * m is no longer out (refused for now, or the call failed). If its 24 hours are over, it
 * expires as of when it stopped being out: the end of its lease, or now if that is sooner.
 * Never earlier, so an expiry shown while the lease ran does not move back.
 */
function dropLease(m: OutMsg, now: number): void {
  if (m.status !== "queued") return;
  // Without a lease it was not out: its 24 hours alone count, as for expireOut.
  const until = m.leaseUntil ?? 0;
  delete m.leaseUntil;
  if (Date.parse(m.at) < now - EXPIRE_MS)
    settleOut(
      m,
      "expired",
      m.handed
        ? "not confirmed within 24 hours; it may have arrived"
        : "not taken within 24 hours",
      Math.max(Date.parse(m.at) + EXPIRE_MS, Math.min(now, until)),
    );
}

/**
 * Whether a sent message may have reached the other side, so a reply to it can be real:
 * handed over and not refused there for good. One still waiting for its receipt, in flight,
 * expired without one, or delivered may have; one never handed over, or refused, has not.
 */
export const mayHaveArrived = (m: OutMsg): boolean =>
  m.kind === "msg" &&
  m.handed === true &&
  m.status !== "refused" &&
  m.status !== "unsent";

/**
 * A queued message that will not go any more. If it was never handed over, it is unsent.
 * If it was (it may be out right now, or its answer was lost), it is in flight: it will
 * not go again, but a later receipt still settles it.
 */
export function abandon(m: OutMsg, why: string, now: number): void {
  if (m.status !== "queued") return;
  if (m.handed) {
    m.status = "in-flight";
    m.reason = `${why} while it was on its way; it may have arrived`.slice(
      0,
      200,
    );
    m.resultAt = new Date(now).toISOString();
    delete m.leaseUntil;
  } else settleOut(m, "unsent", why, now);
}

/** The pairing paused or gone: what waited for it will not go. */
export function closePair(
  s: State,
  pairId: string,
  why: string,
  now: number,
): void {
  for (const m of s.outbox) if (m.pairId === pairId) abandon(m, why, now);
}

export const toWire = (m: OutMsg): WireItem => ({
  id: m.id,
  pairId: m.pairId,
  kind: m.kind,
  from: m.agent,
  to: m.to,
  ...(m.replyTo ? { replyTo: m.replyTo } : {}),
  at: m.at,
  text: m.text,
});

/** One local agent to one remote agent: their messages keep their order. */
const orderKey = (m: OutMsg) => `${m.agent}\u0000${m.to}`;

/**
 * What goes out now for this pairing, up to `budget` bytes and MAX_ITEMS items (the other
 * side refuses a bigger envelope), each leased for LEASE_MS. One that may no longer go (the
 * agent gone, the allow taken back) is abandoned.
 *
 * Order: messages the other side refused for now go after the others, so they cannot hold
 * back the rest of the queue; with room left they are tried again in the same round.
 * Between one local agent and one remote agent the order stays: once one of theirs is
 * deferred, still out on its lease, or does not fit this round, the later ones wait behind it.
 */
export function collect(
  s: State,
  pairId: string,
  now: number,
  budget = BATCH_BYTES,
): WireItem[] {
  expireOut(s, now);
  const ready: OutMsg[] = [];
  const later: OutMsg[] = [];
  const deferredKeys = new Set<string>();
  // An earlier one still out on its lease (its answer may have been lost) holds the later
  // ones between the same two agents back, so they cannot arrive before it.
  const leasedKeys = new Set<string>();
  for (const m of s.outbox) {
    if (m.pairId !== pairId || m.status !== "queued") continue;
    if ((m.leaseUntil ?? 0) > now) {
      leasedKeys.add(orderKey(m));
      continue;
    }
    if (leasedKeys.has(orderKey(m))) continue;
    const a = s.agents.find((x) => sentBy(x, m));
    if (!allows(a, pairId, m.to)) {
      abandon(m, "the agent was closed to that agent", now);
      continue;
    }
    if (m.deferred || deferredKeys.has(orderKey(m))) {
      deferredKeys.add(orderKey(m));
      later.push(m);
    } else ready.push(m);
  }
  const items: WireItem[] = [];
  const held = new Set<string>();
  let bytes = 2;
  for (const m of [...ready, ...later]) {
    if (held.has(orderKey(m))) continue;
    const it = toWire(m);
    const size = Buffer.byteLength(JSON.stringify(it)) + 1;
    if (size > ITEM_BYTES) {
      settleOut(m, "refused", "too large to send", now);
      continue;
    }
    if (bytes + size > budget || items.length >= MAX_ITEMS) {
      held.add(orderKey(m));
      continue;
    }
    bytes += size;
    m.leaseUntil = now + LEASE_MS;
    m.handed = true;
    items.push(it);
  }
  return items;
}

export type Settled = { id: string; ok: true } | ({ ok: false } & Refusal);

/** The other side's receipts: delivered, refused for good, or refused for now (stays queued). */
export function settleReceipts(
  s: State,
  pairId: string,
  list: Settled[],
  now: number,
): void {
  for (const r of list) {
    const m = s.outbox.find((x) => x.id === r.id && x.pairId === pairId);
    // A receipt counts only for a message that was handed over: one never handed over cannot
    // have arrived, whatever a receipt says. An expired one that was handed over "may have
    // arrived": its receipt says which.
    if (!m || m.handed !== true) continue;
    if (
      m.status !== "queued" &&
      m.status !== "in-flight" &&
      m.status !== "expired"
    )
      continue;
    if (r.ok) settleOut(m, "delivered", null, now);
    else if (r.retry) {
      dropLease(m, now);
      if (m.status !== "queued") continue;
      m.deferred = true;
      m.reason = remoteReason(r.code);
    } else settleOut(m, "refused", remoteReason(r.code), now);
  }
}

/** The exchange failed: what it carried may go again at once. */
export function release(
  s: State,
  pairId: string,
  ids: string[],
  now: number,
): void {
  for (const id of ids) {
    const m = s.outbox.find((x) => x.id === id && x.pairId === pairId);
    if (m) dropLease(m, now);
  }
}

export interface OutView {
  message_id: string;
  to: string;
  kind: "msg" | "reply";
  status: OutStatus;
  reason?: string;
  at: string;
  result_at?: string;
}

export const outView = (m: OutMsg): OutView => ({
  message_id: m.id,
  to: `${m.machine}/${m.to}`,
  kind: m.kind,
  status: m.status,
  ...(m.reason ? { reason: m.reason } : {}),
  at: m.at,
  ...(m.resultAt ? { result_at: m.resultAt } : {}),
});

/** Settled messages older than KEEP_MS go, and beyond KEEP_PER_AGENT per agent. */
export function pruneOut(s: State, now: number): void {
  const kept: OutMsg[] = [];
  const count = new Map<string, number>();
  for (let i = s.outbox.length - 1; i >= 0; i--) {
    const m = s.outbox[i]!;
    const n = count.get(m.agent) ?? 0;
    const old = Date.parse(m.resultAt ?? m.at) < now - KEEP_MS;
    if (m.status !== "queued" && (old || n >= KEEP_PER_AGENT)) {
      carryPruned(s, { dir: "out", msg: m });
      keepTime(s, { dir: "out", msg: m }, now);
      keepReplyLink(s, m);
      continue;
    }
    count.set(m.agent, n + 1);
    kept.push(m);
  }
  s.outbox = kept.toReversed();
  if (s.replyLinks) s.replyLinks = s.replyLinks.filter((l) => l.until >= now);
}

/** A message that may still get a reply leaves what the reply needs. */
function keepReplyLink(s: State, m: OutMsg): void {
  if (m.kind !== "msg" || m.agentId === undefined || m.agentId === NOBODY)
    return;
  // Delivered, or handed over and maybe arrived (in flight, or expired with its receipt
  // lost): the other side may answer it. The link counts from its result time; a message
  // left in flight may still arrive within a lease after that (the call that took it was
  // still out), so for it from the end of that lease.
  if (!mayHaveArrived(m) || m.answered) return;
  (s.replyLinks ??= []).push({
    id: m.id,
    agentId: m.agentId,
    pairId: m.pairId,
    to: m.to,
    until:
      Date.parse(m.resultAt ?? m.at) +
      (m.status === "in-flight" ? LEASE_MS : 0) +
      REPLY_LINK_MS,
  });
}

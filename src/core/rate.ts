// The hourly limit: how many messages went from one local agent to one remote agent, or came
// the other way, in the last hour. Counted from the messages still kept, and from the times
// of those the cleanup removed within the hour (at most KEEP_PER_AGENT are kept per agent, so
// traffic with others can push them out). Each message counts once: while it is kept, or
// after. The times stay with the agent that sent or received the message (by its id): a new
// token keeps them, an agent made again under the name starts without them.

import { HOUR_MS } from "./limits.ts";
import type { Agent, InMsg, OutMsg, State } from "./state.ts";
import { receivedBy, sentBy } from "./agents.ts";
import { turnKey } from "./turns.ts";

export type Direction = "in" | "out";

/** Within the hour before `now`; one exactly an hour old no longer counts. */
const recent = (at: number, now: number) => at > now - HOUR_MS;

const rateKey = (dir: Direction, pairId: string, remote: string) =>
  `${dir}:${turnKey(pairId, remote)}`;

/** Sent: by when they were queued here. Received: by when they arrived here. */
export function lastHour(
  s: State,
  a: Agent,
  dir: Direction,
  pairId: string,
  remote: string,
  now: number,
): number {
  const kept =
    dir === "out"
      ? s.outbox.filter(
          (m) => sentBy(a, m) && m.pairId === pairId && m.to === remote,
        )
      : s.inbox.filter(
          (m) => receivedBy(a, m) && m.pairId === pairId && m.from === remote,
        );
  const removed = a.recent?.[rateKey(dir, pairId, remote)] ?? [];
  return (
    kept.filter((m) => recent(Date.parse(m.at), now)).length +
    removed.filter((at) => recent(at, now)).length
  );
}

/** Called for each message the cleanup removes: its time stays until it is an hour old. */
export function keepTime(
  s: State,
  m: { dir: "in"; msg: InMsg } | { dir: "out"; msg: OutMsg },
  now: number,
): void {
  const at = Date.parse(m.msg.at);
  if (!recent(at, now)) return;
  const a =
    m.dir === "in"
      ? s.agents.find((x) => receivedBy(x, m.msg))
      : s.agents.find((x) => sentBy(x, m.msg));
  if (!a) return;
  const key = rateKey(
    m.dir,
    m.msg.pairId,
    m.dir === "in" ? m.msg.from : m.msg.to,
  );
  a.recent = { ...a.recent, [key]: [...(a.recent?.[key] ?? []), at] };
}

/** Removes the times that are an hour old. */
export function pruneTimes(s: State, now: number): void {
  for (const a of s.agents) {
    if (!a.recent) continue;
    const left = Object.entries(a.recent)
      .map(([k, times]) => [k, times.filter((at) => recent(at, now))] as const)
      .filter(([, times]) => times.length > 0);
    if (left.length) a.recent = Object.fromEntries(left);
    else delete a.recent;
  }
}

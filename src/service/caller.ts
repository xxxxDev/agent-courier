// The calling side's loop: for each pairing this machine calls, one exchange every 15 to
// 20 s, sooner when an agent queued something, backing off up to 5 min while it fails, each
// pairing on its own. The state is locked to prepare the call and to take the answer, never
// across the call.

import {
  failCall,
  finishCall,
  prepareCall,
  ExchangeError,
} from "../core/exchange.ts";
import { BACKOFF_MAX_MS, POLL_MS } from "../core/limits.ts";
import type { Store, Transport } from "../core/state.ts";
import type { Call } from "../transport/index.ts";

export type CallFor = (t: Transport) => Call;

/** The calling pairings, by id. */
const callingPairs = (store: Store): string[] =>
  store
    .read()
    .pairs.filter((p) => p.role === "caller" && p.transport)
    .map((p) => p.pairId);

/**
 * One exchange with one calling pairing: true if it went through, false if it failed, null
 * if the pairing is gone or calls no more.
 */
export async function exchangeOne(
  store: Store,
  pairId: string,
  callFor: CallFor,
  log: (l: string) => void,
): Promise<boolean | null> {
  const prepared = store.update((s) => {
    const p = s.pairs.find((x) => x.pairId === pairId);
    if (!p?.transport) return null;
    return {
      ...prepareCall(s, p, store.now()),
      transport: p.transport,
      name: p.name,
      remoteMachineId: p.remoteMachineId,
    };
  });
  if (!prepared) return null;
  try {
    const answer = await callFor(prepared.transport)(prepared.payload);
    const r = store.update((s) =>
      finishCall(s, pairId, answer, store.now(), prepared.fresh, {
        remoteMachineId: prepared.remoteMachineId,
        sent: prepared.sent,
      }),
    );
    if (r === "gone")
      log(`${prepared.name}: the other machine no longer has this pairing`);
    return true;
  } catch (err) {
    const message =
      err instanceof ExchangeError
        ? err.message
        : String((err as Error).message ?? err);
    store.update((s) =>
      failCall(s, pairId, prepared.sent, message, store.now()),
    );
    log(`${prepared.name}: exchange failed: ${message}`);
    return false;
  }
}

/** One exchange with each calling pairing, one after another. Returns how many failed. */
export async function callerRound(
  store: Store,
  callFor: CallFor,
  log: (l: string) => void,
): Promise<number> {
  let failures = 0;
  for (const pairId of callingPairs(store))
    if ((await exchangeOne(store, pairId, callFor, log)) === false) failures++;
  return failures;
}

/** At most this many exchanges at the same time. */
const PARALLEL = 4;

interface Slot {
  /** When it is due (ms, Date.now). */
  due: number;
  failures: number;
  running: boolean;
  /** Something was queued while it ran: go again soon. */
  again: boolean;
  /**
   * When its last exchange started. Among pairings due at the same time, the one that
   * waited longest goes first.
   */
  lastStart: number;
}

/**
 * Each calling pairing on its own schedule: one exchange every 15 to 20 s, 2 s after one of
 * its agents queued something, and while it fails, backing off on its own up to 5 min.
 * At most PARALLEL exchanges run at once and one pairing never runs twice at once. When a
 * lane frees, the pairing that has been due longest goes next, so every pairing gets its
 * turn however busy the others are. The list of pairings is read again every polling
 * interval, whatever the backoff of others, and a new pairing is due at once.
 */
export class CallerLoop {
  readonly #store: Store;
  readonly #callFor: CallFor;
  readonly #log: (l: string) => void;
  readonly #poll: readonly [number, number];
  readonly #slots = new Map<string, Slot>();
  readonly #inFlight = new Set<Promise<void>>();
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  /** When to read the list of pairings again. */
  #nextSync = 0;

  constructor(
    store: Store,
    callFor: CallFor,
    log: (l: string) => void,
    poll: readonly [number, number] = POLL_MS,
  ) {
    this.#store = store;
    this.#callFor = callFor;
    this.#log = log;
    this.#poll = poll;
  }

  start(): void {
    this.#sync(Date.now() + Math.min(3000, this.#poll[0]));
    this.#arm();
  }

  /**
   * Something to send over this pairing: two seconds to gather more, then an exchange, also
   * if it is backing off after failures. An earlier time already set is kept. Without a
   * pairing, every pairing.
   */
  kick(pairId?: string): void {
    if (this.#stopped) return;
    const soon = Date.now() + Math.min(2000, this.#poll[0]);
    // A pairing not known yet: read the list now. What it finds is due at once (the
    // regular read would have found it by then too), so this never puts off a first
    // exchange.
    if (pairId !== undefined && !this.#slots.has(pairId))
      this.#sync(Date.now());
    for (const [id, slot] of this.#slots) {
      if (pairId !== undefined && id !== pairId) continue;
      if (slot.running) slot.again = true;
      else slot.due = Math.min(slot.due, soon);
    }
    this.#arm();
  }

  /** Stops the loop; resolves once the exchanges in progress have finished. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await Promise.all(this.#inFlight);
  }

  /** Adds new calling pairings (due at `due`) and drops ones that are gone. */
  #sync(due: number): void {
    this.#nextSync = Date.now() + this.#base();
    let ids: string[];
    try {
      ids = callingPairs(this.#store);
    } catch (err) {
      this.#log(`exchange round failed: ${(err as Error).message}`);
      return;
    }
    for (const id of ids)
      if (!this.#slots.has(id))
        this.#slots.set(id, {
          due,
          failures: 0,
          running: false,
          again: false,
          lastStart: 0,
        });
    for (const [id, slot] of this.#slots)
      if (!ids.includes(id) && !slot.running) this.#slots.delete(id);
  }

  #base(): number {
    const [lo, hi] = this.#poll;
    return lo + Math.floor(Math.random() * (hi - lo));
  }

  /**
   * Sets the timer: for the pairing due first while a lane is free, and for the next read
   * of the list of pairings. With all lanes busy, only the next read of the list; the end
   * of a run sets it again.
   */
  #arm(): void {
    if (this.#stopped) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    let next = this.#nextSync;
    let running = 0;
    for (const slot of this.#slots.values()) if (slot.running) running++;
    if (running < PARALLEL)
      for (const slot of this.#slots.values())
        if (!slot.running) next = Math.min(next, slot.due);
    this.#timer = setTimeout(
      () => this.#tick(),
      Math.max(0, next - Date.now()),
    );
    this.#timer.unref();
  }

  #tick(): void {
    this.#timer = null;
    if (this.#stopped) return;
    if (Date.now() >= this.#nextSync) this.#sync(Date.now());
    const now = Date.now();
    let running = 0;
    for (const slot of this.#slots.values()) if (slot.running) running++;
    const ready = [...this.#slots]
      .filter(([, x]) => !x.running && x.due <= now)
      .toSorted(([, x], [, y]) => x.due - y.due || x.lastStart - y.lastStart);
    for (const [id, slot] of ready) {
      if (running >= PARALLEL) break;
      running++;
      this.#run(id, slot);
    }
    this.#arm();
  }

  #run(id: string, slot: Slot): void {
    slot.running = true;
    slot.again = false;
    slot.lastStart = Date.now();
    const done = exchangeOne(this.#store, id, this.#callFor, this.#log)
      .catch((err: unknown) => {
        this.#log(`exchange round failed: ${(err as Error).message}`);
        return false;
      })
      .then((ok) => {
        slot.running = false;
        if (ok === null) {
          this.#slots.delete(id);
          return;
        }
        slot.failures = ok ? 0 : slot.failures + 1;
        const base = this.#base();
        slot.due =
          Date.now() +
          (slot.again
            ? Math.min(2000, this.#poll[0])
            : slot.failures
              ? Math.min(BACKOFF_MAX_MS, base * 2 ** Math.min(slot.failures, 4))
              : base);
        slot.again = false;
      })
      .finally(() => {
        this.#inFlight.delete(done);
        this.#arm();
      });
    this.#inFlight.add(done);
  }
}

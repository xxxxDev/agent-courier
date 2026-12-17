// One writer at a time across processes: the service, the CLI and the forced command all
// change the same state file. Every change is a short synchronous read-modify-write, so
// the lock is held for milliseconds.
//
// Two locks, taken in this order:
//
// 1. On macOS, an exclusive lock that the system holds for an open file (O_EXLOCK) on
//    state.lock.os, a file that stays in place. The system lets it go when the process exits,
//    however it ends, so it never goes stale and is never taken over.
// 2. The lock file state.lock, "<pid> <token> <created ms>", which releases from 2026.12.10
//    and earlier also take. It is created whole (written aside, then linked in), and only
//    the process with the token removes it. It is stale only when its holder is certainly
//    gone: the process has exited, the system has restarted since, or the process id now
//    belongs to a process started after the lock was made. A lock of a live holder is
//    never taken over, however old: the caller waits, then reports that the state is busy.
//    An empty or malformed lock older than STALE_MS (left by an older release that died
//    between creating and writing it) is stale too.
//
// Taking a stale lock over, and releasing one's own, both go through an atomic rename to a
// private name and a check of what was moved: if it is not the lock that was judged, it is
// put back. On macOS only the holder of lock 1 does either, so two new processes never
// race there. Before writing, the holder checks that state.lock is still its own.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { quietly, warn } from "./files.ts";

const STALE_MS = 10_000;
/** A live holder older than this has its process id checked for reuse. */
const REUSE_CHECK_MS = 60_000;
const WAIT_MS = 5_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number) => Atomics.wait(sleeper, 0, 0, ms);

/** BSD open(2) flag: an exclusive lock on the open file. Not in fs.constants. */
const O_EXLOCK = process.platform === "darwin" ? 0x20 : undefined;

export class LockTimeoutError extends Error {}
/** The lock was taken from us while we held it: nothing was written. */
export class LockLostError extends Error {}

const read = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** When the process started (ms), or undefined if that cannot be told. */
function startedAt(pid: number): number | undefined {
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { LC_ALL: "C", PATH: "/bin:/usr/bin" },
    timeout: 2_000,
  });
  if (r.status !== 0) return undefined;
  const t = Date.parse(r.stdout.trim());
  return Number.isFinite(t) ? t : undefined;
}

export interface Holder {
  alive: (pid: number) => boolean;
  startedAt: (pid: number) => number | undefined;
  bootAt: () => number;
}
const system: Holder = {
  alive,
  startedAt,
  bootAt: () => Date.now() - uptime() * 1000,
};

/** Whether the holder of this lock content is certainly gone. */
export function isStale(
  file: string,
  content: string,
  now: number,
  h: Holder = system,
): boolean {
  const m = /^(\d+) [0-9a-f]{32} (\d+)$/.exec(content);
  if (!m) {
    try {
      return now - statSync(file).mtimeMs > STALE_MS;
    } catch {
      return false;
    }
  }
  const pid = Number(m[1]);
  const created = Number(m[2]);
  if (!h.alive(pid)) return true;
  // Made before the system started: its process is gone, whatever has the id now.
  // When the boot time cannot be read (a sandbox may refuse it), this proves nothing.
  let boot: number | undefined;
  try {
    boot = h.bootAt();
  } catch {
    boot = undefined;
  }
  if (boot !== undefined && created < boot - 1_000) return true;
  if (now - created <= REUSE_CHECK_MS) return false;
  // ps reports whole seconds.
  const started = h.startedAt(pid);
  return started !== undefined && started > created + 1_000;
}

/**
 * Moves the lock aside if it still holds `seen`. Returns true when it removed exactly that
 * lock; if the file held something else by then, that is put back and false is returned.
 */
export function breakStale(file: string, seen: string): boolean {
  const aside = `${file}.${randomBytes(8).toString("hex")}.aside`;
  try {
    renameSync(file, aside);
  } catch {
    return false;
  }
  const moved = read(aside);
  const drop = () =>
    quietly("removing a lock moved aside", () =>
      rmSync(aside, { force: true }),
    );
  if (moved === seen) {
    drop();
    return true;
  }
  try {
    linkSync(aside, file);
  } catch {
    // A new lock exists already; the one moved aside cannot go back.
  }
  drop();
  return false;
}

/**
 * Lock files this process may have failed to remove: file → its whole content. Left
 * there, they would block every later change while this process lives, so the next change
 * takes one over, but only while it still holds exactly that content.
 */
const unreleased = new Map<string, string>();

/** The lock file's content; null if there is none. Any other read error is thrown. */
function readOrGone(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Removes the lock only if it is still ours; throws if it is still there afterwards. */
function release(file: string, mine: string): void {
  // A read that fails says nothing about whose lock it is: not "someone else's". A failure
  // is tried again a few times (it may pass at once), then reported.
  for (let attempt = 0; ; attempt++) {
    let held: { content: string | null } | undefined;
    try {
      held = { content: readOrGone(file) };
    } catch {
      held = undefined;
    }
    if (held) {
      if (held.content !== mine) return;
      if (breakStale(file, mine)) return;
    }
    if (attempt >= 4)
      throw new Error(
        `${file} could not be removed; the next change takes it over`,
      );
    sleep(5 + attempt * 10);
  }
}

/** Creates the lock file with its content in one step; false if it exists. */
function create(file: string, content: string): boolean {
  const tmp = `${file}.${randomBytes(8).toString("hex")}.new`;
  writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
  try {
    linkSync(tmp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  } finally {
    quietly("removing a temporary lock file", () =>
      rmSync(tmp, { force: true }),
    );
  }
}

function busy(file: string): LockTimeoutError {
  const held = read(file);
  const pid = held === null ? undefined : /^(\d+) /.exec(held)?.[1];
  return new LockTimeoutError(
    pid === undefined
      ? `could not lock ${file}: another courier process is using the state; try again`
      : `could not lock ${file}: process ${pid} holds it; try again, or stop that process if it is stuck`,
  );
}

/** The system lock on macOS, or undefined where there is none. */
function takeOsLock(dir: string, deadline: number): number | undefined {
  if (O_EXLOCK === undefined) return undefined;
  const file = join(dir, "state.lock.os");
  const flags =
    constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK;
  for (;;) {
    try {
      return openSync(file, flags, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EAGAIN" && code !== "EWOULDBLOCK") throw err;
    }
    if (Date.now() > deadline)
      throw new LockTimeoutError(
        `could not lock ${file}: another courier process is using the state; try again`,
      );
    sleep(5 + Math.floor(Math.random() * 10));
  }
}

/**
 * Runs fn while this process holds the state. fn gets `held`, which says whether the lock
 * file is still ours: check it just before writing.
 */
export function withLock<T>(
  dir: string,
  fn: (held: () => boolean) => T,
  h: Holder = system,
): T {
  const file = join(dir, "state.lock");
  const deadline = Date.now() + WAIT_MS;
  const os = takeOsLock(dir, deadline);
  // What fn gave or threw stays the outcome: letting go of the locks afterwards cannot
  // replace it (a failure there is a warning).
  let outcome: { ok: true; value: T } | { ok: false; err: unknown } | undefined;
  try {
    const mine = `${process.pid} ${randomBytes(16).toString("hex")} ${Date.now()}`;
    while (outcome === undefined) {
      if (create(file, mine)) {
        unreleased.delete(file);
        try {
          outcome = { ok: true, value: fn(() => read(file) === mine) };
        } catch (err) {
          outcome = { ok: false, err };
        }
        try {
          release(file, mine);
        } catch (err) {
          unreleased.set(file, mine);
          warn("letting go of state.lock", err);
        }
        break;
      }
      const held = read(file);
      if (
        held !== null &&
        (unreleased.get(file) === held || isStale(file, held, Date.now(), h))
      ) {
        // breakStale removes only a lock that still holds exactly this content.
        if (breakStale(file, held)) {
          unreleased.delete(file);
          continue;
        }
        // It could not be moved aside: wait and try again, within the same deadline.
      }
      if (Date.now() > deadline) throw busy(file);
      sleep(5 + Math.floor(Math.random() * 10));
    }
  } catch (err) {
    outcome = { ok: false, err };
  } finally {
    if (os !== undefined)
      quietly("letting go of state.lock.os", () => closeSync(os));
  }
  if (!outcome.ok) throw outcome.err;
  return outcome.value;
}

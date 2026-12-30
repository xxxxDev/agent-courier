// The state of one machine, in one private file (<data dir>/state.json, 0600). The
// service, the CLI and the forced command each load it, change it under the lock and write
// it whole; nothing is kept only in a process except open approvals and unknown outcomes.

import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import {
  CommitUnknownError,
  ensurePrivateDir,
  readPrivate,
  writePrivate,
} from "./files.ts";
import { MACHINE_NAME, UUID, newId } from "./ids.ts";
import { DEFAULT_PORT } from "./limits.ts";
import { LockLostError, withLock } from "./lock.ts";
import { NOBODY, upgradeLegacy } from "./migrate.ts";

/** A sha256 token hash as every release stores it. */
const TOKEN_HASH = /^[0-9a-f]{64}$/;

export interface Allow {
  pairId: string;
  agent: string;
}

export interface Agent {
  /**
   * Made anew each time an agent is made, so one made again under an old name is not the
   * old one. State from 2026.12.10 and earlier has none: it is filled in when read.
   */
  id: string;
  name: string;
  /** sha256 of the token; the token itself is shown once and never stored. */
  tokenHash: string;
  createdAt: string;
  autoApprove: boolean;
  /** Agents of paired machines this one may write to and hear from. */
  allow: Allow[];
  /** `<pairId>/<agent>` → the sequence number of the last message a person approved. */
  approvedSeq: Record<string, number>;
  /**
   * `<pairId>/<agent>` → messages since that approval that were pruned from the inbox or
   * outbox: they still count toward the loop stop. Absent in older state (none carried).
   */
  carried?: Record<string, number>;
  /**
   * `in:` or `out:` and `<pairId>/<agent>` → when messages the cleanup removed within the last
   * hour arrived or were queued here (ms): they still count toward the hourly limit (rate.ts).
   * No text. Absent in older state.
   */
  recent?: Record<string, number[]>;
  /**
   * `<pairId>/<agent>` → true: the next message to that agent needs a person, whatever the
   * count. Set when an update could not tie older messages that counted to any agent.
   */
  askFirst?: Record<string, true>;
  /**
   * Its token stopped working with the update from 2026.12.10 or earlier (migrate.ts); the
   * user makes a new one with `courier agent token`.
   */
  newToken?: true;
}

export type Transport =
  | { kind: "ssh"; config: string; host: string }
  | { kind: "command"; argv: string[] };

export interface Refusal {
  id: string;
  /** A fixed code (reasons.ts), never free text. */
  code: string;
  retry?: boolean;
}

export interface DirectoryEntry {
  agent: string;
  allows: string[];
}

export interface Pair {
  pairId: string;
  /** This machine's label for the other one. */
  name: string;
  /** The caller runs the exchange over its transport; the answerer answers it. */
  role: "caller" | "answerer";
  state: "linked" | "active" | "paused";
  remoteMachineId: string;
  /** What the other machine calls itself; shown, never trusted as a label. */
  remoteName: string;
  remote: { enabled: boolean; paused: boolean };
  linkedAt: string;
  lastContact: string | null;
  lastError: string | null;
  /** The other machine's agents open to this pairing, as it says. */
  directory: DirectoryEntry[];
  transport?: Transport;
  /** The caller's acks and refusals for what it took last time, sent with the next call. */
  pendingAcks: string[];
  pendingRefused: Refusal[];
}

export interface Invite {
  /** The pairing this code makes; the forced command of its key names it. */
  pairId: string;
  key: string;
  expires: number;
  tries: number;
  name: string | null;
}

export type OutStatus =
  "queued" | "in-flight" | "delivered" | "refused" | "expired" | "unsent";

export interface OutMsg {
  /** Shared with the inbox's numbers, so the two can be ordered together. */
  seq: number;
  id: string;
  agent: string;
  /**
   * The id of the agent that sent it. Absent in state from 2026.12.10 and earlier until it
   * is read (migrate.ts); "legacy:nobody" when it cannot be tied to an agent.
   */
  agentId?: string;
  pairId: string;
  machine: string;
  to: string;
  kind: "msg" | "reply";
  /** For a reply: the other side's id of the message it answers. */
  replyTo?: string;
  text: string;
  at: string;
  status: OutStatus;
  reason?: string;
  resultAt?: string;
  leaseUntil?: number;
  /** Handed to the other machine at least once: it may have arrived. */
  handed?: boolean;
  /** The other machine refused it for now at the last try: it goes after the others. */
  deferred?: boolean;
  approved: boolean;
  /** A reply to it came. */
  answered?: boolean;
  /**
   * For a message from before the update that no agent adopted ("legacy:nobody"): the agent
   * of its name was removed after the update, so no agent can adopt it any more, nor take a
   * reply to it. A receipt still settles it.
   */
  retired?: boolean;
}

/**
 * What remains of a sent message once it is removed, so a reply to it can still be taken
 * (once): no text, only whom it was between and until when a reply may come.
 */
export interface ReplyLink {
  id: string;
  agentId: string;
  pairId: string;
  to: string;
  until: number;
  answered?: boolean;
}

export interface InMsg {
  seq: number;
  /** The id this agent sees (local, random). */
  id: string;
  /** The other side's id of the item, for replies and receipts. */
  itemId: string;
  agent: string;
  /**
   * The id of the agent it was delivered to. Absent in older state until the update reads
   * it (migrate.ts); legacy:nobody when it cannot be tied to an agent.
   */
  agentId?: string;
  pairId: string;
  machine: string;
  from: string;
  kind: "msg" | "reply";
  /** For a reply: the id of our message it answers. */
  replyTo?: string;
  text: string;
  sentAt: string;
  at: string;
  /** For a msg: the id of our reply to it. */
  answeredBy?: string;
  /** peer_inbox has handed it to the agent. */
  read?: boolean;
}

export interface LedgerEntry {
  agent: string;
  /**
   * The id of the agent that used the key. Absent for a key used before the update from
   * 2026.12.10 or earlier (migrate.ts): it counts as used, but what it stood for is not
   * shown to anyone.
   */
  agentId?: string;
  key: string;
  fingerprint: string;
  messageId: string;
  at: number;
}

export interface State {
  v: 1;
  machineId: string;
  name: string;
  port: number;
  agents: Agent[];
  pairs: Pair[];
  invites: Invite[];
  inviteLog: number[];
  outbox: OutMsg[];
  inbox: InMsg[];
  /** `<pairId>:<itemId>` → when it was taken (ms). */
  seen: Record<string, number>;
  ledger: LedgerEntry[];
  nextSeq: number;
  /** Absent in older state. */
  replyLinks?: ReplyLink[];
}

export class StateError extends Error {}
export class NotInitializedError extends StateError {}

/** The data directory: $COURIER_HOME, else ~/.config/agent-courier. */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  const own = env.COURIER_HOME;
  return own ? resolve(own) : join(homedir(), ".config", "agent-courier");
}

/**
 * The data directory for `courier exchange`. Started by an authorized_keys line with
 * `env -i`, the environment holds only what that line sets. Still under SSH (a line without
 * `env -i`), the environment may come from the SSH client, so COURIER_HOME and HOME are not
 * taken from it: the default directory under the account's home is used.
 */
export function exchangeDataDir(
  env: NodeJS.ProcessEnv = process.env,
  home: () => string = () => userInfo().homedir,
): string {
  if (env.SSH_CONNECTION !== undefined || env.SSH_CLIENT !== undefined)
    return join(home(), ".config", "agent-courier");
  return dataDir(env);
}

export function blankState(name: string, port: number): State {
  return {
    v: 1,
    machineId: newId(),
    name,
    port,
    agents: [],
    pairs: [],
    invites: [],
    inviteLog: [],
    outbox: [],
    inbox: [],
    seen: {},
    ledger: [],
    nextSeq: 1,
  };
}

function parseState(raw: string, file: string, now: number): State {
  let s: unknown;
  try {
    s = JSON.parse(raw);
  } catch {
    throw new StateError(`${file} is not valid JSON; it was left as it is`);
  }
  const ok =
    typeof s === "object" &&
    s !== null &&
    (s as State).v === 1 &&
    typeof (s as State).machineId === "string" &&
    UUID.test((s as State).machineId) &&
    typeof (s as State).name === "string" &&
    MACHINE_NAME.test((s as State).name) &&
    Number.isInteger((s as State).port) &&
    [
      "agents",
      "pairs",
      "invites",
      "inviteLog",
      "outbox",
      "inbox",
      "ledger",
    ].every((k) => Array.isArray((s as Record<string, unknown>)[k])) &&
    typeof (s as State).seen === "object" &&
    Number.isInteger((s as State).nextSeq);
  if (!ok)
    throw new StateError(
      `${file} is not an agent-courier state file; it was left as it is`,
    );
  // Every agent must end up with an identity of its own: one without an id gets it from its
  // token hash (migrate.ts), so that hash must be a real one. A file that breaks this was
  // not written by any release; it is refused, as it is, rather than guessed at.
  const agents = (s as State).agents;
  if (
    agents.some(
      (a) =>
        typeof a !== "object" ||
        a === null ||
        (a.id === undefined
          ? typeof a.tokenHash !== "string" || !TOKEN_HASH.test(a.tokenHash)
          : typeof a.id !== "string" || a.id === "" || a.id === NOBODY),
    )
  )
    throw new StateError(
      `${file} has an agent without a usable identity; it was left as it is. Restore a backup, or remove that agent from the file`,
    );
  // Commands, deliveries and adopting go by the name: one agent per name.
  const names = agents.map((a) => a.name);
  if (
    names.some((n) => typeof n !== "string" || n === "") ||
    new Set(names).size !== names.length
  )
    throw new StateError(
      `${file} has an agent without a name of its own; it was left as it is. Restore a backup, or remove that agent from the file`,
    );
  // A token belongs to one agent: no real token hash may appear twice, whether its agents
  // have ids or not (the update would otherwise keep one of them).
  const noToken = `${file} has an agent without a token of its own; it was left as it is. Restore a backup, or remove that agent from the file`;
  const held = agents
    .map((a) => a.tokenHash)
    .filter((h) => typeof h === "string" && h !== "");
  if (new Set(held).size !== held.length) throw new StateError(noToken);
  upgradeLegacy(s as State, now);
  if (new Set(agents.map((a) => a.id)).size !== agents.length)
    throw new StateError(
      `${file} has two agents with the same identity; it was left as it is. Restore a backup, or remove one of them from the file`,
    );
  // Each agent has a real token hash, or none at all while it waits for a new token after
  // the update (several may wait at once). Anything else is refused before any token is
  // checked.
  if (
    !agents.every((a) =>
      a.tokenHash === ""
        ? a.newToken === true
        : typeof a.tokenHash === "string" &&
          TOKEN_HASH.test(a.tokenHash) &&
          a.newToken === undefined,
    )
  )
    throw new StateError(noToken);
  return s as State;
}

export interface StoreOptions {
  now?: () => number;
  /** For tests: replaces the file write. */
  write?: (file: string, content: string) => void;
}

export class Store {
  readonly dir: string;
  readonly file: string;
  readonly now: () => number;
  readonly #write: (file: string, content: string) => void;

  constructor(
    dir: string,
    { now = Date.now, write = writePrivate }: StoreOptions = {},
  ) {
    this.dir = dir;
    this.file = join(dir, "state.json");
    this.now = now;
    this.#write = write;
  }

  /** Creates the directory and the state, or returns the existing state unchanged. */
  init(name: string, port = DEFAULT_PORT): { state: State; created: boolean } {
    if (!MACHINE_NAME.test(name))
      throw new StateError(
        "the machine name must be 1 to 40 lowercase letters, digits, dots or hyphens",
      );
    if (!Number.isInteger(port) || port < 1024 || port > 65535)
      throw new StateError("the port must be a number from 1024 to 65535");
    ensurePrivateDir(this.dir);
    return withLock(this.dir, () => {
      const raw = readPrivate(this.file);
      if (raw !== null)
        return {
          state: parseState(raw, this.file, this.now()),
          created: false,
        };
      const state = blankState(name, port);
      this.#write(this.file, JSON.stringify(state));
      return { state, created: true };
    });
  }

  /** The state as it is now, without the lock (writes are whole-file renames). */
  read(): State {
    const raw = readPrivate(this.file);
    if (raw === null)
      throw new NotInitializedError(
        `no state in ${this.dir}: run courier init first`,
      );
    return parseState(raw, this.file, this.now());
  }

  /**
   * Runs fn on the state under the lock and writes the result. If fn throws, nothing is
   * written. A CommitUnknownError means the write is in place but may not be durable.
   */
  update<T>(fn: (s: State) => T): T {
    if (!existsSync(this.file))
      throw new NotInitializedError(
        `no state in ${this.dir}: run courier init first`,
      );
    return withLock(this.dir, (held) => {
      const s = this.read();
      const out = fn(s);
      if (!held())
        throw new LockLostError(
          `the lock on ${this.dir} was taken over before this change was written; nothing was written`,
        );
      this.#write(this.file, JSON.stringify(s));
      return out;
    });
  }
}

export { CommitUnknownError };

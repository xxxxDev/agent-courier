// Local agents. An agent is a bearer token: whoever presents it to the MCP endpoint is
// that agent. The token is printed once; only its sha256 is kept.

import { timingSafeEqual } from "node:crypto";
import { conflict, invalid, limit, notFound } from "./errors.ts";
import { AGENT_NAME, TOKEN, newId, newToken, sha256 } from "./ids.ts";
import { MAX_AGENTS } from "./limits.ts";
import type { Agent, InMsg, OutMsg, State } from "./state.ts";
import { abandon } from "./outbox.ts";
import { adoptableOut } from "./migrate.ts";

export function checkAgentName(name: string): string {
  if (!AGENT_NAME.test(name))
    throw invalid(
      "an agent name is 1 to 32 lowercase letters, digits or inner hyphens, such as helper",
    );
  return name;
}

/**
 * Whether this agent sent m: by the id of the agent, never by its name, so an agent made
 * again under an old name never sees the old one's messages. Older messages get their id
 * when the state is read (migrate.ts).
 */
export const sentBy = (a: Agent, m: OutMsg): boolean => m.agentId === a.id;

/**
 * Whether a received message was delivered to this agent (not one of the same name before
 * it). Every message read from the state file has its agent's id (migrate.ts); one without
 * it exists only in memory, put there by code of an older release, and goes by its name.
 */
export const receivedBy = (a: Agent, m: InMsg): boolean =>
  m.agentId === undefined ? m.agent === a.name : m.agentId === a.id;

/**
 * The agent with this id: the one a request was authenticated as. One removed meanwhile, or
 * made again under the same name, is not it.
 */
export function agentById(s: State, id: string): Agent {
  const a = s.agents.find((x) => x.id === id);
  if (!a)
    throw notFound("this agent was removed or made again; use its new token");
  return a;
}

export function findAgent(s: State, name: string): Agent {
  const a = s.agents.find((x) => x.name === name);
  if (!a) throw notFound(`no agent named ${name}`);
  return a;
}

/** Adds an agent and returns its token, which is not kept and cannot be shown again. */
export function addAgent(s: State, name: string, now: number): string {
  checkAgentName(name);
  if (s.agents.some((a) => a.name === name))
    throw conflict(
      `an agent named ${name} exists. For a new token that keeps its inbox, allow list and settings: courier agent token ${name}`,
    );
  if (s.agents.length >= MAX_AGENTS)
    throw limit(`at most ${MAX_AGENTS} agents`, false);
  const token = newToken();
  s.agents.push({
    id: newId(),
    name,
    tokenHash: sha256(token),
    createdAt: new Date(now).toISOString(),
    autoApprove: false,
    allow: [],
    approvedSeq: {},
  });
  return token;
}

/**
 * A new token for the agent; the old one stops working. Name, id, allow list and settings
 * stay.
 */
export function newAgentToken(s: State, name: string): string {
  const a = findAgent(s, name);
  const token = newToken();
  a.tokenHash = sha256(token);
  delete a.newToken;
  return token;
}

/**
 * Removes the agent: its token stops working and what it queued is settled as unsent. What
 * was sent before the update under its name and not adopted can no longer be adopted, by an
 * agent made again under that name either; a receipt still settles it.
 */
export function removeAgent(s: State, name: string, now: number): void {
  const a = findAgent(s, name);
  for (const m of s.outbox)
    if (sentBy(a, m) && m.status === "queued")
      abandon(m, "the agent was removed", now);
    else if (adoptableOut(m, name)) m.retired = true;
  s.agents = s.agents.filter((x) => x !== a);
  s.inbox = s.inbox.filter((m) => m.agent !== name);
  // Its keys go; one from before the update (no agent id) stays used until it lapses.
  s.ledger = s.ledger.filter((e) => e.agentId !== a.id);
}

export function setAutoApprove(s: State, name: string, on: boolean): Agent {
  const a = findAgent(s, name);
  a.autoApprove = on;
  // The user switching it on at the terminal also answers the one approval an update asked
  // for (see migrate.ts).
  if (on) delete a.askFirst;
  return a;
}

/**
 * The agent a bearer token belongs to, or null. Every stored hash is compared in constant
 * time, so the time taken does not tell which agent, if any, came close.
 */
export function agentByToken(
  s: State,
  token: string | undefined,
): Agent | null {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  const want = Buffer.from(sha256(token), "hex");
  let found: Agent | null = null;
  for (const a of s.agents) {
    const have = Buffer.from(a.tokenHash, "hex");
    if (have.length === want.length && timingSafeEqual(have, want)) found = a;
  }
  return found;
}

# Design

This document keeps the design decisions of agent-courier, the exchange protocol and the state
file. It describes release 2026.12.30.

## Scope

This release has:

- The service (`courier serve`): the MCP endpoint and the exchange loop.
- The command line: init, agents, auto-approve, pairing, enable, pause, revoke, allow, status.
- The SSH transport, with a forced command on the answering machine.
- Five MCP tools, read by pull (`peer_inbox` with a cursor), and the approval flow.

Not in this release:

- Pushing new messages into a session (Claude Code channels). Agents read with `peer_inbox`.
- A transport other than SSH (for example HTTPS).
- Groups of more than two machines in one conversation. A machine can have up to 20
  pairings, but each pairing joins two machines only.

## Decisions

| Subject           | Decision                                                                                                                                                                                                                                                                                | Reason                                                                                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent identity    | A bearer token per agent, made by `courier agent add`. Only its SHA-256 is kept                                                                                                                                                                                                         | The service cannot see which session is which. A token per session is the smallest identity that works with `claude mcp add --header`                                     |
| MCP protocol      | MCP 2026-07-28, Streamable HTTP, `@modelcontextprotocol/server` 2.3.1, one fresh server per request. Older clients (2025-era, such as Codex CLI) served stateless                                                                                                                       | No sessions to keep. Approvals use `input_required`, so no request stays open while the user decides. An older client cannot be asked, so it sends only with auto-approve |
| Approval          | Each send asks the user through elicitation, unless auto-approve is on. Bound to the agent, the tool, the exact arguments and the pairing                                                                                                                                               | The service does not see the user's messages, so it cannot know whether the user asked for a send. A question in the client is the closest control                        |
| Approval layout   | The message is a header of at most 4 lines (recipient, sender, size, loop warning); the whole quoted text and the lapse note are the description of the Send field                                                                                                                      | Claude Code shows the first 4 lines of a message and folds the rest, but shows a field description in full (seen with 2.1.295 and 2.1.311)                                |
| Loop limit        | 12 messages back and forth without a person's approval. An approval starts the count again                                                                                                                                                                                              | Two auto-approved agents can otherwise answer each other without end. With approvals on, each message is a person's decision                                              |
| Replies           | An explicit `peer_reply` tool, one reply per message, with the same approval as a send                                                                                                                                                                                                  | The service cannot see the agent's final answer to the user, so the agent names what it answers                                                                           |
| State             | One JSON file per machine, changed under a lock, written whole (temporary file and rename). On macOS a system file lock (O_EXLOCK) that ends with the process; then a lock file with an owner token, taken over only when its holder is certainly gone                                  | The service, the CLI and the forced command are separate processes. A lock held for milliseconds is simpler than a database or a local admin API                          |
| Forced command    | `courier exchange --pair <id>` answers from the state file itself, for the one pairing its key was set up for. `courier pair` fixes the id and prints the `authorized_keys` line                                                                                                        | It needs no running service and no local key to reach one. The pairing comes from the key, not from the request, so one paired machine cannot act for another             |
| SSH options       | ssh gets identity, control-socket, forwarding and remote-command options over the config file, and the fixed remote command `exchange`                                                                                                                                                  | A key added without its forced command then runs a failing word, not a login shell that reads the request as a script                                                     |
| Roles             | Per pairing: the machine that ran `join` calls, the other answers                                                                                                                                                                                                                       | A machine can call one machine and answer another                                                                                                                         |
| Machine names     | Each machine names the other itself (`pair --name`, `join --name`). The name the other gives itself is only shown                                                                                                                                                                       | A name that the other machine chooses must not decide how messages are labelled here                                                                                      |
| Allow lists       | Per local agent, `machine/agent`. Both machines must allow. The receiving machine's list is the gate                                                                                                                                                                                    | The sending machine cannot change the receiving machine's list                                                                                                            |
| Directory         | Each exchange sends the local agents open to the pairing, and whom they allow                                                                                                                                                                                                           | `peer_agents` can show `mutual`, and `status` can show what the other side allows                                                                                         |
| Idempotency       | Keys are kept in the state file for 24 hours, written in the same write as the message                                                                                                                                                                                                  | A key is recorded exactly when its message is queued. A restart does not forget it                                                                                        |
| Unknown outcome   | Only when the state file was written but the directory sync failed. The key is locked in memory for 24 hours                                                                                                                                                                            | The queueing is one atomic write, so it is normally certain. Delivery has its own status                                                                                  |
| Receipts          | A refusal travels as a fixed code; the sending machine shows its own text for it                                                                                                                                                                                                        | No words chosen by the other machine reach the agent outside the untrusted envelope                                                                                       |
| Pause and revoke  | Messages never handed over become `unsent`; messages already handed over become `in-flight` and still take a later receipt                                                                                                                                                              | A message out on a lease, or whose answer was lost, may have arrived; calling it unsent would be wrong                                                                    |
| Approval slots    | 4 open questions per agent                                                                                                                                                                                                                                                              | One agent cannot keep another from asking                                                                                                                                 |
| Unexpected errors | One fixed line to the agent; details with paths redacted to the local log                                                                                                                                                                                                               | No local paths or internals reach the model                                                                                                                               |
| Waiting limits    | 10 queued per sending agent, and 10 unread per receiving agent                                                                                                                                                                                                                          | Both machines limit what can pile up on them                                                                                                                              |
| Text              | 8,000 characters, 12,000 bytes as JSON, at most 200 lines, two blank lines and 40 spaces or tabs in a row. No control, format, default-ignorable, private-use, unassigned or braille-blank characters (emoji joiners and U+FE0F after pictographs allowed). The question shows the size | Words only. The person approves what they can see                                                                                                                         |
| Inbox cursor      | A sequence number. Only messages that `peer_inbox` returns count as read; a cursor beyond the newest number reads nothing                                                                                                                                                               | An agent cannot skip messages, or mark them read, with a cursor                                                                                                           |
| No build step     | Node type stripping (Node 22.18 or later), erasable syntax only                                                                                                                                                                                                                         | No build output to keep in sync with the source                                                                                                                           |

## Exchange

The calling machine sends one JSON envelope on the stdin of the transport. The answering
machine answers with its own envelope on stdout. Each is at most 256 KB.

```text
Machine A (caller)                                        Machine B (answerer)
  lock; collect queued items, lease them 2 min; unlock
  ── envelope: state, directory, items, acks, refused ──▶  exchange --pair <id>: lock
                                                            take A's state and directory
                                                            settle B's items from A's acks
                                                            deliver A's items (B's rules)
                                                            collect B's queued items, lease
  ◀── envelope: state, directory, items, acks, refused ──  write; unlock
  lock; settle A's items from B's acks
  deliver B's items (A's rules)
  keep the acks for B's items for the next call; unlock
```

The envelope (version 1):

```json
{
  "v": 1,
  "pairId": "uuid",
  "from": { "machineId": "uuid", "name": "machine-a" },
  "state": { "enabled": true, "paused": false },
  "directory": [{ "agent": "writer", "allows": ["helper"] }],
  "items": [
    {
      "id": "uuid",
      "pairId": "uuid",
      "kind": "msg",
      "from": "writer",
      "to": "helper",
      "at": "2030-01-01T09:00:00.000Z",
      "text": "..."
    }
  ],
  "acks": ["uuid"],
  "refused": [{ "id": "uuid", "code": "hourly", "retry": true }]
}
```

- **Receipts.** `acks` settles a message as `delivered`. `refused` without `retry` settles it
  as `refused`. With `retry`, it stays `queued` with the reason and goes again. A refusal
  carries a fixed code (`src/core/reasons.ts`): `not-open`, `bad-text`, `not-a-reply`,
  `already-answered`, `not-yet`, `waits-behind`, `hourly`, `unread`, `loop`, `too-large`,
  `format`, `wrong-pairing`, `not-on` or `too-old`. Only `not-on`, `not-yet`, `waits-behind`,
  `hourly`, `unread` and `loop` come with `retry`; the others are for good. `not-yet` is a reply
  to a message from before an update there that is not adopted yet (see
  [Which agent sent a message](#which-agent-sent-a-message)). `waits-behind` is a later item
  between the same two agents, in the same direction, that may not be taken before that reply.
  An older sending machine does not know `waits-behind`: it shows a reason "not known here" and
  tries again all the same.
- **Pause.** A pairing paused at one end carries no new items: that end collects none and
  refuses the other's for now (`not-on`). Receipts and the state still go both ways as long
  as the calling machine's service runs, so an item that this end handed over before its pause
  can still be taken by the other end while that end is not paused, and a late receipt still
  settles an `in-flight` message. Stopping `courier serve` on the answering machine stops no
  exchange: the caller runs `courier exchange` there over SSH.
- **Leases.** A collected item is not collected again for 2 minutes. A failed call releases
  it at once. If an answer is lost, the item goes again after its lease.
- **Repeats.** The receiving machine keeps each item id it took for 7 days, per pairing. A
  repeat is acknowledged again and not delivered again.
- **Checks on each item:** the strict item schema; at most 16 KB; the pairing id; the pairing
  enabled at this end; the time (at most 24 hours old, 5 minutes in the future); then the
  receiving agent's allow list, the text, the reply target, the hourly, unread and loop limits,
  and whether an earlier item between the same two agents waits (`waits-behind`).
- **Batches.** At most 190 KB of items and 100 items in one envelope.
- **Unknown pairing.** If the answering machine does not have the pairing (or the machine id
  does not match), it answers `{ "v": 1, "unknownPair": true }`. The caller then settles what
  waited as `unsent` (or `in-flight` if it was handed over before) and shows "pair again".
  A caller that revoked the pairing itself makes no more calls for it, so the answering
  machine gets no such answer: what waits there stays queued until it expires, until the
  pairing is paused or revoked there too, or until that machine is updated.
- **Pairing request.** `{ "v": 1, "pair": { "code", "machineId", "name" } }` goes over the same
  transport. The answer is `{ "v": 1, "pair": { "ok": true, "pairId", "machineId", "name" } }`
  or `{ "v": 1, "pair": { "ok": false, "reason" } }`.
- **Pairing check.** A caller that already has 20 pairings can only pair again with a machine it
  is paired with. So it first asks which machine holds the code:
  `{ "v": 1, "pairCheck": { "code", "machineId" } }`, answered with
  `{ "v": 1, "pairCheck": { "ok": true, "machineId" } }` or `{ "ok": false, "reason" }` in its
  place. The check uses no code up and makes or drops no pairing; a wrong code still spends one
  of the five tries. The pairing request that follows checks everything again. If the machine is
  a new one, `join` stops there. An older answering machine does not know the check and answers
  `exchange failed` without a change, as any does for the key of another code; `join` then stops
  too, and never sends the pairing request instead. With fewer than 20 pairings there is no
  check, so older machines pair as before. `join` stops after the check if the caller's own
  machine id changed meanwhile. It writes no pairing if that id changed before the write, or if
  the pairing answer names another machine than the check did.
- **Binding.** The forced command is `courier exchange --pair <id>`. It refuses a pair
  request or a pairing check unless the open code was made for that id, and an envelope for any
  other pairing.
- **Budget.** Items fill an envelope only up to 190 KB in all, after the directory, the acks
  and the refusals, and at most 100 items. The answer is checked against 256 KB before the
  state is written.
- **Order.** Items go oldest first, but those the other side refused for now (rate, unread,
  loop) go after the others, so they cannot hold back the rest of the queue; with room left
  they are tried again in the same round. Between one local agent and one remote agent the
  order stays: once one of theirs is deferred, is still out on its lease (its
  answer may have been lost), or does not fit this round, the later ones wait behind it. The
  receiving machine keeps to it as well: after a reply refused with `not-yet`, it takes no
  later item between the same two agents from that envelope (`waits-behind`). The price is
  that those wait too, up to their own 24 hours, and count toward the 10 waiting messages
  of their agent. Once the reply is taken, refused for good, expired or otherwise no longer
  sent, the next ones are taken on their own terms. A receiving machine on 2026.12.24 or
  older does not wait: there a later message can arrive before the reply. The envelope does
  not change, so machines on the two versions still exchange.
- **Failure.** The forced command prints `{"error":"exchange failed"}` for every failure
  (including a request not complete within 20 seconds), normally writes no state, and the
  caller counts the call as failed. The one exception is a write that is in place but whose
  directory sync failed: the state changed although the call failed. The caller then sends
  the same items again, which the answering side only acknowledges (it knows their ids), and
  the answering side's leased items go again and are dropped as repeats.

## A message's life

```text
peer_send ─▶ queued ─┬─▶ delivered        (the other machine took it)
  (approved)         ├─▶ refused          (the other machine refused it for good)
                     ├─▶ expired          (24 hours in the queue, or handed over with no receipt)
                     ├─▶ unsent           (paused, revoked, allow or agent removed; never handed over)
                     └─▶ in-flight ──▶ delivered or refused   (a later receipt)
                        (the same, but already handed over: it may have arrived)
```

On the receiving machine, the message waits unread in the agent's inbox until `peer_inbox`
gives it out. Read messages stay until 7 days after they arrived (at most 200 per agent), for
`peer_reply` and for the cursor. The cleanup runs with each exchange and, in `courier serve`,
every hour; see [Security](security.md#conditions-of-the-design) for each kind of record.

## The state file

`state.json` has these fields:

| Field                  | Contents                                                                                                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `v`                    | The file version, 1                                                                                                                                                                                                                                          |
| `machineId`, `name`    | This machine's random id and its name                                                                                                                                                                                                                        |
| `port`                 | The MCP port                                                                                                                                                                                                                                                 |
| `agents`               | Id, name, token hash, auto-approve, allow list, the last approved message per peer, the messages per peer removed by the cleanup that still count toward the loop stop (`carried`), the peers whose next send needs an approval after an update (`askFirst`) |
| `pairs`                | Pairing id, local name, role, state, the other side's state and directory, transport, last error                                                                                                                                                             |
| `invites`, `inviteLog` | The open pairing code (as a hash) and the times of recent codes                                                                                                                                                                                              |
| `outbox`, `inbox`      | Messages, with their status, sequence numbers and the id of the agent that sent it (outbox) or took it (inbox); (outbox) whether it was answered, (inbox) whether it was read                                                                                |
| `seen`                 | Item ids taken from the other machine, with the time                                                                                                                                                                                                         |
| `ledger`               | Idempotency keys per agent, with a fingerprint of the request and the message id                                                                                                                                                                             |
| `nextSeq`              | The next sequence number, shared by the inbox and the outbox                                                                                                                                                                                                 |
| `replyLinks`           | For sent messages already removed that the other side may still answer: id, agent id, pairing, recipient, until when a reply is taken, whether one was                                                                                                       |

An agent in `agents` can also have `recent`: for each peer and direction, when the messages
that the cleanup removed within the last hour were queued or arrived. They still count toward
the hourly limit, and go once they are an hour old. A new token keeps them; an agent made
again under the same name has none. State of 2026.12.24 or older has no such field: what its
cleanup had already removed cannot be counted after the update. Neither can a message from
before an update that was removed before the user adopted it: it belonged to no agent.

### Which agent sent a message

Each agent has a random `id`, made with it. Each sent message keeps the `id` of the agent that
sent it, each received message the `id` of the agent it was delivered to, and each
idempotency key the `id` of the agent that used it. An agent removed and made again under the
same name is another agent: it does not see, count, get replies to or reuse the keys of the
old one's messages.

A state file of release 2026.12.10 or earlier has no ids: its messages name only their agent,
and a name may have been removed and made again in between. Nothing in the file tells such
agents apart, so the update trusts none of it:

- Every agent gets a new id, and its token stops working. `courier status` and the start of
  `courier serve` say so; `courier agent token <name>` makes a new token, given to the client
  again. The name, allow list and auto-approve stay, and so do the pairings.
- Every message from before the update belongs to no agent: none lists it, reads it, counts
  it or takes a reply to it. A sent message still queued is settled as `unsent`, or kept
  `in-flight` if it was handed over (a later receipt still settles it); one already settled
  keeps its status. A reply already taken marks the message it answers as answered, so no
  second reply is taken later.
- An idempotency key used before the update stays used for the rest of its 24 hours, but
  shows nothing: the same key, with any text, sends nothing and gets no `message_id` or
  status, also after adopting. Nothing in the old ledger tells whose key it was, so nothing
  of what it stood for is shown, and a retry across the update cannot send the same message
  twice.
- `courier agent adopt <name>`, run by the user, gives the messages from before the update that
  name that agent to it; from then on they are its own, as before. It goes by the name only:
  it cannot tell whether they were for this agent or an earlier one of that name, so a user
  who removed and made again an agent of that name before the update should leave them
  unadopted. It cannot be undone, and it does not bring back old idempotency keys.
- Starting with 2026.12.24, removing an agent marks its unadopted sent messages from before
  the update as `retired`. No agent can adopt them, even if you reuse the name. Replies to
  them are refused permanently (`not-a-reply`). Receipts can still settle them. Removing
  the agent also deletes its inbox. To keep the option to adopt, use `courier agent token`
  to replace a lost token. Removing an agent in 2026.12.17 left no such mark, so the warning
  above still applies. Older releases ignore the mark.

Until adopted, a reply to such a message is refused for now (`not-yet`). A machine still
on the older release keeps such a reply queued and tries again while it stays queued there and
the pairing is on at both ends, up to 24 hours after the reply was queued there (not after the
update; at 24 hours exactly it can still go). Adopting within that time lets it in, if the
sender is still allowed (otherwise `not-open`, for good) and the message has no answer yet;
an adopted message that the cleanup removes later leaves a reply link like any other. A
reply to a message nobody adopts, while that message is still kept here, is never taken: it
expires there after its 24 hours, with no refusal for good. Pausing or revoking the pairing
on that machine, or updating it, ends the tries: the reply is settled there as `in-flight`,
since it was handed over. If the message itself is removed before it is adopted (7 days after
its outcome, or beyond the latest 200 of that agent name), a reply to it is refused for good
(`not-a-reply`), also after adopting: no reply link is kept for a message nobody adopted. One
already answered gets `already-answered`. A reply that the other side
queued before it updated too is not sent again by itself; if it was handed over, it may have
arrived. The message it answers stays answered, since a message takes one answer, and
`peer_reply` says what became of that answer while it is still kept and `unsent`, `expired`,
`in-flight` or `queued` (see
[Update from 2026.12.10 or earlier](setup.md#update-from-20261210-or-earlier)). An unread
received one stays in `state.json` (nobody can read it) until it is adopted or the agent of
its name is removed; a read or settled one goes with the usual cleanup, 7 days on. Where
messages from before the update counted toward the loop stop, sent or received, the agent's
next send to that peer needs a person's approval once, also after adopting (some of them may
be gone by then); `courier auto-approve <agent> on` also answers it.

A file that an older release wrote to after the update (a downgrade, then the update again)
is handled item by item: an agent, message or idempotency key that already has an id keeps
it, and only what the older release added without one is treated as above. An older release
shows the messages by name again while it runs.

A state file in which an agent has neither an id nor a real token hash, two agents end up
with the same identity or name, an agent has no name, or an agent has no token hash of its own
(two agents with the same one, a missing or malformed one, or none while it does not wait for a
new token after the update) was not written by any release. agent-courier refuses to read it and
leaves it as it is; restore a backup, or remove the broken agent from the file.

## Next phases

1. Push new messages into a session with Claude Code channels, as an option.
2. Other transports (for example HTTPS) and conversations with more than two machines, if they
   become necessary.

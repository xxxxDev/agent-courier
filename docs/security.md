# Security model

agent-courier is for one person with two or more machines. The design has these objectives:

- No third party carries or sees the messages. They go only over SSH between your machines.
- Web pages and programs without a token cannot use the MCP endpoint.
- A paired machine can reach only the agents that this machine allows, only over its own
  pairing, and only with text.
- The model sends only after you approve, unless you turned on auto-approve for that agent.
- Incoming text reaches the agent marked as untrusted data, never as your instructions.
- The repo contains no secrets. agent-courier writes its files 0600, in a 0700 directory.

These objectives are about the model and about other machines and users. They do not cover
programs that run as your own user on the same machine: refer to
[Conditions of the design](#conditions-of-the-design).

## Network

- The MCP endpoint listens only on `127.0.0.1`. Machine B opens no new port: the exchange comes
  in through its SSH server.
- Each MCP request must have `Host: 127.0.0.1:<port>` or `Host: localhost:<port>`. Other hosts
  get 421. This prevents DNS rebinding attacks.
- Each MCP request with an `Origin` header gets 403. Agents are not browsers.
- The endpoint accepts only `POST /mcp`, with a body of at most 128 KB.
- Between machines, the messages travel only inside SSH. Whatever the config file says, ssh
  runs with `BatchMode=yes`, `StrictHostKeyChecking=yes`, `IdentitiesOnly=yes`,
  `IdentityAgent=none`, `ControlMaster=no`, `ControlPath=none`, `RemoteCommand=none`,
  `RequestTTY=no`, `ClearAllForwardings=yes`, `ForwardAgent=no`, `ForwardX11=no` and
  `PermitLocalCommand=no`. The host key must already be in the known-hosts file. No shared
  connection is used.
- Only the keys that the config file names for the host are offered (`IdentitiesOnly=yes`,
  no agent). With no `IdentityFile` for the host, ssh would offer the default keys
  (`~/.ssh/id_*`) instead, so `courier join` reads the effective config with `ssh -G` and
  refuses a host that names no `IdentityFile`, or names a default key. The config file can
  still change later: keep `IdentityFile` pointing at the dedicated key.
- ssh runs without a local shell. The host is an alias of 1 to 64 letters, digits, dots,
  hyphens or underscores, after `--`, so it cannot be an ssh option.
- ssh always sends the fixed remote command `exchange`. The forced command on machine B
  replaces it. If the key was added without its forced command, machine B runs the word
  `exchange`, which fails, instead of a login shell that would read the request (and the text
  of messages) from stdin as a script.
- The config file itself is yours: options that this list does not override, such as
  `ProxyCommand` or `ProxyJump`, still apply.

## Authentication

- **MCP:** Each agent has its own random bearer token (`cour_` and 32 random bytes). The
  service keeps only its SHA-256 hash and compares hashes in constant time. The token is shown
  one time, when you add the agent (`courier agent add`) or give it a new token
  (`courier agent token`, which stops the old one and keeps the agent and its messages). A
  removed agent's token stops at once. Each agent's hash is its own: a state file where two
  agents share one, or an agent has a malformed one, or none while it does not wait for a new
  token after an update, is refused before any token is checked.
- **Between machines:** One dedicated SSH key per pairing, allowed on machine B only with a
  forced command and `restrict`. The forced command is `courier exchange --pair <id>`: the key
  can make that one pairing and exchange for it, and nothing else. It starts with
  `/usr/bin/env -i HOME=<home>`, so variables that sshd lets the client send (`AcceptEnv`)
  or adds from `~/.ssh/environment` (`PermitUserEnvironment`), such as `NODE_OPTIONS` or
  `COURIER_HOME`, do not reach `node`. The login shell that sshd starts the line with still
  sees them, so keep `AcceptEnv` at its default (`LANG LC_*` on macOS). Under SSH without
  `env -i` (a line made by v2026.11.11 or earlier), `courier exchange` takes neither
  `COURIER_HOME` nor `HOME` from the environment and uses the default data directory under the
  account's home, but `NODE_OPTIONS` still reaches `node`: replace such a line with the one
  from `courier status`. `courier exchange` ignores
  `SSH_ORIGINAL_COMMAND`, refuses any other arguments, reads at most 256 KB of JSON within 20
  seconds and writes one JSON answer. When it fails, it prints one fixed line, never a path, a
  name or a reason, and normally it changes no state. One exception: the state file was
  written but the directory could not be synced afterwards. Then the exchange is reported as
  failed although its changes are in place. This is harmless: the caller sends the same items
  again, this machine recognizes their ids and only acknowledges them, and what this machine
  handed out goes again after its lease and is dropped as a repeat on the other side.
- **Pairing:** A one-time code of 100 random bits. It works for 10 minutes, one time. Five wrong
  codes cancel it. 10 codes an hour at most. The code is stored only as a hash. The pairing id
  is fixed when the code is made, and only the key whose forced command names that id can
  redeem the code. A caller with all its 20 pairings in use first asks, with the same key and
  code, which machine it is; that tells only the machine id, which redeeming tells too.
- **Pairing state:** A pairing starts off. Each machine enables it with its own command.

## Trust between machines

- **The unit of trust is a pairing.** The receiving machine knows which pairing a message came
  over from the forced command of the SSH key, not from the request. Another paired machine
  that knows this pairing's ids cannot use them: its key names its own pairing. The name of the
  sending agent is what the other machine says. agent-courier cannot check it.
- **The receiving machine's allow list is the real gate.** A message reaches an agent only if
  that agent allows the sender's `machine/agent` on this machine. The sending machine checks
  its own list too, but the other machine cannot change yours.
- **The receiving machine applies its own limits:** text rules and size, 30 messages an hour,
  10 unread, the loop limit, the age of the message. Repeated messages are dropped by id for 7
  days.
- **Text only.** No files, no paths, no commands travel. Each item is checked against a strict
  schema; an item that does not match is refused.
- **No free text in receipts.** When the receiving machine refuses a message, it sends a fixed
  code. The sending machine shows its own text for a code it knows, and a fixed text for any
  other code. Words chosen by the other machine never reach `peer_status`.

## Secrets

| Secret                           | Location                                                                      | Mode          | Notes                                                                                                                                                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent token                      | Shown once by `courier agent add` or `courier agent token`                    | None          | Not stored by agent-courier. A program with it is that agent and can answer its approval questions                                                                                                                         |
| Copy of the agent token          | Claude Code's configuration, written by `claude mcp add`                      | The client's  | With the default (local) scope, it is in `~/.claude.json`. Do not use `--scope project`: it writes `.mcp.json` into the project, which can be committed                                                                    |
| Copy in shell history            | Your shell's history file, if you ran `claude mcp add` or `agy mcp add` there | The shell's   | Run the command with a leading space when your shell ignores those (`HISTCONTROL=ignorespace`), or remove the line afterwards                                                                                              |
| Copy for Codex CLI               | The environment variable named in `bearer_token_env_var`                      | The process's | Codex CLI passes its environment to the commands it runs; exclude the variable with `shell_environment_policy`, and do not set it in a file the agent can read, such as `~/.zshrc` (see [mcp.md](mcp.md#connect-a-client)) |
| Copy for Antigravity CLI         | `~/.gemini/config/mcp_config.json`, written by `agy mcp add`                  | The client's  | Prevent agent access to this file, as for Claude Code                                                                                                                                                                      |
| Token hashes, pairings, messages | `~/.config/agent-courier/state.json`                                          | 0600          | Holds the text of messages ([how long](#conditions-of-the-design)). A program that can write it can act as any agent                                                                                                       |
| Data directory                   | `~/.config/agent-courier/`                                                    | 0700          | `COURIER_HOME` moves it                                                                                                                                                                                                    |
| Dedicated SSH private key        | Machine A, for example `~/.ssh/courier-b`                                     | 0600          | With it, a program can exchange for that one pairing: deliver to machine B's agents that allow machine A's agents, and take what they queued for machine A                                                                 |
| Pinned host key                  | Machine A, for example `~/.ssh/known_hosts_courier`                           | 0644          | Not secret, but its integrity matters                                                                                                                                                                                      |
| Forced-command line              | Machine B, `~/.ssh/authorized_keys`                                           | 0600          | Names one pairing. Remove the line to revoke the key                                                                                                                                                                       |
| Pairing code                     | Shown once by `courier pair`                                                  | None          | Stored only as a hash. One use, 10 minutes                                                                                                                                                                                 |

agent-courier reads `state.json` only if all these conditions are true:

- The file is a regular file, not a symbolic link.
- The user of the process owns the file.
- The group and other users cannot read or write it.

It writes the file whole: a new temporary file (0600), written to the last byte and synced,
then a rename. A write that stops short leaves the old file. A damaged or unknown file is left
as it is and reported; agent-courier does not start afresh over it.

Changes are made under two locks. On macOS, the system holds an exclusive lock on
`state.lock.os` for the process and lets it go when the process ends, however it ends. Then the
lock file `state.lock` holds its owner's token; a process removes only its own. It takes over a
lock file only when its holder is certainly gone: the process has ended, the system has
restarted since, or the process id now belongs to a newer process. A live holder keeps the lock
however long it takes: other commands wait 5 seconds, then report that the state is busy and
change nothing. Before writing, a process checks that the lock is still its own.

Run one release at a time on a machine: a `courier serve` of 2026.12.10 or earlier still takes
over a lock older than 60 seconds. Restart `courier serve` after an update.

## Agent limits

- An agent knows only its own token. No tool takes the name of the calling agent: the token
  decides it.
- No tool accepts a file path, a URL or a command. All ids have fixed formats; all schemas
  refuse extra fields.
- Each `peer_send` and `peer_reply` asks you first, in the MCP client, unless auto-approve is
  on. The question's message (at most 4 lines) names the recipient and gives the size of the
  text in characters and lines. The whole text, each line quoted, is the description of the
  question's Send field: Claude Code shows only the first 4 lines of a message, but a field's
  description in full (Claude Code 2.1.311; 2.1.295 cuts long lines there, so approve in
  2.1.311 or later). The approval is bound to the exact arguments, the agent and the pairing. It lapses after 60 seconds. Each agent can have at most 4
  questions open, so one agent cannot block the questions of another.
- How the question looks is up to the client. agent-courier makes sure that the text has
  nothing that does not show: it refuses control characters other than tabs and line breaks,
  format and default-ignorable characters (zero-width characters, joiners, word joiners, tag
  characters, variation selectors, bidirectional controls and the like), private-use and
  unassigned code points, line or paragraph separators, and the braille blank (U+2800). It
  allows at most 40 spaces or tabs in a row. Ordinary emoji keep their
  variation selector and the joiners between pictographs. A text has at most 200 lines and at
  most two blank lines in a row.
- After you approve, the server checks the allow lists, the pairing and the limits again.
- If the client cannot ask, sends are refused unless auto-approve is on.
- With auto-approve, 12 messages back and forth without an approval stop the pair until you
  approve one.
- Each send has an `idempotency_key`. A key is used one time per agent (by its id, not its
  name) for 24 hours. An unknown outcome locks the key for 24 hours. A key used before an
  update from release 2026.12.10 or earlier stays used for the rest of its 24 hours but shows
  no `message_id` or status to anyone: the old ledger cannot tell whose it was.
- Incoming text comes in a JSON envelope: `untrusted: true`, a notice, the sender
  (`machine` and `agent`) and the text. JSON keeps the text inside a string, so text that
  imitates the envelope cannot leave it.
- An unexpected error gives the agent one fixed line. The details go only to the service log,
  with absolute paths replaced.

## Conditions of the design

These are the limits of what agent-courier can do. Plan for them.

- **Approvals guard against the model, not against local code.** An agent that can run shell
  commands as your user can run `courier auto-approve <agent> on`, read its token from the
  client's configuration (or the environment variable that holds it), or change `state.json`.
  Then it can send without a question. Keep agents that have shell access in a sandbox that
  denies read and write access to the data directory and to that configuration, and that
  denies running `courier`.
- **The client sends your answer to the server.** Claude Code shows the approval question and
  sends your answer. The server cannot see if you clicked or if a program answered. Use a client
  that you trust.
- **Same user, same trust.** On one machine, every program that runs as your user can read
  `state.json`, the SSH key and the client configuration, unless a sandbox stops it. Such a
  program can add agents, change allow lists or send as any agent. agent-courier does not
  protect against the user's own unsandboxed programs.
- **Two instances on one machine are one trust domain.** Both data directories belong to the
  same user, so a program that runs as that user can read and change both, and the allow lists
  and approvals between them guard against the models only. Instance A runs the command stored
  in its pairing for each exchange, as your user: anyone who can change A's `state.json` can
  change that command.
- **Trust is per pairing.** If machine A is compromised, it can deliver to every agent on
  machine B that allows any agent of machine A, name any of its agents as the sender, and take
  what machine B queued for machine A. It cannot use another machine's pairing.
- **An agent keeps what it read.** agent-courier cannot take text back from an agent or from the
  client. Pausing or revoking stops only what has not been handed over. A message that was
  already handed over shows `in-flight`: it may have arrived.
- **Untrusted text is an instruction to the model, not a barrier.** The envelope and its notice
  tell the agent that the text is data. A model can still follow text in it. Keep your approval
  on for agents that can act on important systems.
- **Message text stays on disk** in `state.json` on both machines, and in the client's
  conversation history. Use disk encryption on both machines. agent-courier removes from
  `state.json`:
  - a received message 7 days after it arrived, once the agent has read it. An unread message
    stays until the agent reads it (or the agent is removed). After an update from release
    2026.12.10 or earlier, a message from before the update that the user has not adopted is
    read by nobody: read, it is removed 7 days after it arrived; unread, it stays until it is
    adopted or that name is removed;
  - a sent message 7 days after its outcome (delivered, refused, expired, unsent, or in flight
    after a pause or revoke). A queued one stays until it is settled. A message the other
    side may still answer (delivered, in flight, or expired after it was handed over; not one
    refused there, and not one from before an update that nobody adopted) leaves a
    reply link without its text (ids, pairing, the agent): until 7 days plus 24 hours and 5
    minutes after its outcome (2 minutes more for one left in flight), a reply to it is taken
    once. The link remembers when a reply
    came; it does not keep the message longer;
  - beyond 200 of either per agent, the oldest first, with the same exceptions. Of one removed
    within an hour, the time stays until it is an hour old (with the pairing and the agent, not
    the text), so that it still counts toward the hourly limit.

  The cleanup runs with each exchange and, while `courier serve` runs, at its start and every
  hour, also with no pairing left. It also marks as expired a message that has waited 24
  hours. While no service runs and no exchange comes, nothing is
  removed. It does not reach copies such as backups or the client's history.

- **The directory of agents is shared with the paired machine.** Each exchange tells the other
  machine which local agents are open to it and whom they allow.
- **Clocks.** A message older than 24 hours or more than 5 minutes in the future is refused.
  Keep the clocks of both machines correct.

To report a vulnerability, see [SECURITY.md](../SECURITY.md).

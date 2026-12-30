# Setup

agent-courier connects two machines. In this guide, **machine A** calls and **machine B**
answers:

- Machine A needs SSH access to machine B.
- Machine B needs only its SSH server. It gets no new open port.
- Each machine runs `courier serve` for its own agent sessions.

The examples use the names `machine-a`, `machine-b`, `writer` (an agent on A) and `helper` (an
agent on B). Use your own names.

To link agents on one machine, for example Claude Code and Codex CLI side by side, refer to
[On one machine](#on-one-machine): it needs no SSH.

## Requirements

- Node 22.18 or later. agent-courier runs its TypeScript files directly with Node type
  stripping. There is no build step.
- macOS. Tested on Macs with Apple silicon and with Intel; Linux and Windows are not tested.
- Git and npm.
- OpenSSH: the client on machine A, the server on machine B.
- Claude Code that speaks MCP 2026-07-28 and supports form elicitation. Versions 2.1.295 and
  2.1.311 were tested; approve sends in 2.1.311 or later, because 2.1.295 cuts long lines in the
  approval question. Codex CLI and Antigravity CLI can connect too, but they do not show
  agent-courier's approval question, so they send only with auto-approve on. Refer to
  [mcp.md](mcp.md#connect-a-client).

## Install

Do these steps on both machines.

```bash
git clone https://github.com/xxxxDev/agent-courier.git ~/agent-courier
cd ~/agent-courier
npm ci
npm link     # puts `courier` on your PATH
```

Node does not strip types from files under `node_modules`. Thus install from a checkout, as
shown. `npm link` makes a symbolic link to the checkout, so this works. Without `npm link`, use
`node ~/agent-courier/bin/courier.js` in place of `courier`.

## The data directory

Each machine keeps its state in one directory. The default is `~/.config/agent-courier`. To use
a different directory, set `COURIER_HOME`.

| Item         | Path                       | Mode |
| ------------ | -------------------------- | ---- |
| Directory    | `~/.config/agent-courier/` | 0700 |
| State        | `.../state.json`           | 0600 |
| Lock (short) | `.../state.lock`           | 0600 |
| Lock (macOS) | `.../state.lock.os`        | 0600 |

All `courier` commands, `courier serve` and the forced command use the same file. Each change
locks the file for some milliseconds. Thus the commands work while `courier serve` runs.

## 1. Initialize

On machine A:

```bash
courier init --name machine-a
```

On machine B:

```bash
courier init --name machine-b
```

- `--name` is the name that this machine gives itself. It is 1 to 40 lowercase letters, digits,
  dots or hyphens.
- `--port` sets the MCP port on `127.0.0.1`. The default is 47800.
- `init` does not change an existing state.

## 2. Make a dedicated SSH key (machine A)

Make a key only for agent-courier. Do not use your usual key.

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/courier-b -C courier-machine-a
```

## 3. Write an SSH config file for the link (machine A)

Write a separate config file, for example `~/.ssh/courier-b.config`. Use your own host name and
user:

```text
Host courier-b
    HostName machine-b.example
    User you
    IdentityFile ~/.ssh/courier-b
    IdentitiesOnly yes
    IdentityAgent none
    UserKnownHostsFile ~/.ssh/known_hosts_courier
    StrictHostKeyChecking yes
    RequestTTY no
```

`IdentityFile` is required, and it must be the dedicated key. Without it, ssh would offer
your default keys (`~/.ssh/id_*`). `courier join` checks this with `ssh -G` (which only reads
the config) and refuses a host with no `IdentityFile` or with a default key.

agent-courier also gives ssh these options itself, over the config file: `-T`,
`BatchMode=yes`, `StrictHostKeyChecking=yes`, `IdentitiesOnly=yes`, `IdentityAgent=none`,
`ControlMaster=no`, `ControlPath=none`, `RemoteCommand=none`, `RequestTTY=no`,
`ClearAllForwardings=yes`, `ForwardAgent=no`, `ForwardX11=no` and `PermitLocalCommand=no`.
It also sends the fixed remote command `exchange`, which the forced command replaces.

Put the host key of machine B into `~/.ssh/known_hosts_courier`. Compare the fingerprint with
the key on machine B before you trust it:

```bash
# On machine B: show the fingerprint of its host key.
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
# On machine A: get the key, show its fingerprint, and compare the two.
ssh-keyscan -t ed25519 machine-b.example > ~/.ssh/known_hosts_courier
ssh-keygen -lf ~/.ssh/known_hosts_courier
```

## 4. Make a pairing code (machine B)

On machine B, make a one-time code. `--name` is the name that machine B gives machine A:

```bash
courier pair --name machine-a
```

The command shows the code and the line for `authorized_keys`, for example:

```text
Pairing code: ABCD-EFGH-IJKL-MNOP-QRST
...
  command="/usr/bin/env -i HOME=/home/you /usr/local/bin/node /home/you/agent-courier/bin/courier.js exchange --pair 6f1c2b9e-0b7a-4c55-9d3e-2a8f4c1e7b10",restrict <public key of machine-a>
```

- The code works one time, for 10 minutes. Five wrong codes cancel it. A machine can make 10
  codes in an hour.
- The pairing id after `--pair` is fixed now. Each new code has a new id, so use the line of
  the code that you give to machine A.
- After machine A has joined, `courier status` shows the line again for each pairing on the
  answering side, after the label `authorized_keys:` and with the same key placeholder.
  Before that, the pairing does not exist yet: keep the printed line.

## 5. Allow the key on machine B, with its forced command

Add the printed line to `~/.ssh/authorized_keys` on machine B. Replace
`<public key of machine-a>` with the content of `~/.ssh/courier-b.pub` from machine A (it
starts with `ssh-ed25519`).

- The line has absolute paths for `node` and for the checkout, as `courier pair` found them.
- `/usr/bin/env -i` starts the command with an empty environment and sets only `HOME` (and
  `COURIER_HOME`, if it is set when you run `pair`). Variables that sshd lets the client send
  (`AcceptEnv`) or adds from `~/.ssh/environment` (`PermitUserEnvironment`), such as
  `NODE_OPTIONS`, do not reach `node`. Keep `AcceptEnv` at its default (`LANG LC_*` on
  macOS): sshd starts the line with your login shell, and that shell still sees what the
  client sent before `env -i` runs.
- `restrict` turns off port forwarding, agent forwarding, X11 forwarding and the terminal.
- With this key, `courier exchange --pair <id>` is the only program that SSH runs. It ignores
  `SSH_ORIGINAL_COMMAND` and answers only for that pairing. Another paired machine cannot use
  this pairing, even if it knows its ids.
- Use one key and one line for each pairing. If you pair the same machines again, replace the
  line with the new one.

Test the key from machine A. The forced command reads an empty request and prints a fixed
error. This result shows that the key, the host key and the forced command operate:

```bash
ssh -F ~/.ssh/courier-b.config courier-b < /dev/null
# {"error":"exchange failed"}
```

If that JSON line does not appear, the key has no forced command: correct the line in
`authorized_keys`. Without a forced command, ssh opens a shell that reads the empty input and
exits, so you may see nothing at all, or only `Pseudo-terminal will not be allocated because
stdin is not a terminal`.

## 6. Join (machine A)

On machine A, give the code. `--name` is the name that machine A gives machine B:

```bash
courier join ABCD-EFGH-IJKL-MNOP-QRST --name machine-b \
  --ssh-host courier-b --ssh-config ~/.ssh/courier-b.config
```

If machine A already has 20 pairings, it can only join a machine that it is paired with, under
a name not in use (the new pairing replaces the old one and has to be enabled again). For any
other machine, `join` stops before the code is used: revoke a pairing that you no longer need
on machine A (`courier status`, then `courier revoke`), and join again. It also stops if
machine B gives no answer. Then look at machine B before you revoke anything: it cannot be
reached, its `authorized_keys` still has the line of an earlier code, the code is no longer open
(`courier status` there shows an open one), or it runs release 2026.12.24 or older, which cannot
say which machine it is (update it). An open code stays open for its 10 minutes.

### If a join ends without a clear result

`join` changes two machines, one after the other. If the connection breaks after machine B took
the code, or machine A cannot write its state, machine B can have a pairing that machine A does
not have. `join` then says that the code may have been used. Do not repeat it at once, and
revoke nothing before you looked at both machines:

1. Run `courier status` on both machines. On machine B, look for an open pairing code in the
   first line, and for machine A under `Paired machines`. The pairing id is after `--pair` in
   its `authorized_keys:` line; compare it with the line that `courier pair` printed for this
   code. On machine A, look for the name that you gave to `join`.
2. Then:
   - Machine B still shows the open code, and no pairing with that id: the code was not used.
     Correct the connection and run the same `join` again.
   - Both show the new pairing: the join is complete. Go on with step 7.
   - Only machine B shows it: the pairing is one-sided. It is not enabled, so no messages flow.
     To finish, make a new code on machine B, put its line in `authorized_keys` in place of the
     one before, and join again: the new pairing replaces the one-sided one. If you do not want
     the pairing, run `courier revoke` on machine B for that name and remove its key line.
   - Machine B shows neither the code nor a pairing with that id: the code expired or was
     replaced. Make a new code.
3. If you were pairing the same machine again, machine B already dropped the earlier pairing
   when it took the code. Machine A still lists the earlier one, but it no longer works
   (`courier status` there shows an error after the next exchange). A new join replaces it too.

If the two machines show something else, change nothing and compare the whole output first.

## 7. Enable on both machines

The pairing starts off. Each machine enables it with its own name for the other machine:

```bash
courier enable machine-b    # on machine A
courier enable machine-a    # on machine B
```

Messages flow only when both machines have the pairing enabled. Each side learns the state
of the other at the next exchange.

## 8. Add agents and allow them

Each session that uses agent-courier (Claude Code, Codex CLI or Antigravity CLI) is one agent.
Add an agent on each machine:

```bash
courier agent add writer    # on machine A
courier agent add helper    # on machine B
```

The command shows the token one time and a `claude mcp add` command (for Codex CLI or
Antigravity CLI, refer to [mcp.md](mcp.md#connect-a-client)), for example:

```bash
claude mcp add --transport http courier http://127.0.0.1:47800/mcp --header "Authorization: Bearer cour_..."
```

Run that command in the project directory of the session. It uses Claude Code's default
(local) scope, which keeps the token in your user configuration. Do not add `--scope project`:
that writes the token into `.mcp.json` in the project, which can end up in a commit. To keep
the token out of your shell history, start the command with a space if your shell ignores
such lines (`HISTCONTROL=ignorespace` in bash, `setopt HIST_IGNORE_SPACE` in zsh).

agent-courier keeps only a hash of the token. If you lose the token, run
`courier agent token <name>`: it shows a new token one time and stops the old one. The agent
keeps its identity, inbox, allow list, auto-approve and counts. Do not remove the agent for
this: removing deletes its inbox, its allow list and its idempotency records, its waiting
messages do not go, and what it sent before an update from 2026.12.10 or earlier can no
longer be adopted. An agent added again under the same name is a new agent and gets none of
that back.

Then allow the two agents to talk. Both machines must allow:

```bash
courier allow writer machine-b/helper    # on machine A
courier allow helper machine-a/writer    # on machine B
```

## 9. Run the service

Run `courier serve` on both machines and keep it running:

```bash
courier serve
```

- On machine A, the service makes one exchange with machine B every 15 to 20 seconds. After an
  agent sends, the exchange starts in 2 seconds. After errors, the interval increases to a
  maximum of 5 minutes, for that paired machine only. Each paired machine has its own schedule,
  and up to 4 exchanges run at the same time: one that is unreachable or slow does not delay
  the others. When 4 are running, the others wait their turn; the one that has waited longest
  goes next, so each paired machine is reached however many there are (with 4 slow exchanges
  running all the time, each waits a little longer). A send wakes only its own paired machine (a send over a pairing where this machine answers wakes
  none; it reads the list of pairings again, and starts a new one found there).
  A machine paired while the service runs is found within one interval, even while others
  back off, and its first exchange starts when it is found if fewer than 4 exchanges run.
- On machine B, the service gives the MCP endpoint to its sessions. The exchanges come through
  the forced command.

To start the service automatically, use a user service. An example for systemd:

```ini
# ~/.config/systemd/user/agent-courier.service
[Unit]
Description=agent-courier

[Service]
ExecStart=/usr/local/bin/node %h/agent-courier/bin/courier.js serve
Restart=on-failure

[Install]
WantedBy=default.target
```

On macOS, use a LaunchAgent with the same command.

## Start Claude Code sessions locally (macOS)

On macOS, start the Claude Code sessions that use agent-courier from a terminal on the machine
itself, not from an SSH login. A Claude Code started in an SSH session cannot read the login
keychain, so it reports "Not logged in". `courier serve` and the forced command do not need
the keychain.

## On one machine

Agents of one `courier serve` cannot write to each other: an agent writes only to an agent of
a paired machine. To link agents on one machine, run two instances, each with its own data
directory and port, and pair them with a command in place of SSH. The two instances act as
two machines; each agent belongs to one of them.

```bash
# The first instance (A) and the second (B), each in its own data directory.
COURIER_HOME=~/.config/agent-courier-a courier init --name machine-a --port 47801
COURIER_HOME=~/.config/agent-courier-b courier init --name machine-b --port 47802

# B makes a code. Do not add its line to authorized_keys: take the command between the
# quotes after command= and give it to A as a JSON array.
COURIER_HOME=~/.config/agent-courier-b courier pair --name machine-a

COURIER_HOME=~/.config/agent-courier-a courier join ABCD-EFGH-IJKL-MNOP-QRST --name machine-b \
  --command '["/usr/bin/env","-i","HOME=/Users/you","COURIER_HOME=/Users/you/.config/agent-courier-b","/path/to/node","/path/to/agent-courier/bin/courier.js","exchange","--pair","<id>"]'

COURIER_HOME=~/.config/agent-courier-a courier enable machine-b
COURIER_HOME=~/.config/agent-courier-b courier enable machine-a
```

- Each item of the array is one argument, with no shell: write absolute paths, as `pair`
  printed them. A calls this command for each exchange and reads the answer from it.
- `pair` prints the command for a shell: a path with a space or another special character is
  in single quotes there. In the array, write the plain path, without those quotes, for
  example `"/Users/Jane Doe/agent-courier/bin/courier.js"`.
- Then add agents and allow them as in [step 8](#8-add-agents-and-allow-them), each with the
  `COURIER_HOME` of its instance: for example `claude` on A and `codex` on B, with
  `courier allow claude machine-b/codex` on A and `courier allow codex machine-a/claude` on B.
  An agent writes to `machine-b/codex`, not to `codex`.
- Run `courier serve` for each instance, each with its own `COURIER_HOME`. Connect each client
  to the port of its instance.
- Codex CLI and Antigravity CLI need auto-approve. Refer to [mcp.md](mcp.md#connect-a-client).

Claude Code, Codex CLI and Antigravity CLI were tested this way on one machine, in every
combination.

## Day-to-day commands

| Command                                | Function                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `courier status` (`--json`)            | Agents, pairings, the state of the other side, the last error                                        |
| `courier agent list`                   | Agents, auto-approve, unread count and allowed agents                                                |
| `courier agent token <name>`           | A new token, shown once; the old one stops working. Inbox, allow list and settings stay              |
| `courier agent adopt <name>`           | After an update from 2026.12.10 or earlier: gives the agent the messages from before that name it    |
| `courier agent remove <name>`          | Deletes agent, inbox and allow list. Ends adoption. Waiting sends become `unsent` or `in-flight`     |
| `courier auto-approve <agent> on\|off` | Sends without your approval. The loop limit still asks                                               |
| `courier allow` / `disallow`           | Changes who can talk. Both machines must allow. `disallow` settles what waits for that agent at once |
| `courier pause <machine>`              | Stops the pairing. Waiting messages become `unsent` (or `in-flight`)                                 |
| `courier enable <machine>`             | Starts it again. Old messages do not go                                                              |
| `courier revoke <machine>`             | Removes the pairing. Waiting messages become `unsent` (or `in-flight`)                               |

To revoke the link fully, also remove the key line from `~/.ssh/authorized_keys` on machine B.

If you updated from 2026.12.10 or earlier, you may still have sent messages to adopt.
Starting with 2026.12.24, removing the agent permanently ends that option for its messages,
even if you reuse the name. If you only need a new token, use `courier agent token <name>`.

## Update

From release 2026.12.10 or earlier, follow
[Update from 2026.12.10 or earlier](#update-from-20261210-or-earlier) instead: some of its
steps come before the update.

From a later release:

```bash
cd ~/agent-courier && git pull && npm ci
```

Then restart `courier serve`. Update both machines: the two must use the same exchange version.

### Update from 2026.12.10 or earlier

This update also renews every agent's identity: the state of those releases cannot tell an
agent from an earlier one of the same name (see [Design](design.md#which-agent-sent-a-message)).
Every token stops working, every message from before the update belongs to no agent until you
adopt it, and what was still queued is not sent again by itself. Each machine is updated on its
own, and the other machine calls this one over SSH whenever it exchanges, which runs the new
release as soon as it is installed. So first finish what is under way, on both machines.

Two users take part, one on each machine. Each agent knows what it sent; only the other
machine can tell what arrived there. Follow the steps in order on both machines. If one machine
was updated while the other still ran the older release, see
[One machine updated first](#one-machine-updated-first).

#### Before the update

1. Agree with the user of the other machine to update both. Tell the agents on both machines
   to send and answer nothing new until the update is done. Keep `courier serve` running on
   both machines, with the pairing on.
2. Wait until `courier status` shows `queued 0` for every agent on both machines. This only
   says that nothing waits any more: a message refused for good or expired leaves the queue
   too, so it does not say that an answer arrived. If a count stays above 0 (the other machine
   does not answer, or refuses for now), take those messages into step 3 as well.
3. Have each agent on both machines check, one by one, the messages and answers it sent that
   still matter, and note the result (see [What to note](#what-to-note)). The agent calls
   `peer_status` with the `message_id` that `peer_send` or `peer_reply` returned when it sent
   the message. For an answer, that is the answer's own id, not the id of the message it
   answers. `courier status` gives only counts, and `peer_status` without a `message_id`
   shows only the agent's last 10 messages, whatever their status: an older one is found only
   by its id. Do not call `peer_reply` again to learn what became of an answer.
   - `delivered`: it arrived. Done.
   - `refused`: it did not arrive. Note the `reason` (for example
     `that agent is not open to this one`: the other machine does not allow the sender).
   - `unsent`: it never left this machine.
   - `in-flight`: it was handed over and may have arrived; no receipt yet.
   - `queued`, `expired`, not found, or no `message_id` known: it is open. Note it, and the
     user who can check it on the other machine.

   An open item may still go while the pairing is on. If one that matters stays open, put off
   the update until the two users have settled it.

4. On both machines, `courier pause <the other machine>`. From then on that end sends no new
   message and refuses the other's for now (`not-on`). What still waits there is settled as
   `unsent`, or `in-flight` if it was handed over. Receipts still go both ways while the
   service runs: a message that this end handed over before its pause can still be taken by
   the other end while that end is not paused, and a receipt that comes later changes
   `in-flight` to `delivered` or `refused`. Enabling again never sends a settled message.
5. Wait until `courier status` on both machines shows the pairing `here paused` and
   `there not enabled (paused)`, then one more minute, so that an exchange under way has ended
   (a call takes at most 30 seconds). Have the agents check their open items once more with
   `peer_status` and bring the note up to date. Then stop `courier serve` on both machines.
   Stopping `courier serve` is not a pause: machine A runs machine B's exchange over SSH also
   while B's service is stopped.

Then, on each machine:

6. Update (`git pull && npm ci`), then `courier status`: it lists what to do for each agent. If it
   says there is no state, stop: check that this is the original data directory and that its
   state file is there, and do not run `courier init`.
7. For each agent, `courier agent token <name>` prints a new `claude mcp add` line; the old
   token no longer works. Remove the old server from the client (for example
   `claude mcp remove courier`) and add it with the new line. For Codex CLI and Antigravity
   CLI, put the new token where the old one was.
8. For each agent whose messages from before the update you want it to keep,
   `courier agent adopt <name>`. Until then, `peer_status` and `peer_inbox` do not show them.
   Skip it for a name whose agent you removed and made again, if the messages were for the
   earlier one: adopting goes by the name and cannot be undone. This holds also for a
   removal under 2026.12.17. Starting with 2026.12.24, removing an agent prevents anyone
   from adopting its remaining unadopted sent messages, even if you reuse the name.
   To replace a lost token and keep the agent's messages, use `courier agent token <name>`.
9. Start `courier serve`. When both machines are updated, `courier enable <the other machine>`
   on both. An agent's first send to a peer it knew before the update may ask for your
   approval once, also with auto-approve on. A client that cannot ask, such as Codex CLI, gets
   a refusal that says so: run `courier auto-approve <name> on` again, also when it is on
   already (see [mcp.md](mcp.md#auto-approve)).

Pairings, allow lists and auto-approve stay. Do not go back to 2026.12.10 or earlier
afterwards: that release shows every message by name again, also the ones not adopted, and
what it adds has no id when you update again.

#### What to note

Keep a short note on each machine, outside agent-courier (a text file is enough), one line
for each item: the agent, to whom, its own id, when it was queued, for an answer who asked
and when, the last status and reason, who checks it, and the outcome. Note also the questions
that still wait for an answer. Write no message text and no token. For example:

```text
On machine A
writer > machine-b/helper  id 5c0e9a31  2030-01-01 08:30  question, delivered: answer due
writer > machine-b/helper  id 6f1c2b9e  2030-01-01 09:00  question, delivered: answer due
writer > machine-b/helper  id 9a2e417c  2030-01-01 09:05  refused, not open: did not arrive

On machine B
helper > machine-a/writer  id 4b1d02aa  09:20  answers writer, 09:00: in-flight, open,
                           the user of machine A checks
helper > machine-a/writer  id not known  about 08:40  answers writer, 08:30: not in its
                           last 10, open, the user of machine A checks
```

The ids here are cut to 8 characters to keep the lines short. Write down each `message_id`
whole: `peer_status` finds a message only by its full id.

An id means something only on its own machine: the machine that receives a message gives it
an id of its own, so the id that `peer_inbox` showed helper for writer's question is unknown
on machine A. There, helper's answer shows as a `reply` whose `in_reply_to` is the id that
`peer_send` returned to writer for the question. So note who asked and when, and the asker
notes its own ids. The time helper sees is when the question arrived on machine B, which can be
later than when writer queued it; the asker checks every reply from that agent against its own
question ids. The note is needed because the records do not last: after the update, a
settled message is removed 7 days after its outcome, or once 200 newer ones of that agent
name are kept. `peer_status` then says `Not found`, and a second `peer_reply` says only that
the message was answered.

#### After the update

Nothing from before the update is sent again by itself. Once adopted (step 8), `peer_status`
with the id shows what became of an item. `peer_reply` to a message already answered says
what became of the answer only while that answer is still kept as the agent's own and is
`unsent`, `expired`, `in-flight` or `queued`; for one `delivered` or `refused`, or no longer
kept, it says only `you already answered that message`. Go through the note:

- `delivered`, before or after: it arrived. Do not send it again.
- `refused`: it did not arrive, for the `reason` shown. If it is still needed, first remove the
  cause (for example `courier allow` on both machines), then send it as below.
- `unsent`, or `expired` with `not taken within 24 hours`: it never left this machine.
- `in-flight`, or `expired` with "it may have arrived": it may be on the other machine
  already, also when no receipt came back. A message still `queued` at the pause, and handed
  over before, shows so. Ask the user there.
- `Not found`, or no id known (`you already answered that message` alone tells nothing
  either way): unknown. This does not mean that it did not arrive: the record may be removed,
  or belong to an earlier agent of that name. Ask the user there, and send nothing until they
  answer.

To check an answer, the user of the machine that asked has the asking agent, once adopted
there, call `peer_inbox` with the cursor `"0"` (and again with the new cursor while `more` is
`true`), and look for a `reply` from the answering agent whose `in_reply_to` is the asker's own
id for the question. To check a new message, look there for a `msg` from that agent at that
time. That machine keeps read messages for 7 days after they arrived, at most 200 for each
agent; once gone there too, only the two users can tell.

Send again only what did not arrive and is still needed: `unsent`, not taken, `refused` with
its cause removed, or what the user there confirmed missing. Nothing still `queued` and nothing
that arrived. Check that the pairing flows (`courier status`) and that both machines allow the
two agents, then send it with `peer_send` and a new `idempotency_key`, under the usual
approval. It goes as a new message, not as a reply: the message it answers stays answered,
since a message takes one answer, and no command undoes that.

Two lines of the note above, for example:

- helper's answer `4b1d02aa` to writer's question of 09:00 shows `in-flight` after the update.
  On machine A, writer's note gives `6f1c2b9e` for that question, and writer's `peer_inbox`
  from `"0"` has a `reply` from `machine-b/helper` whose `in_reply_to` is `6f1c2b9e`. It
  arrived: nothing is sent.
- helper's answer to writer's question of 08:30 has no id known. On machine A, writer's note
  gives `5c0e9a31`; writer's `peer_inbox` from `"0"`, read to the end, has no reply whose
  `in_reply_to` is `5c0e9a31`, and the user there confirms that none came. The user of machine
  B approves one `peer_send` to `machine-a/writer`, with a new key, that starts
  `About your question of 08:30:`. It arrives as a new message.

An idempotency key used before the update stays used for its 24 hours but shows nothing: a
retry with it sends nothing and tells nothing (the agent is told to check with the other side
and use a new key). A new token does not bring back what the old key stood for. A key is no
way to look an item up: use the note.

#### One machine updated first

If one machine runs the update while the other still runs 2026.12.10 or earlier and has not
paused the pairing (steps 1 to 5 were not done on both), a reply that the older machine
queued to a message from before the update is refused here for now (`not-yet`) until the
message is adopted here. The older machine keeps the reply queued (its `peer_status` shows a
reason "not known here") and tries again with each exchange only as long as:

- it is still queued there. Pausing or revoking the pairing there, or updating that machine,
  settles it as `in-flight` (it was handed over), and it is not tried again, also after you
  adopt and enable;
- the pairing is on at both ends. While this machine is paused or not enabled, the reply is
  not sent (or refused for now, `not-on`) and stays queued;
- at most 24 hours have passed since the reply was queued there (not since the update). At
  24 hours exactly it can still go, with the two clocks in step; after that it is not
  collected again and expires there. A call already under way with it, and a receipt that
  comes later, still settle it while it is `queued` or `in-flight`; once it shows `expired`
  with "it may have arrived", 2026.12.10 no longer changes it: ask the user of the updated
  machine whether it arrived. Do not decide by the clock whether to send it again: look at its
  status.

What this machine does with it:

- Not adopted yet, and the message is still kept here: refused for now (`not-yet`), unless
  it was answered before the update (`already-answered`). If nobody adopts the message before
  the reply's 24 hours are over, the reply expires there (`expired`), with no refusal for good.
- Adopted: taken if this machine still allows the sender and the message has no answer yet,
  as for any reply. An adopted message that the cleanup removes leaves what a reply needs (see
  [peer_reply](mcp.md#peer_reply)), so a reply can still be taken after the message itself is
  gone. Adopting is no promise that it arrives: the other checks still apply.
- Refused for good, and settled as `refused` there: `not-open` (not allowed; allowing later
  does not bring it back), `not-a-reply` (the message was removed here before it was adopted,
  7 days after its outcome or beyond the latest 200 of that agent name: no reply link is kept
  for a message nobody adopted, so adopting later does not help) or `already-answered`.

While such a reply waits, later messages from that agent to the same agent wait behind it
(`waits-behind`), so that they do not arrive first. Each keeps its own 24 hours and can expire
while it waits. To let them go on, adopt the message, or let the reply expire. Messages between
other agents, and in the other direction, do not wait. The waiting ones still count toward the
10 messages that an agent may have waiting: at 10, the agent there can send to nobody until you
adopt or some expire, so do not let it write on to an agent that does not get its reply. If this
machine runs 2026.12.24 or older, it does not hold them: they can arrive before the reply.

Of the refusal codes, only `not-yet`, `waits-behind`, `not-on`, `hourly`, `unread` and `loop` are
for now (see [Design](design.md#exchange)).

If the pairing is revoked at one end, it depends on which. When the machine that answers the
calls (machine B) no longer has it, the next call from machine A gets that answer: machine A
shows "pair again" and settles what waited there as `unsent` (or `in-flight`). When machine A
revokes it, machine A makes no more calls for it, so machine B is never told: a reply that
waits there stays queued until it expires, or until the pairing is paused or revoked there
too, or that machine is updated. In both cases the users check `peer_status` on each machine
for their own messages.

So once the older machine is paused or updated, do not wait for such a reply: handle it there
as in [After the update](#after-the-update).

The line in `authorized_keys` holds the absolute paths of `node` and of the checkout. After you
upgrade Node (with nvm, Homebrew or mise the path changes) or move the checkout, make a new
line for each pairing that machine B answers, and replace that pairing's line in
`~/.ssh/authorized_keys` on machine B:

1. On machine B, run `courier status` with the `node` and the checkout the line should use,
   and with the original data directory (the same `COURIER_HOME`, if you set one). The
   template for each pairing starts after `authorized_keys:`; the paths in it come from the
   `node`, checkout and `COURIER_HOME` of that run. Check them in the template: `HOME=`,
   `COURIER_HOME=` (if any), the path of `node` and of `bin/courier.js`. If one is not what
   the line should use (for example `courier` on your `PATH` still runs the old checkout),
   stop and run it again with the right ones.
2. Find the template of this pairing, and check the id after `--pair` against the line in
   `authorized_keys`. If they differ, stop and check which pairing that line is for.
3. Drop the `authorized_keys:` label. Replace `<public key of machine-a>` (the name differs
   per pairing) with the dedicated public key that this pairing's line already uses: the same
   key, not another pairing's. If you cannot tell which key that is, stop.
4. Keep the rest as the template prints it: the command with its quotes, the pairing id and
   `restrict`. Replace only this pairing's line, as in
   [step 5](#5-allow-the-key-on-machine-b-with-its-forced-command), and leave the other lines
   as they are.

Lines made by v2026.11.11 and earlier start without `/usr/bin/env -i`. Replace them the same
way: only the new line keeps variables such as `NODE_OPTIONS` away from `node`. Until then, an
old line still exchanges with the default data directory. With a `COURIER_HOME` in an old
line, the exchange fails until you replace it: under SSH without `env -i`, `courier exchange`
takes neither `COURIER_HOME` nor `HOME` from the environment, because the client may have set
them.

With two instances on one machine (see [On one machine](#on-one-machine)), the paths are kept
in the pairing on A, and no command changes them. `courier status` on A then shows
`last error: exited with 127` (or `with 1`). Pair again: run `courier revoke machine-b` on A
and `courier revoke machine-a` on B, make a new code on B, join on A with the new command, and
enable on both. Revoking removes the allow entries of that pairing, so run `courier allow` on
both again. Messages that waited for the old pairing do not go.

## Problems

| What you see                                                                                    | Cause and fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `courier: the ssh config names no IdentityFile for ...`                                         | Add `IdentityFile ~/.ssh/courier-b` (the dedicated key) to the `Host` block in the config file of step 3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `courier: no state in ...: run courier init first`                                              | The data directory is empty, or `COURIER_HOME` points to a different directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `the port is in use: is courier serve already running?`                                         | Another process uses the port. Stop the other `courier serve` or free the port. The port is set once by `courier init`: running `init` again does not change it, and no command changes it. To use another port, start over in a new data directory (`COURIER_HOME`), which means pairing and adding agents again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `status` shows `last error: exited with 255`                                                    | ssh failed. Run the test in [step 5](#5-allow-the-key-on-machine-b-with-its-forced-command) and read the ssh message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `status` shows `last error: exited with` another number, such as 127 or 1                       | The forced command could not start: a wrong path in `authorized_keys`. 127 usually means the `node` path is wrong (for example after a Node upgrade), 1 the checkout path. Take the current line from `courier status` on machine B                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `status` shows `last error: the other machine could not answer`                                 | The forced command ran and answered with an error: wrong `--pair` id in `authorized_keys` (after pairing again, use the new line), no state on machine B, a different `COURIER_HOME`, or an old line with `COURIER_HOME` but without `/usr/bin/env -i` (see [Update](#update))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `status` shows `last error: timed out`                                                          | Machine B did not answer in 30 seconds. Look at the network and at `sshd` on machine B                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `status` shows `the other machine no longer has this pairing: pair again`                       | Machine B revoked or paired again. Make a new code on machine B and join again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| The agent gets `Refused: the pairing with ... is not on at both ends now`                       | Enable on both machines, and wait for one exchange (up to 20 seconds)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `peer_status` shows `refused`, `that agent is not open to this one`                             | The receiving machine does not allow the sender. Run `courier allow` there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Messages stay `queued`                                                                          | The other side is paused, does not answer, or limits its inbox. `courier status` on both machines shows the reason. After 24 hours, messages expire                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Claude Code shows `unauthorized` (401)                                                          | The client does not have the agent's current token: it was lost or replaced, it is from before an update from 2026.12.10 or earlier, or the agent was removed. `courier agent list` shows whether the agent is there. If it is, run `courier agent token <name>` and give the client the new line (remove its old courier server first); the agent keeps its inbox and allow list. Do not remove the agent for this. Only if it is not there, add it again and run `courier allow` for it again: it is a new agent                                                                                                                                                                                                                                                                                                                    |
| The agent gets `Denied: ... this client cannot ask (MCP elicitation)`                           | The client cannot show approval questions. Use a client with elicitation, or turn on `courier auto-approve` for that agent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Antigravity CLI gets `Not sent: the user did not approve.` without a question                   | Antigravity CLI does not show agent-courier's approval question and declines it. Turn on `courier auto-approve` for that agent; Antigravity CLI then asks before each tool call itself                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `courier: .../state.json can be read by other users; run chmod 600 on it`                       | Someone changed the mode. Run `chmod 600` on the file (and `chmod 700` on the directory)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `could not lock .../state.lock` or `.../state.lock.os`                                          | Another courier process held the state for more than 5 seconds; try again. The message names the process when it can. A lock is taken over only when its holder is gone; if that process is stuck (for example stopped with Ctrl-Z), resume or stop it. An empty or malformed lock file is taken over after 10 seconds. A lock file that cannot be read (for example its permissions were changed) is never taken over: fix or remove it by hand when no courier process runs. If a process could not remove its own lock (it warns `letting go of state.lock failed`), other processes are busy until that process changes the state again (for `courier serve`, at the latest its hourly cleanup) or stops. When the system does not tell the time it started (some sandboxes), a lock whose process still runs is never taken over |
| `courier: the lock on ... was taken over before this change was written; nothing was written`   | A `courier serve` of 2026.12.10 or earlier still runs and took the lock over. Nothing was changed; try again, and restart `courier serve` after the update                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Claude Code shows the courier server as failed (`ECONNREFUSED`) after `courier serve` restarted | Claude Code does not reconnect by itself. Run `/mcp`, choose `courier`, then **Reconnect**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

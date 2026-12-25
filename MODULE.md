## Purpose

`terminals` lets a person, a script, an agent or another module drive terminals that stay alive: start an agent or a
shell, type into it, wait until it is done, read its screen, watch it live, and end it. The terminals are kept by
herdr-core (`hc`), a daemon on the same machine; this module is its door into the Argus server. Every herdr-core
method is an endpoint, `POST /api/terminals/<method>`, whose body is the method's params and whose answer is its
result; a terminal's screen and the stream of changes are WebSockets; and other modules get the same through
`call()`, `attach()` and `events()`.

It also runs **agents that speak ACP** (the Agent Client Protocol: Claude Code through `claude-agent-acp`, Codex
through `codex-acp`, Grok Build, which speaks it itself, and any other ACP agent) in herdr-core terminals, and gives their conversation as data instead of
a screen: the answer as it is written, tool calls with their status and diffs, permissions to answer, the plan, the
usage. `POST /api/terminals/agent.<verb>` and the `agent.events` WebSocket. Such an agent outlives the Argus server
like any terminal, and nothing of its conversation is lost while the server is down.

## Problem

herdr-core speaks JSON-RPC on a Unix socket that only the user's own processes can open, and its live streams
(a terminal's bytes, the events) use a framed binary protocol with flow control. A browser, an HTTP client, or a module
in the Argus server cannot use that socket as it is. Without this module each of them would run the `hc` command line
once per call and parse its output, or implement the socket protocol, the framing and the credit themselves.

## Concepts

- **herdr-core and its session.** One daemon per session (`HC_SESSION`, `default` unless set), listening on one
  socket. The module opens one connection to it, switched to framed mode by the `hello` handshake, and makes it again
  when it is lost. `connected()` says whether it is up now.
- **Terminal.** A program in a pseudo-terminal, kept by herdr-core. Its **address** is `t7` (or `machine/t7` for one
  on another machine); it may also have a **name** (1 to 32 of `a-z 0-9 - _ .`, unique among live terminals). Every
  `terminal` field takes the address or the name. Its `state` is `live` or `finished`; a finished terminal keeps its
  facts and screen until `terminal.rm` removes it. Other facts: `argv`, `cwd`, `labels` (free `key=value` pairs, for
  finding terminals again), `parent`, `keep`, `cols` and `rows`, `exit_code`, `reason` (why it ended).
- **Status and turn.** A program that reports its status (an agent, through OSC 7501) has a word in `status.state`:
  `idle`, `working`, `done`, `blocked` or `error`. `turn` goes up each time the status leaves `working`.
  `terminal.wait` waits until the program is not `working`; a program that never reports is `working` until it
  exits. A wait that runs out of time is a check-in (`ended: false`), not an error.
- **Template.** A role in herdr-core's config (`templates.list`). When `argv[0]` of `terminal.run` names one, herdr-core
  starts its command and sends its body, plus the rest of `argv`, as the first message once the agent is ready.
- **Viewer.** A client attached to a live terminal's screen (`terminal.attach`). It gets raw VT bytes, the first paint
  and then live output, for a terminal emulator such as xterm.js. The last active viewer sets the size; an `observe`
  viewer only watches.
- **Event.** A change of a terminal's facts, in order, with a rising `seq`: `created`, `lost`, `restarted`, `keep`,
  `finished`, `removed`, `status`, `turn`, `title`, `labels`, `size`, `doc`. A subscription starts with a snapshot of
  the matching terminals and the `seq` it is at; a `heartbeat` comes every 15 s; a reader that falls behind gets
  `missed` and a fresh snapshot instead of the backlog.
- **Machine.** Another computer whose herdr-core this one reaches over ssh (`machine.add`); `on` in a call runs it
  there.
- **Doc.** A named JSON value herdr-core keeps, with a version for safe updates (`doc.get`, `doc.set`).
- **ACP agent.** A program that speaks the Agent Client Protocol: JSON-RPC 2.0, one message per line, on its stdin and
  stdout. Its **kind** (`claude`, `codex`, ...) names an adapter of the settings, the command line that starts it.
  `agent.start` runs it in a terminal of its own through a small shell script: the terminal goes into raw mode (so it
  passes bytes unchanged), and both directions are copied as they pass to files beside the agent, on its machine:
  `~/.local/state/argus-agents/<id>/in.jsonl` (what was sent to it) and `out.jsonl` (what it wrote), with its stderr
  in `err.log`. The module types into the terminal through an attach and reads the agent's messages from `out.jsonl`
  by bytes, from where it left off (`tail -c` through `machine.exec`, whatever the file's size; a line over 8 MB is passed
  over); an agent whose files cannot be read says so in its `error`;
  everything it knows about an agent is rebuilt from the two files, so a restart of the Argus server loses nothing.
  The terminal carries the labels `argus.agent` (the agent's id), `argus.kind`, `argus.dir` and `argus.name` (the
  agent's name), by which the module finds its agents again, and their names, when herdr-core connects.
- **Session, turn, entry.** An agent has one ACP session (`sessionId`). A **turn** starts with `agent.prompt` and ends
  when the agent answers it (`stopReason`: `end_turn`, `cancelled`, `max_tokens`, `refusal`, ...); one turn at a time.
  The conversation is a list of **entries**: `{kind:"user"|"agent"|"thought", text}`, `{kind:"tool", id, title, tool,
  status, content, locations, input}` (status `pending`, `in_progress`, `completed`, `failed`; content as ACP gives it:
  text, diffs, terminals) and `{kind:"turn", stopReason}`; a turn cut short by the agent's end is marked
  `interrupted` once the agent is resumed. Every entry also says when it began, `at` (ISO 8601, UTC, with
  milliseconds: `2026-11-30T17:42:20.123Z`): a prompt when it was sent, the others when the agent wrote their first
  line; it does not move while the entry grows or its status changes, and it outlives a restart of the server. The
  entries keep their order over a restart too (0.2.25): what an agent wrote between two turns (Claude Code compacts
  its context when idle, and begins turns of its own) stays before the prompt sent after it, so an entry's index
  names the same entry before and after. A turn Claude Code begins by itself (a background task's notification, a
  scheduled wakeup, another session's message, compacting when idle) is a turn too (0.2.26): the agent is `busy` and
  says what it is `doing` while it runs, and it ends with `{kind:"turn", stopReason:"end_turn", own:true}`
  (`interrupted` when the agent ended in it). It has no prompt; one sent during it is taken into it, and the turn
  then ends with that prompt's answer, as any turn, without `own`. `agent.cancel` stops it. The server knows of such
  a turn from Claude's adapter, which it asks for Claude Code's state when it opens the session: an agent started
  before 0.2.26 says nothing of it until it is resumed (`agent.kill`, `agent.resume`). An
  entry written before version 0.2.9 has no `at` (a prompt sent before it, and what an agent started before it wrote and
  the server reads again after a restart). A **permission** is a question the agent asks before a tool runs, with options (kinds `allow_once`,
  `allow_always`, `reject_once`, `reject_always`); it waits in `pending` until `agent.permission` answers it. A
  **mode** (one of the agent's `modes`) sets how much it may do without asking.

## Examples

Every call is a `POST` with a JSON object as its body. A method that takes no params still needs `-d '{}'`: without
a body the answer is 400 (`body must be object`).

### An agent: start it with its task, wait, read, end it

Start an agent from a template, in the project's folder, with a label to find it by. Give the task here rather than
sending it later: a message sent to an agent that is still loading can be lost. `cwd` matters: without it the
program starts where herdr-core runs.

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"argv":["reviewer","Review src/x.ts and write what you find to review.md"],"name":"review","cwd":"/home/me/project","labels":{"role":"reviewer"}}' \
  http://127.0.0.1:7700/api/terminals/terminal.run
```

The answer is the new terminal's facts (shortened here):

```json
{
  "address": "t7",
  "name": "review",
  "cwd": "/home/me/project",
  "labels": { "role": "reviewer" },
  "state": "live",
  "template": "reviewer",
  "first_message": { "sent": true, "started": true, "turn": 1 },
  "status": { "state": "working" },
  "turn": 0,
  "cols": 200,
  "rows": 120,
  "created_ms": 1795500000000,
  "screen": "exact"
}
```

Without a template, `argv` is the program and its arguments, `{"argv":["claude"],"name":"agent","cwd":"..."}`, and
`line` is a shell line instead: `{"line":"npm test","name":"tests","cwd":"..."}`. An empty body starts the machine's
own shell. Templates are listed by `templates.list`:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:7700/api/terminals/templates.list
```

```json
{ "templates": [{ "name": "reviewer", "description": "Reviews code", "command": "claude", "error": null }] }
```

Wait until it is not working any more (the answer comes when it stops, or after `timeout` seconds as a check-in):

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"review","timeout":600}' http://127.0.0.1:7700/api/terminals/terminal.wait
```

```json
{ "terminal": "t7", "ended": true, "reason": "status", "status": "idle", "turn": 1, "children": [] }
```

Send it text, as if typed and submitted with Enter, and wait for the turn it starts:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"review","text":"Now check the tests too.","wait":true,"timeout":600}' \
  http://127.0.0.1:7700/api/terminals/terminal.send
```

```json
{
  "turn": 1,
  "status": "idle",
  "started": true,
  "wait": { "terminal": "t7", "ended": true, "reason": "status", "status": "idle", "turn": 2, "children": [] }
}
```

herdr-core holds the text while a person is typing in the same terminal, and refuses a `blocked` program unless
`"force": true`. `"if":"idle"` types only when the status is exactly that.

Read the screen as text, with 50 lines of history above it:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"review","lines":50}' http://127.0.0.1:7700/api/terminals/terminal.read
```

```json
{ "text": "Done: two findings, written to review.md.\n> ", "complete": true, "how": "history", "why": null }
```

Press keys, or stop what it is doing:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"review","keys":["esc"]}' http://127.0.0.1:7700/api/terminals/terminal.keys
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"review"}' http://127.0.0.1:7700/api/terminals/terminal.interrupt
```

```json
{ "turn": 2, "status": "idle" }
```

```json
{ "outcome": "stopped", "key": "esc" }
```

End it (hangup, then terminate, then kill), then remove the finished terminal:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"review"}' http://127.0.0.1:7700/api/terminals/terminal.kill
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"terminal":"review"}' http://127.0.0.1:7700/api/terminals/terminal.rm
```

`terminal.kill` answers the terminal's facts, now with `"state": "finished"` and `"reason": "killed"`;
`terminal.rm` answers `{ "removed": "t7" }`.

### An ACP agent: a conversation instead of a screen

Start one (`kind` is an adapter of the settings; `on` a machine, for one elsewhere; `workspace`, a running hvm
workspace of that machine to run it in; `instructions`, text added to the
agent's own system prompt, kept for the session and sent again when it is resumed; `prompt`, sent as the first prompt
once the session is open). The answer comes once its session is open:

```sh
curl -s -H "Authorization: Bearer $(argus token)" -H 'Content-Type: application/json' \
  -d '{"kind":"claude","cwd":"/home/me/app","name":"reviewer","mode":"default"}' \
  http://127.0.0.1:7700/api/terminals/agent.start
```

```json
{ "agent": { "id": "a1b2c3d4", "name": "reviewer", "kind": "claude", "cwd": "/home/me/app", "terminal": "t9",
  "state": "live", "busy": false, "images": true, "files": true, "steering": true, "held": [], "topic": null,
  "doing": null, "mcp": true,
  "sessionId": "f5f1a932-8123-4a3b-9e32-b9703843d1c5", "mode": "default",
  "modes": [{ "id": "default", "name": "Default" }, { "id": "acceptEdits", "name": "Accept Edits" }],
  "options": [{ "id": "effort", "name": "Effort", "type": "select", "currentValue": "high",
    "options": [{ "value": "low", "name": "Low" }, { "value": "high", "name": "High" }] }],
  "commands": [], "subagents": [], "background": [], "pending": [], "entries": 0, "updated": 1795500000000 } }
```

Send a prompt; the answer is at once, while the turn runs (`busy: true`). A second prompt during a turn is taken into
that turn when the agent's `steering` is true (Claude's is), and waits for the turn's end otherwise (`held`, see
below):

```sh
curl -s -H "Authorization: Bearer $(argus token)" -H 'Content-Type: application/json' \
  -d '{"agent":"a1b2c3d4","text":"Review src/auth.ts for error paths."}' \
  http://127.0.0.1:7700/api/terminals/agent.prompt
```

Follow it on `ws://127.0.0.1:7700/api/terminals/agent.events` (the token as a header or as the subprotocol
`argus-token.<token>`, as for the attach), `?agent=a1b2c3d4` for one agent. First `{"agents":[...]}`, then:

| message                                    | when                                                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `{"type":"entry","agent","index","entry"}` | an entry is new or changed (a tool call's status, its diff)                                                                       |
| `{"type":"append","agent","index","text"}` | more text for the entry at `index` (the answer as it is written)                                                                  |
| `{"type":"agent","agent":{...}}`           | the agent changed: `state`, `busy`, `pending`, `title`, `mode`, `options`, `commands`, `subagents`, `background`, `plan`, `usage` |
| `{"type":"removed","agent"}`               | `agent.rm` forgot it                                                                                                              |

Or read it, from entry `from` on, with `agent.get`:

```json
{ "agent": { "id": "a1b2c3d4", "busy": false, "pending": [], "...": "..." },
  "entries": [
    { "kind": "user", "text": "Review src/auth.ts for error paths." },
    { "kind": "tool", "id": "toolu_01", "title": "Read src/auth.ts", "tool": "read", "status": "completed" },
    { "kind": "agent", "text": "Two paths swallow the error: ..." },
    { "kind": "turn", "stopReason": "end_turn" } ] }
```

A permission waits in `pending` (`{"request":"#3","toolCallId":"toolu_02","title":"Edit src/auth.ts","options":[...]}`)
until it is answered with one of its `optionId`s, or without `option` to answer it cancelled:

```sh
curl -s -H "Authorization: Bearer $(argus token)" -H 'Content-Type: application/json' \
  -d '{"agent":"a1b2c3d4","request":"#3","option":"allow"}' http://127.0.0.1:7700/api/terminals/agent.permission
```

A prompt may hold pictures (a screenshot): `images`, each `{mimeType, data}` (png, jpeg, gif or webp, the bytes in
base64, up to 10), with or without `text`. Only an agent whose `images` is true takes them (it said so
in ACP `promptCapabilities.image`); the others refuse them with 400 `TERMINALS_AGENT_NO_IMAGES`. The prompt's entry keeps
each picture's `mimeType` and `bytes`, not the picture; `agent.image` gives the picture (below).

Files go the same way, embedded in the prompt (ACP embedded resources): `files`, each `{uri, mimeType}` and the contents
as `text` (a text file) or `data` (any other, in base64), up to 10. `uri` says where the file came from
(`file:///Users/me/notes.md`); its last part names it. Only an agent whose `files` is true takes them (ACP
`promptCapabilities.embeddedContext`); the others refuse them with 400 `TERMINALS_AGENT_NO_FILES`. What the model sees
is the adapter's choice: Claude's puts text into the context and sends a pdf as a document and a picture as one, and
skips other types. The entry keeps each file's `name`, `mimeType` and `bytes`. A prompt's body (`agent.prompt`) may be 32 MiB.

Subagents (Claude's Agent and Task tools) run inside the agent's session. The Agent call's entry has `subagent`, the
kind it started (`Explore`, `Plan`, `general-purpose`), and `title`, what it was asked; the subagent's own calls and
words are entries with `parent`, the id of that call, kept apart from the agent's words (subagents run side by side).
While a turn is on, the agent's `subagents` lists the ones at work, each `{id, type, title, status}`. Every tool entry
has `name`, the tool's own name as the adapter gives it (`Bash`, `Edit`, `Agent`); `tool` is the ACP kind.

What an agent left running in the background is its `background` (0.2.28), turn or no turn: a command it started in
the background, a monitor, a background subagent, each `{id, type, title, call?, since}` (`type` as Claude Code names
it, `local_bash` for a command; `call` is the id of the tool entry that started it; `since` when it was first seen). An
agent that is not `busy` and has some is not resting: the work goes on outside its turn, and when a task ends it
begins a turn by itself. Only what the agent's own program started that way is known: the processes a command starts
in turn (a script that runs other agents) are no tasks of it, and show only as that one command. Only Claude Code
says it, through the same request as its state: an agent started before 0.2.28 has none until it is resumed
(`agent.kill`, `agent.resume`, which ends what it has in the background), and for the other kinds it is empty.

A picture a tool call gives (a screenshot the agent read) is kept out of the call's entry, which goes out with every
event: the entry's `images` names each one's `mimeType` and `bytes`, its `content` holds the same in place of the
data, and `agent.image` (`{"agent":"a1b2c3d4","index":12,"image":0}`) gives one, `{mimeType, data}` with the bytes in
base64; 404 `TERMINALS_IMAGE_NOT_FOUND` when the entry has no such picture. The pictures of a prompt are given the same
way, by the index of the prompt's entry.

A prompt sent while a turn is on goes into that turn when the agent's `steering` is true (Claude's adapter: the
`_session/steering` extension, as Claude Code takes what is typed while it works): the agent reads it between its
steps, and the prompt's entry comes once it has taken it. Had the turn just ended, the prompt starts a turn of its own.
Such a prompt is answered once the agent has said it took it (at once, as a rule); an agent that says nothing in 15 s
has not taken it: 504 `TERMINALS_AGENT_NOT_TAKEN`, and the prompt is not sent again.

An agent without steering (pi, Grok) takes nothing into its turn, so the server keeps such a prompt: it is
listed in the agent's `held` (`{ "text", "images", "files", "at" }`, the oldest first) and answered at once, and when
the turn ends the oldest held prompt starts a turn of its own; its entry comes then. `agent.cancel` drops the held
prompts with the turn, the agent's end drops them, and so does a restart of the server: they are kept in memory only.
At most 20 wait. One more is refused with 409 `TERMINALS_AGENT_BUSY`.

To interrupt only the current turn, take `advanceToken` from the first item in `held` and send it with the agent ID.
If the first item has no token, this operation is unavailable. Never substitute `agent.cancel`.

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"agent":"a1b2c3d4","advanceToken":"0123456789abcdef0123456789abcdef"}' \
  http://127.0.0.1:7700/api/terminals/agent.advance
```

HTTP 202 acknowledges the interruption request.

```json
{ "accepted": true }
```

Pending questions and permissions are cancelled. The first item shows `advancing: true` until the turn ends.
The server then dispatches one prompt per turn, oldest first, with the original images and files. Observe
`agent.events` or read `agent.list` again. A repeated request or a different queue head returns 409
`TERMINALS_QUEUE_CHANGED` without interrupting the next turn. Do not retry with a different token automatically.

Managed Pi with pi-acp 0.5.0 reports `busy: true` and `doing: "compacting context"` while Pi summarizes history.
An adapter timeout during observed compaction does not release the queue. Manual compaction ends on the Pi
result. For automatic compaction the server also waits for the original turn to settle and its output to flush.
Only status events cross the progress channel. No timeout settings change and no prompt is retried.

#### Bounded Pi checkpoints for one agent

Set `modules.terminals.settings.localPiSummaryAgent` to an existing local Pi agent ID. The default is empty.
After a server restart, stop and resume the idle agent once. Its managed launcher adds a Pi CLI extension for
the RPC child only and the extension checks the Pi session ID. Other IDs, remote machines, workspaces and
unmanaged commands are excluded. The `_argus/pi` notification with `event: "summary_ready"` confirms loading
on the monitored adapter. To disable, clear the setting and repeat the same restart and resume.

On automatic or manual compaction, the extension uses the current model without tools. Its input includes the
previous checkpoint, messages selected by Pi, and the beginning of a split turn. Pi retains the recent tail
and full session file. Existing structured open actions and constraints carry forward unless a replacement
cites a new source. Original evidence remains authoritative. Never treat a summary as permission to act.

The target is 10,000 tokens. The stored summary is limited to 12,000 using o200k_base, excluding the retained
tail and metadata. Provider token counts can differ. The model has a separate 16,000-token output budget for
structured data. Optional completed work and decisions are selected as whole records. An incomplete response,
invalid reference, or oversized mandatory set cancels compaction and leaves the previous checkpoint intact.
Review the session before retrying. This check cannot prove semantic completeness, especially when first
converting free-form history. The integration uses Pi's public `session_before_compact` hook (tested on 1.11.0).

An empty Pi answer or a failed prompt sets `agent.error` and produces a turn with `stopReason: "error"` and
an `error` description. If prompts remain in `held`, the queue pauses. Inspect the history first, since an
action may already have run. Use `agent.advance` with the current head token to send that item once, or
`agent.cancel` to discard the queue. A new prompt cannot bypass paused items (409 `TERMINALS_QUEUE_PAUSED`).

Before a new turn on local Pi with an `openai-codex/` model, the server waits up to 90 seconds for the system
resolver to find `chatgpt.com`. This includes the first prompt and each held prompt when its turn comes. During
the wait the agent is busy and `doing` says `waiting for DNS`. Only the lookup repeats, every two seconds after a
failure. On timeout the caller gets 503 `TERMINALS_AGENT_DNS`, or the agent shows the error for a previously held
prompt. No prompt was sent. Cancelling during the wait stops it (422 `TERMINALS_AGENT_CANCELLED`). There is no
replay after dispatch. A remote machine or workspace has its own resolver and skips this check.

`doing` of an agent (0.2.24) says what it does while a turn is on: the title of the tool call it began last and has
not ended (`"Run swift test"`, its first line, at most 120 characters), else `"thinking"` or `"writing"`, as its last
words were a thought or its answer. It is `null` between turns. A change of it comes as the agent's event, like
any change of the view. No model is asked for it.

`topic` of an agent (0.2.24) is what its conversation is about, in 3 to 6 words and in the conversation's own
language: `"Перенос записи в больницу"`. A small model makes it, through OpenRouter, and only when the settings
have `openrouterApiKey`; else it is `null` for every agent. It is made at the end of the agent's first turn, from
the first prompt and the start of the answer, and made again at a turn's end only once five more prompts were
sent and an hour has passed since, from the last six prompts and the topic there is (the model keeps it or gives
another). An agent nobody writes to is never asked about again. A model that fails gives no topic, is tried again
no sooner than five minutes later, and stops nothing. `agent.start` with `"topic": false` starts an agent that
never gets one, and of whose conversation nothing is sent (a module's own agent, which nobody reads). An agent
whose start fails (no login, no network) is removed with its terminal and files, and only the error is answered
(0.2.30; in 0.2.29 only with `"discardFailed": true`); `"discardFailed": false` keeps it, finished, with its
`error`. A workspace made for it with `fresh` stays either way. An agent that refuses `session/new` for want of a
login is answered 502 `TERMINALS_AGENT_LOGIN`, naming where it is not logged in.

`agent.recap` (0.2.26) answers a recap of an agent's conversation, for the operator who comes back to it and wants
to remember where it stands:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"agent":"a1b2c3d4","prompts":20}' http://127.0.0.1:7700/api/terminals/agent.recap
```

```json
{
  "recap": "Review of the payment form before the release\n• The validation of the card number is fixed and tested\n• Left: the error texts in German\n• Next: run the form against the sandbox",
  "prompts": 12,
  "at": "2026-12-15T11:20:31.512Z",
  "newer": 3
}
```

`recap` is 3 to 6 lines of plain text in the conversation's language: what the session is about, in plain words,
then points beginning with `• ` (what is done, what is being done, what waits for the operator, what comes next).
`prompts` (1 to 50, 20 unless given) is how many of the last prompts to recap; the answer's `prompts` says how many
it covers, fewer in a shorter conversation. The topics' model makes it (`topicModel`, with `openrouterApiKey`), from
those prompts (the first 800 characters of each) and the end of what the agent answered each (its last 700
characters); tool calls, thoughts, pictures, files and what was pressed on a form are not sent.

It is made only when a client asks, never by the server itself, and not at every ask (0.2.27): an agent's last
recap is answered again, with its own `at` and `prompts`, till the agent was sent `recapEvery` new prompts (10
unless set) since it was made. `newer` says how many came since: 0 for a recap made now. So a click on a
conversation that hardly moved costs nothing, and the recap shown may be up to nine prompts behind. The kept one is
answered whatever `prompts` asks; a new one is made of as many as asked for. It is kept on the agent's terminal (the
label `argus.recap`), so a restarted server answers it too, and a resumed agent keeps it.

What the model is told to write is the operator's to say, so it is neither in the code nor in the module's
repository: it is a file of the server's configuration, `recap-prompt.md` in Argus's config folder
(`~/.config/argus/recap-prompt.md`, or under `$XDG_CONFIG_HOME`), or the file the setting `recapPromptFile` names.
The module brings an example, `recap-prompt.example.md`, and makes the file from it the first time a recap is asked
for and the file is not there; from then on the file is the operator's, and no update touches it. It is plain text.
It is read each time a recap is made, so a change needs no restart; it shows in the next recap that is made, not in
a kept one.

Refusals: 404 `TERMINALS_AGENT_NOT_FOUND`; 409 `TERMINALS_RECAP_NO_KEY` when the settings have no
`openrouterApiKey`, `TERMINALS_RECAP_OFF` for an agent started with `"topic": false`, `TERMINALS_RECAP_EMPTY` for
one that was sent no prompt yet; 502 `TERMINALS_RECAP_FAILED`, with the reason in `message`, when the model could
not be asked or gave nothing (the next ask tries again). No AI agent may call it.

`agent.cancel` stops the turn (`stopReason` `cancelled`) and drops the prompts held for its end. `agent.mode` switches the mode. `options` in the agent are its
session settings as the agent gives them (ACP `configOptions`: model, effort, mode, ...), each `{id, name, category,
type, currentValue, options}`; `agent.option` sets one (`{"agent":"a1b2c3d4","option":"effort","value":"high"}`),
and `options` in `agent.start` sets them once the session is open. `commands` are the agent's slash commands as it
announces them a moment after it starts (ACP `available_commands_update`), each `{name, description, hint?}`, `hint`
saying what goes after the name; a prompt starting with `/name` runs one. `agent.kill` ends the
agent's program; `agent.resume` starts it again in a new terminal, with the same files, removes the old terminal, and loads its
session, so the conversation goes on (the turn that was cut short is marked `interrupted`); `agent.rename`
(`{"agent":"a1b2c3d4","name":"billing migration"}`) gives an agent, live or finished, another name, kept as the
`argus.name` label of its terminal so a restart finds it (herdr-core cannot rename a terminal); an agent's name is free text, and its terminal is named with the nearest name herdr-core takes (`Runshield` runs in `runshield`); `agent.rm` forgets a finished one and deletes
its files on its machine (the journal module keeps the conversation). `agent.list` gives every agent and the kinds there are. An agent that waits for a person says so
in `waiting`: `{reason, since}`, where `reason` is `permission` (it asked before a tool, see `pending`), `question`
(it asked the person in a form, see `questions`), `error` (it failed) or `unread` (its turn ended and the operator has
not seen all it said), the most pressing one in that order, and `since` is when that began. `questions` lists the
questions it asked in a form and still waits on (ACP `elicitation/create`, offered to every agent in `initialize`;
Claude's adapter then asks its `AskUserQuestion` this way): `{request, toolCallId?, message, schema, fields}`, where `schema`
is the form as the agent sent it, a JSON Schema object whose `properties` are the fields, and `fields` their names
in the agent's order (a string with `oneOf` of
`{const, title, description?}` is one choice, an array whose `items` have `anyOf` is several, a plain string, number
or boolean is typed in; Claude sends `question_<n>` with the options and `question_<n>_custom` for the person's own
words; Codex sends the question's text as the field's `title`, and `<name>_note` for the words). `agent.answer` answers one:
`{"agent":"a1b2c3d4","request":"#5","action":"accept","content":{"question_0":"Staging"}}` sends the fields' values
(a choice is the `const` picked), `"action":"decline"` skips it (the agent goes on without an answer) and
`"action":"cancel"` aborts the tool call that asked; 404 `TERMINALS_QUESTION_NOT_FOUND` for a request that is not
asked. The agent's turn stays on while it asks; `agent.cancel` answers its questions `cancel`, and a question the
agent takes back itself (`$/cancel_request`) leaves the list. A restart keeps them: they are read again from the
agent's files. What the operator has seen is `seen`, a count of entries: a client says `agent.seen`
(`{"agent":"a1b2c3d4"}`, or with `"entries":42`) when it shows the conversation, and a prompt sent counts as a reading
too, so every client agrees on who waits. `agent.snooze` (`{"agent":"a1b2c3d4"}`, or with
`"until":"2026-12-12T09:00:00Z"`) puts the present wait off: `waiting` gives way to `snoozed` (`{reason, until?}`)
until that time, or with no time until the agent waits with something else (another turn ends, another permission,
another error); `{"wake":true}` ends it, and 409 `TERMINALS_AGENT_NOT_WAITING` answers a snooze of an agent that
waits with nothing. Each change is an `agent` event, the end of a snooze's time too. A finished agent of before
0.2.17 that was not read since the server started has no `seen` and is never `unread`. `agent.search` (`{"query":"migration"}`) finds the
entries of every conversation, finished agents included, that hold the words, with the agent, the entry's index and the
words around them.

### Check and update agent clients

`GET /api/terminals/runtime.updates` lists running Claude Code, Codex and Pi sessions using the standard
adapters. The Argus server caches the two npm release tags per kind for an hour and unmanaged version
estimates for five minutes. `?refresh=true` asks again now. Each report checks the active pair once per
kind and launch environment (this server, `on` host and `workspace` guest). A check never installs anything.

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/terminals/runtime.updates
```

```json
{
  "runtimes": [
    {
      "agent": "a1b2c3d4",
      "name": "review",
      "kind": "claude",
      "on": "worker",
      "workspace": "box",
      "terminal": "worker/t1",
      "managed": false,
      "from": { "client": "2.1.331", "acp": "0.112.0" },
      "to": { "client": "2.1.354", "acp": "0.119.0" },
      "action": "restart",
      "available": true,
      "ready": true
    },
    {
      "agent": "a2b3c4d5",
      "name": "build",
      "kind": "claude",
      "on": "worker",
      "workspace": "box",
      "terminal": "worker/t2",
      "managed": true,
      "from": { "client": "2.1.354", "acp": "0.119.0" },
      "to": { "client": "2.1.354", "acp": "0.119.0" },
      "action": "current",
      "available": false,
      "ready": true
    },
    {
      "agent": "a3b4c5d6",
      "name": "test",
      "kind": "claude",
      "on": "worker",
      "workspace": "other",
      "terminal": "worker/t3",
      "managed": false,
      "from": { "client": "2.1.331", "acp": "0.112.0" },
      "to": { "client": "2.1.354", "acp": "0.119.0" },
      "action": "update",
      "available": true,
      "ready": false
    }
  ]
}
```

With `managed: false`, `from` is an estimate from the adapter configuration and the installation on
the target. An unknown version is omitted. Compare the client and ACP adapter as a pair.

| GET `action`           | `available` | Meaning for the selected session                                                                               |
| ---------------------- | ----------- | -------------------------------------------------------------------------------------------------------------- |
| `update`               | true        | The offered pair needs activation here. Argus may install it or reuse staged files.                            |
| `restart`              | true        | The offered pair is already active here. Resume this session on it without installing or changing the default. |
| `current`              | false       | Both reported versions match the offer. No action is needed.                                                   |
| omitted with `problem` | false       | A check failed or a component would be downgraded. Show the problem and refresh.                               |

`ready` is independent of the action. A busy peer can show `restart` with `ready: false`.
An incomplete `from` never implies `current`. Only enable a command when both `available` and `ready`
are true and there is no `problem`. On confirmation, echo the selected row's `agent`, `terminal`, `to`
and `action` to **the same server**. Keep the confirmed values even if a newer report arrives.

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'Content-Type: application/json' \
  -d '{"agent":"a1b2c3d4","terminal":"worker/t1","action":"restart","to":{"client":"2.1.354","acp":"0.119.0"}}' \
  http://127.0.0.1:7700/api/terminals/runtime.update
```

```json
{ "accepted": true }
```

POST accepts `update` or `restart`. Sending `current` gives 400. A changed terminal or busy agent gives 409.
For older clients, omitting `action` still allows installation. Older servers omit `action` on GET.
Offer only the legacy update flow there. Never retry a restart without its explicit action.

HTTP 202 starts a job. Poll the list for its `phase` and `detail`. The job checks the offer and target
again in `checking`. A changed action or offer ends in `failed` before the switch. Refresh and ask again.
Only `update` enters `installing`. A restart verifies the active pair and executable, then goes straight
to `resuming`. A missing or broken installation fails the restart. Both jobs can enter `recovering`
and finish with `updated` or `failed`. A busy agent, pending question, permission or background
task blocks the switch, including one that arrived during staging. Only the selected process is stopped.
The module calls ACP `session/load` with the same session id and restores mode, model and effort where supported.
A failed load triggers an attempt to resume the previous version. No prompts are replayed. A job lives in memory.
After a lost connection, check the session before retrying. Do not restart the server during an update.

For local Codex sessions, an ACP mode name alone does not establish sandbox permissions.
On ordinary resume, update, restart and rollback, Argus checks the default local rollout for an
implicit Auto review session. A conflict between the last turn and the saved thread settings
blocks recovery with `TERMINALS_CODEX_MODE` (409 on `agent.resume`, details on an update job).
Only an exact workspace policy match permits one retry per runtime after a mode mismatch.
This checks the workspace roots, file rules including protected directories, restricted network,
temporary directories, on-request approval and automatic review. The retry supplies these settings
to the adapter process through `CODEX_CONFIG` and verifies the effective settings before accepting
prompts. Missing evidence, extra rules, explicit modes, custom environments and remote or VM
sessions never get this fallback. A failed rollback is reported separately. Check the original
session and policy before trying again.

An operator can explicitly change one finished local Codex session to Full Access on a Mac
with `localCodexFullAccess` enabled. Send `agent.resume` with `agent` and an optional `codex` object
containing `mode: "agent-full-access"`, `sessionId` and `terminal` from the same agent view.
This grants unrestricted file and network access without approvals for that session. It requires a
verified active runtime. Argus checks the loaded mode and thread settings before accepting prompts.
Omitting `codex` keeps the standard resume behavior. Runtime switching never requests this override.

The target needs Node and npm, access to the npm registry and space for both versions. Package lifecycle scripts
are disabled. Each user on each machine or hvm guest has separate releases under
`~/.local/share/argus/runtimes/<kind>/<client>-<adapter>`. Only after a successful resume does the module
replace `current` there. Subsequent starts and ordinary resumes in that environment use the selected versions.
Other running sessions keep their own versions. Old releases are retained. The shell's global installations
stay unchanged. Managed launches set `CLAUDE_CODE_EXECUTABLE` or `CODEX_PATH`, or put Pi first on `PATH`.
A custom Pi ACP `piCommand` prevents switching. Custom adapter commands with additional flags are outside
this flow. A new client does not grant model access. The provider and account still decide.

### A shell or a program

Run tests in a terminal and wait for them: a program that does not report a status counts as working until it
exits, so the wait ends with its exit code. `output` ends a wait when that text appears instead (for a server that
keeps running).

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"line":"npm test","name":"tests","cwd":"/home/me/project","wait":true,"timeout":900}' \
  http://127.0.0.1:7700/api/terminals/terminal.run
```

With `wait`, the answer also carries `wait` (how it ended: `reason` `exit` with `exit_code`, or `timeout`) and
`output`, its text as `terminal.read` gives it.

A command that needs no terminal at all goes to `machine.exec`; its output comes back base64:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"argv":["git","status","--short"],"cwd":"/home/me/project"}' \
  http://127.0.0.1:7700/api/terminals/machine.exec
```

```json
{ "code": 0, "signal": null, "stdout": "IE0gc3JjL3gudHMK", "stderr": "", "truncated": false, "timed_out": false, "ms": 41 }
```

### List and find terminals

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"labels":{"role":"reviewer"}}' http://127.0.0.1:7700/api/terminals/terminal.list
```

```json
{
  "terminals": [
    { "address": "t7", "name": "review", "state": "live", "labels": { "role": "reviewer" }, "status": { "state": "idle" } }
  ],
  "machines": [],
  "hidden_finished": 0
}
```

Each terminal in the list has the same facts as `terminal.get` (shortened here). `{"all":true}` adds the finished
ones.

### Errors

herdr-core's errors come back in Fastify's shape, with the code `TERMINALS_<KIND>`; herdr-core's hint, when it gives
one, ends the message. While herdr-core is not connected:

```json
{
  "statusCode": 503,
  "code": "TERMINALS_UNAVAILABLE",
  "error": "Service Unavailable",
  "message": "herdr-core is not connected"
}
```

A body that does not fit herdr-core's schema is refused here and never reaches it:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:7700/api/terminals/terminal.get
```

```json
{
  "statusCode": 400,
  "code": "FST_ERR_VALIDATION",
  "error": "Bad Request",
  "message": "body must have required property 'terminal'"
}
```

### The other methods

Each is `POST /api/terminals/<method>` with the body shown. `argus skill terminals` shows every param and answer
schema, with herdr-core's descriptions and an example body and answer for each (from `examples.ts`).

| Method            | Body                                                                           | What it does                                                |
| ----------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `terminal.get`    | `{"terminal":"t7"}`                                                            | One terminal's facts, live or finished.                     |
| `terminal.label`  | `{"terminal":"t7","labels":{"role":"reviewer","old":""}}`                      | Sets labels; an empty value removes one.                    |
| `terminal.keep`   | `{"terminal":"t7","keep":true}`                                                | A lost program is replaced by a shell in place.             |
| `terminal.put`    | `{"terminal":"t7","name":"shot.png","data":"<base64>"}`                        | Writes a file beside the terminal; answers its `path`.      |
| `file.read`       | `{"path":"/home/me/project/src/x.ts","offset":1,"limit":40}`                   | Lines of a text file.                                       |
| `file.write`      | `{"path":"/home/me/project/src/x.ts","data":"ZXhwb3J0IGNvbnN0IHggPSAxCg=="}`   | Writes a whole file (base64), making missing folders.       |
| `file.edit`       | `{"path":"/home/me/project/src/x.ts","edits":[{"old":"x = 1","new":"x = 2"}]}` | Exact replacements, all made or none.                       |
| `doc.get`         | `{"name":"board"}`                                                             | A stored JSON value and its version.                        |
| `doc.set`         | `{"name":"board","value":{"columns":[]},"version":0}`                          | Writes it if the version still matches.                     |
| `server.status`   | `{}`                                                                           | herdr-core's version, pid, uptime and terminal counts.      |
| `server.restart`  | `{}`                                                                           | Restarts herdr-core; the programs keep running.             |
| `server.stop`     | `{}`                                                                           | Stops herdr-core and every program in it.                   |
| `machine.list`    | `{}`                                                                           | The machines added, and their lines.                        |
| `machine.add`     | `{"target":"me@10.0.0.7","name":"box"}`                                        | Reaches another machine over ssh and keeps it under a name. |
| `machine.connect` | `{"machine":"box"}`                                                            | Dials it now.                                               |
| `machine.rename`  | `{"machine":"box","new_name":"vps"}`                                           | Renames it here.                                            |
| `machine.rm`      | `{"machine":"box"}`                                                            | Forgets it; its terminals keep running there.               |
| `rpc.discover`    | `{}`                                                                           | herdr-core's whole API as an OpenRPC document.              |

### Watch a terminal live: the attach WebSocket

`ws://127.0.0.1:7700/api/terminals/terminal.attach?terminal=<t>&cols=<n>&rows=<n>`, with `observe=true` to watch
without setting the size and `history=<lines>` to see scrollback first (`cols` 80 and `rows` 24 when left out). A
browser cannot send a header on a WebSocket, so it passes the token as the subprotocol `argus-token.<token>`, beside
one more protocol, which is the one the server selects. This works in a browser and in Node:

```ts
const token = '...' // the output of `argus token`
const ws = new WebSocket('ws://127.0.0.1:7700/api/terminals/terminal.attach?terminal=review&cols=120&rows=40', [
  'argus',
  `argus-token.${token}`,
])
ws.binaryType = 'arraybuffer'
ws.onmessage = (event) => {
  if (typeof event.data === 'string') console.log('control', JSON.parse(event.data))
  else term.write(new Uint8Array(event.data)) // raw VT bytes, for xterm.js or another emulator
}
ws.onopen = () => {
  ws.send(new TextEncoder().encode('ls\r')) // keystrokes, as binary
  ws.send(JSON.stringify({ resize: [100, 30] }))
}
```

A client that can send headers (websocat, a server-side library) may send `Authorization: Bearer <token>` instead.

The exchange:

| Direction        | Message                                     | Meaning                                                    |
| ---------------- | ------------------------------------------- | ---------------------------------------------------------- |
| server to client | `{"attached":{...the terminal's facts...}}` | first, once attached                                       |
| server to client | binary                                      | the first paint, then live output                          |
| server to client | `{"resize":[cols,rows]}`                    | a size change herdr-core sent on the stream                |
| server to client | `{"closed":{...}}`                          | the stream ended: herdr-core's reason, or `null` on a loss |
| server to client | `{"error":{statusCode,code,error,message}}` | refused (no such terminal: `TERMINALS_NOT_FOUND`)          |
| client to server | binary                                      | keystrokes, as raw bytes                                   |
| client to server | `{"input":"ls\r"}`                          | the same, as text                                          |
| client to server | `{"resize":[cols,rows]}`                    | the viewer's new size                                      |
| client to server | `{"focus":true}`                            | the viewer gained or lost focus                            |
| client to server | `{"facts":{...}}`                           | the viewer's colors and cell size (herdr-core's `Display`) |

Closing the WebSocket detaches the viewer; the terminal keeps running.

### Follow changes: the events WebSocket

`ws://127.0.0.1:7700/api/terminals/events.subscribe`, filtered by `terminal=<t>`, `children_of=<t>`, or
`label=key=value` (repeatable; URL-encode the `=` inside: `label=role%3Dreviewer`). The token goes the same way as for
attach. Every message is JSON text:

```ts
const ws = new WebSocket('ws://127.0.0.1:7700/api/terminals/events.subscribe?label=role%3Dreviewer', [
  'argus',
  `argus-token.${token}`,
])
ws.onmessage = (event) => console.log(JSON.parse(event.data))
```

The first message is the snapshot, `{"subscribed":{"seq":41,"terminals":[...]}}`: events after `seq` follow. Then
each notification is passed on as herdr-core sends it, `{"jsonrpc":"2.0","method":"event","params":{...}}`, with
`method` `heartbeat` every 15 s and `missed` (with a fresh snapshot) for a reader that fell behind. `params` carries
the event's `seq` and what changed; its fields are herdr-core's own, are not described in its OpenRPC document, and
are not checked here. After a `missed` snapshot, ignore events whose `seq` is not above the snapshot's.

### From another module

Name `terminals` in the module's `package.json`:

```json
{ "argus": { "name": "dispatcher", "core": "^0.2.0", "needs": { "modules": { "terminals": "^0.2.0" } } } }
```

Then call it through `app.modules`:

```ts
const { terminals } = app.modules

// Any herdr-core method, with its params: as POST /api/terminals/<method>, but the params are not checked here.
const agent = (await terminals.call('terminal.run', {
  argv: ['reviewer', 'Review src/x.ts'],
  name: 'review',
  cwd: '/home/me/project',
})) as { address: string }
await terminals.call('terminal.wait', { terminal: agent.address, timeout: 600 })
const { text } = (await terminals.call('terminal.read', { terminal: agent.address })) as { text: string }

// herdr-core's errors reject with an error whose `kind` is herdr-core's: not_found, invalid_params, unavailable, ...
try {
  await terminals.call('terminal.get', { terminal: 't99' })
} catch (err) {
  if ((err as { kind?: string }).kind !== 'not_found') throw err
}

// The terminals' changes: the snapshot, then every notification, until close().
const events = await terminals.events({ labels: { role: 'reviewer' } })
console.log(events.seq, events.terminals.length)
for await (const note of events) {
  if (note.method !== 'event') continue // heartbeat or missed
  console.log(note.params)
  break // or keep reading; close() from elsewhere also ends the loop
}
events.close()

// A live screen: raw bytes out, keys in.
const view = await terminals.attach({ terminal: agent.address, cols: 120, rows: 40 })
view.write('ls\r')
for await (const chunk of view.output) {
  console.log(Buffer.from(chunk).toString()) // a Uint8Array of VT bytes: the first paint, then live output
  break
}
view.close()
console.log(await view.ended) // 'closed'
```

## API for other modules

The type is `TerminalsApi`, exported from `modules/terminals/index.ts` with `AttachParams`, `Attachment`,
`EventFilter` and `EventStream`, and added to `ArgusModules`, so `app.modules.terminals` is typed. Nothing here
touches a store: every function goes to herdr-core over the module's one connection.

```ts
call(method: string, params?: Record<string, unknown>): Promise<unknown>
```

Calls a herdr-core method with `params` (default `{}`) and resolves with its result, as it came. Unlike the endpoint,
the params are not checked against herdr-core's schema here: herdr-core checks them. It rejects with an `HcError`
(`kind`, `message`, `data`): herdr-core's own kind (`not_found`, `invalid_params`, `name_taken`, ...), or
`unavailable` when herdr-core is not connected or the connection is lost during the call. Use `attach()` and
`events()` for `terminal.attach` and `events.subscribe`: through `call()` they open a stream nobody reads.

```ts
connected(): boolean
```

Whether the connection to herdr-core is up now.

```ts
methods(): string[]
```

The herdr-core methods the endpoints were made from when the module started (every method but `hello`,
`terminal.attach` and `events.subscribe`).

```ts
events(filter?: { terminal?: string; children_of?: string; labels?: Record<string, string> }): Promise<EventStream>
```

Subscribes to the terminals' changes. Resolves with an `EventStream`: `seq` (events after it follow), `terminals`
(the matching terminals now), an async iterator of each notification as herdr-core sends it (`{ jsonrpc, method,
params }`, `method` being `event`, `heartbeat` or `missed`), and `close()`. Each notification is acknowledged to
herdr-core as it is read, so a reader that stops reading holds back only its own stream. The iterator ends on
`close()`, when herdr-core ends the stream, or when the connection is lost. Rejects like `call()`.

```ts
attach(params: { terminal: string; cols: number; rows: number; observe?: boolean; history?: number; [param: string]: unknown }): Promise<Attachment>
```

Attaches a viewer to a live terminal; other params of herdr-core's `terminal.attach` are passed on as they are.
Resolves with an `Attachment`: `terminal` (its facts), `output` (an async iterable of `Uint8Array` chunks of raw VT
bytes: the first paint, then live output; acknowledged as they are read), `write(input)` (keys, as a string or bytes),
`resize(cols, rows)`, `focus(focused)`, `close()` (detaches), and `ended`, which resolves with herdr-core's reason when
it ends the stream, `null` when the connection is lost, or `'closed'` after `close()`. `write`, `resize` and `focus`
do nothing once it has ended. Rejects like `call()`; `not_found` for a terminal herdr-core does not have.

```ts
onCall(listener: (call: { method: string; params: Record<string, unknown>; result: unknown }) => void | Promise<void>): () => void
```

Calls `listener` after every call herdr-core answered, whether it came through `POST /api/terminals/<method>` or
`call()`, and before the caller gets the answer: a listener that records a `terminal.send` has done so when the sender
hears back. A refused call is not told. Listeners run one after another; one that throws or rejects is logged as `a
listener of terminals calls failed` and changes nothing for the caller or the others. Returns the function that
removes the listener.

```ts
agents: {
  list(): AgentView[]
  get(id: string, from?: number): Promise<{ agent: AgentView; entries: Entry[] }>
  subscribe(listener: (event: AgentEvent) => void): () => void
  image(id: string, index: number, n?: number): Promise<{ mimeType: string; data: string }>
  found(): Promise<void>
  serveMcp(handler: ((call: { agent: AgentView; message: Record<string, unknown> }) => Promise<Record<string, unknown>>) & { instructions?: (agent: AgentView) => Promise<string | undefined> }): () => void
  ask(agent: string, title: string, options: { optionId: string; name: string; kind: string }[], signal?: AbortSignal): Promise<string | undefined>
}
```

The ACP agents, for a module that keeps or shows their conversations (the journal records them): `list()` and `get()`
are what `agent.list` and `agent.get` answer (`get` rejects with `statusCode` 404 for an agent that is not there),
`subscribe()` gives every change as the `agent.events` WebSocket sends it and returns the function that removes the
listener, `image()` is what `agent.image` answers (the `n`-th picture, from 0, of the prompt or tool call at entry `index`, its
bytes in base64; it rejects with `statusCode` 404 for an agent or a picture that is not there), `found()` resolves when the agents herdr-core keeps have been found again after the last connect, so
that `list()` is whole, and `serveMcp()` gives agents MCP tools over their own ACP connection (MCP-over-ACP, an ACP
draft): while a handler is registered, a session that opens (`session/new`, or `session/load` on a resume) of an agent
whose adapter advertises `mcpCapabilities.acp` (the agent's `mcp`) is told of one MCP server,
`{ "type": "acp", "name": "argus", "serverId": "argus" }`, and every `mcp/message` request the agent then sends goes to
the handler with the agent it came from (`agent`, from the connection itself) and the request's params as sent
(`message`: `serverId`, `requestId`, `method`, `params`, `sessionId`, `toolCallId`). What the handler resolves to is
the agent's answer (`{ result }` or `{ error }`); a handler that throws is logged as `an MCP request of an agent
failed` and answered with the error `-32603`. One handler at a time (a second replaces the first); it returns the
function that stops it. A request seen while the files are read again after a restart is refused, as any request
then is. The agents module serves Argus's tools this way. An adapter that takes MCP servers over HTTP and not over
ACP (`mcpCapabilities.http`: pi, Grok Build) is told of a server of that kind instead (0.2.21), when the handler has
one to name: the handler's `http(agent)` resolves to `{ url, headers }` (or `undefined`), and the session is given
`{ "type": "http", "name": "argus", "url": ..., "headers": [{ "name", "value" }] }`; its requests then go to that
address, not through this module. Such an agent's `mcp` is true only on the server's own machine (no `on`, no
workspace), from where the address is reached.

`ask()` (0.2.32) asks the operator a permission on an agent's behalf, for something a module would do for it (the
agents module asks before an agent starts another): it stands in the agent's `pending` like the agent's own
permissions, with a request id `argus:<hex>`, the given `title` and `options`, so a client shows it and answers it
with `agent.permission`; nothing of it is sent to the agent. It resolves with the chosen option's id, or `undefined`
when the agent's turn is cancelled, the agent ends, or `signal` aborts (the permission then leaves `pending`); it
rejects with `statusCode` 404 for an agent that is not there. A restart of the server forgets it.

## Events

Other modules subscribe with `events(filter)` and stop with `close()` on what it returns; clients use the
`events.subscribe` WebSocket and stop by closing it. Both are shown in Examples. Each notification is herdr-core's own,
passed on unchanged: `{ "jsonrpc": "2.0", "method": "event" | "heartbeat" | "missed", "params": { ... } }`. Its own
calls are told to listeners of `onCall()` (see the API above).

The ACP agents' changes are the module's own events. A module subscribes with `agents.subscribe(listener)`, which
returns the function that removes the listener; a client opens the `agent.events` WebSocket (shown in Examples) and
stops by closing it. Both get the same events, as `AgentEvent`:

```ts
type AgentEvent =
  | { type: 'agent'; agent: AgentView } // the agent changed (state, busy, pending, title, mode, options, ...)
  | { type: 'entry'; agent: string; index: number; entry: Entry } // an entry is new or changed
  | { type: 'append'; agent: string; index: number; text: string } // more text for the entry at index
  | { type: 'removed'; agent: string } // agent.rm forgot it
```

Listeners are called in turn, as the change happens; one that throws is logged as `a listener of agent events failed`
and changes nothing for the others. It adds no other events. The connection to herdr-core coming and going shows only
in the log (`herdr-core connected`, `herdr-core lost; reconnecting`) and in `connected()`.

## Settings

Most installs need none: the module finds herdr-core's socket the way `hc` does, from `HC_SOCKET`, else
`<XDG_RUNTIME_DIR>/herdr-core/<session>.sock` (with `/run/user/<uid>` in place of `XDG_RUNTIME_DIR` when that is unset
and the folder exists), else `<XDG_STATE_HOME>/herdr-core/<session>/<session>.sock` (`~/.local/state` when
`XDG_STATE_HOME` is unset), reading the environment of the Argus server's process.

- `socket`: herdr-core's socket path. Set it when herdr-core's own config names a socket elsewhere (that file is not
  read here), or when the Argus server runs with an environment other than `hc`'s.
- `session`: the hc session to reach, as `HC_SESSION` names it. Set it to drive a session other than `default`, such
  as one kept apart for tests. It is not used when `socket` or `HC_SOCKET` is set.
- `reconnectMs`: how long to wait between tries to reach herdr-core while it is not there. Lower it if the routes
  should come back sooner after herdr-core starts.
- `openrouterApiKey`: an [OpenRouter](https://openrouter.ai) API key, for the `topic` of the agents' conversations
  and for `agent.recap`. Empty (the default): neither is made and nothing of a conversation leaves the server. No
  environment variable is read for it. With it, parts of every agent's conversation go to OpenRouter (see Security).
- `topicModel`: the chat model that names the conversations and writes their recaps,
  `deepseek/deepseek-v4.1-flash` unless set: a small, cheap one is enough (a topic costs a few hundred tokens, a
  recap of 20 prompts some ten thousand).
- `recapEvery`: how many new prompts an agent must have been sent since its last recap for `agent.recap` to make a
  new one, 10 unless set. With fewer, the last one is answered again and the model is not asked. `1`: a new one
  whenever anything was sent since.
- `recapPromptFile`: the file with what the recaps' model is told to write: an absolute path, or one beginning
  with `~/`; plain text, at most 20 000 characters. Empty (the default): `recap-prompt.md` in Argus's config folder
  (`$XDG_CONFIG_HOME/argus`, or `~/.config/argus`). A file that is not there is made from the module's
  `recap-prompt.example.md`. One that cannot be used (empty, longer, not readable, or not there and not made) leaves
  the example's words in use, and the log says so (`the recap prompt file is not used`, with the `reason`).
- `zeroDataRetention`: `true` unless set: OpenRouter is asked for providers that keep no data and train on none
  (`provider.zdr`, `data_collection: deny`). A model no such provider serves then gives no topic and no recap; the
  log says so (`an agent's topic could not be made`, `an agent's recap could not be made`).
- `openrouterUrl`: OpenRouter's API, `https://openrouter.ai/api/v1`; another address only for a test.
- `localCodexFullAccess` (default `false`) applies on macOS to new local `codex` sessions, including starts from
  Nuit and `peer_start`. It changes the adapter's default `agent` mode to `agent-full-access` before the first
  prompt. This gives unrestricted file and network access without approval (`danger-full-access`, `never`).
  An explicit `mode`, `options.mode`, adapter mode, `INITIAL_AGENT_MODE` or named permission profile takes
  precedence. Remote machines and hvm workspaces are excluded. Reattaching leaves live sessions alone.
  Resume restores the session's last mode without applying the new default to older sessions. To change
  an idle session in place, use `agent.mode` with its id and one of its advertised modes.
- `agents`: the kinds `agent.start` can run, each `{ "argv": [...], "env": {...} }`: an ACP adapter's command line,
  run on the agent's machine through `/bin/sh`, with the extra environment. The default runs the adapters through
  `npx` (Node and npm needed on that machine): `claude` is `@agentclientprotocol/claude-agent-acp@0.112.0` (it uses
  the Claude Code login of the machine's user), `codex` is `@agentclientprotocol/codex-acp@2.14.0`
  running `@openai/codex@0.177.3` (`CODEX_PATH`: the adapter's own codex is too old for the newest models). `grok` is Grok Build's own agent mode,
  `grok agent stdio`: no adapter and no `npx`, so the `grok` command line must be installed on the agent's machine, on
  the `PATH` its terminals have, and logged in there (`grok login`). Grok lists no modes, so a client has none to offer and a
  kind's `mode` is not for it: how much it may do without asking is its own setting (`permission_mode` in
  `~/.grok/config.toml`), or a kind of your own whose `argv` is `["grok", "agent", "--always-approve", "stdio"]`. Its
  model and effort are session settings (`agent.option`: `model`, `reasoning_effort`). It takes MCP servers over HTTP
  only, not over ACP: a module that serves tools to agents (`agents`) reaches it over HTTP, on the server's own
  machine. `pi` (0.2.21) is the pi coding agent through the adapter `@geohar/pi-acp@0.5.0`: `pi` itself must be
  installed on the agent's machine and logged in there (`/login` in pi: a ChatGPT, SuperGrok or other plan), with
  pi's package `pi-mcp-adapter` (`pi install npm:pi-mcp-adapter`) for it to take MCP servers. Its model and
  thinking level are session settings (`model`, such as `openai-codex/gpt-6.2-sol`, and `thought_level`); it lists
  no modes and asks no permissions, so it runs what it decides to; it takes no system prompt from its client
  (`instructions` of `agent.start` are not read: it reads `AGENTS.md` in its folder); and its first entry is a
  banner of pi's own. Name an installed
  adapter instead to start faster, and add kinds for other ACP agents. A kind with `workspace` runs its agents
  inside that hvm workspace (a microVM of the agent's machine, which needs the `hvm` command line): the terminal and
  the agent's files stay on the machine, `hvm exec --stdin <workspace> -- <argv>` carries the adapter's stdin
  and stdout into the guest, `cwd` is a folder of the workspace (made there when it is not there yet), and `env` is set there with
  `env`. `workspace` of `agent.start` names another workspace for one agent. The workspace must be running, with the
  adapter installed in it; the terminal then carries the labels `argus.workspace` and `argus.cwd` as well. A kind
  with `spec` (an `hvm.yaml` on the agent's machine, absolute, its `Dockerfile.hvm` and `hvm.secrets.yaml` beside it)
  can give each agent a workspace of its own: `agent.start` with `"fresh": true` runs
  `hvm apply -f <spec> --name <kind>-<the agent's id>` on the agent's machine, then starts the agent there. The
  secrets are resolved on that machine, so the server needs nobody else for it; the start takes as long as the
  build (once per spec), the boot and the hooks, at most ten minutes (give the client as long), the workspace stays
  when the agent ends, and an apply hvm refuses is answered 502 `TERMINALS_WORKSPACE_FAILED` with hvm's own words. A kind's
  `cwd` is the folder a client offers for a new agent of it (`agent.start` still takes its own), and a kind's
  `mode` the mode its agents are put in when `agent.start` names none (how much they may do without asking; a start
  whose agent cannot be put in it fails and the agent is ended; an agent resumed later is not put in it again):
  `agent.list` tells the three as `places`, `{ "claude": { "workspace": "clws-claude", "cwd": "/root/app", "mode": "auto" } }`. A kind's
  `models` (0.2.28) are models its agents can be put on that the agent may not list itself, each
  `{ "value", "name"?, "description"? }`: they are added to the choices of the agent's model setting (`options` of
  `agent.list`), after the agent's own, and `agent.option` sets one as any other. It is for a model the account has
  and the agent does not offer: Claude Code logged in with a token of `claude setup-token` cannot read the account's
  list of models (the token may only send requests) and offers its five short names, yet takes a model id it is
  given. The agent still decides: a value it refuses is answered 502 `TERMINALS_AGENT_ERROR` with its words. Setting `agents` replaces the whole default:
  list every kind wanted, `claude`, `codex` and `grok` included. The variables `REX_*`, `HERDR_*`,
  `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` are removed before the adapter starts: inherited, they make an agent act
  on the session of whoever started herdr-core.

```json
{ "modules": { "terminals": { "settings": { "session": "work", "reconnectMs": 500,
  "agents": {
    "claude": { "argv": ["claude-agent-acp"], "env": { "CLAUDE_CODE_EXECUTABLE": "/home/me/.local/bin/claude" },
      "models": [{ "value": "claude-mythos-5-2", "name": "Mythos 5.2" }] },
    "codex": { "argv": ["npx", "-y", "-p", "@openai/codex@0.177.3", "-p", "@agentclientprotocol/codex-acp@2.14.0", "codex-acp"],
      "env": { "CODEX_PATH": "codex" } } } } } } }
```

## Storage

No store. The ACP agents' conversations are files on each agent's machine, written by the agent's own terminal, not
by the Argus server: `~/.local/state/argus-agents/<id>/in.jsonl`, `out.jsonl`, `err.log` (and a FIFO, `in.fifo`, while
it runs). `out.jsonl` is written through a filter (`out-filter.ts`, run by node beside the agent; `tee` where there is
none): each picture an agent's update holds goes to a file of its own in `pictures/` (named by its SHA-256, so a
picture shown again is one file) and the line keeps only its type, size and file; a tool's `rawOutput` and Claude's
`_meta.claudeCode.toolResponse`, which repeat the tool's output and are never read, are left out; each line that is a JSON object gets one more member, `_at`, when it was written (where `tee` writes the
file there is none, and the entries have their time only until the server restarts). A prompt carries when it was
sent in its `_meta.argus.at`, in `in.jsonl`. They grow with the
conversation; `agent.rm` deletes the folder of the agent it forgets (only a folder of that
shape, `argus-agents/a` and eight hex digits). What the operator has seen and put off, and the conversation's
topic, are kept as labels of the agent's terminal (`argus.seen`, `argus.snooze`, `argus.topic`), beside its name. The module itself keeps nothing else. It reads `herdr-core.openrpc.json`
(herdr-core 0.1.21's API, shipped beside its code) when herdr-core is not there at start. The terminals, their
screens and history, docs and machines are herdr-core's, kept by that daemon; they outlive a restart of the Argus
server and are gone only when herdr-core ends them.

## Failure modes

- **herdr-core not there at start**: the module starts anyway, with the endpoints made from its bundled copy of
  herdr-core 0.1.21's API, logs `herdr-core is not reachable; its routes answer 503 until it is`, and tries again
  every `reconnectMs`. Until it connects, every `POST` endpoint answers 503 `TERMINALS_UNAVAILABLE`, both WebSockets
  send that error and close with 1013, and the API rejects with `unavailable`.
- **The endpoints are fixed at start.** They come from herdr-core's `rpc.discover` when it answers at start, else
  from the bundled copy, and are not made again when herdr-core connects later or is updated. A method the running
  herdr-core lacks answers with its error (most likely 502); a method it added appears after the Argus server
  restarts. A `rpc.discover` answer that is not an OpenRPC document fails the module (503 `ARGUS_MODULE_FAILED`).
- **herdr-core lost after start** (stopped, restarted, crashed): calls in progress answer 503 `TERMINALS_UNAVAILABLE`;
  every attach ends (`{"closed":null}`, then close 1000; `ended` resolves `null`); every event stream ends (close
  1000; the iterator ends). The module logs `herdr-core lost; reconnecting` and connects again by itself; clients
  must attach and subscribe again. A frame from herdr-core larger than 16 MiB is treated as a loss.
- **herdr-core's errors** become Fastify's shape with the code `TERMINALS_<KIND>`: 400 for `invalid_params`,
  `invalid_template`, `config`, `needs_target`, `needs_framed`, `not_text`, `edit_failed`; 404 for `not_found`,
  `machine_unknown`; 409 for `name_taken`, `already_added`, `finished`, `live`, `conflict`, `blocked`,
  `status_mismatch`, `cancelled`, `needs_update`; 503 for `unavailable`; 502 for any other kind (`spawn_failed`,
  `io`, `unreachable`, `internal`, ...). On a WebSocket the same error is sent as `{"error":{...}}`, then the socket
  closes with 1013 (503) or 1008 (anything else), the code as its reason.
- **Bad input**: no token answers 401 (`ARGUS_UNAUTHORIZED`). A body that does not fit herdr-core's schema for the
  method (a missing param, an unknown one, a wrong type) answers 400 `FST_ERR_VALIDATION` and is not sent; formats
  (`uint16`, `uint64`) and other limits are left to herdr-core, which answers 400 `TERMINALS_INVALID_PARAMS`. No
  body answers 400 (`body must be object`), an empty JSON body 400 `FST_ERR_CTP_EMPTY_JSON_BODY`, and an unknown
  method 404. A WebSocket query that does not fit (no `terminal`, a `label` without `=`) is refused before the
  upgrade; an unknown control message on the attach WebSocket closes it with 1003.
- **Limits**: a request body is at most 1 MiB (the Argus server's default; larger answers 413
  `FST_ERR_CTP_BODY_TOO_LARGE`), except for the calls that carry file contents, `terminal.put`, `file.write`,
  `file.edit`, `machine.exec` and `doc.set`, which take up to 16 MiB, herdr-core's own frame limit, and `agent.prompt`,
  whose pictures and files may make it up to 32 MiB; `call()` has no limit of its own. There is no time limit on a call here: `terminal.wait`, `terminal.run` and `terminal.send` with
  `wait` hold the request until herdr-core answers (its own `timeout`, 180 s unless its config says otherwise, ends a
  wait as a check-in), so give the HTTP client a longer timeout. A client that gives up on `machine.exec`,
  `terminal.put` or `terminal.send` gets the call cancelled in herdr-core (`$/cancelRequest`); the other calls, a
  `terminal.wait` among them, go on to their end.
- **ACP agents**: an agent's error answers in Fastify's shape with its own codes: 404
  `TERMINALS_AGENT_NOT_FOUND`, `TERMINALS_PERMISSION_NOT_FOUND`, `TERMINALS_IMAGE_NOT_FOUND` (no such picture for
  `agent.image` or `agents.image()`); 400 `TERMINALS_AGENT_KIND` (no such kind),
  `TERMINALS_PERMISSION_OPTION`, `TERMINALS_AGENT_EMPTY` (a prompt with no words, pictures or files),
  `TERMINALS_AGENT_NO_IMAGES`, `TERMINALS_AGENT_NO_FILES` (pictures or files for an agent that takes none); 409 `TERMINALS_AGENT_BUSY` (a turn is on and 20 prompts wait for its end already), `TERMINALS_AGENT_ENDED` (its program
  ended: `agent.resume`), `TERMINALS_AGENT_RUNNING`, `TERMINALS_AGENT_STARTING`, `TERMINALS_AGENT_NO_SESSION`; 502
  `TERMINALS_AGENT_FAILED` (the adapter did not start: its stderr is in `err.log` beside it, and since 0.2.31 its last
  lines are in the message when the program exited during the start),
  `TERMINALS_AGENT_LOGIN` (the agent is not logged in where it runs: the message says where) and
  `TERMINALS_AGENT_ERROR` (the agent refused a request); 504 `TERMINALS_AGENT_TIMEOUT` (no answer to `initialize`,
  `session/new` or `session/load` in 120 s, and the terminal is killed; or no answer to `session/set_mode` or
  `session/set_config_option` in 120 s, from `agent.mode`, `agent.option`, or `mode` and `options` of `agent.start`,
  and the terminal is left running). The Argus server going away loses nothing: the
  agent goes on in herdr-core and writes to its files, and when herdr-core connects again the module finds the agent
  by its labels, reads both files from the start, and answers what is still waiting (a permission stays `pending`).
  herdr-core going away ends the attach; the module attaches again when it is back. The agent's own requests to the
  client other than permissions (`fs/*`, `terminal/*`) are refused (`-32601`): the module offers neither, so the
  agent reads, writes and runs commands itself.
- **Who is calling**: herdr-core links a `terminal.wait` to the turn of an earlier `terminal.send` from the same
  caller. Every call through this module comes over its one connection, and the module sets no `caller` of its own,
  so to wait for the turn a send started, use `"wait": true` on the send itself. `cwd` defaults to herdr-core's own
  folder, not the caller's: name it.

## Security

The token of the Argus server is a shell as the user who runs herdr-core. herdr-core has no password or permission of
its own: anyone who can open its socket can do all it does, and this module puts that socket behind the Argus token.
So any holder of the token, and any module that names `terminals` in its `needs`, can:

- run any program, or any shell line, as that user (`terminal.run`, `machine.exec`), with any environment (`env`) and
  in any folder;
- read, write and edit any file that user can (`file.read`, `file.write`, `file.edit`, `terminal.put`);
- type into, read, watch and kill every terminal of that herdr-core session, including ones a person or another agent
  is using (`terminal.send`, `terminal.keys`, `terminal.read`, the attach WebSocket, `terminal.kill`);
- stop herdr-core and every program in it (`server.stop`), or restart it with another environment
  (`server.restart`);
- make herdr-core ssh to other machines and do all of the above there (`machine.add`, then `on`).

Give the token only to whom you would give that user's shell. Do not make the Argus server listen beyond loopback
while this module is enabled, and disable the module (`"terminals": { "enabled": false }`) where nobody needs it.
`in.jsonl` beside each ACP agent keeps every prompt in full, pictures and files included (in base64), on the agent's
machine, and the module never deletes it.

With `openrouterApiKey` set, the module sends parts of the agents' conversations to OpenRouter, which passes them to
a provider of `topicModel`: the first prompt of each conversation (its first 600 characters) with the first 600
characters of the agent's answer, and later, at most once an hour for a conversation that goes on, its last six
prompts (600 characters each) with the topic so far. That is every agent of this server, whatever it works on,
agents in hvm workspaces and on other machines included; only one started with `"topic": false` is left out.
And when a client asks for a recap (`agent.recap`), the last prompts of that one conversation (20 unless the client
says another count, at most 50; 800 characters each) with the last 700 characters of what the agent answered each:
more of a conversation than a topic takes, and the agent's own words, which may quote what it read. An agent started
with `"topic": false` gets no recap either. The recap prompt file (`recapPromptFile`) is read by the server and sent to
the model as its instructions: whoever can write that file decides what the model is told about those conversations.
The server makes that file, and its folder, when it is not there, and never writes over one that is.
Pictures and files of a prompt are not sent, nor tool calls. `zeroDataRetention` narrows the providers to those
that say they keep nothing; it is their word. The key is sent in one header and is in no log, error or answer.

A browser passes the token in the `Sec-WebSocket-Protocol` header, which the server never echoes back. The module
logs the socket's path and why a connection failed, never what goes through it.

AI agents (through the gateway that gives them the routes marked `schema.agent`) may call only `server.status` and
`templates.list` (`read`; `AGENT_METHODS` in `index.ts`). Every other route runs code, touches files, terminals,
machines or the daemon, or acts on other agents, and is not open to them.

## Not for

- Isolation: every program runs as the same user, with that user's files and keys. For an untrusted task, use a
  sandbox (a container or a VM), and drive the terminals inside it.
- Callers that must not get a shell: there is no per-method permission; any token holder can call every method.
- Reading a screen as cells or styles: herdr-core gives raw VT bytes (attach) or plain text (`terminal.read`), not a
  grid.
- Moving large files: a body is at most 16 MiB (32 MiB for `agent.prompt`), file contents base64; copy anything
  bigger some other way.
- A machine without herdr-core: the module runs, but every call answers 503 until `hc` is installed and running.

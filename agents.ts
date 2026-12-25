// Agents that speak ACP (the Agent Client Protocol: JSON-RPC 2.0, one message per line, on the agent's stdin and
// stdout), kept alive by herdr-core. Each agent runs in a terminal of its own, through a small shell script: the
// terminal is put in raw mode, so it passes bytes unchanged, and both directions are copied to files beside the agent
// (`in.jsonl`, what was sent to it; `out.jsonl`, what it wrote). The module writes to the agent through an attach and
// reads its messages from `out.jsonl` (by bytes, AgentHost.read), using the attach's output only as the signal that something came.
// Everything this module knows about an agent is rebuilt from those two files, so a restart of the Argus server
// loses nothing: the agent kept running in herdr-core, and the files hold every message, answered or not.
import { createHash, randomBytes } from 'node:crypto'

import { codexEvidence, resumeConfig } from './codex-permissions.ts'
import type { Evidence } from './codex-permissions.ts'
import { OUT_FILTER, STAMP } from './out-filter.ts'
import { piDnsReady } from './pi-dns.ts'
import { recapAsk, recapLabel, recapOf } from './recaps.ts'
import type { Exchange, KeptRecap, Recap, RecapMaker } from './recaps.ts'
import { idle, managed, parseTag, runtimeAction, Runtimes, tag, target } from './runtimes.ts'
import type { Release, RuntimeAction, Target } from './runtimes.ts'
import type { Attachment } from './streams.ts'
import { TOPIC_OFF, topicAsk, topicDue, topicLabel, topicOf } from './topics.ts'
import type { Topic, TopicMaker } from './topics.ts'

type Json = Record<string, unknown>

const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

// One of ACP's availableCommands: {name, description, input: {hint} | null}.
function command(raw: Json): Command | undefined {
  const name = text(raw.name)
  if (name === undefined) return undefined
  const hint = isJson(raw.input) ? text(raw.input.hint) : undefined
  return { name, description: text(raw.description) ?? '', ...(hint === undefined ? {} : { hint }) }
}
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/** How to start one kind of agent: an ACP adapter's command line and its environment. */
export interface Adapter {
  argv: string[]
  env?: Record<string, string>
  // The hvm workspace this kind's agents run in, when agent.start names none.
  workspace?: string
  // The folder a client offers for a new agent of this kind (a folder of the workspace, when it has one).
  cwd?: string
  // The mode its agents are put in once the session is open, when agent.start names none.
  mode?: string
  // The hvm.yaml, on the agent's machine, a workspace of its own is made from for an agent started fresh.
  spec?: string
  // Models its agents can be put on that the agent may not list itself: added to the choices of its model setting.
  models?: ModelChoice[]
}

/** A model the operator named for a kind (the kind's `models`): a value the agent takes for its model setting. */
export interface ModelChoice {
  value: string
  name?: string
  description?: string
}

/** Where and how a kind's agents run, as agent.list tells a client: what its form starts from. */
export interface Place {
  workspace?: string
  cwd?: string
  mode?: string
  // The hvm.yaml a new workspace is made from for an agent started fresh.
  spec?: string
}

/** A terminal as herdr-core describes it, the facts this module reads. */
export interface TerminalFacts {
  address: string
  state: string
  cwd?: string
  name?: string | null
  labels?: Record<string, string>
}

/** What the agents need from herdr-core; the module's own calls in production, a fake in the tests. */
export interface AgentHost {
  run(params: {
    argv: string[]
    cwd: string
    env: Record<string, string>
    on?: string
    name: string
    labels: Record<string, string>
  }): Promise<string>
  attach(terminal: string): Promise<Attachment>
  // The complete lines of a file from byte `from` (0-based) on, some or all of them, and the byte after the last one
  // given; none, and `next` = `from`, when there is nothing more yet or the file is not there yet. A line too long to
  // read is passed over: no lines, `next` past it, and `skipped` its length.
  read(file: string, on: string | undefined, from: number): Promise<{ lines: string[]; next: number; skipped?: number }>
  home(on: string | undefined): Promise<string>
  terminals(): Promise<TerminalFacts[]>
  get(terminal: string): Promise<TerminalFacts | null>
  kill(terminal: string): Promise<void>
  remove(terminal: string): Promise<void>
  // A file's bytes (a picture the out.jsonl filter kept); rejects when it is not there.
  picture(file: string, on: string | undefined): Promise<Buffer>
  // Deletes an agent's folder (its files) on its machine; none there is no error.
  forget(dir: string, on: string | undefined): Promise<void>
  // Runs a program on a machine to its end, at most ten minutes: its exit code and what it wrote, both streams.
  exec(argv: string[], on: string | undefined): Promise<{ code: number; output: string }>
  // Sets labels on a terminal, the ones not given kept.
  label(terminal: string, labels: Record<string, string>): Promise<void>
}

/** An error with the status and code the routes answer with. */
export class AgentError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

// An agent's folder, as start() makes it: nothing else is ever deleted by agent.rm.
const AGENT_DIR = /\/\.local\/state\/argus-agents\/a[0-9a-f]{8}$/

const notFound = (id: string) => new AgentError(404, 'TERMINALS_AGENT_NOT_FOUND', `no agent "${id}"`)
const DNS_ERROR = 'Could not resolve chatgpt.com within 90 seconds. The prompt was not sent to Pi.'

// Labels on an agent's terminal: what finds it again after a restart.
const LABEL_RUNTIME = 'argus.runtime'
const LABEL_ID = 'argus.agent'
const LABEL_KIND = 'argus.kind'
const LABEL_DIR = 'argus.dir'
// The agent's name when it was renamed: herdr-core cannot rename a terminal, so the name a restart finds is kept here.
const LABEL_NAME = 'argus.name'
// An agent inside an hvm workspace: the workspace, and its folder there (its terminal's own folder is on the host).
const LABEL_WORKSPACE = 'argus.workspace'
const LABEL_CWD = 'argus.cwd'
// How many entries of the conversation the operator has seen, and what was put off: `<until, ms, or 0>:<what>`.
const LABEL_SEEN = 'argus.seen'
const LABEL_SNOOZE = 'argus.snooze'
// The topic of the conversation (see topics.ts): `<at, ms>:<prompts>:<text>`, or `off` for an agent that gets none.
const LABEL_TOPIC = 'argus.topic'
// A topic that could not be made is not asked for again sooner than this.
const TOPIC_RETRY_MS = 5 * 60_000
// How far back in a turn the tool call in progress is looked for, and how much of its title is said.
const DOING_ENTRIES = 200
// The last recap made of the conversation (recaps.ts), so a restarted server does not make it again.
const LABEL_RECAP = 'argus.recap'
const DOING_CHARS = 120

/** What an agent waits for a person with, the most pressing first. */
type WaitingReason = 'permission' | 'question' | 'error' | 'unread'

/** A question the agent asked the person in a form (ACP elicitation/create, as Claude's AskUserQuestion does). */
export interface Question {
  // The request; answer it with agent.answer.
  request: string
  toolCallId?: string
  // What is asked: the one question itself, or a line above several.
  message: string
  // The form, as the agent sent it (requestedSchema): a JSON Schema object whose properties are the fields.
  schema: Json
  // The fields' names in the order the agent gave them: a client whose JSON reader loses an object's order has it here.
  fields: string[]
}

// A snooze as its label keeps it, and back; undefined for a label that is not one.
const snoozeLabel = (snooze: { key: string; until?: number }): string => `${String(snooze.until ?? 0)}:${snooze.key}`
function snoozeOf(label: string | undefined): { key: string; until?: number } | undefined {
  const found = label === undefined ? null : /^(\d+):(.+)$/.exec(label)
  if (found === null) return undefined
  const [, until = '0', key = ''] = found
  return { key, ...(until !== '0' && { until: Number(until) }) }
}
const seenOf = (label: string | undefined): number | undefined =>
  label !== undefined && /^\d+$/.test(label) ? Number(label) : undefined

// What an agent's terminal runs and where. Inside an hvm workspace the terminal stays on the host, in the home folder,
// and `hvm exec` carries the adapter's stdin and stdout into the guest: the adapter starts in the agent's folder there
// (made when it is not there yet),
// with its extra environment set by env(1), since hvm exec takes none.
// Inside the guest: make the agent's folder when it is not there yet, go into it, then become the adapter.
const IN_FOLDER = 'mkdir -p -- "$0" && cd -- "$0" && exec "$@"'

function launch(
  adapter: Adapter,
  workspace: string | undefined,
  cwd: string,
  home: string,
): { argv: string[]; cwd: string; env: Record<string, string> } {
  const env = adapter.env ?? {}
  if (workspace === undefined) return { argv: adapter.argv, cwd, env }
  const set = Object.entries(env).map(([name, value]) => `${name}=${value}`)
  return {
    argv: [
      'hvm',
      'exec',
      '--stdin',
      workspace,
      '--',
      // Not --workdir: hvm refuses a folder that is not there, and a new agent's often is not yet (2026-12-07).
      'sh',
      '-c',
      IN_FOLDER,
      cwd,
      ...(set.length === 0 ? [] : ['env', ...set]),
      ...adapter.argv,
    ],
    cwd: home,
    env: {},
  }
}

// herdr-core names a terminal with 1 to 32 of a-z 0-9 - _ ., a letter or digit first, and nothing shaped like an
// address (t7). An agent's name is free ("Runshield", "отчёт"): the terminal gets the nearest name herdr-core takes,
// and the agent's own stays in its label. One with nothing left of it is named after its id.
function terminalName(name: string, id: string): string {
  const near = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 32)
    .replace(/-+$/, '')
  return near === '' || /^t\d+$/.test(near) ? `agent-${id}` : near
}

const labelsOf = (agent: {
  id: string
  kind: string
  dir: string
  name: string
  cwd: string
  workspace: string | undefined
  seen?: number | undefined
  snooze?: { key: string; until?: number } | undefined
  topic?: Topic | undefined
  topics?: boolean
  recap?: KeptRecap | undefined
}): Record<string, string> => ({
  [LABEL_ID]: agent.id,
  [LABEL_KIND]: agent.kind,
  [LABEL_DIR]: agent.dir,
  [LABEL_NAME]: agent.name,
  ...(agent.workspace !== undefined && { [LABEL_WORKSPACE]: agent.workspace, [LABEL_CWD]: agent.cwd }),
  ...(agent.seen !== undefined && { [LABEL_SEEN]: String(agent.seen) }),
  ...(agent.snooze !== undefined && { [LABEL_SNOOZE]: snoozeLabel(agent.snooze) }),
  ...(agent.topics === false
    ? { [LABEL_TOPIC]: TOPIC_OFF }
    : agent.topic !== undefined && { [LABEL_TOPIC]: topicLabel(agent.topic) }),
  ...(agent.recap !== undefined && { [LABEL_RECAP]: recapLabel(agent.recap) }),
})

// Variables a terminal may inherit that make an agent act on someone else's session (a Rex pane, a herdr pane, the
// Claude Code that started the server). They are removed before the adapter starts.
const SCRUB = '^(REX_|HERDR_|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$)'

// The script each agent's terminal runs: $1 is its folder, the rest the adapter's command line. Raw mode keeps the
// terminal from echoing or changing bytes; tee copies each direction to its file as it passes. The input side runs in
// the background into a FIFO the agent reads (its stdin given explicitly, which a background command would otherwise
// lose); the agent and the output side run in the foreground, so the script ends when the agent does, and then ends
// the input tee, which would otherwise wait for a key forever. (`wait` cannot do this: the shell waits for a whole
// background pipeline, the blocked tee included.)
const SCRIPT = [
  'd=$1; shift',
  'mkdir -p "$d" || exit 1',
  'stty raw -echo 2>/dev/null',
  `for v in $(env | cut -d= -f1 | grep -E '${SCRUB}'); do unset "$v"; done`,
  'rm -f "$d/in.fifo" && mkfifo "$d/in.fifo" || exit 1',
  'exec 3<&0',
  'tee -a "$d/in.jsonl" <&3 >"$d/in.fifo" &',
  't=$!',
  // out.jsonl through the filter (pictures to files, what is never read left out); tee where there is no node.
  `"$@" <"$d/in.fifo" 2>>"$d/err.log" | if command -v node >/dev/null 2>&1; then node -e '${OUT_FILTER}' "$d"; else tee -a "$d/out.jsonl"; fi`,
  'kill "$t" 2>/dev/null',
  'rm -f "$d/in.fifo"',
].join('\n')

/** A permission the agent asked for and nobody answered yet. */
interface Permission {
  request: string
  toolCallId?: string
  title?: string
  options: { optionId: string; name: string; kind: string }[]
}

/** A picture sent with a prompt, as the entries keep it: its type and size, not its bytes. */
interface ImageInfo {
  mimeType: string
  bytes: number
}

/** A picture to send with a prompt (an ACP image content block): its type and its bytes in base64. */
export interface PromptImage {
  mimeType: string
  data: string
}

// A picture the module keeps for agent.image: its bytes (a prompt's, or one a tool call gave through tee), or the file
// the out.jsonl filter put it in.
type KeptPicture = { mimeType: string; bytes: number } & ({ data: string } | { file: string })

/** A file sent with a prompt, as the entries keep it: its name, type and size, not its contents. */
interface FileInfo {
  name: string
  mimeType: string
  bytes: number
}

/**
 * A file to send with a prompt (an ACP embedded resource): where it came from (uri), its type, and its contents as
 * text or as bytes in base64. The adapter decides what the model sees (Claude's: text into the context, a pdf as a
 * document, a picture as one; nothing for other types).
 */
export type PromptFile = { uri: string; mimeType: string } & ({ text: string } | { data: string })

// A prompt as sent: its words and the pictures and files with them, and the pictures' bytes (kept for agent.image,
// never in the entry).
interface Prompt {
  text: string
  images: ImageInfo[]
  files: FileInfo[]
  pictures: PromptImage[]
  // When it was sent, as it says itself (_meta.argus.at); none for one sent before that was kept.
  at?: string
  // How many lines of out.jsonl had been handled when it was sent (_meta.argus.after); none for one sent before
  // that was kept. It is what puts the prompt back in its place when the conversation is read from the files.
  after?: number
}

/** One line of the conversation, as a client shows it. `at` is when it began (ISO 8601, UTC); none where that is
 * not known (written before the module kept times). It does not move while the entry grows or changes. */
export type Entry = { at?: string } & (
  | { kind: 'user'; text: string; images?: ImageInfo[]; files?: FileInfo[] }
  // parent: the Agent (Task) call of the subagent that wrote it; none for the agent itself.
  | { kind: 'agent'; text: string; parent?: string }
  | { kind: 'thought'; text: string; parent?: string }
  | {
      kind: 'tool'
      id: string
      title: string
      // The tool's own name (Bash, Edit, Agent...), as Claude's adapter gives it; tool is the ACP kind.
      name?: string
      parent?: string
      // An Agent (Task) call: the kind of subagent it started (Explore, Plan, general-purpose...).
      subagent?: string
      // The pictures the call gave (a screenshot it read): their type and size; the bytes come from agent.image.
      images?: ImageInfo[]
      tool?: string
      status?: string
      content?: unknown[]
      locations?: unknown[]
      input?: unknown
    }
  // own: a turn the agent began by itself, with no prompt (see #stateChanged).
  | { kind: 'turn'; stopReason: string; own?: true; error?: string }
)

/** A prompt that waits for the turn that is on to end: its words, and how many pictures and files go with it. */
export interface HeldPrompt {
  advanceToken?: string
  advancing?: boolean
  text: string
  images: number
  files: number
  at: string
}

// How many prompts may wait for one agent's turn to end.
const HELD_MAX = 20

/** An agent as the routes and the events describe it. */
export interface AgentView {
  id: string
  name: string
  kind: string
  cwd: string
  on?: string
  // The hvm workspace the agent runs in; cwd is then a folder of that workspace.
  workspace?: string
  terminal: string
  state: 'starting' | 'live' | 'finished'
  busy: boolean
  // The agent takes pictures with a prompt (ACP promptCapabilities.image).
  images: boolean
  // The agent takes files embedded in a prompt (ACP promptCapabilities.embeddedContext).
  files: boolean
  // The agent takes a prompt while its turn is on, into that turn (the _session/steering extension).
  steering: boolean
  // The prompts sent during a turn of an agent without steering, kept here till that turn ends; then each is sent as
  // a turn of its own, the oldest first.
  held: HeldPrompt[]
  // What the conversation is about, in a few words a small model made (see topics.ts); null while there is none:
  // no key for the model, nothing said yet, or an agent that gets none.
  topic: string | null
  // What the agent does right now: the title of the tool call in progress, else `thinking` or `writing`; null
  // between turns.
  doing: string | null
  // The agent's adapter takes MCP servers over ACP (mcpCapabilities.acp), or over HTTP while the agent runs on the
  // server's own machine: a module that serves tools to agents (serveMcp) reaches it, from a session opened while
  // that module served.
  mcp: boolean
  sessionId?: string
  title?: string
  mode?: string
  modes: { id: string; name: string }[]
  // The agent's session settings (ACP configOptions): model, effort, mode, ... each with its current value and choices.
  options: unknown[]
  // The agent's slash commands (ACP available_commands_update): what a prompt starting with /name runs.
  commands: Command[]
  // The subagents at work while a turn is on: their Agent calls not yet done.
  subagents: Subagent[]
  // What the agent left running in the background, turn or no turn: commands, monitors, subagents (see #tasksChanged).
  background: Background[]
  plan?: unknown[]
  usage?: Json
  pending: Permission[]
  // The questions it asked the person in a form, unanswered (answer with agent.answer), the oldest first.
  questions: Question[]
  entries: number
  // How many entries the operator has seen (agent.seen, or a prompt sent); absent while that is not known.
  seen?: number
  // What the agent waits for a person with, and since when; absent when it waits for nothing, or that was put off.
  waiting?: { reason: WaitingReason; since: string }
  // What it waits with was put off (agent.snooze): until a time, or until it waits with something else.
  snoozed?: { reason: WaitingReason; until?: string }
  error?: string
  updated: number
}

/** A subagent at work: the Agent (Task) call that started it, its kind, and what it was asked (the call's title). */
interface Subagent {
  id: string
  type: string
  title: string
  status: string
}

/** Something the agent left running in the background, as Claude Code names it. */
interface Background {
  id: string
  // local_bash (a command), local_agent (a subagent), ... as Claude Code says it.
  type: string
  title: string
  // The tool call that started it, when the agent said which.
  call?: string
  since: string
}

interface Command {
  name: string
  description: string
  // What the command takes after its name, when it takes something.
  hint?: string
}

export type AgentEvent =
  | { type: 'agent'; agent: AgentView }
  | { type: 'entry'; agent: string; index: number; entry: Entry }
  | { type: 'append'; agent: string; index: number; text: string }
  | { type: 'removed'; agent: string }

interface Waiter {
  resolve: (result: unknown) => void
  reject: (err: Error) => void
}

interface Logger {
  warn(obj: object, msg: string): void
}

// What Claude's adapter sends a client that asked for Claude Code's own messages (open()): one of them each.
const SDK_MESSAGE = '_claude/sdkMessage'
// The ones asked for: the session's state, `running` and `idle`; what runs in the background, the whole list each time
// it changes; and each such task's start, which names the tool call it came from.
const SDK_MESSAGES = [
  { type: 'system', subtype: 'session_state_changed' },
  { type: 'system', subtype: 'background_tasks_changed' },
  { type: 'system', subtype: 'task_started' },
]
// The most background tasks kept of one agent, and the most characters of a task's title.
const BACKGROUND_MOST = 50
const BACKGROUND_TITLE = 300
// The request that puts a prompt into the running turn (Claude's adapter says it takes it in initialize, _meta.steering).
const STEERING = '_session/steering'

// How long the module waits for the agent to answer initialize, session/new and the like.
const SETUP_MS = 120_000
// How long a prompt sent during a turn waits for the agent to say it took it: it answers at once, in its turn or not.
const STEER_MS = 15_000

/** One MCP request an agent sent over ACP (`mcp/message`), for the module that serves agents' tools. */
export interface McpCall {
  // The agent that asked: who it is is the ACP connection itself, not anything the request says.
  agent: AgentView
  // The `mcp/message` params as the agent sent them: serverId, requestId, method, params, sessionId?, toolCallId?.
  message: Json
}

/** Serves one MCP request: resolves to the outcome the agent gets, `{ result }` or `{ error: { code, message } }`. */
export interface McpHandler {
  (call: McpCall): Promise<Json>
  instructions?: (agent: AgentView) => Promise<string | undefined>
  // For an agent whose adapter takes MCP servers over HTTP and not over ACP: where the same tools are served over
  // HTTP for that agent, with the headers that say who it is; undefined: nowhere it can reach.
  http?: (agent: AgentView) => Promise<{ url: string; headers: Record<string, string> } | undefined>
}

// The MCP server the agents are told of (MCP-over-ACP, `"type": "acp"`); its id is ours, one per connection.
const MCP_SERVER = { type: 'acp', name: 'argus', serverId: 'argus' }

const FULL_ACCESS = 'agent-full-access'

class CodexModeMismatch extends AgentError {
  constructor(
    reason = 'Codex could not match the saved permissions to an available mode. No equivalent fallback verified.',
  ) {
    super(409, 'TERMINALS_CODEX_MODE', reason)
  }
}

type CodexCheck = () => Promise<Evidence>

async function checkSaved(check: CodexCheck, requireProfile = false) {
  const evidence = await check()
  if (evidence === 'conflict')
    throw new CodexModeMismatch(
      'Saved Codex permissions differ from the last turn. Resolve the conflicting policies before resuming.',
    )
  return evidence === 'equivalent' || (!requireProfile && evidence === 'plain')
}

// ACP metadata is an eligibility check only. Verify effective restrictions separately.
function plainCodexOptions(options: unknown) {
  if (!Array.isArray(options)) return false
  const modes = options.filter((o): o is Json => isJson(o) && (o.id === 'mode' || o.category === 'mode'))
  const mode = modes[0]
  return (
    modes.length === 1 &&
    mode?.id === 'mode' &&
    mode.currentValue === 'agent' &&
    mode.type === 'select' &&
    plainCodexModes(mode.options, 'value')
  )
}

function plainCodexModes(rows: unknown, key: 'id' | 'value') {
  if (!Array.isArray(rows) || rows.length !== 4) return false
  const ids = new Set(rows.map((row) => (isJson(row) ? row[key] : undefined)))
  return ['read-only', 'workspace-write', 'agent', FULL_ACCESS].every((id) => ids.has(id))
}

function plainCodexSession(result: unknown) {
  return (
    isJson(result) &&
    isJson(result.modes) &&
    result.modes.currentModeId === 'agent' &&
    plainCodexModes(result.modes.availableModes, 'id') &&
    plainCodexOptions(result.configOptions)
  )
}

class Agent {
  readonly id: string
  readonly kind: string
  name: string
  cwd: string
  on: string | undefined
  readonly workspace: string | undefined
  dir: string
  terminal: string
  state: AgentView['state']
  busy = false
  images = false
  files = false
  steering = false
  mcp = false
  // How the adapter takes MCP servers: over its own ACP connection, or only over HTTP.
  #mcpAcp = false
  #mcpHttp = false
  sessionId: string | undefined
  title: string | undefined
  // The topic of the conversation, and whether one is made for this agent at all.
  topic: Topic | undefined
  readonly topics: boolean
  // The last recap made of the conversation, answered again till enough new prompts came (Agents.recap).
  recap: KeptRecap | undefined
  // What `doing` was when the listeners were last told of the agent.
  #doingSaid: string | null = null
  mode: string | undefined
  // Only for the local Codex opt-in. A session must not take prompts before its mode is in place.
  runtime: Release | undefined
  #canLoad = false
  #codexAdapter = false
  #confirmedFull = false
  #plainCodex = false
  #canReopen = false
  #loadedWith: Json | undefined
  localCodex = false
  selectingMode = false
  modes: AgentView['modes'] = []
  options: unknown[] = []
  // The models the operator named for the agent's kind (Adapter.models).
  models: ModelChoice[] = []
  // What runs in the background, as the agent last said, and the tool call each task came from.
  #background: Background[] = []
  readonly #taskCalls = new Map<string, string>()
  commands: Command[] = []
  plan: unknown[] | undefined
  usage: Json | undefined
  error: string | undefined
  updated = Date.now()
  readonly entries: Entry[] = []
  readonly pending = new Map<string, Permission>()
  // The permissions a module of the server asks on this agent's behalf (ask): shown in `pending` like the agent's
  // own, answered here and never sent to the agent. By request id.
  readonly #forServer = new Map<string, (option: string | undefined) => void>()
  readonly questions = new Map<string, Question>()
  // Entries the operator has seen; undefined until that is known (an agent of before 0.2.17, until it is read).
  seen: number | undefined
  snooze: { key: string; until?: number } | undefined
  // What it waits with now (#waits), and since when.
  #waitKey: string | undefined
  #waitSince = 0

  readonly #host: AgentHost
  readonly #emit: (event: AgentEvent) => void
  readonly #log: Logger
  // Every request this side sent, by id, in the order sent: read back from in.jsonl after a restart.
  readonly #requests = new Map<string, { method: string; params: Json }>()
  // The agent's requests this side answered, by id.
  // The agent's requests that were answered, each as `<run>:<id>` (#key): a run of the adapter (one initialize) counts
  // its requests from the start, so a resumed agent asks under the ids of the run before.
  readonly #answered = new Set<string>()
  // The runs so far, by what the agent wrote (its answers to initialize).
  #runs = 0
  readonly #serving: () => McpHandler | undefined
  readonly #waiters = new Map<string, Waiter>()
  readonly #tools = new Map<string, number>()
  // The pictures of prompts and those tool calls gave, by the entry's index: kept out of the entries, which go out
  // with every event.
  readonly #images = new Map<number, KeptPicture[]>()
  // The last entry of the agent ('') and of each subagent (by its Agent call): where their next words go.
  readonly #lastOf = new Map<string, number>()
  // The agent's requests that came while nothing was attached: refused once the attach is up.
  readonly #owed = new Map<string, string>()
  #run = randomBytes(4).toString('hex')
  #seq = 0
  #read = 0 // bytes of out.jsonl handled
  #lines = 0 // lines of out.jsonl handled
  // When the line being handled was written: the filter's stamp, or now for a line read as it comes without one.
  #at: string | undefined
  // The one reading of both files from the start; whoever asks while it runs waits for it.
  #loading: Promise<void> | undefined
  #reading: Promise<void> = Promise.resolve()
  // A read asked for and not started yet: whoever else asks waits for that one.
  #queued: Promise<void> | undefined
  // The reader failed: said in `error` until a read goes through again.
  #readFailed = false
  #attachment: Attachment | undefined
  #timers = new Set<NodeJS.Timeout>()
  #closed = false

  /** A new agent: its files are empty, there is nothing to load. */
  fresh(): this {
    this.#loading = Promise.resolve()
    this.seen = 0
    return this
  }
  // While the agent replays a loaded session (session/load), its updates are history already shown: skipped.
  #skipUntil: string | undefined
  // The prompts sent, in order, and how many are placed in the entries; turns ended.
  #prompts: Prompt[] = []
  // The prompts that wait for the turn to end (see AgentView.held), with what is sent for each. Only in memory: a
  // restart of the server forgets them.
  #held: { blocks: Json[]; view: HeldPrompt }[] = []
  #dns: AbortController | undefined
  // The adapter can finish its RPC before Pi finishes preparing the very same prompt.
  #compacting: 'auto' | 'manual' | undefined
  #deferredPi: 'auto' | 'manual' | undefined
  #piSettled: 'cancelled' | 'end_turn' | undefined
  #piError: string | undefined
  #placed = 0
  #turns = 0
  // A turn the agent began by itself is on (see #stateChanged).
  #own = false
  #replaying = false

  constructor(
    host: AgentHost,
    emit: (event: AgentEvent) => void,
    log: Logger,
    init: {
      id: string
      kind: string
      name: string
      cwd: string
      dir: string
      terminal: string
      state: AgentView['state']
      workspace?: string | undefined
      seen?: number | undefined
      snooze?: { key: string; until?: number } | undefined
      topic?: Topic | undefined
      topics?: boolean
      recap?: KeptRecap | undefined
    },
    // The handler a module registered with serveMcp, if any, when a session opens or a request comes.
    mcp: () => McpHandler | undefined = () => undefined,
  ) {
    this.#host = host
    this.#emit = emit
    this.#log = log
    this.#serving = mcp
    this.id = init.id
    this.kind = init.kind
    this.name = init.name
    this.cwd = init.cwd
    this.dir = init.dir
    this.terminal = init.terminal
    this.on = machineOf(init.terminal)
    this.workspace = init.workspace
    this.state = init.state
    this.seen = init.seen
    this.snooze = init.snooze
    this.topic = init.topic
    this.recap = init.recap
    this.topics = init.topics ?? true
    this.#wakeLater()
  }

  // When a snooze's time comes the agent waits again: said to the listeners then, since nothing else changes.
  #wakeLater(): void {
    const until = this.snooze?.until
    if (until === undefined || until <= Date.now()) return
    // setTimeout takes 2^31 - 1 ms at most; a later time is looked at again then.
    const timer = setTimeout(
      () => {
        this.#timers.delete(timer)
        if (this.snooze?.until !== until) return
        if (Date.now() < until) this.#wakeLater()
        else this.#changed()
      },
      Math.min(until - Date.now(), 2 ** 31 - 1),
    )
    timer.unref()
    this.#timers.add(timer)
  }

  // What the agent waits for a person with: a permission it asked, a question it asked, an error, or a turn that
  // ended with entries the operator has not seen. The key tells one such wait from the next, so a snooze holds back only the one it was for.
  #waits(): { reason: WaitingReason; key: string } | undefined {
    const [asked] = this.pending.keys()
    if (asked !== undefined) return { reason: 'permission', key: `permission:${asked}` }
    const [question] = this.questions.keys()
    if (question !== undefined) return { reason: 'question', key: `question:${question}` }
    const error = this.error ?? this.#piError
    if (error !== undefined)
      return { reason: 'error', key: `error:${createHash('sha1').update(error).digest('hex').slice(0, 12)}` }
    if (!this.busy && this.state !== 'starting' && this.seen !== undefined && this.entries.length > this.seen)
      return { reason: 'unread', key: `unread:${String(this.entries.length)}` }
    return undefined
  }

  // The same for a view: waiting, or snoozed while the snooze is for this very wait and its time has not come.
  #waiting(): Pick<AgentView, 'waiting' | 'snoozed'> {
    const waits = this.#waits()
    if (waits === undefined) {
      this.#waitKey = undefined
      return {}
    }
    if (waits.key !== this.#waitKey) {
      this.#waitKey = waits.key
      // Found again after a restart, it has waited since it last changed, not since now.
      this.#waitSince = this.#replaying || this.#waitSince === 0 ? this.updated : Date.now()
    }
    const { snooze } = this
    if (snooze?.key === waits.key && (snooze.until === undefined || Date.now() < snooze.until))
      return {
        snoozed: {
          reason: waits.reason,
          ...(snooze.until !== undefined && { until: new Date(snooze.until).toISOString() }),
        },
      }
    return { waiting: { reason: waits.reason, since: new Date(this.#waitSince).toISOString() } }
  }

  /** The operator has seen the conversation up to `entries` (all of it without): never back, never past its end. */
  see(entries?: number): boolean {
    const upTo = Math.min(entries ?? this.entries.length, this.entries.length)
    if (this.seen !== undefined && upTo <= this.seen) return false
    this.seen = upTo
    this.#changed()
    return true
  }

  /** Puts off what the agent waits with now, until a time or until it waits with something else; false when it waits with nothing. */
  putOff(until: number | undefined): boolean {
    const waits = this.#waits()
    if (waits === undefined) return false
    this.snooze = { key: waits.key, ...(until !== undefined && { until }) }
    this.#wakeLater()
    this.#changed()
    return true
  }

  /** Ends a snooze. */
  wake(): boolean {
    if (this.snooze === undefined) return false
    this.snooze = undefined
    this.#changed()
    return true
  }

  canSwitch() {
    return !this.#closed && !!this.#attachment && this.#canLoad && this.#waiters.size === 0 && idle(this.view())
  }

  confirmedFullAccess() {
    return (
      this.#confirmedFull &&
      !this.#readFailed &&
      this.state === 'live' &&
      this.mode === FULL_ACCESS &&
      this.modes.some((m) => m.id === FULL_ACCESS) &&
      this.options.some((o) => isJson(o) && o.id === 'mode' && o.currentValue === FULL_ACCESS)
    )
  }

  plainCodex() {
    return (
      this.#codexAdapter &&
      this.#plainCodex &&
      !this.#readFailed &&
      this.mode === 'agent' &&
      plainCodexOptions(this.options)
    )
  }

  canRetryCodex(adapter: Adapter) {
    if (
      this.kind !== 'codex' ||
      this.on !== undefined ||
      this.workspace !== undefined ||
      !this.plainCodex() ||
      adapter.mode !== undefined
    )
      return false
    for (const key of ['INITIAL_AGENT_MODE', 'CODEX_CONFIG', 'CODEX_HOME', 'CODEX_ACP_EXTERNAL_SANDBOX']) {
      if (adapter.env?.[key] !== undefined || process.env[key] !== undefined) return false
    }
    // A previous explicit choice takes precedence even if a later load defaulted to agent.
    for (const { method, params } of this.#requests.values()) {
      if (method === 'session/set_mode' || (method === 'session/set_config_option' && params.configId === 'mode'))
        return false
    }
    return true
  }

  async confirmsCodexDefaults() {
    if (!this.#codexAdapter) return false
    const result = await this.request('session/options', { cwd: this.cwd }, 15000).catch(() => undefined)
    await this.readMore()
    return (
      plainCodexSession(result) &&
      !this.#readFailed &&
      this.#waiters.size === 0 &&
      this.state === 'starting' &&
      idle({ ...this.view(), state: 'live' })
    )
  }

  view(): AgentView {
    const error = this.error ?? this.#piError
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      cwd: this.cwd,
      ...(this.on !== undefined && { on: this.on }),
      ...(this.workspace !== undefined && { workspace: this.workspace }),
      terminal: this.terminal,
      state: this.selectingMode && this.state !== 'finished' ? 'starting' : this.state,
      busy: this.busy,
      images: this.images,
      files: this.files,
      steering: this.steering,
      held: this.#held.map((held) => held.view),
      topic: this.topic?.text ?? null,
      doing: this.#doing(),
      mcp: this.mcp,
      ...(this.sessionId !== undefined && { sessionId: this.sessionId }),
      ...(this.title !== undefined && { title: this.title }),
      ...(this.mode !== undefined && { mode: this.mode }),
      modes: this.modes,
      options: withModels(this.options, this.models),
      commands: this.commands,
      subagents: this.#subagents(),
      background: this.state === 'finished' ? [] : this.#background,
      ...(this.plan !== undefined && { plan: this.plan }),
      ...(this.usage !== undefined && { usage: this.usage }),
      pending: [...this.pending.values()],
      questions: [...this.questions.values()],
      entries: this.entries.length,
      ...(this.seen !== undefined && { seen: this.seen }),
      ...this.#waiting(),
      ...(error !== undefined && { error }),
      updated: this.updated,
    }
  }

  rename(name: string): void {
    this.name = name
    this.#changed()
  }

  /** The conversation has a topic, or a new one. */
  named(topic: Topic): void {
    this.topic = topic
    this.#changed()
  }

  // What a topic is made from: the prompts the agent itself was sent, in order, and the first words it said. What
  // was pressed on a form a client drew (an a2ui-action block) is no words of a person, and is left out.
  spoken(): { prompts: string[]; answer: string | undefined } {
    const prompts: string[] = []
    let answer: string | undefined
    for (const entry of this.entries) {
      if (entry.kind === 'user' && entry.text.trim() !== '' && !entry.text.trimStart().startsWith('```a2ui-action'))
        prompts.push(entry.text)
      else if (entry.kind === 'agent' && entry.parent === undefined) answer ??= entry.text
    }
    return { prompts, answer }
  }

  // What a recap is made from: the last `most` prompts the agent was sent, oldest first, each with the words the
  // agent said till the next one. Tool calls, thoughts and what a subagent said are left out, and so is what was
  // pressed on a form, as for a topic.
  exchanges(most: number): Exchange[] {
    const found: Exchange[] = []
    let said: string[] = []
    for (let at = this.entries.length - 1; at >= 0 && found.length < most; at--) {
      const entry = this.entries[at]
      if (entry === undefined) continue
      if (entry.kind === 'agent' && entry.parent === undefined) said.push(entry.text)
      else if (
        entry.kind === 'user' &&
        entry.text.trim() !== '' &&
        !entry.text.trimStart().startsWith('```a2ui-action')
      ) {
        found.push({ prompt: entry.text, answer: said.toReversed().join('\n') })
        said = []
      }
    }
    return found.toReversed()
  }

  // What the agent does in the turn that is on: the tool call it began last and has not ended, else what its last
  // words were (a thought, or its answer). Calls a turn before left open do not count: the look stops at the turn's
  // start.
  #doing(): string | null {
    if (!this.busy) return null
    if (this.#dns) return 'waiting for DNS'
    if (this.#compacting) return 'compacting context'
    let last: Entry | undefined
    for (let at = this.entries.length - 1, seen = 0; at >= 0 && seen < DOING_ENTRIES; at--, seen++) {
      const entry = this.entries[at]
      if (entry === undefined || entry.kind === 'turn' || entry.kind === 'user') break
      last ??= entry
      if (entry.kind === 'tool' && entry.status !== 'completed' && entry.status !== 'failed') {
        const [line = ''] = entry.title.split('\n')
        const title = line.trim()
        if (title !== '') return title.length > DOING_CHARS ? `${title.slice(0, DOING_CHARS - 1)}…` : title
      }
    }
    return last?.kind === 'agent' ? 'writing' : 'thinking'
  }

  // Tells the listeners when what the agent does has changed: its view carries it.
  #moved(): void {
    if (this.#replaying) return
    if (this.#doing() !== this.#doingSaid) this.#changed()
  }

  // The Agent calls of the turn that is on, not done yet; none between turns (a cancelled turn leaves calls open).
  #subagents(): Subagent[] {
    if (!this.busy) return []
    return this.entries.flatMap((entry) =>
      entry.kind === 'tool' && entry.subagent !== undefined && entry.status !== 'completed' && entry.status !== 'failed'
        ? [{ id: entry.id, type: entry.subagent, title: entry.title, status: entry.status ?? 'pending' }]
        : [],
    )
  }

  #changed(): void {
    this.updated = Date.now()
    this.#doingSaid = this.#doing()
    if (!this.#replaying) this.#emit({ type: 'agent', agent: this.view() })
  }

  // MARK: Files

  /** Reads both files from the start: what was sent, then everything the agent wrote, once. */
  load(): Promise<void> {
    if (this.#loading !== undefined) return this.#loading
    // Whoever asks meanwhile waits for the same reading: answered at once, they saw a conversation cut where the
    // reading stood (a client opened just after a restart of the server kept that cut, 2026-12-01). A reading that
    // failed is not made again, as before: its files were read in part.
    const first = this.#load()
    this.#loading = first.catch(() => undefined)
    return first
  }

  async #load(): Promise<void> {
    const sent: string[] = []
    for (let at = 0; ;) {
      const { lines, next } = await this.#host.read(`${this.dir}/in.jsonl`, this.on, at)
      if (next === at) break
      // Not push(...lines): a chunk of short lines is more arguments than a call may take.
      for (const line of lines) sent.push(line)
      at = next
    }
    let run = 0
    for (const line of sent) {
      const message = parse(line)
      if (message === undefined) continue
      const id = idOf(message)
      const method = text(message.method)
      if (id !== undefined && method !== undefined) {
        this.#requests.set(id, { method, params: isJson(message.params) ? message.params : {} })
        if (method === 'initialize') run += 1
        if (method === 'session/prompt') this.#prompts.push(promptOf(message.params))
      } else if (id !== undefined) {
        this.#answered.add(`${String(run)}:${id}`)
      }
    }
    this.#replaying = true
    try {
      await this.#readOut()
    } finally {
      this.#replaying = false
    }
    // A prompt whose turn has brought nothing yet, and whether a turn is still on.
    while (this.#placed < this.#prompts.length && this.#placed <= this.#turns) this.#place(true)
    this.busy = this.state !== 'finished' && (this.#prompts.length > this.#turns || this.#own)
    // An agent of before the operator's reading was kept: all it said so far counts as seen.
    this.seen ??= this.entries.length
  }

  /** Reads what the agent wrote since the last read; reads run one after another. */
  readMore(): Promise<void> {
    // Signals come with every piece of output: one read waiting to start reads for all of them.
    if (this.#queued !== undefined) return this.#queued
    const read = () => {
      this.#queued = undefined
      return this.#readOut()
    }
    this.#reading = this.#reading.then(read, read)
    const done = (async () => {
      try {
        await this.#reading
        this.#readWent()
      } catch (err) {
        this.#log.warn({ err, agent: this.id }, 'reading an agent failed')
        this.#readWent(err instanceof Error ? err.message : String(err))
      }
    })()
    this.#queued = done
    return done
  }

  // A read went through (or failed, saying why): a failed reader is said in `error`, not kept quiet, since an agent whose
  // output is not read seems busy for ever; it is taken back once a read goes through again.
  #readWent(failure?: string): void {
    if (failure === undefined) {
      if (!this.#readFailed) return
      this.#readFailed = false
      this.error = undefined
    } else {
      this.#readFailed = true
      this.error = `reading what the agent writes failed: ${failure}`
    }
    this.#changed()
  }

  async #readOut(): Promise<void> {
    for (;;) {
      const { lines, next, skipped } = await this.#host.read(`${this.dir}/out.jsonl`, this.on, this.#read)
      if (next === this.#read) return
      if (skipped !== undefined)
        this.#log.warn(
          { agent: this.id, at: this.#read, bytes: skipped },
          'a line of the agent too long to read, passed over',
        )
      this.#read = next
      for (const line of lines) {
        this.#lines += 1
        const message = parse(line)
        if (message === undefined) continue
        this.#at = text(message[STAMP]) ?? (this.#replaying ? undefined : new Date().toISOString())
        try {
          this.#handle(message)
        } finally {
          this.#at = undefined
        }
      }
    }
  }

  // tee writes the file and the terminal one after the other, so a signal can come before the line is in the file:
  // read now, and again a little later.
  #signal(): void {
    void this.readMore()
    for (const ms of [150, 1000]) {
      const timer = setTimeout(() => {
        this.#timers.delete(timer)
        void this.readMore()
      }, ms)
      this.#timers.add(timer)
    }
  }

  // MARK: The terminal

  /** Attaches to the agent's terminal: its output wakes the reader, its input is the agent's stdin. */
  async connect(): Promise<void> {
    const attachment = await this.#host.attach(this.terminal)
    this.#attachment = attachment
    for (const [id, method] of this.#owed) this.#refuse(id, -32601, `${method} is not supported by this client`)
    this.#owed.clear()
    void (async () => {
      for await (const chunk of attachment.output) {
        if (chunk.length > 0) this.#signal()
      }
      if (this.#attachment === attachment) this.#attachment = undefined
      if (!this.#closed) await this.#lost()
    })()
    // Lines written while nobody listened.
    await this.readMore()
  }

  // The attach ended: the agent exited, or herdr-core went away (then try again).
  async #lost(): Promise<void> {
    await this.readMore()
    const facts = await this.#host.get(this.terminal).catch(() => undefined)
    if (facts === undefined) {
      const timer = setTimeout(() => {
        this.#timers.delete(timer)
        if (!this.#closed) this.connect().catch(() => this.#lost())
      }, 2000)
      this.#timers.add(timer)
      return
    }
    if (facts?.state !== 'live') this.#finished('the agent exited')
    else await this.connect().catch(() => undefined)
  }

  #finished(reason: string): void {
    this.#dns?.abort()
    this.state = 'finished'
    this.busy = false
    this.#background = []
    this.#taskCalls.clear()
    this.#held = []
    this.pending.clear()
    this.#settleAsked()
    this.questions.clear()
    for (const [id, waiter] of this.#waiters) {
      this.#waiters.delete(id)
      waiter.reject(new AgentError(409, 'TERMINALS_AGENT_ENDED', reason))
    }
    this.#changed()
  }

  #write(message: Json): void {
    if (this.#attachment === undefined || this.state === 'finished')
      throw new AgentError(409, 'TERMINALS_AGENT_ENDED', `agent "${this.id}" is not running`)
    this.#attachment.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  /** Sends a request; the answer settles the promise. */
  request(method: string, params: Json, ms = SETUP_MS): Promise<unknown> {
    this.#seq += 1
    const id = `${this.#run}.${String(this.#seq)}`
    this.#requests.set(id, { method, params })
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      if (!this.#waiters.delete(id)) return
      reject(new AgentError(504, 'TERMINALS_AGENT_TIMEOUT', `${method} got no answer from agent "${this.id}"`))
    }, ms)
    this.#timers.add(timer)
    this.#waiters.set(id, {
      resolve: (result) => {
        clearTimeout(timer)
        resolve(result)
      },
      reject: (err) => {
        clearTimeout(timer)
        reject(err)
      },
    })
    try {
      this.#write({ id, method, params })
    } catch (err) {
      this.#waiters.delete(id)
      clearTimeout(timer)
      throw err
    }
    return promise
  }

  notify(method: string, params: Json): void {
    this.#write({ method, params })
  }

  answer(id: string, result: Json): void {
    this.#write({ id: numericOr(id), result })
    this.#answered.add(this.#key(id))
  }

  #key(id: string): string {
    return `${String(this.#runs)}:${id}`
  }

  #refuse(id: string, code: number, message: string): void {
    this.#write({ id: numericOr(id), error: { code, message } })
    this.#answered.add(this.#key(id))
  }

  // MARK: Conversation

  /** The system prompt the session was opened with (session/new, or the last session/load), if any. */
  systemPrompt(): Json | undefined {
    let found: Json | undefined
    for (const { method, params } of this.#requests.values())
      if ((method === 'session/new' || method === 'session/load') && isJson(params.systemPrompt))
        found = params.systemPrompt
    return found
  }

  /** Opens the session: initialize, then a new session, or the old one again after the agent was started anew. A
   * system prompt goes with either. */
  async open(resume: string | undefined, systemPrompt?: Json): Promise<void> {
    await this.request('initialize', {
      protocolVersion: 1,
      // elicitation.form: the agent may ask the person in a form (Claude's adapter then turns AskUserQuestion on).
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
      clientInfo: { name: 'argus', title: 'Argus', version: '0.2.0' },
    })
    // session/load reuses the prompt saved in the conversation. Add the gateway's instructions only once.
    if (resume === undefined && this.mcp) {
      const extra = await this.#serving()?.instructions?.(this.view())
      if (extra) {
        const content: unknown[] = Array.isArray(systemPrompt?.content) ? systemPrompt.content : []
        systemPrompt = { ...systemPrompt, mode: 'append', content: [...content, { type: 'text', text: extra }] }
      }
    }
    // Claude's adapter is asked to pass on when Claude Code's session begins to work and when it rests (see
    // #stateChanged); it is ACP's _meta, which another adapter passes over.
    const asked = { claudeCode: { emitRawSDKMessages: SDK_MESSAGES } }
    if (resume === undefined) {
      await this.request('session/new', {
        cwd: this.cwd,
        mcpServers: await this.#mcpServers(),
        ...(systemPrompt !== undefined && { systemPrompt }),
        _meta: asked,
      })
    } else {
      this.#skipUntil = `${this.#run}.${String(this.#seq + 1)}`
      await this.request('session/load', {
        sessionId: resume,
        cwd: this.cwd,
        mcpServers: await this.#mcpServers(),
        ...(systemPrompt !== undefined && { systemPrompt }),
        _meta: asked,
      })
    }
    this.state = 'live'
    this.#changed()
  }

  // Claude ACP keeps the CLI's initialization snapshot. With a held sessionId, session/options
  // returns that same snapshot. Without one it starts a non-persistent query in this environment.
  async checkClaudeCatalog(previous: unknown[]): Promise<string | undefined> {
    const params = this.#loadedWith
    const sessionId = this.sessionId
    if (!this.#canReopen || !params || !sessionId || params.sessionId !== sessionId || !this.canSwitch()) return
    const prior = modelCatalog(previous)
    if (!prior || !sameCatalog(prior, modelCatalog(this.options))) return

    const probe = await this.request('session/options', { cwd: this.cwd }, 15000).catch(() => undefined)
    const offered = isJson(probe) && Array.isArray(probe.configOptions) && modelCatalog(probe.configOptions)
    if (!offered) return 'Session resumed. Could not check the model catalog.'
    // A resumed session can legitimately have different choices (including its saved model).
    // Require a strict expansion of selectable ids. Never publish the probe as session state.
    if (offered.size <= prior.size || ![...prior.keys()].every((id) => offered.has(id))) return

    // A late config_option_update or a new turn can arrive while the probe is running.
    await this.readMore()
    if (!sameCatalog(prior, modelCatalog(this.options))) return
    if (this.#readFailed || !this.canSwitch() || this.sessionId !== sessionId)
      return 'Session resumed. Model catalog refresh skipped while unavailable or busy.'

    // Keep the terminal and adapter. Resume opens a fresh query without replaying the transcript.
    await this.request('session/close', { sessionId })
    const result = await this.request('session/resume', params)
    if (!isJson(result) || result.sessionId !== sessionId) throw new Error('Could not confirm the resumed session')
    const actual = modelCatalog(this.options)
    if (!actual || ![...offered.keys()].every((id) => actual.has(id)))
      return 'Session resumed. The session still offers a different model catalog.'
  }

  // Argus's MCP server, when a module serves agents' tools: over ACP for an adapter that takes servers so, else
  // over HTTP for one that takes those and that the module can serve there; else none.
  async #mcpServers(): Promise<Json[]> {
    const serving = this.#serving()
    if (serving === undefined) return []
    if (this.#mcpAcp) return [MCP_SERVER]
    if (!this.#mcpHttp || serving.http === undefined) return []
    const at = await serving.http(this.view())
    if (at === undefined) return []
    const headers = Object.entries(at.headers).map(([name, value]) => ({ name, value }))
    return [{ type: 'http', name: 'argus', url: at.url, headers }]
  }

  async prompt(
    words: string,
    images: PromptImage[] = [],
    files: PromptFile[] = [],
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.sessionId === undefined)
      throw new AgentError(409, 'TERMINALS_AGENT_STARTING', 'the agent has no session yet')
    if (images.length > 0 && !this.images)
      throw new AgentError(400, 'TERMINALS_AGENT_NO_IMAGES', `agent "${this.id}" takes no images`)
    if (files.length > 0 && !this.files)
      throw new AgentError(400, 'TERMINALS_AGENT_NO_FILES', `agent "${this.id}" takes no files`)
    if (!this.busy && this.#piError && this.#held.length > 0)
      throw new AgentError(
        409,
        'TERMINALS_QUEUE_PAUSED',
        'Pi queue paused. Review the last turn, then advance or cancel the queue.',
      )
    if (this.busy && !this.steering && this.#held.length >= HELD_MAX)
      throw new AgentError(
        409,
        'TERMINALS_AGENT_BUSY',
        `agent "${this.id}" is still on its turn, and ${HELD_MAX} prompts wait for its end already`,
      )
    // The pictures and files first, then the words about them.
    const blocks: Json[] = images.map((image) => ({ type: 'image', mimeType: image.mimeType, data: image.data }))
    for (const file of files) {
      const contents = 'text' in file ? { text: file.text } : { blob: file.data }
      blocks.push({ type: 'resource', resource: { uri: file.uri, mimeType: file.mimeType, ...contents } })
    }
    if (words !== '') blocks.push({ type: 'text', text: words })
    // During a turn the agent began by itself a prompt is sent as at rest: the agent takes it into that turn, which
    // is the prompt's from then on and ends with its answer (tried on claude-agent-acp 0.112.0).
    if (!this.busy || this.#own) await this.#send(this.sessionId, blocks, signal)
    else if (this.steering) await this.#steer(this.sessionId, blocks)
    else this.#hold(blocks, words, images.length, files.length)
  }

  // A prompt for an agent that takes none into its turn: kept till the turn ends (see #next).
  #hold(blocks: Json[], words: string, images: number, files: number): void {
    const advanceToken = randomBytes(16).toString('hex')
    this.#held.push({ blocks, view: { text: words, images, files, at: new Date().toISOString(), advanceToken } })
    this.#changed()
  }

  // Both natural completion and advancing the queue come through here. A full stop clears the queue first.
  #next(): void {
    if (this.busy || this.#replaying || this.sessionId === undefined) return
    const held = this.#held.shift()
    if (held !== undefined) {
      // The caller already got its answer when the prompt was queued. Report a refusal on the agent.
      void this.#send(this.sessionId, held.blocks).catch((err: unknown) => {
        if (
          this.#closed ||
          this.state === 'finished' ||
          (err instanceof AgentError && err.code === 'TERMINALS_AGENT_CANCELLED')
        )
          return
        this.error = err instanceof AgentError ? err.message : 'A queued prompt could not be sent.'
        this.#changed()
      })
    }
  }

  // Only a local Pi using the Codex subscription shares this resolver and destination. Reserve the
  // turn while waiting so another prompt cannot pass it. Never retry a session/prompt write.
  #needsDns(): boolean {
    return (
      this.kind === 'pi' &&
      this.on === undefined &&
      this.workspace === undefined &&
      this.options.some(
        (option) =>
          isJson(option) &&
          (option.id === 'model' || option.category === 'model') &&
          text(option.currentValue)?.startsWith('openai-codex/'),
      )
    )
  }

  // A prompt of its own turn.
  async #send(sessionId: string, blocks: Json[], signal?: AbortSignal): Promise<void> {
    this.#piError = undefined
    if (this.error === DNS_ERROR) this.error = undefined
    if (this.#needsDns()) {
      this.#dns = new AbortController()
      const cancelled = signal ? AbortSignal.any([this.#dns.signal, signal]) : this.#dns.signal
      this.busy = true
      this.#changed()
      try {
        const ready = await piDnsReady(cancelled)
        if (cancelled.aborted)
          throw new AgentError(422, 'TERMINALS_AGENT_CANCELLED', 'Cancelled before sending the prompt to Pi.')
        if (!ready) throw new AgentError(503, 'TERMINALS_AGENT_DNS', DNS_ERROR)
        if (!this.#attachment || this.sessionId !== sessionId)
          throw new AgentError(409, 'TERMINALS_AGENT_ENDED', 'Pi disconnected before the prompt was sent.')
      } catch (err) {
        this.#dns = undefined
        this.busy = false
        if (!this.#closed && this.state !== 'finished') {
          this.#changed()
          this.#next()
        }
        throw err
      }
      this.#dns = undefined
    }
    this.busy = true
    // When it was sent goes with it (ACP's _meta), so in.jsonl says it after a restart.
    const params = {
      sessionId,
      prompt: blocks,
      _meta: { argus: { at: new Date().toISOString(), after: this.#lines } },
    }
    this.#prompts.push(promptOf(params))
    this.#place()
    // The answer (its stopReason) ends the turn in #handle; nobody waits on it here.
    this.request('session/prompt', params, 2 ** 31 - 1).catch(() => undefined)
    this.#changed()
  }

  // A prompt into the turn that is on, as Claude Code takes what is typed while it works: the agent reads it between
  // its steps. Its entry comes with the agent's answer that it took it (see #response), which is also where a restart
  // finds it. Had the turn just ended, the agent says so (promptRequired) and the prompt starts a turn of its own.
  // The agent answers at once; no answer is the sender's to hear (the prompt is not taken), not only the log's.
  async #steer(sessionId: string, blocks: Json[]): Promise<void> {
    let result: unknown
    try {
      result = await this.request(
        STEERING,
        {
          sessionId,
          prompt: blocks,
          _meta: { steering: { idleBehavior: 'promptRequired' }, argus: { at: new Date().toISOString() } },
        },
        STEER_MS,
      )
    } catch (err) {
      this.#log.warn({ err, agent: this.id }, 'a prompt sent during a turn was not taken')
      throw new AgentError(
        504,
        'TERMINALS_AGENT_NOT_TAKEN',
        `agent "${this.id}" did not take the prompt into its turn: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (isJson(result) && result.outcome === 'promptRequired') await this.#send(sessionId, blocks)
  }

  // Compare and claim the exact head synchronously. A late click cannot cancel its successor.
  advance(token: string): void {
    const head = this.#held[0]
    if (!this.busy && this.#piError && head?.view.advanceToken === token) {
      this.#next()
      return
    }
    if (!this.busy || !this.sessionId || !head || head.view.advanceToken !== token || head.view.advancing)
      throw new AgentError(409, 'TERMINALS_QUEUE_CHANGED', 'Queue changed or already advancing. Refresh the agent.')
    head.view = { ...head.view, advancing: true }
    try {
      this.#cancelTurn()
    } catch (error) {
      delete head.view.advancing
      throw error
    }
  }

  cancel(): void {
    this.#held = []
    this.#cancelTurn()
  }

  #cancelTurn(): void {
    if (this.sessionId === undefined) return
    for (const permission of this.pending.values())
      if (!this.#forServer.has(permission.request))
        this.answer(permission.request, { outcome: { outcome: 'cancelled' } })
    this.pending.clear()
    this.#settleAsked()
    for (const question of this.questions.values()) this.answer(question.request, { action: 'cancel' })
    this.questions.clear()
    if (this.#dns) this.#dns.abort()
    else this.notify('session/cancel', { sessionId: this.sessionId })
    this.#changed()
    // The turn's end comes from out.jsonl like everything else: read it now, should a signal have been missed.
    void this.readMore()
  }

  decide(request: string, option: string | undefined): void {
    const permission = this.pending.get(request)
    if (permission === undefined)
      throw new AgentError(404, 'TERMINALS_PERMISSION_NOT_FOUND', `agent "${this.id}" asks nothing as ${request}`)
    if (option !== undefined && !permission.options.some((o) => o.optionId === option))
      throw new AgentError(400, 'TERMINALS_PERMISSION_OPTION', `no option "${option}" for ${request}`)
    const asked = this.#forServer.get(request)
    if (asked !== undefined) {
      this.#forServer.delete(request)
      this.pending.delete(request)
      asked(option)
      this.#changed()
      return
    }
    this.answer(
      request,
      option === undefined
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: option } },
    )
    this.pending.delete(request)
    this.#changed()
  }

  /**
   * Asks the operator a permission on this agent's behalf, for something a module of the server would do for it (the
   * agents module asks before an agent starts another): it is in `pending` like the agent's own, so a client shows
   * it and answers it with agent.permission. Resolves with the option chosen, or undefined when it is cancelled, the
   * agent ends, or `signal` aborts. Nothing of it reaches the agent, and a restart of the server forgets it.
   */
  ask(title: string, options: Permission['options'], signal?: AbortSignal): Promise<string | undefined> {
    if (this.state === 'finished') return Promise.resolve(undefined)
    const request = `argus:${randomBytes(8).toString('hex')}`
    const { promise, resolve } = Promise.withResolvers<string | undefined>()
    const done = (option: string | undefined) => {
      signal?.removeEventListener('abort', aborted)
      resolve(option)
    }
    const aborted = () => {
      if (!this.#forServer.delete(request)) return
      this.pending.delete(request)
      this.#changed()
      resolve(undefined)
    }
    if (signal?.aborted === true) return Promise.resolve(undefined)
    signal?.addEventListener('abort', aborted, { once: true })
    this.#forServer.set(request, done)
    this.pending.set(request, { request, title, options })
    this.#changed()
    return promise
  }

  // The permissions asked on the agent's behalf, answered as cancelled (its turn was cancelled, or it ended).
  #settleAsked(): void {
    const waiting = [...this.#forServer.values()]
    this.#forServer.clear()
    for (const done of waiting) done(undefined)
  }

  /**
   * Answers a question the agent asked in a form: accept with the fields' values, decline (the person skips it; the
   * agent goes on without an answer) or cancel (the tool call that asked is aborted).
   */
  reply(request: string, action: 'accept' | 'decline' | 'cancel', content: Json | undefined): void {
    if (!this.questions.has(request))
      throw new AgentError(404, 'TERMINALS_QUESTION_NOT_FOUND', `agent "${this.id}" asks nothing as ${request}`)
    this.answer(request, action === 'accept' ? { action, content: content ?? {} } : { action })
    this.questions.delete(request)
    this.#changed()
  }

  // codex-acp reports mode changes as config_option_update, including when Nuit uses agent.option.
  // Read them during replay too, so resume can restore the last selection.
  #configOptions(options: unknown[]): void {
    this.options = options
    if (this.localCodex) {
      const mode = options.find((option) => isJson(option) && option.id === 'mode')
      if (isJson(mode)) this.mode = text(mode.currentValue) ?? this.mode
    }
  }

  modeReady(): void {
    this.selectingMode = false
    this.#changed()
  }

  /** Sets one of the session's settings (ACP session/set_config_option): model, effort, mode, ... */
  async setOption(option: string, value: string | boolean): Promise<void> {
    if (this.sessionId === undefined)
      throw new AgentError(409, 'TERMINALS_AGENT_STARTING', 'the agent has no session yet')
    await this.request('session/set_config_option', { sessionId: this.sessionId, configId: option, value })
  }

  async setMode(mode: string): Promise<void> {
    if (this.sessionId === undefined)
      throw new AgentError(409, 'TERMINALS_AGENT_STARTING', 'the agent has no session yet')
    await this.request('session/set_mode', { sessionId: this.sessionId, modeId: mode })
    this.mode = mode
    this.#changed()
  }

  // A sent prompt goes into the entries before the first thing its turn brings, or before its end (`sure`: its turn
  // has ended, or the files are read to their end). Read from the files, every prompt is known from the start, but
  // an agent also writes between turns (Claude Code compacts its context when idle, and begins turns of its own on
  // a task's notification or another session's message): what it wrote before a prompt was sent stays before it,
  // as it was while it came. Before 0.2.25 the prompt was put first, the entries after a restart stood in another
  // order than before it, and whoever counts them (the journal) took one for another.
  #place(sure = false): void {
    if (this.#placed > this.#turns) return
    const prompt = this.#prompts[this.#placed]
    if (prompt === undefined) return
    if (!sure && this.#replaying && this.#sentLater(prompt)) return
    this.#piError = undefined
    this.#placed += 1
    // A turn of the agent's own that was on is this prompt's from here.
    this.#own = false
    this.#pushPrompt(prompt)
  }

  // Whether a prompt was sent after the line being handled was written: by the count of lines it was sent after,
  // else, for a prompt of before that was kept, by the two times (the server's clock and the agent machine's).
  #sentLater(prompt: Prompt): boolean {
    if (prompt.after !== undefined) return this.#lines <= prompt.after
    if (prompt.at === undefined || this.#at === undefined) return false
    return Date.parse(this.#at) < Date.parse(prompt.at)
  }

  // A prompt's entry; its pictures are kept for agent.image under the entry's index, as a tool call's are, before
  // the entry goes out.
  #pushPrompt(prompt: Prompt): void {
    if (prompt.pictures.length > 0)
      this.#images.set(
        this.entries.length,
        prompt.pictures.map((picture) => ({ ...picture, bytes: base64Bytes(picture.data) })),
      )
    this.#push(userEntry(prompt), prompt.at)
  }

  // A new entry, said when the line that brought it was written (a prompt: when it was sent).
  #push(entry: Entry, at = this.#at): number {
    if (at !== undefined) entry.at = at
    this.entries.push(entry)
    const index = this.entries.length - 1
    this.#lastOf.set(('parent' in entry ? entry.parent : undefined) ?? '', index)
    if (!this.#replaying) this.#emit({ type: 'entry', agent: this.id, index, entry })
    return index
  }

  #handle(message: Json): void {
    const id = idOf(message)
    const method = text(message.method)
    if (id !== undefined && method === undefined) this.#response(id, message)
    else if (id !== undefined && method !== undefined) this.#asked(id, method, message.params)
    else if (method === '_argus/pi' && this.kind === 'pi' && isJson(message.params))
      this.#piProgress(message.params.event)
    else if (method === 'session/update' && isJson(message.params)) {
      if (this.#skipUntil === undefined && isJson(message.params.update)) {
        this.#update(message.params.update)
        this.#moved()
      }
    } else if (method === '$/cancel_request' && isJson(message.params))
      this.#withdrawn(idOf({ id: message.params.requestId }))
    else if (method === SDK_MESSAGE && isJson(message.params) && isJson(message.params.message)) {
      const { type, subtype, state } = message.params.message
      if (this.#skipUntil !== undefined || type !== 'system') return
      if (subtype === 'session_state_changed') this.#stateChanged(text(state))
      else if (subtype === 'background_tasks_changed') this.#tasksChanged(message.params.message.tasks)
      else if (subtype === 'task_started') this.#taskStarted(message.params.message)
    }
  }

  // Claude Code says what it has running in the background each time that changes, the whole list (asked for in
  // open()): a command started with run_in_background, a monitor, a subagent in the background. Such work goes on
  // after the turn ended, and the agent is not busy then: this list is the one sign that it is not resting. When a
  // task ends Claude Code begins a turn by itself (see #stateChanged). Read again from the files, the same lines give
  // the same; a new run of the agent's program begins with none (see `initialize` in #response).
  #tasksChanged(tasks: unknown): void {
    if (!Array.isArray(tasks)) return
    const before = new Map(this.#background.map((task) => [task.id, task]))
    const since = this.#at ?? new Date().toISOString()
    this.#background = tasks.slice(0, BACKGROUND_MOST).flatMap((task): Background[] => {
      const id = isJson(task) ? text(task.task_id) : undefined
      if (!isJson(task) || id === undefined) return []
      const call = this.#taskCalls.get(id)
      return [
        {
          id,
          type: text(task.task_type) ?? 'task',
          title: (text(task.description) ?? '').slice(0, BACKGROUND_TITLE),
          ...(call !== undefined && { call }),
          since: before.get(id)?.since ?? since,
        },
      ]
    })
    for (const id of this.#taskCalls.keys())
      if (!this.#background.some((task) => task.id === id)) this.#taskCalls.delete(id)
    this.#changed()
  }

  // A background task's start names the tool call it came from; it comes just after the list that first has the task.
  #taskStarted(message: Json): void {
    const id = text(message.task_id)
    const call = text(message.tool_use_id)
    if (id === undefined || call === undefined) return
    const task = this.#background.find((one) => one.id === id)
    if (task === undefined) {
      // Before its list: kept for it. A task that is never listed is forgotten with the next list.
      if (this.#taskCalls.size < BACKGROUND_MOST) this.#taskCalls.set(id, call)
      return
    }
    if (task.call === call) return
    this.#taskCalls.set(id, call)
    this.#background = this.#background.map((one) => (one.id === id ? { ...one, call } : one))
    this.#changed()
  }

  // Claude Code says when its session begins to work and when it rests (asked for in open()). A turn a prompt began
  // ends with the prompt's answer, and these are passed over for it. But Claude Code also begins turns by itself: a
  // background task's notification, a scheduled wakeup, another session's message, compacting when idle. Such a turn
  // has no prompt and no stopReason, so this is the one sign of it: the agent is busy from `running`, and at `idle`
  // the turn ends with an entry {kind:"turn", own:true}. Read again from the files, the same lines give the same.
  #stateChanged(state: string | undefined): void {
    // One of the things a turn brings: a prompt sent before this line stands before it.
    this.#place()
    const prompted = this.#placed > this.#turns
    if (state === 'running' && !prompted && !this.#own) {
      this.#own = true
      this.busy = true
      this.#changed()
    } else if (state === 'idle' && this.#own) {
      this.#own = false
      this.busy = this.#prompts.length > this.#turns
      this.#push({ kind: 'turn', stopReason: 'end_turn', own: true })
      this.#next()
      this.#changed()
    }
  }

  #response(id: string, message: Json): void {
    const sent = this.#requests.get(id)
    const waiter = this.#waiters.get(id)
    this.#waiters.delete(id)
    const result = message.result
    if (
      this.kind === 'codex' &&
      sent?.method === 'session/load' &&
      isJson(message.error) &&
      message.error.code === -32600 &&
      message.error.message === 'Invalid request: The session permissions do not match an available mode.'
    ) {
      waiter?.reject(new CodexModeMismatch())
    } else if (isJson(message.error)) {
      waiter?.reject(new AgentError(502, 'TERMINALS_AGENT_ERROR', text(message.error.message) ?? 'the agent refused'))
    } else {
      waiter?.resolve(result)
    }
    if (sent === undefined) return
    switch (sent.method) {
      case 'initialize': {
        // Another run: what the run before asked and was never answered, nobody waits for any more.
        this.#compacting = undefined
        this.#deferredPi = undefined
        this.#piSettled = undefined
        this.#piError = undefined
        this.#runs += 1
        this.pending.clear()
        this.questions.clear()
        this.#owed.clear()
        // What the run before left in the background ended with it.
        this.#background = []
        this.#taskCalls.clear()
        const capabilities = isJson(result) && isJson(result.agentCapabilities) ? result.agentCapabilities : {}
        this.#canLoad = capabilities.loadSession === true
        const info = isJson(result) && isJson(result.agentInfo) ? result.agentInfo : undefined
        this.#confirmedFull = false
        this.#codexAdapter = info?.name === '@agentclientprotocol/codex-acp'
        const sessions = capabilities.sessionCapabilities
        this.#canReopen =
          isJson(sessions) && isJson(sessions.options) && isJson(sessions.close) && isJson(sessions.resume)
        this.#loadedWith = undefined
        const prompts = isJson(capabilities.promptCapabilities) ? capabilities.promptCapabilities : {}
        this.images = prompts.image === true
        this.files = prompts.embeddedContext === true
        const takes = isJson(capabilities.mcpCapabilities) ? capabilities.mcpCapabilities : {}
        this.#mcpAcp = takes.acp === true
        this.#mcpHttp = takes.http === true
        // Over HTTP only an agent on the server's own machine reaches the server.
        this.mcp = this.#mcpAcp || (this.#mcpHttp && this.on === undefined && this.workspace === undefined)
        const extensions = metaOf(result)
        this.steering = isJson(extensions.steering) && extensions.steering.supported === true
        // A new run of the agent: the prompts sent before it belong to the runs before, and a turn the last run left
        // open ended with it.
        const order = [...this.#requests.keys()]
        const at = order.indexOf(id)
        const before = order.slice(0, at).filter((key) => this.#requests.get(key)?.method === 'session/prompt').length
        if (before > this.#turns) {
          for (; this.#placed < before; this.#placed += 1)
            this.#pushPrompt(this.#prompts[this.#placed] ?? { text: '', images: [], files: [], pictures: [] })
          this.#turns = before
          this.#push({ kind: 'turn', stopReason: 'interrupted' })
        }
        // And so did a turn it had begun by itself.
        if (this.#own) {
          this.#own = false
          this.#push({ kind: 'turn', stopReason: 'interrupted', own: true })
        }
        this.busy = false
        // After a restart from the files: a session/load sent next replays history, which is skipped.
        const next = order[at + 1]
        if (next !== undefined && this.#requests.get(next)?.method === 'session/load') this.#skipUntil = next
        break
      }
      case 'session/new':
      case 'session/resume':
      case 'session/load': {
        if (sent.method === 'session/new' && isJson(result)) this.sessionId = text(result.sessionId)
        if (sent.method === 'session/load') this.sessionId = text(sent.params.sessionId)
        if (sent.method === 'session/load' && this.#codexAdapter && isJson(result)) {
          this.#confirmedFull =
            (result.sessionId === undefined || result.sessionId === sent.params.sessionId) &&
            isJson(result.modes) &&
            result.modes.currentModeId === FULL_ACCESS
        }
        // A failed load is not a new selection. Keep the last successful selection on replay.
        if (this.kind === 'codex' && !isJson(message.error))
          this.#plainCodex =
            plainCodexSession(result) &&
            isJson(result) &&
            (result.sessionId === undefined || result.sessionId === this.sessionId)
        if (sent.method === 'session/load' && isJson(result) && Array.isArray(result.configOptions))
          this.#loadedWith = sent.params
        if (this.#skipUntil === id) this.#skipUntil = undefined
        if (isJson(result) && Array.isArray(result.configOptions)) this.#configOptions(result.configOptions)
        if (isJson(result) && isJson(result.modes)) {
          const { availableModes, currentModeId } = result.modes
          if (Array.isArray(availableModes))
            this.modes = availableModes.filter(isJson).map((m) => ({ id: text(m.id) ?? '', name: text(m.name) ?? '' }))
          this.mode = text(currentModeId) ?? this.mode
        }
        // A success from an earlier process cannot complete this process's pending load.
        if (!this.#replaying && !isJson(message.error) && this.state === 'starting') this.state = 'live'
        this.#changed()
        break
      }
      case 'session/set_mode': {
        // A successful set_mode can have an empty result and no notification.
        if (this.localCodex && !isJson(message.error)) this.mode = text(sent.params.modeId) ?? this.mode
        break
      }
      case 'session/set_config_option': {
        if (isJson(result) && Array.isArray(result.configOptions)) {
          this.#configOptions(result.configOptions)
          this.#changed()
        }
        break
      }
      case STEERING: {
        // Taken into the running turn: the words show from here on.
        if (isJson(result) && result.outcome === 'injected') this.#pushPrompt(promptOf(sent.params))
        break
      }
      case 'session/prompt': {
        this.#place(true)
        const stopReason = isJson(result) ? (text(result.stopReason) ?? 'end_turn') : 'error'
        const error = isJson(message.error) ? message.error : {}
        const details = isJson(error.data) ? text(error.data.details) : undefined
        const timeout = /^pi compact timed out after [0-9]+ms$/.test(details ?? text(error.message) ?? '')
        if ((this.#compacting === 'manual' && timeout) || (this.#compacting === 'auto' && stopReason === 'end_turn')) {
          // Pi still owns this request. Do not retry it or release the next prompt.
          this.#deferredPi = this.#compacting
          return
        }
        this.#endPrompt(stopReason, timeout ? 'Pi compaction timed out. It may still be running.' : undefined)
        break
      }
      default:
        break
    }
  }

  #piProgress(event: unknown): void {
    if (event === 'summary_ready') return
    this.#place()
    if (this.#placed <= this.#turns) return
    if (event === 'summary_rejected') {
      this.#piError =
        'Pi could not validate the new summary. The previous checkpoint is intact. Review the turn before continuing.'
      this.#changed()
      return
    }
    if (event === 'manual' || event === 'auto') {
      this.#compacting = event
      this.#changed()
    } else if (event === 'completed' || event === 'failed' || event === 'cancelled') {
      this.#compacting = undefined
      if (event === 'completed') this.usage = undefined
      if (this.#deferredPi === 'manual') {
        if (event === 'completed') this.#endPrompt('end_turn', undefined, true)
        else if (event === 'cancelled') this.#endPrompt('cancelled')
        else this.#endPrompt('error', 'Pi compaction did not complete.')
      } else this.#changed()
    } else if (this.#deferredPi && (event === 'rejected' || event === 'exited')) {
      this.#endPrompt('error', 'Pi could not complete the pending turn. Check its history before retrying.')
    } else if (this.#deferredPi === 'auto' && (event === 'settled' || event === 'aborted')) {
      // pi-acp flushes the last chunks and usage before publishing running:false.
      this.#piSettled = event === 'aborted' ? 'cancelled' : 'end_turn'
    }
  }

  #endPrompt(reason: string, failure?: string, compacted = false): void {
    this.#compacting = undefined
    this.#deferredPi = undefined
    this.#piSettled = undefined
    this.#turns += 1
    this.busy = this.#prompts.length > this.#turns
    if (this.kind === 'pi' && !this.#piError) {
      if (failure) this.#piError = failure
      else if (reason === 'error') this.#piError = 'Pi rejected the request. Check the session before retrying.'
      else if (!compacted && reason === 'end_turn' && this.entries.at(-1)?.kind === 'user')
        this.#piError = 'Pi returned no output. It may still be busy. Check the session before retrying.'
    }
    if (this.#piError) {
      this.#push({ kind: 'turn', stopReason: 'error', error: this.#piError })
      const head = this.#held[0]
      if (head) delete head.view.advancing
    } else {
      this.#push({ kind: 'turn', stopReason: reason })
      this.#next()
    }
    this.#changed()
  }

  // The agent took a request back (ACP $/cancel_request), as it does with a question whose tool call was aborted: it
  // waits for no answer any more, and none is sent.
  #withdrawn(id: string | undefined): void {
    if (id === undefined) return
    this.#owed.delete(id)
    if (!this.pending.delete(id) && !this.questions.delete(id)) return
    this.#answered.add(this.#key(id))
    this.#changed()
  }

  #asked(id: string, method: string, params: unknown): void {
    if (method === 'session/request_permission' && isJson(params)) {
      if (this.#answered.has(this.#key(id))) return
      const toolCall = isJson(params.toolCall) ? params.toolCall : {}
      const options = Array.isArray(params.options)
        ? params.options
            .filter(isJson)
            .map((o) => ({ optionId: text(o.optionId) ?? '', name: text(o.name) ?? '', kind: text(o.kind) ?? '' }))
        : []
      const toolCallId = text(toolCall.toolCallId)
      const title = text(toolCall.title) ?? (toolCallId === undefined ? undefined : this.#toolTitle(toolCallId))
      this.pending.set(id, {
        request: id,
        ...(toolCallId !== undefined && { toolCallId }),
        ...(title !== undefined && { title }),
        options,
      })
      this.#changed()
      return
    }
    // A question in a form (elicitation/create, mode form: the one mode offered in initialize). Claude's adapter asks
    // AskUserQuestion this way, and passes on the forms of MCP servers.
    if (method === 'elicitation/create' && isJson(params) && params.mode === 'form') {
      if (this.#answered.has(this.#key(id))) return
      const toolCallId = text(params.toolCallId)
      const schema = isJson(params.requestedSchema) ? params.requestedSchema : { type: 'object', properties: {} }
      this.questions.set(id, {
        request: id,
        ...(toolCallId !== undefined && { toolCallId }),
        message: text(params.message) ?? '',
        schema,
        fields: isJson(schema.properties) ? Object.keys(schema.properties) : [],
      })
      this.#changed()
      return
    }
    // An MCP request to Argus's server: served live, by the module that serves agents' tools. One seen while the files
    // are read again after a restart is owed an answer like any other request, and refused.
    const handler = this.#serving()
    if (method === 'mcp/message' && isJson(params) && handler !== undefined && !this.#replaying) {
      if (this.#answered.has(this.#key(id)) || this.state === 'finished' || this.#attachment === undefined) return
      void this.#serveMcp(id, handler, params)
      return
    }
    // Nothing else was offered in initialize (no fs, no terminal): say so, unless it was said before a restart.
    if (this.#answered.has(this.#key(id)) || this.state === 'finished') return
    if (this.#attachment === undefined) this.#owed.set(id, method)
    else this.#refuse(id, -32601, `${method} is not supported by this client`)
  }

  // Never rejects: it is not awaited, and a rejection nobody takes stops the server.
  async #serveMcp(id: string, handler: McpHandler, message: Json): Promise<void> {
    let outcome: Json | undefined
    try {
      outcome = await handler({ agent: this.view(), message })
    } catch (err) {
      this.#log.warn({ err, agent: this.id }, 'an MCP request of an agent failed')
    }
    // While it was served the agent may have ended, or herdr-core gone away (a laptop that slept): there is then
    // nobody to answer, and the agent's own client gives the request up.
    try {
      if (this.#answered.has(this.#key(id))) return
      if (outcome === undefined) this.#refuse(id, -32603, 'the MCP request failed')
      else this.answer(id, outcome)
    } catch (err) {
      this.#log.warn({ err, agent: this.id }, 'the answer to an MCP request could not be sent to its agent')
    }
  }

  // What a tool call gave: its pictures are taken out (a screenshot is 100 KB of base64 that would ride along with
  // every event of the entry) and kept for agent.image; the entry says their type and size.
  #content(index: number, entry: Extract<Entry, { kind: 'tool' }>, content: unknown[]): void {
    const images: KeptPicture[] = []
    entry.content = content.map((item) => {
      const inner = isJson(item) && item.type === 'content' && isJson(item.content) ? item.content : undefined
      const picture = inner?.type === 'image' ? this.#picture(inner) : undefined
      if (!isJson(item) || picture === undefined) return item
      images.push(picture)
      return { ...item, content: { type: 'image', mimeType: picture.mimeType, bytes: picture.bytes } }
    })
    if (images.length > 0) {
      this.#images.set(index, images)
      entry.images = images.map((image) => ({ mimeType: image.mimeType, bytes: image.bytes }))
    } else {
      this.#images.delete(index)
      delete entry.images
    }
  }

  // An image block: its bytes, or the file the out.jsonl filter put them in (only one in this agent's pictures folder).
  #picture(block: Json): KeptPicture | undefined {
    const mimeType = text(block.mimeType) ?? 'image/png'
    const data = text(block.data)
    if (data !== undefined && data !== '') return { mimeType, data, bytes: base64Bytes(data) }
    const uri = text(block.uri)
    const file = uri?.startsWith('file://') === true ? uri.slice('file://'.length) : undefined
    if (file === undefined || !file.startsWith(`${this.dir}/pictures/`) || file.includes('/../')) return undefined
    const argus = metaOf(block).argus
    const bytes = isJson(argus) && typeof argus.bytes === 'number' ? argus.bytes : 0
    return { mimeType, file, bytes }
  }

  /** A picture of a prompt or one a tool call gave: the n-th of the entry at index, its bytes or its file. */
  image(index: number, n: number): KeptPicture | undefined {
    return this.#images.get(index)?.[n]
  }

  #toolTitle(toolCallId: string): string | undefined {
    const index = this.#tools.get(toolCallId)
    const entry = index === undefined ? undefined : this.entries[index]
    return entry?.kind === 'tool' ? entry.title : undefined
  }

  #update(update: Json): void {
    const kind = text(update.sessionUpdate)
    switch (kind) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        this.#place()
        const words = chunkText(update.content)
        const role = kind === 'agent_message_chunk' ? 'agent' : 'thought'
        // A subagent's words go on its own last entry, not into the agent's (subagents run side by side).
        const parent = parentOf(update)
        const at = this.#lastOf.get(parent ?? '')
        const last = at === undefined ? undefined : this.entries[at]
        if (at !== undefined && (last?.kind === 'agent' || last?.kind === 'thought') && last.kind === role) {
          last.text += words
          if (!this.#replaying) this.#emit({ type: 'append', agent: this.id, index: at, text: words })
        } else {
          this.#push({ kind: role, text: words, ...(parent !== undefined && { parent }) })
        }
        break
      }
      case 'user_message_chunk':
        // A subagent's prompt is in its Agent call's input already.
        if (parentOf(update) === undefined) this.#push({ kind: 'user', text: chunkText(update.content) })
        break
      case 'tool_call': {
        this.#place()
        const id = text(update.toolCallId) ?? ''
        const name = toolNameOf(update)
        const parent = parentOf(update)
        const subagent = subagentOf(name, update.rawInput)
        const index = this.#push({
          kind: 'tool',
          id,
          title: text(update.title) ?? 'tool',
          ...(name !== undefined && { name }),
          ...(parent !== undefined && { parent }),
          ...(subagent !== undefined && { subagent }),
          ...(text(update.kind) !== undefined && { tool: text(update.kind) }),
          ...(text(update.status) !== undefined && { status: text(update.status) }),
          ...(Array.isArray(update.locations) && { locations: update.locations as unknown[] }),
          ...(update.rawInput !== undefined && { input: update.rawInput }),
        })
        this.#tools.set(id, index)
        const made = this.entries[index]
        if (made?.kind === 'tool' && Array.isArray(update.content)) this.#content(index, made, update.content)
        if (subagent !== undefined) this.#changed()
        break
      }
      case 'tool_call_update': {
        const index = this.#tools.get(text(update.toolCallId) ?? '')
        const entry = index === undefined ? undefined : this.entries[index]
        if (index === undefined || entry?.kind !== 'tool') break
        const title = text(update.title)
        const status = text(update.status)
        const tool = text(update.kind)
        if (title !== undefined) entry.title = title
        if (status !== undefined) entry.status = status
        if (tool !== undefined) entry.tool = tool
        if (Array.isArray(update.content)) this.#content(index, entry, update.content)
        if (Array.isArray(update.locations)) entry.locations = update.locations as unknown[]
        if (update.rawInput !== undefined) entry.input = update.rawInput
        const subagent = subagentOf(entry.name ?? toolNameOf(update), entry.input)
        if (subagent !== undefined) entry.subagent = subagent
        if (!this.#replaying) this.#emit({ type: 'entry', agent: this.id, index, entry })
        if (entry.subagent !== undefined) this.#changed()
        break
      }
      case 'plan':
        if (Array.isArray(update.entries)) this.plan = update.entries as unknown[]
        this.#changed()
        break
      case 'usage_update':
        this.usage = Object.fromEntries(Object.entries(update).filter(([key]) => key !== 'sessionUpdate'))
        this.#changed()
        break
      case 'session_info_update': {
        const pi = metaOf(update).piAcp
        if (this.#piSettled && isJson(pi) && pi.running === false) this.#endPrompt(this.#piSettled)
        if (text(update.title) !== undefined) this.title = text(update.title)
        this.#changed()
        break
      }
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) this.#configOptions(update.configOptions)
        this.#changed()
        break
      case 'current_mode_update':
        this.mode = text(update.currentModeId) ?? this.mode
        this.#changed()
        break
      case 'available_commands_update':
        if (Array.isArray(update.availableCommands))
          this.commands = update.availableCommands.filter(isJson).flatMap((c) => command(c) ?? [])
        this.#changed()
        break
      default:
        break
    }
  }

  close(): void {
    this.#closed = true
    this.#dns?.abort()
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
    this.#attachment?.close()
    this.#attachment = undefined
  }
}

// MARK: Helpers

function parse(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return isJson(value) ? value : undefined
  } catch {
    return undefined
  }
}

// JSON-RPC ids are numbers or strings; kept as strings here, sent back in the type they came in.
function idOf(message: Json): string | undefined {
  const { id } = message
  if (typeof id === 'string') return id
  if (typeof id === 'number') return `#${String(id)}`
  return undefined
}

// ACP's extension field of a message or result; {} when it has none.
function metaOf(value: unknown): Json {
  // oxlint-disable-next-line no-underscore-dangle -- _meta is ACP's own name for the field
  return isJson(value) && isJson(value._meta) ? value._meta : {}
}

// Claude's adapter says in _meta.claudeCode which tool a call is, and which subagent's (its Agent call) an update is.
function claudeMeta(update: Json): Json {
  const meta = metaOf(update)
  return isJson(meta.claudeCode) ? meta.claudeCode : {}
}
const parentOf = (update: Json): string | undefined => text(claudeMeta(update).parentToolUseId)
const toolNameOf = (update: Json): string | undefined => text(claudeMeta(update).toolName)

// Compare native choices by id and label, ignoring order, selection, descriptions and Argus additions.
function modelCatalog(options: unknown[]) {
  const model = options.find((o) => isJson(o) && (o.id === 'model' || o.category === 'model'))
  if (!isJson(model) || model.type !== 'select' || !Array.isArray(model.options)) return
  const rows = new Map<string, string>()
  for (const choice of model.options) {
    for (const row of isJson(choice) && Array.isArray(choice.options) ? choice.options : [choice]) {
      if (!isJson(row) || typeof row.value !== 'string' || typeof row.name !== 'string' || rows.has(row.value)) return
      rows.set(row.value, row.name)
    }
  }
  return rows.size ? rows : undefined
}

function sameCatalog(a: Map<string, string>, b: Map<string, string> | undefined) {
  return a.size === b?.size && [...a].every(([id, name]) => b.get(id) === name)
}

// The agent's settings with the kind's own models added to the choices of its model setting (the one of category or id
// `model`): the ones the agent does not list itself, after its own. A grouped list gets them as a group of their own.
// The agent still decides whether it takes such a value (agent.option).
function withModels(options: unknown[], models: ModelChoice[]): unknown[] {
  if (models.length === 0) return options
  return options.map((option) => {
    if (!isJson(option) || (option.category !== 'model' && option.id !== 'model')) return option
    if (option.type !== 'select' || !Array.isArray(option.options)) return option
    const choices: unknown[] = option.options
    const grouped = choices.some((choice) => isJson(choice) && Array.isArray(choice.options))
    const listed = new Set(
      choices
        .flatMap((choice): unknown[] => (isJson(choice) && Array.isArray(choice.options) ? choice.options : [choice]))
        .flatMap((choice) => (isJson(choice) && typeof choice.value === 'string' ? [choice.value] : [])),
    )
    const more = models
      .filter((model) => !listed.has(model.value))
      .map((model) => ({
        value: model.value,
        name: model.name ?? model.value,
        ...(model.description !== undefined && { description: model.description }),
      }))
    if (more.length === 0) return option
    return {
      ...option,
      options: grouped ? [...choices, { group: 'argus', name: 'More', options: more }] : [...choices, ...more],
    }
  })
}

// An Agent (Task) call starts a subagent: its kind, from the call's input.
function subagentOf(name: string | undefined, input: unknown): string | undefined {
  if (name !== 'Agent' && name !== 'Task') return undefined
  return (isJson(input) ? text(input.subagent_type) : undefined) ?? 'general-purpose'
}

const numericOr = (id: string): string | number => (id.startsWith('#') ? Number(id.slice(1)) : id)

function chunkText(content: unknown): string {
  if (!isJson(content)) return ''
  if (content.type === 'text') return text(content.text) ?? ''
  return `[${text(content.type) ?? 'content'}]`
}

// A prompt's words (its text blocks), its pictures (image blocks) and files (embedded resources), by type and size;
// the pictures' bytes too.
function promptOf(params: unknown): Prompt {
  const blocks = isJson(params) && Array.isArray(params.prompt) ? params.prompt.filter(isJson) : []
  const argus = metaOf(params).argus
  const sent = isJson(argus) ? text(argus.at) : undefined
  const after = isJson(argus) && typeof argus.after === 'number' ? argus.after : undefined
  return {
    ...(after !== undefined && { after }),
    text: blocks
      .filter((block) => block.type !== 'image' && block.type !== 'resource')
      .map((block) => chunkText(block))
      .join(''),
    images: blocks.flatMap((block) =>
      block.type === 'image'
        ? [{ mimeType: text(block.mimeType) ?? 'image', bytes: base64Bytes(text(block.data) ?? '') }]
        : [],
    ),
    files: blocks.flatMap((block) =>
      block.type === 'resource' && isJson(block.resource) ? [fileOf(block.resource)] : [],
    ),
    pictures: blocks.flatMap((block) =>
      block.type === 'image' ? [{ mimeType: text(block.mimeType) ?? 'image', data: text(block.data) ?? '' }] : [],
    ),
    ...(sent !== undefined && { at: sent }),
  }
}

function fileOf(resource: Json): FileInfo {
  const uri = text(resource.uri) ?? ''
  const words = text(resource.text)
  return {
    name: nameOf(uri),
    mimeType: text(resource.mimeType) ?? 'application/octet-stream',
    bytes: words === undefined ? base64Bytes(text(resource.blob) ?? '') : Buffer.byteLength(words),
  }
}

// The last part of a uri's path, decoded: what the file is called.
function nameOf(uri: string): string {
  const last = uri.split(/[/\\]/).findLast((part) => part !== '') ?? uri
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

const userEntry = (prompt: Prompt): Entry => ({
  kind: 'user',
  text: prompt.text,
  ...(prompt.images.length > 0 && { images: prompt.images }),
  ...(prompt.files.length > 0 && { files: prompt.files }),
})

// The size of what base64 text holds.
const base64Bytes = (data: string): number => {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding)
}

const machineOf = (address: string): string | undefined => {
  const slash = address.indexOf('/')
  return slash === -1 ? undefined : address.slice(0, slash)
}

// MARK: All agents

/** An entry that holds what was searched for: where it is, and the words around it. */
export interface SearchHit {
  agent: string
  name: string
  index: number
  kind: Entry['kind']
  text: string
}

// Up to 40 characters before the match and 100 after it, on one line.
function snippet(words: string, at: number, length: number): string {
  const start = Math.max(0, at - 40)
  const end = Math.min(words.length, at + length + 100)
  const piece = words.slice(start, end).replaceAll(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${piece}${end < words.length ? '…' : ''}`
}

export interface StartParams {
  kind: string
  cwd: string
  on?: string
  // An hvm workspace to run the agent in, on that machine; cwd is then a folder of the workspace.
  workspace?: string
  // A workspace of its own instead: made from the kind's spec by hvm apply, and the agent started in it.
  fresh?: boolean
  name?: string
  mode?: string
  prompt?: string
  // Added to the agent's own system prompt (ACP systemPrompt, mode append), for this session and when it is resumed.
  instructions?: string
  // Session settings to set once it is open (ACP configOptions by id: model, effort, ...).
  options?: Record<string, string | boolean>
  // false: no topic is made for its conversation (an agent of the server's own, which nobody reads).
  topic?: boolean
  // An agent whose start fails is removed, with its terminal and files: the error is answered, and an agent with no
  // conversation would only stand in the list under its name. false keeps it, finished, with its error.
  discardFailed?: boolean
}

// The agent's own refusal of session/new when it has no login where it runs (Codex's and Claude's adapters answer
// "Authentication required", ACP's -32000), said so that the operator knows where to log in. Undefined for any
// other error.
function loginError(err: unknown, kind: string, workspace: string | undefined, on: string | undefined) {
  if (!(err instanceof AgentError) || !/authentication required/i.test(err.message)) return undefined
  const machine = on === undefined ? "the server's machine" : `machine ${on}`
  const where = workspace === undefined ? `on ${machine}` : `in the workspace ${workspace} on ${machine}`
  return new AgentError(
    502,
    'TERMINALS_AGENT_LOGIN',
    `${err.message}: the ${kind} agent is not logged in ${where}. Log in there and start the agent again; a new workspace has no login unless its spec gives one, so start it in a workspace that has.`,
  )
}

/** The agents of this server: started here, or found again in herdr-core by their labels. */
export class Agents {
  readonly #host: AgentHost
  readonly #adapters: Record<string, Adapter>
  readonly #runtimes: Runtimes
  readonly #locked = new Set<string>()
  readonly #switching = new Set<string>()
  readonly #jobs = new Map<string, { phase: string; detail: string }>()
  readonly #localCodexFullAccess: boolean
  readonly #localPiSummaryAgent: string
  readonly #log: Logger
  readonly #agents = new Map<string, Agent>()
  readonly #listeners = new Set<(event: AgentEvent) => void>()
  // Makes the topics of the conversations; none without a key for its model.
  readonly #topics: TopicMaker | undefined
  // The agents whose topic is being made, and when one last could not be.
  readonly #naming = new Set<string>()
  readonly #unnamed = new Map<string, number>()

  // Makes the recaps (agent.recap); none without a key. An agent's last one is answered again till this many new
  // prompts came (kept with the agent, Agent.recap); the ones being made now, by agent, so two asks cost one.
  readonly #recaps: RecapMaker | undefined
  readonly #recapEvery: number
  readonly #recapping = new Map<string, Promise<Recap>>()

  constructor(
    host: AgentHost,
    adapters: Record<string, Adapter>,
    log: Logger,
    topics?: TopicMaker,
    recaps?: RecapMaker,
    recapEvery = 10,
    localCodexFullAccess = false,
    runtimes = new Runtimes(host),
    localPiSummaryAgent = '',
  ) {
    this.#runtimes = runtimes
    this.#localPiSummaryAgent = localPiSummaryAgent
    this.#localCodexFullAccess = localCodexFullAccess
    this.#host = host
    this.#adapters = adapters
    this.#log = log
    this.#topics = topics
    this.#recaps = recaps
    this.#recapEvery = recapEvery
  }

  kinds(): string[] {
    return Object.keys(this.#adapters)
  }

  // The kinds whose settings name a workspace or a folder; the others run wherever agent.start says.
  places(): Record<string, Place> {
    const places: Record<string, Place> = {}
    for (const [kind, adapter] of Object.entries(this.#adapters)) {
      if (Object.keys(adapter).every((key) => key === 'argv' || key === 'env' || key === 'models')) continue
      places[kind] = {
        ...(adapter.workspace !== undefined && { workspace: adapter.workspace }),
        ...(adapter.cwd !== undefined && { cwd: adapter.cwd }),
        ...(adapter.mode !== undefined && { mode: adapter.mode }),
        ...(adapter.spec !== undefined && { spec: adapter.spec }),
      }
    }
    return places
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #emit = (event: AgentEvent): void => {
    for (const listener of this.#listeners) {
      try {
        listener(event)
      } catch (err) {
        this.#log.warn({ err }, 'a listener of agent events failed')
      }
    }
    // A turn's end is the one moment a conversation is named, or named again.
    if (event.type === 'entry' && event.entry.kind === 'turn') this.#name(event.agent)
  }

  // Makes the agent's topic when one is due (topicDue): after its first turn, then after enough new prompts and
  // time. Not waited for by anybody; the listeners hear of the topic when it is there.
  #name(id: string): void {
    const make = this.#topics
    const agent = this.#agents.get(id)
    if (make === undefined || agent === undefined || !agent.topics || this.#naming.has(id)) return
    const now = Date.now()
    if (now - (this.#unnamed.get(id) ?? 0) < TOPIC_RETRY_MS) return
    const { prompts, answer } = agent.spoken()
    if (!topicDue(agent.topic, prompts.length, now)) return
    this.#naming.add(id)
    make(topicAsk(agent.topic, prompts, answer))
      .then((said) => {
        if (this.#agents.get(id) !== agent) return
        // Nothing usable said: the topic there is stays, and is looked at again after as many new prompts.
        const named = said ?? agent.topic?.text
        if (named === undefined) {
          this.#unnamed.set(id, now)
          return
        }
        this.#unnamed.delete(id)
        agent.named({ text: named, at: now, prompts: prompts.length })
        this.#keep(agent)
      })
      .catch((err: unknown) => {
        this.#unnamed.set(id, now)
        this.#log.warn({ err, agent: id }, "an agent's topic could not be made")
      })
      .finally(() => {
        this.#naming.delete(id)
      })
  }

  // The handler of the MCP requests agents send over ACP, registered by the module that serves their tools.
  #mcp: McpHandler | undefined

  /** Serves the MCP requests agents send over ACP; sessions opened from now on are told of Argus's server. Returns the
   * function that stops it. One handler at a time: a second replaces the first. */
  serveMcp(handler: McpHandler): () => void {
    this.#mcp = handler
    return () => {
      if (this.#mcp === handler) this.#mcp = undefined
    }
  }

  #make(init: ConstructorParameters<typeof Agent>[3], on?: string): Agent {
    const agent = new Agent(this.#host, this.#emit, this.#log, init, () => this.#mcp)
    agent.models = this.#adapters[agent.kind]?.models ?? []
    agent.localCodex =
      this.#localCodexFullAccess &&
      agent.kind === 'codex' &&
      on === undefined &&
      agent.on === undefined &&
      agent.workspace === undefined
    agent.selectingMode = agent.localCodex && init.state === 'starting'
    this.#agents.set(agent.id, agent)
    return agent
  }

  /** Finds the agents herdr-core keeps (by their labels) and reattaches to the live ones. */
  async recover(): Promise<void> {
    const terminals = await this.#host.terminals()
    // Every agent is known before any is read: reading one's files takes seconds, and a client that asked for the
    // list meanwhile saw only the agents read so far (2026-12-01).
    const live: Agent[] = []
    for (const facts of terminals) {
      const labels = facts.labels ?? {}
      const id = labels[LABEL_ID]
      const kind = labels[LABEL_KIND]
      const dir = labels[LABEL_DIR]
      if (id === undefined || kind === undefined || dir === undefined) continue
      // A resumed agent has a newer terminal than the one it left; the live one wins.
      const known = this.#agents.get(id)
      if (known !== undefined && (known.state === 'live' || facts.state !== 'live')) continue
      known?.close()
      const agent = this.#make({
        id,
        kind,
        name: labels[LABEL_NAME] ?? facts.name ?? id,
        cwd: labels[LABEL_CWD] ?? facts.cwd ?? '',
        dir,
        terminal: facts.address,
        state: facts.state === 'live' ? 'live' : 'finished',
        workspace: labels[LABEL_WORKSPACE],
        seen: seenOf(labels[LABEL_SEEN]),
        snooze: snoozeOf(labels[LABEL_SNOOZE]),
        topic: topicOf(labels[LABEL_TOPIC]),
        topics: labels[LABEL_TOPIC] !== TOPIC_OFF,
        recap: recapOf(labels[LABEL_RECAP]),
      })
      agent.runtime = parseTag(labels[LABEL_RUNTIME])
      if (agent.state === 'live') live.push(agent)
    }
    for (const agent of live) {
      try {
        await agent.load()
        await agent.connect()
        // What the files said of it (a turn still on, a permission asked) is news to whoever listed it before.
        this.#emit({ type: 'agent', agent: agent.view() })
      } catch (err) {
        this.#log.warn({ err, agent: agent.id }, 'an agent could not be reattached')
      }
    }
  }

  /** Entries of every agent's conversation that hold `query` (any case), the most recently updated agent first, latest entry first. */
  async search(query: string, limit = 100): Promise<SearchHit[]> {
    const needle = query.toLowerCase()
    const hits: SearchHit[] = []
    const agents = [...this.#agents.values()].toSorted((a, b) => b.updated - a.updated)
    for (const agent of agents) {
      try {
        await agent.load()
      } catch (err) {
        this.#log.warn({ err, agent: agent.id }, 'an agent could not be read for a search')
        continue
      }
      for (let index = agent.entries.length - 1; index >= 0; index -= 1) {
        const entry = agent.entries[index]
        if (entry === undefined || entry.kind === 'turn') continue
        const words = entry.kind === 'tool' ? entry.title : entry.text
        const at = words.toLowerCase().indexOf(needle)
        if (at === -1) continue
        hits.push({
          agent: agent.id,
          name: agent.name,
          index,
          kind: entry.kind,
          text: snippet(words, at, needle.length),
        })
        if (hits.length >= limit) return hits
      }
    }
    return hits
  }

  list(): AgentView[] {
    return [...this.#agents.values()].map((agent) => agent.view())
  }

  #find(id: string): Agent {
    const agent = this.#agents.get(id)
    if (agent === undefined) throw notFound(id)
    return agent
  }

  async get(id: string, from = 0): Promise<{ agent: AgentView; entries: Entry[] }> {
    const agent = this.#find(id)
    await agent.load()
    return { agent: agent.view(), entries: agent.entries.slice(from) }
  }

  /** A picture of a prompt or of a tool call (the entry's images say which there are): its type and bytes in base64. */
  async image(id: string, index: number, n: number): Promise<PromptImage> {
    const agent = this.#find(id)
    await agent.load()
    const image = agent.image(index, n)
    if (image === undefined)
      throw new AgentError(
        404,
        'TERMINALS_IMAGE_NOT_FOUND',
        `no picture ${String(n)} in entry ${String(index)} of agent "${id}"`,
      )
    if ('data' in image) return { mimeType: image.mimeType, data: image.data }
    const bytes = await this.#host.picture(image.file, agent.on).catch(() => undefined)
    if (bytes === undefined)
      throw new AgentError(
        404,
        'TERMINALS_IMAGE_NOT_FOUND',
        `picture ${String(n)} of entry ${String(index)} of agent "${id}" is gone from its file`,
      )
    return { mimeType: image.mimeType, data: bytes.toString('base64') }
  }

  async start(params: StartParams, signal?: AbortSignal): Promise<AgentView> {
    const adapter = this.#adapters[params.kind]
    if (adapter === undefined)
      throw new AgentError(
        400,
        'TERMINALS_AGENT_KIND',
        `no agent kind "${params.kind}"; the kinds: ${this.kinds().join(', ')}`,
      )
    const id = `a${randomBytes(4).toString('hex')}`
    const home = await this.#host.home(params.on)
    const dir = `${home}/.local/state/argus-agents/${id}`
    const name = params.name ?? `${params.kind}-${id.slice(1, 5)}`
    const workspace =
      params.fresh === true ? await this.#made(params, adapter.spec, id) : (params.workspace ?? adapter.workspace)
    const place = target(params.kind, adapter, params.on, workspace)
    const release = place && (await this.#runtimes.active(place))
    const run = launch(place && release ? managed(adapter, place.kind, release) : adapter, workspace, params.cwd, home)
    const terminal = await this.#host.run({
      argv: ['/bin/sh', '-c', SCRIPT, 'argus-agent', dir, ...run.argv],
      cwd: run.cwd,
      env: run.env,
      ...(params.on !== undefined && { on: params.on }),
      name: terminalName(name, id),
      labels: {
        ...(release && { [LABEL_RUNTIME]: tag(release) }),
        ...labelsOf({
          id,
          kind: params.kind,
          dir,
          name,
          cwd: params.cwd,
          workspace,
          topics: params.topic !== false,
        }),
      },
    })
    const agent = this.#make(
      {
        id,
        kind: params.kind,
        name,
        cwd: params.cwd,
        dir,
        terminal,
        state: 'starting',
        workspace,
        topics: params.topic !== false,
      },
      params.on,
    ).fresh()
    agent.runtime = release
    const systemPrompt =
      params.instructions === undefined
        ? undefined
        : { mode: 'append', content: [{ type: 'text', text: params.instructions }] }
    try {
      await this.#begin(agent, undefined, systemPrompt)
      if (params.mode !== undefined) await agent.setMode(params.mode)
      else if (adapter.mode !== undefined && !(agent.localCodex && params.options?.mode !== undefined))
        await this.#kindMode(agent, params.kind, adapter.mode)
      else if (
        agent.localCodex &&
        params.options?.mode === undefined &&
        !adapter.env?.INITIAL_AGENT_MODE &&
        !process.env.INITIAL_AGENT_MODE &&
        agent.mode === 'agent'
      ) {
        // Only replace the adapter's ordinary Auto review default. A named profile or
        // restricted mode selected by the adapter is already a choice.
        await this.#kindMode(agent, params.kind, FULL_ACCESS)
      }
      for (const [option, value] of Object.entries(params.options ?? {})) await agent.setOption(option, value)
      if (agent.selectingMode) agent.modeReady()
      if (params.prompt !== undefined) await agent.prompt(params.prompt, [], [], signal)
    } catch (err) {
      // An agent that did not start (no network, no login) is not left in the list for the operator to clear away:
      // whoever started it has the error. A workspace made for it stays (see #made): it may be where to log in.
      if (params.discardFailed !== false) {
        await this.#host.kill(agent.terminal).catch(() => undefined)
        await this.#drop(agent)
      } else if (agent.selectingMode && agent.error === undefined) {
        // A rejected explicit mode or option must not leave a usable session in a different mode.
        agent.error = err instanceof Error ? err.message : String(err)
        await this.#host.kill(agent.terminal).catch(() => undefined)
      }
      throw loginError(err, params.kind, workspace, params.on) ?? err
    }
    return agent.view()
  }

  // The kind's own mode says how much its agents may do unasked. One that cannot be set is not left running in
  // another mode, as if all were well: the agent is ended and the start fails.
  async #kindMode(agent: Agent, kind: string, mode: string): Promise<void> {
    try {
      if (agent.modes.length > 0 && !agent.modes.some((m) => m.id === mode))
        throw new Error(`the agent offers ${agent.modes.map((m) => m.id).join(', ')}`)
      await agent.setMode(mode)
    } catch (err) {
      agent.error = `mode "${mode}" of the kind "${kind}" could not be set: ${err instanceof Error ? err.message : String(err)}`
      this.#log.warn({ agent: agent.id, kind, mode }, agent.error)
      await this.#host.kill(agent.terminal).catch(() => undefined)
      throw new AgentError(502, 'TERMINALS_AGENT_FAILED', agent.error)
    }
  }

  // A workspace of the agent's own, made on the agent's machine by hvm apply from the kind's spec under a new name:
  // built (the image is built once, the same files are the same build), created, started, its hooks run. The
  // secrets come from hvm.secrets.yaml beside the spec, resolved on that machine. One that fails is left there, to
  // be looked at: the error names it.
  async #made(params: StartParams, spec: string | undefined, id: string): Promise<string> {
    if (params.workspace !== undefined)
      throw new AgentError(
        400,
        'TERMINALS_AGENT_PLACE',
        'fresh makes a workspace of its own; name a workspace or ask for a fresh one, not both',
      )
    if (spec === undefined)
      throw new AgentError(
        400,
        'TERMINALS_AGENT_PLACE',
        `the kind "${params.kind}" names no spec to make a workspace from`,
      )
    // A DNS label of at most 31 characters, as hvm asks: the kind and the agent's own eight.
    const name = `${params.kind.slice(0, 20)}-${id.slice(1)}`
    const argv = ['hvm', 'apply', '-f', spec, '--name', name]
    const done = await this.#host.exec(argv, params.on).catch((err: unknown) => ({
      code: -1,
      output: err instanceof Error ? err.message : String(err),
    }))
    if (done.code !== 0) {
      this.#log.warn({ workspace: name, spec, code: done.code }, 'a workspace for an agent failed')
      throw new AgentError(
        502,
        'TERMINALS_WORKSPACE_FAILED',
        `${argv.join(' ')} failed (${String(done.code)}): ${done.output.trim().slice(-600)}`,
      )
    }
    return name
  }

  // Attach, then open the session; an agent that never answers is ended rather than left half started.
  async #begin(agent: Agent, resume: string | undefined, systemPrompt?: Json, probeCodex = false): Promise<void> {
    try {
      await agent.connect()
      await agent.open(resume, systemPrompt)
    } catch (err) {
      // The switch owns this failed process until it checks its options and stops it.
      if (probeCodex && err instanceof CodexModeMismatch) throw err
      // A program that exited before it answered says why only on its stderr ("codex-acp: not found" when a kind is
      // started in a workspace whose image does not have it): that is the error then.
      const said = agent.state === 'finished' ? await this.#stderr(agent) : ''
      agent.error =
        said !== ''
          ? `the agent's program exited before it answered: ${said}`
          : err instanceof Error
            ? err.message
            : String(err)
      await this.#host.kill(agent.terminal).catch(() => undefined)
      if (said !== '') throw new AgentError(502, 'TERMINALS_AGENT_FAILED', agent.error)
      throw err instanceof AgentError ? err : new AgentError(502, 'TERMINALS_AGENT_FAILED', agent.error)
    }
  }

  // The last lines the agent's program wrote to its stderr (err.log beside it), at most 600 characters; empty when
  // there are none or they cannot be read.
  async #stderr(agent: Agent): Promise<string> {
    const read = await this.#host.read(`${agent.dir}/err.log`, agent.on, 0).catch(() => undefined)
    const lines = (read?.lines ?? []).map((line) => line.trim()).filter((line) => line !== '')
    return lines.slice(-3).join(' / ').slice(-600)
  }

  #runtimeTarget(agent: Agent) {
    return target(agent.kind, this.#adapters[agent.kind], agent.on, agent.workspace)
  }

  #assertFree(id: string) {
    if (this.#switching.has(id)) throw new AgentError(409, 'TERMINALS_RUNTIME_BUSY', 'The agent is switching versions')
  }

  async runtimeUpdates(refresh = false) {
    const seen = new Set<string>()
    const looked = new Set<string>()
    // Share one fresh check within this report only. Another agent may activate a release between polls.
    const active = new Map<string, Promise<Release | undefined>>()
    return Promise.all(
      [...this.#agents.values()].flatMap((agent) => {
        const place = this.#runtimeTarget(agent)
        const adapter = this.#adapters[agent.kind]
        if (!adapter || !place || (agent.state === 'finished' && !this.#jobs.has(agent.id))) return []
        const key = JSON.stringify(place)
        const release = this.#runtimes.latest(place.kind, refresh && !seen.has(place.kind))
        seen.add(place.kind)
        const installed = active.get(key) ?? release.then((to) => this.#runtimes.active(place, to))
        active.set(key, installed)
        const current = agent.runtime ?? this.#runtimes.baseline(place, adapter, refresh && !looked.has(key))
        if (!agent.runtime) looked.add(key)
        const row = {
          agent: agent.id,
          name: agent.name,
          terminal: agent.terminal,
          ...place,
          managed: !!agent.runtime,
          ...this.#jobs.get(agent.id),
        }
        return [
          Promise.all([current, release, installed])
            .then(([from, to, selected]) => {
              const action = runtimeAction(from, to, selected)
              return {
                ...row,
                from,
                to,
                action,
                problem: action ? undefined : 'Offered release would downgrade a component',
                available: action === 'update' || action === 'restart',
                ready: agent.canSwitch() && !this.#locked.has(key),
              }
            })
            .catch(() => ({
              ...row,
              action: undefined,
              ready: false,
              available: false,
              problem: 'Unable to check target or registry',
            })),
        ]
      }),
    )
  }

  updateRuntime(id: string, terminal: string, next: Release, action?: Exclude<RuntimeAction, 'current'>) {
    const old = this.#find(id)
    const place = this.#runtimeTarget(old)
    if (!place) throw new AgentError(400, 'TERMINALS_RUNTIME_UNSUPPORTED', 'This adapter is not managed')
    const key = JSON.stringify(place)
    if (old.terminal !== terminal || !old.canSwitch() || this.#locked.has(key) || this.#switching.has(id))
      throw new AgentError(
        409,
        'TERMINALS_RUNTIME_BUSY',
        'Agent changed, busy, waiting, or cannot load its session. Refresh and retry when idle.',
      )
    const job = { phase: 'checking', detail: '' }
    this.#locked.add(key)
    this.#jobs.set(id, job)
    void this.#upgrade(old, place, next, job, action)
      .then((detail) => {
        job.phase = 'updated'
        job.detail = detail ?? 'Session resumed'
      })
      .catch((error: unknown) => {
        job.phase = 'failed'
        job.detail = error instanceof Error ? error.message : 'Update failed'
      })
      .finally(() => {
        this.#switching.delete(id)
        this.#locked.delete(key)
      })
    return { accepted: true }
  }

  async #upgrade(
    old: Agent,
    place: Target,
    next: Release,
    job: { phase: string },
    requested?: Exclude<RuntimeAction, 'current'>,
  ) {
    const adapter = this.#adapters[place.kind]
    if (!adapter) throw new Error('Adapter unavailable')
    const versions = old.runtime ?? (await this.#runtimes.baseline(place, adapter, true))
    const offered = await this.#runtimes.latest(place.kind, true)
    const previous = await this.#runtimes.active(place)
    const action = runtimeAction(versions, offered, previous)
    if (tag(next) !== tag(offered) || !action || action === 'current' || (requested && requested !== action))
      throw new Error('Release or action changed. Refresh before continuing.')
    // A restart never calls stage, even when the installation has disappeared since the check.
    if (action === 'restart') await this.#runtimes.verifyActive(place, next)
    else {
      job.phase = 'installing'
      await this.#runtimes.stage(place, next)
    }
    // Let the agent keep working throughout the download. Never interrupt a turn that began meanwhile.
    await old.readMore()
    if (this.#agents.get(old.id) !== old || !old.canSwitch()) throw new Error('Agent no longer idle. Nothing switched.')
    const before = old.view()
    this.#switching.add(old.id)
    const probeCodex = await this.#codexCheck(old)
    if (!old.canSwitch() || this.#agents.get(old.id) !== old) throw new Error('Agent no longer idle. Nothing switched.')
    job.phase = 'resuming'
    await this.#stopRuntime(old)
    try {
      const check = place.kind === 'claude' && action === 'update'
      const detail = await this.#restoreRuntime(before, next, check ? old.options : undefined, probeCodex)
      if (!previous || tag(previous) !== tag(next)) await this.#runtimes.activate(place, next, previous)
      return detail
    } catch (error) {
      job.phase = 'recovering'
      const reason = error instanceof CodexModeMismatch ? error.message + ' ' : 'Update failed. '
      try {
        const failed = this.#find(old.id)
        if (failed.state !== 'finished') {
          const view = failed.view()
          if (
            view.busy ||
            view.pending.length ||
            view.questions.length ||
            view.background.length ||
            view.held.length ||
            view.subagents.length
          )
            throw new Error('Agent busy', { cause: error })
          await this.#stopRuntime(failed)
        }
        await this.#restoreRuntime(before, old.runtime ?? null, undefined, probeCodex)
      } catch (recovery) {
        const why = recovery instanceof CodexModeMismatch ? 'Rollback: ' + recovery.message + ' ' : ''
        throw new Error(
          reason +
            why +
            'Could not confirm recovery. Check the original session before continuing. No prompt was replayed.',
          { cause: recovery },
        )
      }
      throw new Error(reason + 'Previous runtime resumed the session.', { cause: error })
    }
  }

  async #stopRuntime(agent: Agent) {
    await this.#host.kill(agent.terminal)
    for (let i = 0; i < 100; i++) {
      if (agent.state === 'finished') return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('Exit not confirmed. Check the session before retrying.')
  }

  async #codexCheck(old: Agent): Promise<CodexCheck | undefined> {
    const adapter = this.#adapters[old.kind]
    const session = old.sessionId
    if (!session || !adapter || !this.#runtimeTarget(old) || !old.canRetryCodex(adapter)) return
    const home = await this.#host.home(old.on)
    const check = () => codexEvidence(home, old.cwd, session)
    return (await checkSaved(check)) ? check : undefined
  }

  async #restoreRuntime(
    before: AgentView,
    release: Release | null,
    previousOptions?: unknown[],
    probeCodex?: CodexCheck,
  ) {
    const { retried } = await this.#resumeChecked(before, release, probeCodex)
    const agent = this.#find(before.id)
    const detail = previousOptions && (await agent.checkClaudeCatalog(previousOptions))
    if (before.mode && before.mode !== agent.mode) await agent.setMode(before.mode)
    // A model change can reset effort, so restore effort last. Do not copy model defaults
    // resolved by a newer adapter back to their previous version.
    for (const category of ['model', 'thought_level']) {
      const option = before.options.find((o) => isJson(o) && (o.category === category || o.id === category))
      if (!isJson(option) || typeof option.id !== 'string' || typeof option.currentValue !== 'string') continue
      const now = agent.options.find((o) => isJson(o) && o.id === option.id)
      if (!isJson(now)) throw new Error('Session option unavailable')
      if (now.currentValue !== option.currentValue) await agent.setOption(option.id, option.currentValue)
    }
    if (probeCodex) {
      const current = await probeCodex()
      if (!agent.plainCodex() || (current !== 'plain' && (retried || current !== 'equivalent'))) {
        const error = new CodexModeMismatch()
        agent.error = error.message
        agent.selectingMode = true
        await this.#stopRuntime(agent)
        throw error
      }
      if (retried) return 'Session resumed with the previous Codex Auto review permissions.'
    }
    return detail
  }

  /** Starts a finished agent anew in a new terminal, with the same files, and loads its session. */
  async resume(id: string, codex?: { mode: string; sessionId: string; terminal: string }): Promise<AgentView> {
    this.#assertFree(id)
    this.#switching.add(id)
    try {
      const old = this.#find(id)
      if (old.state !== 'finished') throw new AgentError(409, 'TERMINALS_AGENT_RUNNING', 'Agent is already running')
      await old.load()
      const place = this.#runtimeTarget(old)
      if (codex) {
        const session = old.sessionId
        if (
          !old.localCodex ||
          place?.kind !== 'codex' ||
          !session ||
          codex.mode !== FULL_ACCESS ||
          session !== codex.sessionId ||
          old.terminal !== codex.terminal ||
          this.#locked.has(JSON.stringify(place))
        )
          throw new CodexModeMismatch(
            'Full access requires a matching finished local Codex session and terminal. Refresh before continuing.',
          )
        const home = await this.#host.home(old.on)
        const read = () => codexEvidence(home, old.cwd, session, true)
        const active = await this.#runtimes.active(place)
        if (!active || (await read()) === 'unknown')
          throw new CodexModeMismatch('Cannot verify the active Codex runtime or local session.')
        await this.#runtimes.verifyActive(place, active)
        return await this.#resume(id, active, false, undefined, FULL_ACCESS)
      }
      const check = await this.#codexCheck(old)
      const release = place && (await this.#runtimes.active(place))
      return (await this.#resumeChecked(old.view(), release ?? null, check, true)).resumed
    } finally {
      this.#switching.delete(id)
    }
  }

  // All four paths use the original session, including recovery after a failed switch.
  async #resumeChecked(before: AgentView, release: Release | null, check?: CodexCheck, ordinary = false) {
    let retried = false
    const load = () => {
      if (this.#find(before.id).sessionId !== before.sessionId) throw new Error('Session changed')
      return this.#resume(before.id, release, ordinary, check, retried ? 'equivalent' : undefined)
    }
    if (check && !(await checkSaved(check))) throw new CodexModeMismatch()
    try {
      let resumed: AgentView
      try {
        resumed = await load()
      } catch (error) {
        if (!check || !(error instanceof CodexModeMismatch)) throw error
        const failed = this.#find(before.id)
        if (
          failed.state !== 'starting' ||
          failed.sessionId !== before.sessionId ||
          !(await failed.confirmsCodexDefaults()) ||
          !(await checkSaved(check, true))
        )
          throw error
        await this.#stopRuntime(failed)
        if (!(await checkSaved(check, true))) throw error
        retried = true
        resumed = await load()
      }
      if (resumed.sessionId !== before.sessionId) throw new Error('Session changed')
      return { resumed, retried }
    } catch (error) {
      const failed = this.#find(before.id)
      if (check) {
        failed.error = error instanceof CodexModeMismatch ? error.message : 'Codex resume failed.'
        if (failed.state !== 'finished') await this.#stopRuntime(failed)
        // Do not display the rejected load's defaults as the user's selection.
        failed.options = before.options
        failed.mode = before.mode
        failed.modes = before.modes
      }
      throw error
    }
  }

  async #resume(
    id: string,
    requested: Release | null,
    ordinary: boolean,
    check?: CodexCheck,
    selection?: 'equivalent' | typeof FULL_ACCESS,
  ): Promise<AgentView> {
    const old = this.#find(id)
    if (old.state !== 'finished')
      throw new AgentError(409, 'TERMINALS_AGENT_RUNNING', `agent "${id}" is running; nothing to resume`)
    await old.load()
    const session = old.sessionId
    const adapter = this.#adapters[old.kind]
    if (session === undefined || adapter === undefined)
      throw new AgentError(409, 'TERMINALS_AGENT_NO_SESSION', `agent "${id}" has no session to load`)
    const place = this.#runtimeTarget(old)
    const release = requested ?? undefined
    const retry = selection === 'equivalent'
    const full = selection === FULL_ACCESS
    const config = full
      ? JSON.stringify({ sandbox_mode: 'danger-full-access', approval_policy: 'never', approvals_reviewer: 'user' })
      : retry
        ? resumeConfig
        : undefined
    const home = await this.#host.home(old.on)
    const summarySession =
      id === this.#localPiSummaryAgent && !old.on && !old.workspace && old.kind === 'pi' ? session : undefined
    const run = launch(
      place && release ? managed(adapter, place.kind, release, summarySession) : adapter,
      old.workspace,
      old.cwd,
      home,
    )
    const terminal = await this.#host.run({
      argv: ['/bin/sh', '-c', SCRIPT, 'argus-agent', old.dir, ...run.argv],
      cwd: run.cwd,
      env: config ? { ...run.env, CODEX_CONFIG: config } : run.env,
      ...(old.on !== undefined && { on: old.on }),
      name: terminalName(old.name, id),
      labels: { ...labelsOf(old), ...(release && { [LABEL_RUNTIME]: tag(release) }) },
    })
    old.close()
    await this.#host.remove(old.terminal).catch(() => undefined)
    // The new run reads the same files: the entries come back from them, then the session is loaded.
    const agent = this.#make(
      {
        id,
        kind: old.kind,
        name: old.name,
        cwd: old.cwd,
        dir: old.dir,
        terminal,
        state: 'starting',
        workspace: old.workspace,
        seen: old.seen,
        snooze: old.snooze,
        topic: old.topic,
        topics: old.topics,
        recap: old.recap,
      },
      old.on,
    )
    agent.runtime = release
    try {
      await agent.load()
    } catch (err) {
      // Not left starting, with an adapter nobody talks to: the new terminal goes, the agent stays finished.
      agent.error = err instanceof Error ? err.message : String(err)
      agent.state = 'finished'
      await this.#host.kill(terminal).catch(() => undefined)
      throw new AgentError(502, 'TERMINALS_AGENT_FAILED', `agent "${id}" could not be read: ${agent.error}`)
    }
    if (check) agent.selectingMode = true
    await this.#begin(agent, session, agent.systemPrompt(), !!check && !retry)
    if (full) {
      // Never publish the session as usable on an ACP label alone.
      const evidence = await codexEvidence(home, old.cwd, session, true)
      if (evidence !== 'full' || agent.sessionId !== session || !agent.confirmedFullAccess()) {
        const error = new CodexModeMismatch(
          'Could not verify the requested Codex Full Access mode. No prompt was sent.',
        )
        agent.error = error.message
        await this.#stopRuntime(agent)
        throw error
      }
    }
    if (check) {
      const evidence = await check()
      if (
        !agent.plainCodex() ||
        agent.state !== 'live' ||
        (evidence !== 'plain' && (retry || evidence !== 'equivalent'))
      )
        throw new CodexModeMismatch()
      if (!agent.localCodex) agent.modeReady()
    }
    if (agent.localCodex) {
      // Loading a conversation in a fresh adapter resets its mode. Never apply the new-session
      // default here, or an older restricted session would gain access on resume.
      // A switch and its rollback use the original snapshot, never the mode of a failed attempt.
      if (
        ordinary &&
        old.mode !== undefined &&
        old.mode !== agent.mode &&
        (old.mode !== FULL_ACCESS || agent.mode === 'agent')
      )
        await this.#kindMode(agent, old.kind, old.mode)
      agent.modeReady()
    }
    return agent.view()
  }

  async prompt(
    id: string,
    words: string,
    images: PromptImage[] = [],
    files: PromptFile[] = [],
    signal?: AbortSignal,
  ): Promise<AgentView> {
    if (words === '' && images.length === 0 && files.length === 0)
      throw new AgentError(400, 'TERMINALS_AGENT_EMPTY', 'a prompt needs words, an image or a file')
    const agent = this.#live(id)
    await agent.prompt(words, images, files, signal)
    // Who writes to an agent has read it: what it said before this prompt is seen.
    if (agent.see()) this.#keep(agent)
    return agent.view()
  }

  // The operator's reading and snooze and the conversation's topic, kept on the agent's terminal so a restart finds
  // them. Not waited for: a label that could not be set costs only that, after a restart.
  #keep(agent: Agent): void {
    this.#host
      .label(agent.terminal, {
        ...(agent.seen !== undefined && { [LABEL_SEEN]: String(agent.seen) }),
        [LABEL_SNOOZE]: agent.snooze === undefined ? '' : snoozeLabel(agent.snooze),
        ...(agent.topic !== undefined && { [LABEL_TOPIC]: topicLabel(agent.topic) }),
        ...(agent.recap !== undefined && { [LABEL_RECAP]: recapLabel(agent.recap) }),
      })
      .catch((err: unknown) => {
        this.#log.warn({ err, agent: agent.id }, "an agent's seen mark could not be kept")
      })
  }

  /** The operator has seen the agent's conversation, up to `entries` or all of it; it must be read first. */
  async seen(id: string, entries?: number): Promise<AgentView> {
    const agent = this.#find(id)
    await agent.load()
    if (agent.see(entries)) this.#keep(agent)
    return agent.view()
  }

  /** Puts off what the agent waits with, until `until` (ms) or until it waits with something else; `wake` ends it. */
  snooze(id: string, until: number | undefined, wake = false): AgentView {
    const agent = this.#find(id)
    if (wake) {
      if (agent.wake()) this.#keep(agent)
      return agent.view()
    }
    if (until !== undefined && !(until > Date.now()))
      throw new AgentError(400, 'TERMINALS_AGENT_SNOOZE', 'until is not in the future')
    if (!agent.putOff(until))
      throw new AgentError(409, 'TERMINALS_AGENT_NOT_WAITING', `agent "${id}" waits for nothing to put off`)
    this.#keep(agent)
    return agent.view()
  }

  advance(id: string, token: string): void {
    this.#live(id).advance(token)
  }

  cancel(id: string): AgentView {
    const agent = this.#live(id)
    agent.cancel()
    return agent.view()
  }

  reply(id: string, request: string, action: 'accept' | 'decline' | 'cancel', content: Json | undefined): AgentView {
    const agent = this.#live(id)
    agent.reply(request, action, content)
    return agent.view()
  }

  decide(id: string, request: string, option: string | undefined): AgentView {
    const agent = this.#live(id)
    agent.decide(request, option)
    return agent.view()
  }

  async option(id: string, option: string, value: string | boolean): Promise<AgentView> {
    const agent = this.#live(id)
    await agent.setOption(option, value)
    return agent.view()
  }

  async mode(id: string, mode: string): Promise<AgentView> {
    const agent = this.#live(id)
    await agent.setMode(mode)
    return agent.view()
  }

  /**
   * A recap of the agent's last `most` prompts and what it answered them, made by the recaps' model. The last one
   * made is answered again, whatever `most`, till recapEvery new prompts came since: a recap nobody waited for a new
   * state of costs nothing. Never made for an agent started without topics: nothing of its conversation leaves the
   * server.
   */
  async recap(id: string, most: number): Promise<Recap> {
    const agent = this.#find(id)
    const make = this.#recaps
    if (make === undefined)
      throw new AgentError(
        409,
        'TERMINALS_RECAP_NO_KEY',
        'this server makes no recaps: the setting openrouterApiKey of the terminals module is empty',
      )
    if (!agent.topics)
      throw new AgentError(
        409,
        'TERMINALS_RECAP_OFF',
        `agent "${id}" was started without topics: nothing of its conversation is sent to a model`,
      )
    await agent.load()
    const count = agent.spoken().prompts.length
    if (count === 0)
      throw new AgentError(409, 'TERMINALS_RECAP_EMPTY', `agent "${id}" was sent no prompt yet: nothing to recap`)
    const kept = agent.recap
    if (kept !== undefined && count - kept.count < this.#recapEvery)
      return { recap: kept.recap, prompts: kept.prompts, at: kept.at, newer: Math.max(0, count - kept.count) }
    const going = this.#recapping.get(id)
    if (going !== undefined) return going
    const ask = recapAsk(agent.exchanges(most))
    const making = make(ask)
      .then(
        (said) => {
          if (said === undefined) throw new AgentError(502, 'TERMINALS_RECAP_FAILED', 'the model gave no recap')
          const made = { recap: said, prompts: ask.length, at: new Date().toISOString() }
          // Kept with the agent and on its terminal; one that could not be made is not, and the next ask tries again.
          if (this.#agents.get(id) === agent) {
            agent.recap = { ...made, count }
            this.#keep(agent)
          }
          return { ...made, newer: 0 }
        },
        (err: unknown) => {
          this.#log.warn({ err, agent: id }, "an agent's recap could not be made")
          // The maker's words name no key (openrouter.ts).
          throw new AgentError(
            502,
            'TERMINALS_RECAP_FAILED',
            err instanceof Error ? err.message : 'the recap could not be made',
          )
        },
      )
      .finally(() => {
        this.#recapping.delete(id)
      })
    this.#recapping.set(id, making)
    return making
  }

  async rename(id: string, name: string): Promise<AgentView> {
    const agent = this.#find(id)
    await this.#host.label(agent.terminal, { [LABEL_NAME]: name })
    agent.rename(name)
    return agent.view()
  }

  async kill(id: string): Promise<AgentView> {
    this.#assertFree(id)
    const agent = this.#find(id)
    await this.#host.kill(agent.terminal)
    await agent.readMore()
    return agent.view()
  }

  async remove(id: string): Promise<void> {
    this.#assertFree(id)
    const agent = this.#find(id)
    if (agent.state !== 'finished')
      throw new AgentError(409, 'TERMINALS_AGENT_RUNNING', `agent "${id}" is running; kill it first`)
    await this.#drop(agent)
  }

  // Forgets an agent whose terminal has ended (or was just killed): the terminal, the files, its place in the list.
  async #drop(agent: Agent): Promise<void> {
    const id = agent.id
    agent.close()
    await this.#host.remove(agent.terminal).catch(() => undefined)
    // Its files go too: the conversation is the journal's to keep (and the files grow to hundreds of MB).
    if (AGENT_DIR.test(agent.dir)) await this.#host.forget(agent.dir, agent.on).catch(() => undefined)
    else this.#log.warn({ agent: id, dir: agent.dir }, 'an agent folder of an unknown shape kept')
    this.#jobs.delete(id)
    this.#agents.delete(id)
    this.#unnamed.delete(id)
    this.#emit({ type: 'removed', agent: id })
  }

  #live(id: string): Agent {
    this.#assertFree(id)
    const agent = this.#find(id)
    if (agent.selectingMode && agent.state !== 'finished')
      throw new AgentError(409, 'TERMINALS_AGENT_STARTING', 'the agent is still selecting its mode')
    if (agent.state === 'finished')
      throw new AgentError(409, 'TERMINALS_AGENT_ENDED', `agent "${id}" has ended; agent.resume starts it again`)
    return agent
  }

  /** Asks the operator a permission on an agent's behalf (Agent.ask); rejects (404) for an agent that is not there. */
  async ask(
    id: string,
    title: string,
    options: Permission['options'],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const agent = this.#find(id)
    await agent.load()
    this.#assertFree(id)
    return agent.ask(title, options, signal)
  }

  close(): void {
    for (const agent of this.#agents.values()) agent.close()
    this.#listeners.clear()
  }
}

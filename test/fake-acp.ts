// A small ACP agent for the agents' tests: JSON-RPC 2.0, one message per line on stdin and stdout, no AI. Its sessions
// are kept in files beside it (FAKE_ACP_DIR), so a new run can load one. What a prompt does depends on its words:
//   permission  a tool call that asks for permission, then waits for the answer
//   question    asks the person in a form (elicitation/create), as Claude's AskUserQuestion does, when the client
//               offered forms in initialize ("no forms" otherwise), and says what came back; "question withdrawn"
//               takes the question back at once ($/cancel_request) and says so
//   subagent    starts an Explore subagent (an Agent call), whose call and words come with its parentToolUseId,
//               between words of its own; "subagent slow" leaves it at work until session/cancel
//   screenshot  a tool call that gives a picture (a 1x1 png), then "here it is"
//   slow        some text, then waits for session/cancel, or for a prompt steered into the turn (_session/steering),
//               which it answers "steered: <prompt>" and ends the turn with
//   die         exits at once, in the middle of its turn
//   fs          asks the client to read a file (which this client does not offer)
//   mcp         calls the tool echo of the client's MCP server over ACP (mcp/message) and says what came back, or
//               "no mcp" when the session was opened without one
// With FAKE_ACP_MCP=1 it takes MCP servers over ACP (mcpCapabilities.acp).
//   background  answers as otherwise and leaves a task in the background, as Claude Code says it: its start (which
//               names a tool call) and the list with it, then, a moment after the turn's end, the list without it
//               and a turn of its own; "background kept" leaves the task running, and "start first" sends the
//               start before the list
//   unasked     answers as otherwise, and a moment after the turn's end says "on my own", with no prompt
//   otherwise   answers "echo: <prompt>" in two pieces, an image in the prompt written as [<its mimeType>] and a file
//               as [<its uri>: <its text, or its bytes' count>]
// With FAKE_ACP_PLAIN=1 it takes neither pictures nor files (no promptCapabilities).
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

import { fixtureId, rollout } from './codex-rollout.ts'

type Json = Record<string, unknown>

const dir = process.env.FAKE_ACP_DIR ?? process.cwd()
const send = (message: Json) => {
  if (message.id !== undefined && message.id === turn && 'result' in message) turn = undefined
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  // Claude Code rests once a prompt's turn has ended.
  if (working !== undefined && message.id === working.id && 'result' in message) {
    const { sessionId } = working
    working = undefined
    stateIs(sessionId, 'idle')
  }
}
const update = (sessionId: string, value: Json) => {
  send({ method: 'session/update', params: { sessionId, update: value } })
}
const chunk = (sessionId: string, text: string) => {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
}

interface Turn {
  prompt: string
  reply: string
}
const historyFile = (sessionId: string) => path.join(dir, `fake-acp-${sessionId}.json`)
const history = (sessionId: string): Turn[] =>
  fs.existsSync(historyFile(sessionId)) ? (JSON.parse(fs.readFileSync(historyFile(sessionId), 'utf8')) as Turn[]) : []
const remember = (sessionId: string, turn: Turn) => {
  fs.writeFileSync(historyFile(sessionId), JSON.stringify([...history(sessionId), turn]))
}

// Settings, as ACP configOptions: a model and an effort, kept per run.
const codex = process.env.FAKE_ACP_CODEX_MODE
const migration = process.env.FAKE_CODEX_SWITCH
const managed = migration && !!process.env.CODEX_PATH
const retry = !!process.env.CODEX_CONFIG
const configured = managed && (migration === 'custom' || (retry && migration === 'changed'))
const builtins = ['agent', 'agent-full-access', 'workspace-write', 'read-only']
const presets = (
  migration && !codex?.startsWith('permission-profile:') ? builtins : [...builtins, 'permission-profile:review']
).map((id) => ({
  id,
  name: id,
  ...(id === 'workspace-write' && {
    description: configured
      ? 'Edit files allowed by the configured sandbox and ask for approval when required.'
      : 'Edit workspace files; ask before writing outside the workspace or accessing the network.',
  }),
}))
const catalog = process.env.FAKE_ACP_CATALOG
let loaded: Json | undefined
let closed = false
let fresh = false
const options = {
  mode: retry && process.env.CODEX_CONFIG?.includes('danger-full-access') ? 'agent-full-access' : (codex ?? 'default'),
  model: 'default',
  effort: 'medium',
}
const configOptions = (latest = fresh) => [
  ...(codex
    ? [
        {
          id: 'mode',
          category: 'mode',
          type: 'select',
          currentValue: options.mode,
          options: presets.map(({ id, ...row }) => ({ value: id, ...row })),
        },
      ]
    : []),
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: options.model,
    options: [
      { value: 'default', name: 'Default' },
      { value: 'opus', name: latest ? 'Opus 2.0' : 'Opus' },
      { value: latest && catalog === 'different' ? 'other' : 'sonnet', name: 'Sonnet' },
      ...(latest ? [{ value: 'previous', name: 'Opus' }] : []),
    ],
  },
  {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    currentValue: options.effort,
    options: ['low', 'medium', 'high', 'max'].map((value) => ({ value, name: value })),
  },
]

const MODES = {
  currentModeId: options.mode,
  availableModes: codex
    ? presets
    : [
        { id: 'default', name: 'Default' },
        { id: 'auto', name: 'Auto' },
      ],
}

// Requests this agent sent, waiting for the client's answer.
const asked = new Map<number, (message: Json) => void>()
let nextId = 900
const ask = (method: string, params: Json): Promise<Json> => {
  nextId += 1
  const id = nextId
  send({ id, method, params })
  return new Promise((resolve) => asked.set(id, resolve))
}
// Ends the wait of a slow turn: true when a prompt was steered into it, false when it was cancelled.
let cancel: ((steered: boolean) => void) | undefined
// A turn is on: its request's id.
let turn: unknown
// The client said in initialize that it shows forms (clientCapabilities.elicitation.form).
let forms = false
// The system prompt the session was opened with (systemPrompt of session/new or session/load).
let instructions = ''
// The MCP servers over ACP the session was opened with ("type": "acp" in mcpServers).
let mcpServers: Json[] = []
const mcpServersOf = (params: Json): Json[] =>
  Array.isArray(params.mcpServers) ? (params.mcpServers as Json[]).filter((server) => server.type === 'acp') : []
const instructionsOf = (params: Json): string => {
  const given = params.systemPrompt as { mode?: string; content?: { text?: string }[] } | undefined
  return given === undefined ? '' : `${given.mode ?? ''}: ${(given.content ?? []).map((c) => c.text ?? '').join('')}`
}

// Whether the session was opened asking for Claude Code's state (_meta.claudeCode.emitRawSDKMessages), as Claude's
// adapter takes it; and the end of a turn of its own that is on.
let states = false
let own: NodeJS.Timeout | undefined
// The prompt whose turn is on.
let working: { id: unknown; sessionId: string } | undefined
function stateIs(sessionId: string, state: string): void {
  if (!states) return
  send({
    method: '_claude/sdkMessage',
    params: { sessionId, message: { type: 'system', subtype: 'session_state_changed', state } },
  })
}
function tasksAre(sessionId: string, tasks: Json[]): void {
  if (!states) return
  send({
    method: '_claude/sdkMessage',
    params: { sessionId, message: { type: 'system', subtype: 'background_tasks_changed', tasks } },
  })
}
function taskStarted(sessionId: string, task: Json): void {
  if (!states) return
  send({
    method: '_claude/sdkMessage',
    params: { sessionId, message: { type: 'system', subtype: 'task_started', is_backgrounded: true, ...task } },
  })
}
const statesOf = (params: Json): boolean =>
  ((params._meta as { claudeCode?: { emitRawSDKMessages?: unknown } } | undefined)?.claudeCode?.emitRawSDKMessages ??
    false) !== false

async function prompt(id: unknown, sessionId: string, text: string): Promise<void> {
  // A prompt during a turn of its own is taken into it: the turn ends with the prompt's answer.
  if (own === undefined) stateIs(sessionId, 'running')
  clearTimeout(own)
  own = undefined
  working = { id, sessionId }
  turn = id
  if (text.startsWith('pi-test ')) {
    const progress = (event: string) => {
      send({ method: '_argus/pi', params: { event } })
    }
    const idle = () => {
      update(sessionId, { sessionUpdate: 'session_info_update', _meta: { piAcp: { running: false } } })
    }
    const end = () => {
      send({ id, result: { stopReason: 'end_turn' } })
    }
    const timeout = () => {
      send({
        id,
        error: { code: -32603, message: 'Internal error', data: { details: 'pi compact timed out after 120000ms' } },
      })
    }
    if (text === 'pi-test empty') {
      await new Promise((resolve) => setTimeout(resolve, 100))
      end()
      return
    }
    if (text === 'pi-test timeout') {
      timeout()
      return
    }
    const manual = text.includes('manual')
    progress(manual ? 'manual' : 'auto')
    idle()
    if (manual) timeout()
    else end()
    await new Promise((resolve) => setTimeout(resolve, 420))
    if (text.includes('exit')) {
      progress('exited')
      return
    }
    progress(text.includes('failed') ? 'failed' : 'completed')
    if (!manual) {
      progress('settled')
      chunk(sessionId, 'after compaction')
      idle()
    }
    return
  }
  if (text.includes('die')) process.exit(1)
  if (text.includes('question')) {
    if (!forms) {
      chunk(sessionId, 'no forms')
      send({ id, result: { stopReason: 'end_turn' } })
      return
    }
    const waiting = ask('elicitation/create', {
      mode: 'form',
      sessionId,
      toolCallId: 'tq1',
      message: 'Which environment?',
      requestedSchema: {
        type: 'object',
        properties: {
          question_0: {
            type: 'string',
            title: 'Target',
            oneOf: [
              { const: 'Staging', title: 'Staging', description: 'Safe.' },
              { const: 'Production', title: 'Production' },
            ],
          },
          question_0_custom: { type: 'string', title: 'Other' },
        },
      },
    })
    if (text.includes('withdrawn')) {
      send({ method: '$/cancel_request', params: { requestId: nextId } })
      chunk(sessionId, 'took it back')
      send({ id, result: { stopReason: 'end_turn' } })
      return
    }
    const answer = (await waiting).result as { action?: string; content?: Json } | undefined
    chunk(sessionId, `answered: ${answer?.action ?? 'nothing'} ${JSON.stringify(answer?.content ?? null)}`)
    send({ id, result: { stopReason: answer?.action === 'cancel' ? 'cancelled' : 'end_turn' } })
    return
  }
  if (text.includes('permission')) {
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc1',
      title: 'Write probe.txt',
      kind: 'edit',
      status: 'pending',
    })
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'tc1' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome
    const allowed = outcome?.outcome === 'selected' && outcome.optionId === 'allow'
    update(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: allowed ? 'completed' : 'failed',
    })
    chunk(sessionId, allowed ? 'wrote it' : 'not allowed')
    send({ id, result: { stopReason: outcome?.outcome === 'cancelled' ? 'cancelled' : 'end_turn' } })
    return
  }
  if (text.includes('a2ui-action')) {
    const name = /"name":\s*"([^"]+)"/.exec(text)?.[1] ?? '?'
    chunk(sessionId, `got ${name}`)
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (text.includes('show ui')) {
    const surface = {
      version: '1.0',
      createSurface: {
        surfaceId: 'pick',
        catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
        components: [
          { id: 'root', component: 'Button', child: 'label', action: { event: { name: 'picked' } } },
          { id: 'label', component: 'Text', text: 'Pick' },
        ],
      },
    }
    chunk(sessionId, `Here:\n\`\`\`a2ui\n${JSON.stringify([surface])}\n\`\`\`\n`)
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (text.includes('instructions')) {
    chunk(sessionId, instructions === '' ? 'none' : instructions)
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (text.includes('screenshot')) {
    update(sessionId, {
      _meta: { claudeCode: { toolName: 'Read' } },
      sessionUpdate: 'tool_call',
      toolCallId: 'tcS',
      title: 'Read shot.png',
      kind: 'read',
      status: 'pending',
    })
    update(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tcS',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'a picture' } },
        {
          type: 'content',
          content: {
            type: 'image',
            mimeType: 'image/png',
            data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
          },
        },
      ],
    })
    chunk(sessionId, 'here it is')
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (text.includes('subagent')) {
    const sub = (value: Json, tool?: string) => ({
      ...value,
      _meta: { claudeCode: { parentToolUseId: 'tcA', ...(tool !== undefined && { toolName: tool }) } },
    })
    chunk(sessionId, 'sending an explorer')
    update(sessionId, {
      _meta: { claudeCode: { toolName: 'Agent' } },
      sessionUpdate: 'tool_call',
      toolCallId: 'tcA',
      title: 'look around',
      kind: 'think',
      status: 'in_progress',
      rawInput: { subagent_type: 'Explore', description: 'look around', prompt: 'find it' },
    })
    update(sessionId, sub({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'find it' } }))
    update(
      sessionId,
      sub(
        { sessionUpdate: 'tool_call', toolCallId: 'tcB', title: 'grep Invoice', kind: 'search', status: 'completed' },
        'Grep',
      ),
    )
    update(sessionId, sub({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'found ' } }))
    chunk(sessionId, ' (waiting)')
    update(sessionId, sub({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '3 places' } }))
    if (text.includes('slow')) {
      await new Promise<void>((resolve) => {
        cancel = () => {
          resolve()
        }
        setTimeout(resolve, 10_000)
      })
      send({ id, result: { stopReason: 'cancelled' } })
      return
    }
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tcA', status: 'completed' })
    chunk(sessionId, 'done')
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (text.includes('slow')) {
    chunk(sessionId, 'working')
    const steered = await new Promise<boolean>((resolve) => {
      cancel = resolve
      setTimeout(() => {
        resolve(false)
      }, 10_000)
    })
    send({ id, result: { stopReason: steered ? 'end_turn' : 'cancelled' } })
    return
  }
  if (text.includes('mcp')) {
    const [server] = mcpServers
    if (server === undefined) chunk(sessionId, 'no mcp')
    else {
      const answer = await ask('mcp/message', {
        serverId: server.serverId,
        requestId: 'q1',
        method: 'tools/call',
        params: {
          name: 'echo',
          arguments: { said: text },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
        sessionId,
      })
      chunk(sessionId, `mcp: ${JSON.stringify(answer.result ?? answer.error)}`)
    }
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (text.includes('fs')) {
    const answer = await ask('fs/read_text_file', { sessionId, path: '/etc/hosts' })
    chunk(sessionId, answer.error === undefined ? 'read it' : 'no fs')
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (text.includes('background')) {
    const task = { task_id: 'b1', run_id: 'r1', task_type: 'local_bash', description: 'Sleep, then say so' }
    // The start before the list or after it: Claude Code sends them together, the list first.
    if (text.includes('start first')) taskStarted(sessionId, { ...task, tool_use_id: 'toolu_bg' })
    tasksAre(sessionId, [task])
    if (!text.includes('start first')) taskStarted(sessionId, { ...task, tool_use_id: 'toolu_bg' })
  }
  chunk(sessionId, 'echo: ')
  chunk(sessionId, text)
  update(sessionId, { sessionUpdate: 'usage_update', used: 10, size: 1000 })
  remember(sessionId, { prompt: text, reply: `echo: ${text}` })
  send({ id, result: { stopReason: 'end_turn' } })
  // A turn of its own a moment after the prompt's: Claude Code's state says when it begins and ends, and its words
  // come between. A prompt sent meanwhile is taken into it (see below).
  if (text.includes('own turn')) {
    setTimeout(() => {
      stateIs(sessionId, 'running')
      chunk(sessionId, 'by myself')
      own = setTimeout(() => {
        own = undefined
        chunk(sessionId, ', done')
        stateIs(sessionId, 'idle')
      }, 400)
    }, 100)
  }
  // A task left in the background, which ends a moment later: Claude Code then begins a turn by itself.
  if (text.includes('background') && !text.includes('kept')) {
    setTimeout(() => {
      tasksAre(sessionId, [])
      stateIs(sessionId, 'running')
      chunk(sessionId, 'the task ended')
      stateIs(sessionId, 'idle')
    }, 500)
  }
  // Words of its own after the turn, with no prompt: as Claude Code writes when it begins a turn by itself.
  if (text.includes('unasked')) {
    setTimeout(() => {
      chunk(sessionId, 'on my own')
    }, 100)
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line) as Json
  const { id, method } = message
  const params = (message.params ?? {}) as Json
  if (method === undefined && typeof id === 'number') {
    asked.get(id)?.(message)
    asked.delete(id)
    return
  }
  switch (method) {
    case 'initialize':
      forms =
        ((params as { clientCapabilities?: { elicitation?: { form?: unknown } } }).clientCapabilities?.elicitation
          ?.form ?? null) !== null
      send({
        id,
        result: {
          protocolVersion: 1,
          ...(migration && {
            agentInfo: {
              name: '@agentclientprotocol/codex-acp',
              version: managed ? '2.17.0' : migration === 'unknown' ? '2.13.0' : '2.14.0',
            },
          }),
          agentCapabilities: {
            loadSession: true,
            ...(catalog && { sessionCapabilities: { options: {}, close: {}, resume: {} } }),
            ...(process.env.FAKE_ACP_MCP === '1' && { mcpCapabilities: { acp: true } }),
            ...(process.env.FAKE_ACP_PLAIN !== '1' && { promptCapabilities: { image: true, embeddedContext: true } }),
          },
          authMethods: [],
          ...(process.env.FAKE_ACP_PLAIN !== '1' &&
            process.env.FAKE_ACP_NO_STEERING !== '1' && { _meta: { steering: { supported: true } } }),
        },
      })
      break
    case 'session/new':
      // As codex-acp answers without a login.
      if (process.env.FAKE_ACP_LOGGED_OUT === '1') {
        send({ id, error: { code: -32000, message: 'Authentication required' } })
        break
      }
      states = statesOf(params)
      instructions = instructionsOf(params)
      mcpServers = mcpServersOf(params)
      if (migration && migration !== 'missing') rollout(dir, migration)
      send({
        id,
        result: {
          sessionId: migration ? fixtureId : `s${String(process.pid)}`,
          modes: MODES,
          configOptions: configOptions(),
        },
      })
      // As claude-agent-acp does: the commands come after the session.
      update(`s${String(process.pid)}`, {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'compact', description: 'Clear the history but keep a summary', input: { hint: 'what to keep' } },
          { name: 'review', description: 'Review the changes', input: null },
          { description: 'nameless, left out' },
        ],
      })
      break
    case 'session/load': {
      loaded = params
      fresh = catalog === 'current'
      states = statesOf(params)
      instructions = instructionsOf(params)
      mcpServers = mcpServersOf(params)
      const sessionId = String(params.sessionId)
      for (const past of history(sessionId)) {
        update(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: past.prompt } })
        chunk(sessionId, past.reply)
      }
      if (
        (managed || migration === 'rollback' || migration === 'both') &&
        migration !== 'normal' &&
        (!retry || migration === 'twice' || migration === 'both' || (managed && migration === 'rollback'))
      ) {
        send({
          id,
          error: {
            code: migration === 'other' ? -32603 : -32600,
            message: 'Invalid request: The session permissions do not match an available mode.',
          },
        })
        break
      }
      if (retry && migration) rollout(dir, migration, true)
      send({ id, result: { modes: MODES, ...((catalog ?? migration) && { configOptions: configOptions() }) } })
      break
    }
    case 'session/options': {
      if (!loaded || params.cwd !== loaded.cwd || 'sessionId' in params || catalog === 'error') {
        send({ id, error: { code: -32602, message: 'Options unavailable' } })
        break
      }
      if (migration) {
        send({ id, result: { modes: MODES, configOptions: configOptions() } })
        break
      }
      if (catalog === 'late') {
        fresh = true
        update(String(loaded.sessionId), { sessionUpdate: 'config_option_update', configOptions: configOptions() })
      }
      if (catalog === 'busy') stateIs(String(loaded.sessionId), 'running')
      send({ id, result: { configOptions: configOptions(catalog !== 'same') } })
      break
    }
    case 'session/close': {
      closed = !!loaded && params.sessionId === loaded.sessionId
      send({ id, result: {} })
      break
    }
    case 'session/resume': {
      if (!closed || JSON.stringify(params) !== JSON.stringify(loaded) || catalog === 'failed') {
        send({ id, error: { code: -32602, message: 'Cannot resume' } })
        break
      }
      closed = false
      fresh = catalog !== 'stale'
      send({ id, result: { sessionId: params.sessionId, modes: MODES, configOptions: configOptions() } })
      break
    }
    case 'session/set_config_option': {
      const key = String(params.configId)
      if (key !== 'model' && key !== 'effort' && !(codex && key === 'mode')) {
        send({ id, error: { code: -32602, message: `no option ${key}` } })
        break
      }
      options[key] = String(params.value)
      // An effort change follows a model change, as Claude's adapter does.
      if (key === 'model') options.effort = 'high'
      update(String(params.sessionId), { sessionUpdate: 'config_option_update', configOptions: configOptions() })
      send({ id, result: { configOptions: configOptions() } })
      break
    }
    case 'session/set_mode':
      if (codex) {
        options.mode = String(params.modeId)
        update(String(params.sessionId), { sessionUpdate: 'config_option_update', configOptions: configOptions() })
      } else update(String(params.sessionId), { sessionUpdate: 'current_mode_update', currentModeId: params.modeId })
      send({ id, result: {} })
      break
    case 'session/prompt': {
      const blocks = (params.prompt ?? []) as {
        type?: string
        text?: string
        mimeType?: string
        resource?: { uri?: string; text?: string; blob?: string }
      }[]
      const said = (b: (typeof blocks)[number]): string => {
        if (b.type === 'image') return `[${b.mimeType ?? 'image'}]`
        if (b.type === 'resource')
          return `[${b.resource?.uri ?? ''}: ${b.resource?.text ?? `${String(Buffer.from(b.resource?.blob ?? '', 'base64').length)} bytes`}]`
        return b.text ?? ''
      }
      const words = blocks.map(said).join('')
      void prompt(id, String(params.sessionId), words)
      break
    }
    case 'session/cancel':
      cancel?.(false)
      break
    case '_session/steering': {
      if (turn === undefined) {
        send({ id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } })
        break
      }
      const blocks = (params.prompt ?? []) as { text?: string }[]
      send({ id, result: { outcome: 'injected' } })
      chunk(String(params.sessionId), `steered: ${blocks.map((b) => b.text ?? '').join('')}`)
      cancel?.(true)
      break
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `no ${String(method)}` } })
  }
})

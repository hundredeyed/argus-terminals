// The routes of the agents (agents.ts): POST /api/terminals/agent.<verb> and the agent.events WebSocket, and the
// AgentHost that reaches herdr-core through this module's own connection.
import { STATUS_CODES, type ServerResponse } from 'node:http'

import { Type } from '@fastify/type-provider-typebox'
import type { TSchema } from '@fastify/type-provider-typebox'
import type { ArgusApp } from 'argus'

import { AgentError } from './agents.ts'
import type { AgentEvent, AgentHost, Agents, TerminalFacts } from './agents.ts'
import { HcError, isObject } from './hc.ts'
import type { Hc } from './hc.ts'
import { answerOf } from './openrpc.ts'
import { attachStream } from './streams.ts'

// Bytes of an agent's file read at a time, and at most (machine.exec keeps 8 MB of what a program writes): a line
// longer than the first is read again whole with the second.
const CHUNK = 4 * 1024 * 1024
const MAX_CHUNK = 8 * 1024 * 1024
// How long one read of an agent's file may take: a call herdr-core never answers would stop the agent's reader.
const READ_MS = 60_000
// The longest herdr-core lets a program run (machine.exec's timeout, seconds): a workspace's build and start.
const EXEC_S = 600
const words = (value: unknown) => (typeof value === 'string' ? Buffer.from(value, 'base64').toString('utf8') : '')

// An agent's file from a byte on, through machine.exec rather than file.read: file.read counts lines from the start
// and refuses a file over 64 MB, at any offset (2026-11-28: an agent's out.jsonl passed it, its reader saw nothing
// more, and its turn never ended). Exit 3: the file is not there yet. The bytes are sought, not read past: the two
// dd with count=0 only move the file's position (whole megabytes, then the rest, so no dd asks for a buffer of the
// offset's size), and the third reads one block from there. `tail -c +N | head -c` gave the same bytes but macOS's
// tail took 150 ms a chunk whatever the offset: a 254 MB file read in 27 s, and in 3 s this way (2026-12-10).
const READ_SCRIPT = [
  'test -e "$2" || exit 3',
  'exec <"$2"',
  'at=$(($1 - 1))',
  '[ "$at" -lt 1048576 ] || dd bs=1048576 skip="$((at / 1048576))" count=0 2>/dev/null',
  '[ "$((at % 1048576))" -eq 0 ] || dd bs="$((at % 1048576))" skip=1 count=0 2>/dev/null',
  'dd bs="$3" count=1 2>/dev/null',
].join('; ')
// The length of the line at a byte, its newline included; 0 while it is still being written.
const LINE_SCRIPT = [
  'n=$(tail -c +"$1" "$2" | head -n 1 | wc -c | tr -d " ")',
  '[ "$n" -gt 0 ] || { echo 0; exit 0; }',
  'last=$(tail -c +$(($1 + n - 1)) "$2" | head -c 1 | od -An -c | tr -d " ")',
  '[ "$last" = "\\n" ] && echo "$n" || echo 0',
].join('; ')

const factsOf = (value: unknown): TerminalFacts | null => {
  if (!isObject(value) || typeof value.address !== 'string' || typeof value.state !== 'string') return null
  const labels = isObject(value.labels)
    ? Object.fromEntries(
        Object.entries(value.labels).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
      )
    : {}
  return {
    address: value.address,
    state: value.state,
    ...(typeof value.cwd === 'string' && { cwd: value.cwd }),
    ...(typeof value.name === 'string' && { name: value.name }),
    labels,
  }
}

export function hcHost(hc: Hc): AgentHost {
  return {
    run: async (params) => {
      const facts = factsOf(await hc.call('terminal.run', { ...params }))
      if (facts === null) throw new HcError('protocol', 'terminal.run gave no address')
      return facts.address
    },
    // A wide viewer, so the adapter's terminal never wraps anything; the bytes are read from the files anyway.
    attach: (terminal) => attachStream(hc, { terminal, cols: 500, rows: 50 }),
    read: async (file, on, from) => {
      const run = async (script: string, size: number): Promise<{ code: number; out: Buffer }> => {
        const answer = await hc.call(
          'machine.exec',
          {
            argv: ['/bin/sh', '-c', script, 'sh', String(from + 1), file, String(size)],
            ...(on !== undefined && { on }),
          },
          READ_MS,
        )
        if (!isObject(answer) || typeof answer.stdout !== 'string')
          throw new HcError('protocol', `machine.exec gave no output reading ${file}`)
        const code = typeof answer.code === 'number' ? answer.code : -1
        const out = Buffer.from(answer.stdout, 'base64')
        if (code !== 0 && code !== 3) {
          const err = typeof answer.stderr === 'string' ? Buffer.from(answer.stderr, 'base64').toString().trim() : ''
          throw new HcError('io', `reading ${file} failed (${String(code)}): ${err}`)
        }
        return { code, out }
      }
      for (const size of [CHUNK, MAX_CHUNK]) {
        const { code, out } = await run(READ_SCRIPT, size)
        if (code === 3) return { lines: [], next: from }
        // Complete lines only: what follows the last newline is a line still being written.
        const end = out.lastIndexOf(0x0a)
        if (end >= 0) return { lines: out.subarray(0, end).toString('utf8').split('\n'), next: from + end + 1 }
        if (out.length < size) return { lines: [], next: from }
      }
      // One line longer than machine.exec gives: passed over, so that the lines after it are read.
      const { out } = await run(LINE_SCRIPT, 0)
      const length = Number.parseInt(out.toString().trim(), 10)
      if (!Number.isFinite(length) || length <= 0) return { lines: [], next: from }
      return { lines: [], next: from + length, skipped: length }
    },
    home: async (on) => {
      const answer = await hc.call('machine.exec', { line: 'printf %s "$HOME"', ...(on !== undefined && { on }) })
      const home =
        isObject(answer) && typeof answer.stdout === 'string' ? Buffer.from(answer.stdout, 'base64').toString() : ''
      if (!home.startsWith('/')) throw new HcError('protocol', `no home folder on ${on ?? 'this machine'}`)
      return home
    },
    terminals: async () => {
      const answer = await hc.call('terminal.list', { all: true })
      const list = isObject(answer) && Array.isArray(answer.terminals) ? (answer.terminals as unknown[]) : []
      return list.flatMap((value) => factsOf(value) ?? [])
    },
    get: async (terminal) => {
      try {
        return factsOf(await hc.call('terminal.get', { terminal }))
      } catch (err) {
        if (err instanceof HcError && err.kind === 'not_found') return null
        throw err
      }
    },
    kill: async (terminal) => {
      await hc.call('terminal.kill', { terminal })
    },
    remove: async (terminal) => {
      await hc.call('terminal.rm', { terminal })
    },
    picture: async (file, on) => {
      const answer = await hc.call(
        'machine.exec',
        { argv: ['cat', '--', file], ...(on !== undefined && { on }) },
        READ_MS,
      )
      if (!isObject(answer) || answer.code !== 0 || typeof answer.stdout !== 'string' || answer.truncated === true)
        throw new HcError('io', `${file} could not be read`)
      return Buffer.from(answer.stdout, 'base64')
    },
    forget: async (dir, on) => {
      const answer = await hc.call('machine.exec', { argv: ['rm', '-rf', '--', dir], ...(on !== undefined && { on }) })
      if (isObject(answer) && answer.code !== 0) throw new HcError('io', `${dir} could not be deleted`)
    },
    exec: async (argv, on) => {
      const answer = await hc.call(
        'machine.exec',
        { argv, timeout: EXEC_S, ...(on !== undefined && { on }) },
        (EXEC_S + 30) * 1000,
      )
      if (!isObject(answer) || typeof answer.code !== 'number')
        throw new HcError('protocol', `machine.exec gave no exit code running ${argv[0] ?? ''}`)
      return { code: answer.code, output: `${words(answer.stdout)}${words(answer.stderr)}` }
    },
    label: async (terminal, labels) => {
      await hc.call('terminal.label', { terminal, labels })
    },
  }
}

// MARK: Schemas

const AgentId = Type.String({ minLength: 1, maxLength: 100, description: 'The agent, as agent.start answered it.' })

const AgentView = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    kind: Type.String(),
    cwd: Type.String(),
    on: Type.Optional(Type.String()),
    workspace: Type.Optional(
      Type.String({ description: 'The hvm workspace the agent runs in; cwd is then a folder of that workspace.' }),
    ),
    terminal: Type.String({ description: "herdr-core's terminal the agent runs in." }),
    state: Type.String({ description: 'starting, live or finished.' }),
    busy: Type.Boolean({
      description:
        "A turn is on: a prompt sent and not yet answered, or a turn the agent began by itself (Claude Code, on a background task's notification, a scheduled wakeup or another session's message).",
    }),
    images: Type.Boolean({
      description: 'The agent takes pictures with a prompt (ACP promptCapabilities.image): images of agent.prompt.',
    }),
    files: Type.Boolean({
      description:
        'The agent takes files embedded in a prompt (ACP promptCapabilities.embeddedContext): files of agent.prompt.',
    }),
    steering: Type.Boolean({
      description:
        'The agent takes a prompt while its turn is on, into that turn (the _session/steering extension). Without it a prompt sent during a turn waits for its end (held).',
    }),
    held: Type.Array(
      Type.Object({
        text: Type.String(),
        images: Type.Integer({ description: 'How many pictures go with it.' }),
        files: Type.Integer({ description: 'How many files go with it.' }),
        at: Type.String({ description: 'When it was sent to the server.' }),
        advanceToken: Type.Optional(Type.String({ description: 'Pass the first held item’s token to agent.advance.' })),
        advancing: Type.Optional(Type.Boolean({ description: 'The current turn is already being interrupted.' })),
      }),
      {
        description:
          'The prompts sent during a turn of an agent without steering: each starts a turn of its own once the one that is on ends, the oldest first. agent.cancel drops them, as the end of the agent does and a restart of the server.',
      },
    ),
    topic: Type.Union([Type.String(), Type.Null()], {
      description:
        "What the conversation is about, in a few words and in its own language, made by a small model (the settings' topicModel, through OpenRouter) after the agent's first turn, and again at a turn's end once five more prompts were sent and an hour has passed. null: none yet, no key for the model, or an agent started with topic false.",
    }),
    doing: Type.Union([Type.String(), Type.Null()], {
      description:
        'What the agent does right now: the title of the tool call in progress, else `thinking` or `writing`, as its last words were a thought or its answer. null between turns.',
    }),
    mcp: Type.Boolean({
      description:
        "The agent's adapter takes MCP servers over ACP (mcpCapabilities.acp): a module that serves tools to agents reaches it, from a session opened while that module served.",
    }),
    sessionId: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    mode: Type.Optional(Type.String()),
    modes: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })),
    options: Type.Array(Type.Object({}, { additionalProperties: true }), {
      description:
        "The session's settings as the agent gives them (ACP configOptions): {id, name, category, type: select|boolean, currentValue, options: [{value, name}]}, such as model, effort, mode. Set one with agent.option.",
    }),
    commands: Type.Array(
      Type.Object({
        name: Type.String(),
        description: Type.String(),
        hint: Type.Optional(Type.String({ description: 'What the command takes after its name.' })),
      }),
      {
        description:
          "The agent's slash commands, as it announces them (ACP available_commands_update): send a prompt starting with /name to run one. Empty until the agent has announced them, a moment after it starts.",
      },
    ),
    subagents: Type.Array(
      Type.Object({
        id: Type.String({ description: 'Its Agent call: the entries with this parent are its own.' }),
        type: Type.String({ description: 'Explore, Plan, general-purpose...' }),
        title: Type.String({ description: 'What it was asked, in short.' }),
        status: Type.String(),
      }),
      { description: 'The subagents at work while a turn is on (Agent calls not done yet); empty between turns.' },
    ),
    background: Type.Array(
      Type.Object({
        id: Type.String({ description: "The task's id, as the agent names it." }),
        type: Type.String({
          description: 'local_bash (a command), local_agent (a subagent), ... as Claude Code says it.',
        }),
        title: Type.String({ description: 'What it does, in the words the agent gave it.' }),
        call: Type.Optional(Type.String({ description: 'The tool entry that started it, when the agent said which.' })),
        since: Type.String({ description: 'When it was first seen running, ISO 8601.' }),
      }),
      {
        description:
          'What the agent left running in the background, turn or no turn: a command started in the background, a monitor, a background subagent. An agent that is not busy and has some is not resting: it begins a turn by itself when one ends. Only Claude Code says it, for a session opened or resumed by terminals 0.2.28 or later; empty otherwise.',
      },
    ),
    plan: Type.Optional(Type.Array(Type.Unknown())),
    usage: Type.Optional(Type.Object({}, { additionalProperties: true })),
    pending: Type.Array(
      Type.Object({
        request: Type.String({ description: 'Answer it with agent.permission.' }),
        toolCallId: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        options: Type.Array(Type.Object({ optionId: Type.String(), name: Type.String(), kind: Type.String() })),
      }),
      { description: 'Permissions the agent asked for, unanswered.' },
    ),
    questions: Type.Array(
      Type.Object({
        request: Type.String({ description: 'Answer it with agent.answer.' }),
        toolCallId: Type.Optional(Type.String()),
        message: Type.String({ description: 'What is asked: the one question itself, or a line above several.' }),
        fields: Type.Array(Type.String(), {
          description: "The names of the form's fields (the schema's properties) in the order the agent gave them.",
        }),
        schema: Type.Object(
          {},
          {
            additionalProperties: true,
            description:
              'The form as the agent sent it: a JSON Schema object whose properties are the fields, each with an optional title and description. A string with oneOf [{const, title, description?}] is one choice; an array whose items have anyOf of the same is several choices; a plain string, number, integer or boolean is typed in. Nothing is required unless required names it.',
          },
        ),
      }),
      {
        description:
          "Questions the agent asked the person in a form, unanswered (ACP elicitation/create). Claude asks its AskUserQuestion this way: each question is a field question_<n> with the options to pick from (the question's text is the message when there is one question, the field's description when several), followed by question_<n>_custom for the person's own words. Codex asks the same way with the question's text as the field's title and a field <name>_note for the words. An MCP server's form comes the same way.",
      },
    ),
    entries: Type.Integer({ description: 'How many entries the conversation has.' }),
    seen: Type.Optional(
      Type.Integer({
        description:
          'How many of them the operator has seen (agent.seen, or a prompt sent); absent while that is not known: a finished agent of before 0.2.17 not read yet.',
      }),
    ),
    waiting: Type.Optional(
      Type.Object(
        {
          reason: Type.String({
            description:
              'permission: it asked before a tool (pending); question: it asked the person in a form (questions); error: it failed (error); unread: its turn ended and the operator has not seen all it said. The most pressing one.',
          }),
          since: Type.String({ description: 'When it began to wait with this, ISO 8601.' }),
        },
        { description: 'What the agent waits for a person with; absent when nothing, or while that is snoozed.' },
      ),
    ),
    snoozed: Type.Optional(
      Type.Object(
        { reason: Type.String(), until: Type.Optional(Type.String({ description: 'ISO 8601.' })) },
        {
          description:
            'What it waits with was put off with agent.snooze: until that time, or with no time until it waits with something else (another turn ends, another permission, another error).',
        },
      ),
    ),
    error: Type.Optional(Type.String()),
    updated: Type.Integer(),
  },
  {
    examples: [
      {
        id: 'a1b2c3d4',
        name: 'reviewer',
        kind: 'claude',
        cwd: '/home/me/app',
        terminal: 't9',
        state: 'live',
        busy: false,
        images: true,
        files: true,
        steering: true,
        held: [],
        topic: 'Review of the payment form',
        doing: null,
        mcp: true,
        sessionId: 'f5f1a932-8123-4a3b-9e32-b9703843d1c5',
        mode: 'default',
        modes: [{ id: 'default', name: 'Default' }],
        options: [
          {
            id: 'effort',
            name: 'Effort',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
        commands: [{ name: 'review', description: 'Review the current changes', hint: 'what to focus on' }],
        subagents: [
          { id: 'toolu_01', type: 'Explore', title: 'Find where invoices are computed', status: 'in_progress' },
        ],
        background: [
          {
            id: 'b4gdctk44',
            type: 'local_bash',
            title: 'Run the whole test suite',
            call: 'toolu_03',
            since: '2026-12-15T22:19:06.000Z',
          },
        ],
        pending: [],
        entries: 4,
        updated: 1795500000000,
      },
    ],
  },
)

const FileUri = Type.String({
  minLength: 1,
  maxLength: 4096,
  description: 'Where the file came from, e.g. file:///Users/me/notes.md; its last part names it.',
})
const FileType = Type.String({
  minLength: 1,
  maxLength: 200,
  description: 'Its MIME type: text/markdown, application/pdf.',
})

// A prompt's pictures and files may be large: in base64 they are about 4/3 of their bytes.
const PROMPT_BODY = 32 << 20

// One entry: {kind:"user", text, images?: [{mimeType, bytes}], files?: [{name, mimeType, bytes}]}, {kind:"agent"|"thought", text,
// parent?}, {kind:"tool", id, title, name, parent, subagent, tool, status, content, locations, input}
// or {kind:"turn", stopReason}; each with at, when it began, where that is known.
const Entry = Type.Object(
  {
    kind: Type.String(),
    at: Type.Optional(
      Type.String({ description: 'When the entry began (ISO 8601, UTC); none for one written before 0.2.9.' }),
    ),
  },
  { additionalProperties: true },
)

const Agent = Type.Object({ agent: AgentView })

// An AgentError or herdr-core's own error, answered in Fastify's shape.
function refuse(reply: { code(status: number): { send(body: unknown): unknown } }, err: unknown): unknown {
  if (err instanceof AgentError)
    return reply.code(err.statusCode).send({
      statusCode: err.statusCode,
      code: err.code,
      error: STATUS_CODES[err.statusCode] ?? 'Error',
      message: err.message,
    })
  if (err instanceof HcError) {
    const answer = answerOf(err)
    return reply.code(answer.statusCode).send(answer)
  }
  throw err
}

// A caller that left while Pi waited for DNS must not cause a late send on reconnect.
function disconnect(response: ServerResponse): AbortSignal {
  const controller = new AbortController()
  response.once('close', () => {
    controller.abort()
  })
  return controller.signal
}

function routes(app: ArgusApp, agents: Agents, refusal: TSchema): void {
  const errors = { '4xx': refusal, '5xx': refusal }
  const version = Type.String({ pattern: '^[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}$' })
  const release = Type.Object({ client: version, acp: version }, { additionalProperties: false })
  const runtimeCommand = Type.Union([Type.Literal('update'), Type.Literal('restart')])
  const runtime = Type.Object({
    agent: AgentId,
    name: Type.String(),
    terminal: Type.String(),
    kind: Type.String(),
    on: Type.Optional(Type.String()),
    workspace: Type.Optional(Type.String()),
    managed: Type.Boolean(),
    from: Type.Optional(Type.Partial(release)),
    to: Type.Optional(release),
    action: Type.Optional(Type.Union([runtimeCommand, Type.Literal('current')])),
    ready: Type.Boolean(),
    available: Type.Boolean(),
    phase: Type.Optional(Type.String()),
    detail: Type.Optional(Type.String()),
    problem: Type.Optional(Type.String()),
  })
  app.get(
    '/runtime.updates',
    {
      schema: {
        description:
          'Check each Claude Code, Codex or Pi session against the client and ACP pair in its own environment. The action says whether to update or restart, independently of readiness. Unmanaged versions are estimates.',
        querystring: Type.Object({ refresh: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
        response: {
          200: Type.Object(
            { runtimes: Type.Array(runtime) },
            {
              examples: [
                {
                  runtimes: [
                    {
                      agent: 'a1b2c3d4',
                      terminal: 't1',
                      name: 'review',
                      kind: 'claude',
                      managed: false,
                      from: { client: '2.1.331', acp: '0.112.0' },
                      to: { client: '2.1.354', acp: '0.119.0' },
                      action: 'restart',
                      ready: true,
                      available: true,
                    },
                  ],
                },
              ],
            },
          ),
          ...errors,
        },
      },
    },
    // oxlint-disable-next-line oxc/no-async-endpoint-handlers -- Fastify awaits the handler.
    async (request) => ({ runtimes: await agents.runtimeUpdates(request.query.refresh) }),
  )

  app.post(
    '/runtime.update',
    {
      schema: {
        description:
          'Confirm the action and versions from runtime.updates for one idle agent. An update can install and activate the pair, while a restart only resumes on the verified active pair and fails if it changed.',
        body: Type.Object(
          {
            agent: AgentId,
            terminal: Type.String({ minLength: 1, maxLength: 500 }),
            to: release,
            action: Type.Optional(runtimeCommand),
          },
          {
            additionalProperties: false,
            examples: [
              { agent: 'a1b2c3d4', terminal: 't1', action: 'restart', to: { client: '2.1.354', acp: '0.119.0' } },
            ],
          },
        ),
        response: { 202: Type.Object({ accepted: Type.Boolean() }, { examples: [{ accepted: true }] }), ...errors },
      },
    },
    async (request, reply) => {
      try {
        const { agent, terminal, to, action } = request.body
        return await reply.code(202).send(agents.updateRuntime(agent, terminal, to, action))
      } catch (error) {
        return refuse(reply, error)
      }
    },
  )

  app.post(
    '/agent.start',
    {
      schema: {
        description:
          "Start an agent that speaks ACP (the Agent Client Protocol) in a new herdr-core terminal, here or on a machine (on), and open its session. kind names an adapter of the settings (claude, codex, ...). Answers once the session is open; prompt, when given, is sent as the first prompt, with the same DNS wait as agent.prompt. The agent outlives the Argus server: its terminal is herdr-core's, and its messages are kept beside it, in ~/.local/state/argus-agents/<id>/ on its machine.",
        body: Type.Object(
          {
            kind: Type.String({ minLength: 1, maxLength: 50 }),
            cwd: Type.String({ minLength: 1, maxLength: 4096, description: 'The project folder, absolute.' }),
            on: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: 'A machine of machine.list.' })),
            workspace: Type.Optional(
              Type.String({
                pattern: '^[a-z0-9]([a-z0-9-]{0,29}[a-z0-9])?$',
                description:
                  "A running hvm workspace of that machine to run the agent in, over the kind's own: the adapter starts there through hvm exec, cwd is a folder of the workspace, and the agent's files stay on the machine.",
              }),
            ),
            fresh: Type.Optional(
              Type.Boolean({
                description:
                  "A workspace of the agent's own instead: hvm apply makes it on that machine from the kind's spec (its settings), under a new name (the kind and the agent's id), and the agent starts in it. Takes as long as the build, the boot and the hooks, up to ten minutes; the workspace stays when the agent ends. Not together with workspace.",
              }),
            ),
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
            mode: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 100,
                description: 'A mode the agent offers. An explicit choice takes precedence over localCodexFullAccess.',
              }),
            ),
            prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 1_000_000 })),
            options: Type.Optional(
              Type.Record(
                Type.String({ minLength: 1, maxLength: 100 }),
                Type.Union([Type.String({ maxLength: 200 }), Type.Boolean()]),
                {
                  description:
                    'Settings to set once the session is open, by option id (model, effort, ...), as agent.option does.',
                },
              ),
            ),
            instructions: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 200_000,
                description:
                  "Added to the agent's own system prompt (ACP systemPrompt, mode append): for this session, and again when it is resumed.",
              }),
            ),
            topic: Type.Optional(
              Type.Boolean({
                description:
                  "false: no topic is ever made for this agent's conversation, so nothing of it is sent to the topics' model (an agent a module starts for a task of its own, which nobody reads). Default true.",
              }),
            ),
            discardFailed: Type.Optional(
              Type.Boolean({
                description:
                  'Default true: an agent whose start fails (no login, no network) is removed with its terminal and files, and only the error is answered. false: it stays, finished, with its error. A workspace made for it (fresh) stays either way.',
              }),
            ),
          },
          { additionalProperties: false, examples: [{ kind: 'claude', cwd: '/home/me/app', name: 'reviewer' }] },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.start(request.body, disconnect(reply.raw)) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.list',
    {
      schema: {
        description: 'The agents: the ones started here and the ones found again in herdr-core, live or finished.',
        body: Type.Optional(Type.Object({}, { additionalProperties: false })),
        response: {
          200: Type.Object({
            agents: Type.Array(AgentView),
            kinds: Type.Array(Type.String()),
            places: Type.Record(
              Type.String(),
              Type.Object({
                workspace: Type.Optional(Type.String()),
                cwd: Type.Optional(Type.String()),
                mode: Type.Optional(Type.String()),
                spec: Type.Optional(Type.String()),
              }),
              {
                description:
                  'The kinds whose settings name where and how their agents run: the hvm workspace, the folder to offer for a new one, the mode it is put in, the spec a fresh workspace is made from (fresh of agent.start).',
              },
            ),
          }),
          ...errors,
        },
      },
    },
    async () => ({ agents: agents.list(), kinds: agents.kinds(), places: agents.places() }),
  )

  app.post(
    '/agent.search',
    {
      schema: {
        description:
          "Search every agent's conversation, finished agents included: the entries (prompts, answers, thoughts, tool titles) that hold query, in any case, the most recently updated agent first and its latest entry first. Each match gives the agent, the entry's index (for agent.get with from) and the words around it.",
        body: Type.Object(
          {
            query: Type.String({ minLength: 1, maxLength: 200 }),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 100 })),
          },
          { additionalProperties: false, examples: [{ query: 'migration' }] },
        ),
        response: {
          200: Type.Object({
            matches: Type.Array(
              Type.Object({
                agent: Type.String(),
                name: Type.String(),
                index: Type.Integer(),
                kind: Type.String(),
                text: Type.String({ description: 'Up to 40 characters before the match and 100 after it.' }),
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      try {
        return { matches: await agents.search(request.body.query, request.body.limit) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.get',
    {
      schema: {
        description:
          'An agent and its conversation, from entry `from` on: {kind:"user"|"agent"|"thought", text}, {kind:"tool", id, title, name, tool, status, content, locations, input, images} and {kind:"turn", stopReason} at the end of each turn, with own: true when the agent began that turn by itself, with no prompt. A prompt\'s and a tool call\'s pictures are named in images ({mimeType, bytes} each) and fetched with agent.image. A subagent\'s words and calls carry parent: the id of the Agent call that started it (whose entry has subagent: its kind).',
        body: Type.Object(
          { agent: AgentId, from: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000 })) },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4' }] },
        ),
        response: { 200: Type.Object({ agent: AgentView, entries: Type.Array(Entry) }), ...errors },
      },
    },
    async (request, reply) => {
      try {
        return await agents.get(request.body.agent, request.body.from)
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.prompt',
    {
      schema: {
        description:
          "Send a prompt: words, pictures (images, for an agent whose images is true), files (embedded resources, for an agent whose files is true), or any of them together; answers at once, while the turn runs. The answer comes over agent.events, or agent.get, and the turn's end as an entry {kind:\"turn\"}. The entry of the prompt keeps the pictures' and files' type and size, not their contents; agent.image gives a picture. While a turn is on, an agent whose steering is true takes the prompt into that turn (it reads it between its steps, and the prompt's entry comes once it has), and the answer waits till the agent says it took it: 504 TERMINALS_AGENT_NOT_TAKEN when it says nothing in 15 s. An agent without steering keeps the prompt (held of the agent) and starts a turn with it when the one that is on ends; its entry comes then. 409 TERMINALS_AGENT_BUSY only when 20 prompts wait already. Local Pi with openai-codex waits up to 90 s for DNS before a new turn. 503 TERMINALS_AGENT_DNS means nothing was sent.",
        body: Type.Object(
          {
            agent: AgentId,
            text: Type.String({ maxLength: 1_000_000 }),
            images: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    mimeType: Type.Union([
                      Type.Literal('image/png'),
                      Type.Literal('image/jpeg'),
                      Type.Literal('image/gif'),
                      Type.Literal('image/webp'),
                    ]),
                    data: Type.String({ minLength: 1, maxLength: 12_000_000, description: 'The bytes, in base64.' }),
                  },
                  { additionalProperties: false },
                ),
                { maxItems: 10 },
              ),
            ),
            files: Type.Optional(
              Type.Array(
                Type.Union([
                  Type.Object(
                    {
                      uri: FileUri,
                      mimeType: FileType,
                      text: Type.String({ maxLength: 4_000_000, description: 'The contents of a text file.' }),
                    },
                    { additionalProperties: false },
                  ),
                  Type.Object(
                    {
                      uri: FileUri,
                      mimeType: FileType,
                      data: Type.String({
                        minLength: 1,
                        maxLength: 30_000_000,
                        description: 'The bytes of any other file (a pdf), in base64.',
                      }),
                    },
                    { additionalProperties: false },
                  ),
                ]),
                { maxItems: 10 },
              ),
            ),
          },
          {
            additionalProperties: false,
            examples: [
              { agent: 'a1b2c3d4', text: 'Now check the tests too.' },
              {
                agent: 'a1b2c3d4',
                text: 'Why is this button cut off?',
                images: [
                  {
                    mimeType: 'image/png',
                    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
                  },
                ],
              },
            ],
          },
        ),
        response: { 200: Agent, ...errors },
      },
      bodyLimit: PROMPT_BODY,
    },
    async (request, reply) => {
      try {
        const { agent, text, images, files } = request.body
        return { agent: await agents.prompt(agent, text, images, files, disconnect(reply.raw)) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.advance',
    {
      schema: {
        description:
          'Interrupt the current turn and keep all queued prompts, including attachments. The oldest starts when the turn ends, followed by one turn per prompt in order.',
        body: Type.Object(
          { agent: AgentId, advanceToken: Type.String({ pattern: '^[a-f0-9]{32}$', maxLength: 32 }) },
          {
            additionalProperties: false,
            examples: [{ agent: 'a1b2c3d4', advanceToken: '0123456789abcdef0123456789abcdef' }],
          },
        ),
        response: { 202: Type.Object({ accepted: Type.Boolean() }, { examples: [{ accepted: true }] }), ...errors },
      },
    },
    async (request, reply) => {
      try {
        agents.advance(request.body.agent, request.body.advanceToken)
        return await reply.code(202).send({ accepted: true })
      } catch (error) {
        return refuse(reply, error)
      }
    },
  )

  app.post(
    '/agent.cancel',
    {
      schema: {
        description:
          'Stop the turn that is on (session/cancel); permissions still asked are answered cancelled, and the prompts that waited for its end (held) are dropped.',
        body: Type.Object({ agent: AgentId }, { additionalProperties: false, examples: [{ agent: 'a1b2c3d4' }] }),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: agents.cancel(request.body.agent) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.permission',
    {
      schema: {
        description:
          'Answer a permission the agent asked for (pending in the agent): option, one of its optionIds (allow_once, allow_always, reject_once, reject_always kinds); without option, the request is answered cancelled.',
        body: Type.Object(
          {
            agent: AgentId,
            request: Type.String({ minLength: 1, maxLength: 200 }),
            option: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4', request: '#3', option: 'allow' }] },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: agents.decide(request.body.agent, request.body.request, request.body.option) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.answer',
    {
      schema: {
        description:
          "Answer a question the agent asked in a form (questions in the agent). action accept sends content, the fields' values by their names in the form's schema (a choice is the const of the option picked, several choices an array of them; fields left out are unanswered); decline skips the question, and the agent goes on without an answer; cancel aborts the tool call that asked. The values are not checked against the form: the agent reads them.",
        body: Type.Object(
          {
            agent: AgentId,
            request: Type.String({ minLength: 1, maxLength: 200 }),
            action: Type.Union([Type.Literal('accept'), Type.Literal('decline'), Type.Literal('cancel')]),
            content: Type.Optional(
              Type.Record(
                Type.String({ maxLength: 200 }),
                Type.Union([
                  Type.String({ maxLength: 100_000 }),
                  Type.Number(),
                  Type.Boolean(),
                  Type.Array(Type.String({ maxLength: 10_000 }), { maxItems: 100 }),
                ]),
                { maxProperties: 100 },
              ),
            ),
          },
          {
            additionalProperties: false,
            examples: [
              { agent: 'a1b2c3d4', request: '#5', action: 'accept', content: { question_0: 'Staging' } },
              { agent: 'a1b2c3d4', request: '#5', action: 'decline' },
            ],
          },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        const { agent, request: asked, action, content } = request.body
        return { agent: agents.reply(agent, asked, action, content) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.mode',
    {
      schema: {
        description: "Switch the agent's mode, one of its modes (how much it may do without asking).",
        body: Type.Object(
          { agent: AgentId, mode: Type.String({ minLength: 1, maxLength: 100 }) },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4', mode: 'default' }] },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.mode(request.body.agent, request.body.mode) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.option',
    {
      schema: {
        description:
          "Set one of the agent's settings (ACP session/set_config_option): option is an id of its options (model, effort, mode, ...), value one of that option's values (or true/false for a boolean one).",
        body: Type.Object(
          {
            agent: AgentId,
            option: Type.String({ minLength: 1, maxLength: 100 }),
            value: Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Boolean()]),
          },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4', option: 'effort', value: 'high' }] },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.option(request.body.agent, request.body.option, request.body.value) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.image',
    {
      schema: {
        description:
          "A picture of a prompt, or one a tool call gave (a screenshot the agent read): the entry's images say how many it has, with their type and size; this gives one, its bytes in base64. The pictures are not in the entries themselves, which go out with every event.",
        body: Type.Object(
          {
            agent: AgentId,
            index: Type.Integer({ minimum: 0, description: "The entry's index in the conversation." }),
            image: Type.Integer({ minimum: 0, default: 0, description: 'Which of its pictures, from 0.' }),
          },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4', index: 12, image: 0 }] },
        ),
        response: {
          200: Type.Object(
            { mimeType: Type.String(), data: Type.String({ description: 'The bytes, in base64.' }) },
            {
              examples: [
                {
                  mimeType: 'image/png',
                  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
                },
              ],
            },
          ),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      try {
        return await agents.image(request.body.agent, request.body.index, request.body.image)
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.rename',
    {
      schema: {
        description:
          'Give the agent another name, live or finished. The name is kept as a label of its terminal (argus.name), so a restart of the server finds it; agent.resume names the new terminal with it.',
        body: Type.Object(
          { agent: AgentId, name: Type.String({ minLength: 1, maxLength: 100 }) },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4', name: 'billing migration' }] },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.rename(request.body.agent, request.body.name) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.recap',
    {
      schema: {
        description:
          "A recap of the agent's conversation for the operator who comes back to it: a first line saying what the work is, then points beginning with \"• \" (what was done, what is left, the next step), 3 to 6 lines of plain text in the conversation's language. Made by the topics' model (the settings' topicModel, through OpenRouter) from the last `prompts` prompts the agent was sent, each with the end of what the agent answered; tool calls, thoughts and what was pressed on a form are not sent. What the model is told to write is a file of the server's configuration (the settings' recapPromptFile), made from the module's example when it is not there. Made only when asked, and not at every ask: the agent's last one is answered again, with its own `at` and `prompts` whatever `prompts` asks now, till the agent was sent recapEvery (a setting, 10) new prompts since it was made; `newer` says how many came. It is kept on the agent's terminal, so a restarted server answers it too. 409 TERMINALS_RECAP_NO_KEY when the settings have no openrouterApiKey, TERMINALS_RECAP_OFF for an agent started with topic false, TERMINALS_RECAP_EMPTY for one that was sent no prompt; 502 TERMINALS_RECAP_FAILED, with the reason in the message, when the model could not be asked or gave nothing.",
        body: Type.Object(
          {
            agent: AgentId,
            prompts: Type.Integer({
              minimum: 1,
              maximum: 50,
              default: 20,
              description: 'How many of the last prompts to recap, when a new recap is made.',
            }),
          },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4', prompts: 20 }] },
        ),
        response: {
          200: Type.Object(
            {
              recap: Type.String({ description: 'The recap: lines separated by a line feed.' }),
              prompts: Type.Integer({
                description: 'How many prompts it covers: fewer than asked for in a shorter conversation.',
              }),
              at: Type.String({ description: 'When it was made (ISO 8601, UTC).' }),
              newer: Type.Integer({
                description:
                  'How many prompts the agent was sent after it was made: 0 for one made now or with nothing new since.',
              }),
            },
            {
              examples: [
                {
                  recap:
                    'Review of the payment form before the release\n• The validation of the card number is fixed and tested\n• Left: the error texts in German\n• Next: run the form against the sandbox',
                  prompts: 12,
                  at: '2026-12-15T11:20:31.512Z',
                  newer: 3,
                },
              ],
            },
          ),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      try {
        return await agents.recap(request.body.agent, request.body.prompts)
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.seen',
    {
      schema: {
        description:
          "The operator has seen the agent's conversation: all of it, or its first `entries` entries. A client says so when it shows the conversation, so that every client agrees on which agents wait to be read (waiting, reason unread). The mark only moves forward, and a prompt sent moves it too. Kept as a label of the agent's terminal (argus.seen).",
        body: Type.Object(
          { agent: AgentId, entries: Type.Optional(Type.Integer({ minimum: 0 })) },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4' }, { agent: 'a1b2c3d4', entries: 42 }] },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.seen(request.body.agent, request.body.entries) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.snooze',
    {
      schema: {
        description:
          'Put off what the agent waits with now (its waiting becomes snoozed): until a time (until), or without one until it waits with something else; 409 when it waits with nothing. wake: true ends a snooze. Kept as a label of its terminal (argus.snooze).',
        body: Type.Object(
          {
            agent: AgentId,
            until: Type.Optional(Type.String({ maxLength: 40, description: 'ISO 8601, in the future.' })),
            wake: Type.Optional(Type.Boolean()),
          },
          {
            additionalProperties: false,
            examples: [
              { agent: 'a1b2c3d4' },
              { agent: 'a1b2c3d4', until: '2026-12-12T09:00:00Z' },
              { agent: 'a1b2c3d4', wake: true },
            ],
          },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        const { agent, until, wake } = request.body
        return { agent: agents.snooze(agent, until === undefined ? undefined : Date.parse(until), wake === true) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.resume',
    {
      schema: {
        description:
          'Start a finished agent again, in a new terminal with the same files (the old terminal is removed), and load its session (session/load): the conversation goes on where it stopped.',
        body: Type.Object(
          {
            agent: AgentId,
            codex: Type.Optional(
              Type.Object(
                {
                  mode: Type.Literal('agent-full-access'),
                  sessionId: Type.String({ minLength: 1, maxLength: 100 }),
                  terminal: Type.String({ minLength: 1, maxLength: 500 }),
                },
                {
                  additionalProperties: false,
                  description:
                    'Explicitly resume this local session with unrestricted files, network and no approvals. Requires localCodexFullAccess and the current terminal and session id.',
                },
              ),
            ),
          },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4' }] },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.resume(request.body.agent, request.body.codex) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.kill',
    {
      schema: {
        description: "End the agent's program (its terminal is killed); its session can be resumed later.",
        body: Type.Object({ agent: AgentId }, { additionalProperties: false, examples: [{ agent: 'a1b2c3d4' }] }),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.kill(request.body.agent) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.rm',
    {
      schema: {
        description:
          'Forget a finished agent: its terminal is removed, and its files (~/.local/state/argus-agents/<id>) deleted on its machine. The conversation stays in the journal, when that module runs.',
        body: Type.Object({ agent: AgentId }, { additionalProperties: false, examples: [{ agent: 'a1b2c3d4' }] }),
        response: { 200: Type.Object({ removed: Type.String() }), ...errors },
      },
    },
    async (request, reply) => {
      try {
        await agents.remove(request.body.agent)
        return { removed: request.body.agent }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.get(
    '/agent.events',
    {
      websocket: true,
      schema: {
        description:
          'The agents as they change, a WebSocket of JSON text: first {"agents":[...]}, then {"type":"agent", agent} when an agent changes (state, busy, pending permissions, title, mode, options, commands, subagents, usage, plan), {"type":"entry", agent, index, entry} for a new or changed entry of a conversation, {"type":"append", agent, index, text} for more text of the entry at index, and {"type":"removed", agent}. With agent=, only that agent.',
        querystring: Type.Object(
          { agent: Type.Optional(AgentId) },
          { additionalProperties: false, examples: [{ agent: 'a1b2c3d4' }] },
        ),
      },
    },
    (socket, request) => {
      const only = request.query.agent
      const wanted = (event: AgentEvent): boolean =>
        only === undefined || (event.type === 'agent' ? event.agent.id === only : event.agent === only)
      socket.send(JSON.stringify({ agents: agents.list().filter((a) => only === undefined || a.id === only) }))
      const stop = agents.subscribe((event) => {
        if (wanted(event) && socket.readyState === socket.OPEN) socket.send(JSON.stringify(event))
      })
      socket.on('close', stop)
    },
  )
}

export { routes as agentRoutes }

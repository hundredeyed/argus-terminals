// The routes of the agents (agents.ts): POST /api/terminals/agent.<verb> and the agent.events WebSocket, and the
// AgentHost that reaches herdr-core through this module's own connection.
import { STATUS_CODES } from 'node:http'

import { Type } from '@fastify/type-provider-typebox'
import type { TSchema } from '@fastify/type-provider-typebox'
import type { ArgusApp } from 'argus'

import { AgentError } from './agents.ts'
import type { AgentEvent, AgentHost, Agents, TerminalFacts } from './agents.ts'
import { HcError, isObject } from './hc.ts'
import type { Hc } from './hc.ts'
import { answerOf } from './openrpc.ts'
import { attachStream } from './streams.ts'

// Lines asked of file.read at a time.
const PAGE = 2000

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
      let answer: unknown
      try {
        answer = await hc.call('file.read', { path: file, offset: from, limit: PAGE, ...(on !== undefined && { on }) })
      } catch (err) {
        // Not written yet, or nothing past the lines already read.
        if (err instanceof HcError && (err.kind === 'not_found' || (err.kind === 'invalid_params' && from > 1)))
          return []
        throw err
      }
      if (!isObject(answer) || typeof answer.text !== 'string') return []
      // The last piece is either empty (the text ended with a newline) or a line still being written.
      const lines = answer.text.split('\n')
      lines.pop()
      return lines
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
    terminal: Type.String({ description: "herdr-core's terminal the agent runs in." }),
    state: Type.String({ description: 'starting, live or finished.' }),
    busy: Type.Boolean({ description: 'A turn is on: a prompt sent and not yet answered.' }),
    images: Type.Boolean({
      description: 'The agent takes pictures with a prompt (ACP promptCapabilities.image): images of agent.prompt.',
    }),
    files: Type.Boolean({
      description:
        'The agent takes files embedded in a prompt (ACP promptCapabilities.embeddedContext): files of agent.prompt.',
    }),
    steering: Type.Boolean({
      description:
        'The agent takes a prompt while its turn is on, into that turn (the _session/steering extension): agent.prompt is not refused while busy.',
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
    entries: Type.Integer({ description: 'How many entries the conversation has.' }),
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
// or {kind:"turn", stopReason}.
const Entry = Type.Object({ kind: Type.String() }, { additionalProperties: true })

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

function routes(app: ArgusApp, agents: Agents, refusal: TSchema): void {
  const errors = { '4xx': refusal, '5xx': refusal }

  app.post(
    '/agent.start',
    {
      schema: {
        description:
          "Start an agent that speaks ACP (the Agent Client Protocol) in a new herdr-core terminal, here or on a machine (on), and open its session. kind names an adapter of the settings (claude, codex, ...). Answers once the session is open; prompt, when given, is sent as the first prompt. The agent outlives the Argus server: its terminal is herdr-core's, and its messages are kept beside it, in ~/.local/state/argus-agents/<id>/ on its machine.",
        body: Type.Object(
          {
            kind: Type.String({ minLength: 1, maxLength: 50 }),
            cwd: Type.String({ minLength: 1, maxLength: 4096, description: 'The project folder, absolute.' }),
            on: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: 'A machine of machine.list.' })),
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
            mode: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: 'A mode the agent offers.' })),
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
          },
          { additionalProperties: false, examples: [{ kind: 'claude', cwd: '/home/me/app', name: 'reviewer' }] },
        ),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.start(request.body) }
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
          200: Type.Object({ agents: Type.Array(AgentView), kinds: Type.Array(Type.String()) }),
          ...errors,
        },
      },
    },
    async () => ({ agents: agents.list(), kinds: agents.kinds() }),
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
          'An agent and its conversation, from entry `from` on: {kind:"user"|"agent"|"thought", text}, {kind:"tool", id, title, name, tool, status, content, locations, input, images} and {kind:"turn", stopReason} at the end of each turn. A prompt\'s and a tool call\'s pictures are named in images ({mimeType, bytes} each) and fetched with agent.image. A subagent\'s words and calls carry parent: the id of the Agent call that started it (whose entry has subagent: its kind).',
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
          "Send a prompt: words, pictures (images, for an agent whose images is true), files (embedded resources, for an agent whose files is true), or any of them together; answers at once, while the turn runs. The answer comes over agent.events, or agent.get, and the turn's end as an entry {kind:\"turn\"}. The entry of the prompt keeps the pictures' and files' type and size, not their contents; agent.image gives a picture. While a turn is on, an agent whose steering is true takes the prompt into that turn (it reads it between its steps, and the prompt's entry comes once it has); the others refuse it (409).",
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
        return { agent: agents.prompt(agent, text, images, files) }
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/agent.cancel',
    {
      schema: {
        description: 'Stop the turn that is on (session/cancel); permissions still asked are answered cancelled.',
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
    '/agent.resume',
    {
      schema: {
        description:
          'Start a finished agent again, in a new terminal with the same files (the old terminal is removed), and load its session (session/load): the conversation goes on where it stopped.',
        body: Type.Object({ agent: AgentId }, { additionalProperties: false, examples: [{ agent: 'a1b2c3d4' }] }),
        response: { 200: Agent, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return { agent: await agents.resume(request.body.agent) }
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
        description: 'Forget a finished agent: its terminal is removed. Its files stay on its machine.',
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

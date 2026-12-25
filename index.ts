// The terminals module: terminals that stay alive, from herdr-core (`hc`), over HTTP, WebSockets and an API for other
// modules. Every herdr-core method is a route, POST /api/terminals/<method>, described and checked by herdr-core's own
// schema; a terminal's screen and the stream of changes are WebSockets. The terminals live in herdr-core, so they
// outlive a restart of the Argus server.
import fs from 'node:fs'
import { STATUS_CODES } from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { Type, type Static } from '@fastify/type-provider-typebox'
import { Ajv } from 'ajv'
import type { ArgusApp, ArgusModule } from 'argus'

import { agentRoutes, hcHost } from './agent-routes.ts'
import { Agents } from './agents.ts'
import type { AgentEvent, AgentView, Entry, McpHandler, PromptImage } from './agents.ts'
import { EXAMPLES } from './examples.ts'
import { Hc, HcError, isObject } from './hc.ts'
import { answerOf, methodsOf } from './openrpc.ts'
import type { Method } from './openrpc.ts'
import { openrouterRecaps, recapPrompt, recapPromptFile } from './recaps.ts'
import { attachRoute, attachStream, eventsRoute, eventStream } from './streams.ts'
import type { Attachment, AttachParams, EventFilter, EventStream } from './streams.ts'
import { openrouterTopics } from './topics.ts'

export type { Attachment, AttachParams, EventFilter, EventStream }
/** @public (knip: what a module that needs terminals catches from its calls: `err.kind`, `err.message`) */
export type { HcError }
export type { AgentView, Entry, McpCall, McpHandler } from './agents.ts'

export const settings = Type.Object(
  {
    socket: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 1000,
        description:
          "herdr-core's socket. Without it: HC_SOCKET, else <XDG_RUNTIME_DIR>/herdr-core/<session>.sock (/run/user/<uid> when XDG_RUNTIME_DIR is unset and that folder exists), else <XDG_STATE_HOME>/herdr-core/<session>/<session>.sock (~/.local/state when XDG_STATE_HOME is unset), as hc finds it.",
        examples: ['/home/me/.local/state/herdr-core/default/default.sock'],
      }),
    ),
    session: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 100,
        pattern: '^[^/\\\\:*?"<>|]+$',
        description: 'The hc session, as HC_SESSION names it. Without it: HC_SESSION, else default.',
        examples: ['default'],
      }),
    ),
    reconnectMs: Type.Integer({
      minimum: 100,
      maximum: 60_000,
      default: 1000,
      description: 'How long to wait between tries to reach herdr-core while it is not there.',
    }),
    localPiSummaryAgent: Type.String({
      default: '',
      pattern: '^(a[0-9a-f]{8})?$',
      description:
        'Use bounded summaries on resume for this one managed local Pi agent ID. Empty disables it. Excludes remote machines and workspaces.',
    }),
    localCodexFullAccess: Type.Boolean({
      default: false,
      description:
        'On this Mac, default new local Codex sessions to agent-full-access (unrestricted files and network without approval). Explicit modes take precedence. Excludes remote machines and workspaces.',
      examples: [false],
    }),
    agents: Type.Record(
      Type.String({ pattern: '^[a-z][a-z0-9-]{0,49}$' }),
      Type.Object(
        {
          argv: Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { minItems: 1, maxItems: 100 }),
          env: Type.Optional(Type.Record(Type.String({ maxLength: 200 }), Type.String({ maxLength: 4096 }))),
          workspace: Type.Optional(
            Type.String({
              pattern: '^[a-z0-9]([a-z0-9-]{0,29}[a-z0-9])?$',
              description:
                "The hvm workspace this kind's agents run in (through hvm exec on the agent's machine), when agent.start names none.",
            }),
          ),
          cwd: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 4096,
              pattern: '^/',
              description:
                'The folder a client offers for a new agent of this kind, absolute: a folder of the workspace when the kind has one. agent.start still takes its own cwd.',
            }),
          ),
          spec: Type.Optional(
            Type.String({
              maxLength: 4096,
              pattern: '^/',
              description:
                "An hvm.yaml on the agent's machine, absolute, with its Dockerfile.hvm and hvm.secrets.yaml beside it: an agent started with fresh gets a workspace of its own made from it (hvm apply -f <spec> --name <new name>).",
            }),
          ),
          mode: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 100,
              description:
                'The mode its agents are put in once the session is open, when agent.start names none: one the agent offers (how much it may do without asking). A start whose agent cannot be put in it fails, and the agent is ended.',
            }),
          ),
          models: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  value: Type.String({
                    minLength: 1,
                    maxLength: 200,
                    description: 'What the agent takes for its model setting: a model id.',
                    examples: ['claude-mythos-5-2'],
                  }),
                  name: Type.Optional(
                    Type.String({
                      minLength: 1,
                      maxLength: 100,
                      description: 'How a client shows it; without it, the value.',
                    }),
                  ),
                  description: Type.Optional(Type.String({ maxLength: 300 })),
                },
                { additionalProperties: false },
              ),
              {
                maxItems: 50,
                description:
                  "Models its agents can be put on that the agent may not list itself: added to the choices of the agent's model setting (options of agent.list), after the agent's own. For a model the account has and the agent does not offer: Claude Code under a token of `claude setup-token` lists only its short names. The agent still decides whether it takes the value.",
              },
            ),
          ),
        },
        { additionalProperties: false },
      ),
      {
        default: {
          claude: { argv: ['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.112.0'] },
          // codex-acp 2.14.0 takes codex ^0.176 for itself (0.x: never 0.177); the codex beside it is the one CODEX_PATH runs.
          codex: {
            argv: [
              'npx',
              '-y',
              '-p',
              '@openai/codex@0.177.3',
              '-p',
              '@agentclientprotocol/codex-acp@2.14.0',
              'codex-acp',
            ],
            env: { CODEX_PATH: 'codex' },
          },
          // Grok Build speaks ACP itself: no adapter, the command line the machine's user installed and logged in.
          grok: { argv: ['grok', 'agent', 'stdio'] },
          // pi (the pi coding agent) speaks ACP through an adapter; pi itself is what the machine's user installed
          // and logged in (a ChatGPT, SuperGrok or other plan). It takes MCP servers over HTTP, through pi's package
          // pi-mcp-adapter.
          pi: { argv: ['npx', '-y', '@geohar/pi-acp@0.5.0'] },
        },
        description:
          'The kinds of agent agent.start can run: each an ACP adapter, its command line and extra environment, run on the machine the agent is on, or in an hvm workspace of that machine (workspace).',
      },
    ),
    openrouterApiKey: Type.String({
      default: '',
      maxLength: 500,
      description:
        "An OpenRouter API key, for the topics of the agents' conversations (`topic` of an agent) and their recaps (agent.recap). With it, the first prompt of a conversation and the start of its answer, and later its last prompts, are sent to topicModel for the topic; and when a client asks for a recap, the last prompts with the end of each answer. Empty: neither is made, and nothing of a conversation leaves the server. No environment variable is read for it.",
    }),
    topicModel: Type.String({
      default: 'deepseek/deepseek-v4.1-flash',
      minLength: 1,
      maxLength: 200,
      description:
        'The chat model of OpenRouter that names the conversations and writes their recaps: a small, cheap one is enough.',
      examples: ['deepseek/deepseek-v4.1-flash'],
    }),
    recapEvery: Type.Integer({
      default: 10,
      minimum: 1,
      maximum: 1000,
      description:
        'How many new prompts an agent must have been sent since its last recap for agent.recap to make a new one; with fewer, the last one is answered again and the model is not asked. 1: a new one whenever anything was sent since.',
      examples: [10],
    }),
    recapPromptFile: Type.String({
      default: '',
      maxLength: 1000,
      description:
        "The file with what the recaps' model is told to write (plain text, at most 20 000 characters): an absolute path, or one beginning with ~/. Empty: recap-prompt.md in Argus's config folder ($XDG_CONFIG_HOME/argus, or ~/.config/argus). A file that is not there is made from the module's recap-prompt.example.md the first time a recap is asked for; it is the operator's to change, and is read each time a recap is made, so a change needs no restart.",
      examples: ['~/.config/argus/recap-prompt.md'],
    }),
    zeroDataRetention: Type.Boolean({
      default: true,
      description:
        'Ask OpenRouter for providers that keep no data and train on none (provider.zdr, data_collection deny). A model no such provider serves then gives no topic and no recap.',
    }),
    openrouterUrl: Type.String({
      default: 'https://openrouter.ai/api/v1',
      minLength: 1,
      maxLength: 500,
      description: "OpenRouter's API; another address only for a test.",
    }),
  },
  { additionalProperties: false },
)

export type TerminalsSettings = Static<typeof settings>

export interface TerminalsApi {
  // Calls a herdr-core method, as POST /api/terminals/<method> does. Rejects with an HcError (`kind`: not_found,
  // invalid_params, unavailable, ...).
  call(method: string, params?: Record<string, unknown>): Promise<unknown>
  // Whether herdr-core is connected now.
  connected(): boolean
  // The methods the routes were made from.
  methods(): string[]
  // The terminals' changes as they happen: a snapshot first, then every event, until close().
  events(filter?: EventFilter): Promise<EventStream>
  // A live terminal's screen as raw bytes, and its keyboard, until close().
  attach(params: AttachParams): Promise<Attachment>
  // Calls listener after every call that herdr-core answered, through a route or call(), before the caller gets the
  // answer. A listener's failure is logged and changes nothing. Answers the function that removes it.
  onCall(listener: CallListener): () => void
  // The ACP agents, as the agent.* routes give them: for a module that keeps or shows their conversations.
  agents: AgentsApi
}

/** The ACP agents for other modules: the ones there are, a conversation, and every change as it happens. */
export interface AgentsApi {
  list(): AgentView[]
  // An agent and its conversation from entry `from` on; rejects (statusCode 404) for one that is not there.
  get(id: string, from?: number): Promise<{ agent: AgentView; entries: Entry[] }>
  // Calls listener for every change (as the agent.events WebSocket sends them). Answers the function that removes it.
  subscribe(listener: (event: AgentEvent) => void): () => void
  // A picture of a prompt or of a tool call, as agent.image gives it: the n-th of the entry at index, its bytes in
  // base64; rejects (statusCode 404) for an agent or a picture that is not there.
  image(id: string, index: number, n?: number): Promise<PromptImage>
  // Serves the MCP requests agents send over ACP (MCP-over-ACP): from now on a session that opens, of an agent whose
  // adapter takes servers over ACP (its mcp), is told of Argus's MCP server, and each request it sends (mcp/message)
  // goes to handler with the agent that sent it. Returns the function that stops it. One handler at a time.
  serveMcp(handler: McpHandler): () => void
  // Resolves when the agents herdr-core keeps have been found again (after the last connect): list() is whole then.
  found(): Promise<void>
  // Asks the operator a permission on an agent's behalf, for something a module would do for it: shown in the
  // agent's `pending` like its own permissions and answered with agent.permission, never sent to the agent. Resolves
  // with the chosen option's id, or undefined (cancelled, the agent ended, `signal` aborted); rejects (404) for an
  // agent that is not there. A restart of the server forgets it.
  ask(
    agent: string,
    title: string,
    options: { optionId: string; name: string; kind: string }[],
    signal?: AbortSignal,
  ): Promise<string | undefined>
}

/** A call herdr-core answered: the method, the params it was given and its answer. */
export interface Call {
  method: string
  params: Record<string, unknown>
  result: unknown
}

export type CallListener = (call: Call) => void | Promise<void>

declare module 'argus' {
  interface ArgusModules {
    terminals: TerminalsApi
  }
}

// Where hc itself would find the socket (crates/herdr-core/src/paths.rs and platform/unix.rs). A socket named in
// herdr-core's own config.toml is not read here: name it in the settings.
export function socketPath(
  given: Partial<Pick<TerminalsSettings, 'socket' | 'session' | 'reconnectMs'>>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (given.socket !== undefined) return given.socket
  const named = set(env.HC_SOCKET)
  if (named !== undefined) return named
  const session = given.session ?? set(env.HC_SESSION?.trim()) ?? 'default'
  const userRun = `/run/user/${String(os.userInfo().uid)}`
  const runtime = set(env.XDG_RUNTIME_DIR) ?? (fs.existsSync(userRun) ? userRun : undefined)
  if (runtime !== undefined) return path.join(runtime, 'herdr-core', `${session}.sock`)
  const stateHome = set(env.XDG_STATE_HOME) ?? path.join(os.homedir(), '.local', 'state')
  return path.join(stateHome, 'herdr-core', session, `${session}.sock`)
}

// An environment variable that is set to something: an empty one counts as unset, as hc reads them.
const set = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value)

// The copy of herdr-core's API this module was written against, used when the daemon is not there at start.
function bundledDoc(): unknown {
  return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'herdr-core.openrpc.json'), 'utf8'))
}

// herdr-core's schemas are JSON Schema with formats of their own (uint16, uint64, ...), checked by herdr-core when it
// gets the call; here they are checked for shape only, with nothing coerced and nothing added.
const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: false })

// What Fastify sends for an error it raised itself (a body that fails the schema), which reaches this route's
// serializer as the Error.
function fastifyShape(err: Error): Record<string, unknown> {
  const status = 'statusCode' in err && typeof err.statusCode === 'number' ? err.statusCode : 500
  return {
    statusCode: status,
    ...('code' in err && typeof err.code === 'string' && { code: err.code }),
    error: STATUS_CODES[status] ?? 'Error',
    message: status >= 500 ? 'internal error' : err.message,
  }
}

// An error answer, in Fastify's shape: TERMINALS_<KIND> for herdr-core's own errors (TERMINALS_NOT_FOUND,
// TERMINALS_INVALID_PARAMS, TERMINALS_UNAVAILABLE when herdr-core is not connected, ...).
const Refusal = Type.Object(
  {
    statusCode: Type.Integer(),
    code: Type.String(),
    error: Type.String(),
    message: Type.String(),
  },
  {
    examples: [
      {
        statusCode: 404,
        code: 'TERMINALS_NOT_FOUND',
        error: 'Not Found',
        message: 'no terminal "t9" (see `hc ls --all`)',
      },
    ],
  },
)

// The calls herdr-core can give up on $/cancelRequest.
const CANCELLABLE = new Set(['machine.exec', 'terminal.put', 'terminal.send'])
// The herdr-core methods AI agents may call (schema.agent), by the operator's review: only what reads and cannot be
// misused. Every other method runs code, touches files, terminals, machines or the daemon, or acts on other agents,
// whose screens and prompts reach agents through the peer tools instead.
const AGENT_METHODS = new Map<string, 'read' | 'write'>([
  ['server.status', 'read'],
  ['templates.list', 'read'],
])
// The calls that carry file contents: their bodies may be up to herdr-core's frame limit, not the server's 1 MiB.
const LARGE_BODIES = new Set(['terminal.put', 'file.write', 'file.edit', 'machine.exec', 'doc.set'])
const MAX_BODY = 16 << 20

function addRoute(app: ArgusApp, hc: Hc, method: Method, answered: (call: Call) => Promise<void>): void {
  // herdr-core's schemas carry no examples: the module's own go with them.
  const example = Object.hasOwn(EXAMPLES, method.name) ? EXAMPLES[method.name] : undefined
  const bodySchema = example === undefined ? method.body : { ...method.body, examples: [example.body] }
  const answerSchema = example === undefined ? method.answer : { ...method.answer, examples: [example.answer] }
  app.post(
    `/${method.name}`,
    {
      schema: {
        description: method.description,
        ...(AGENT_METHODS.has(method.name) && { agent: AGENT_METHODS.get(method.name) }),
        body: bodySchema,
        response: { 200: answerSchema, '4xx': Refusal, '5xx': Refusal },
      },
      validatorCompiler: ({ schema }) => ajv.compile(schema),
      ...(LARGE_BODIES.has(method.name) && { bodyLimit: MAX_BODY }),
      // herdr-core's answer goes out as it came: its schema documents it, and is not used to cut it down.
      serializerCompiler: () => (data) => JSON.stringify(data instanceof Error ? fastifyShape(data) : data),
    },
    async (request, reply) => {
      const body = isObject(request.body) ? request.body : {}
      const call = hc.begin(method.name, body)
      // A client gone before the answer: herdr-core gives up the calls it can (an exec, a put, a held send).
      if (CANCELLABLE.has(method.name)) {
        reply.raw.once('close', () => {
          if (!reply.raw.writableFinished && hc.pending(call.id)) hc.cancel(call.id)
        })
      }
      try {
        const result = await call.result
        await answered({ method: method.name, params: body, result })
        return result
      } catch (err) {
        if (!(err instanceof HcError)) throw err
        const answer = answerOf(err)
        return reply.code(answer.statusCode).send(answer)
      }
    },
  )
}

const terminals: ArgusModule<TerminalsApi, TerminalsSettings> = async (app, config) => {
  const socket = socketPath(config)
  // The agents found again in herdr-core each time it connects: their terminals outlived whatever went away.
  let found: Promise<void> = Promise.resolve()
  const recover = () => {
    found = agents.recover().catch((err: unknown) => {
      app.log.warn({ err }, 'the agents could not be found again')
    })
  }
  const hc = new Hc({
    socket,
    reconnectMs: config.reconnectMs,
    onState: (state, detail) => {
      if (state === 'connected') {
        app.log.info({ socket, version: detail }, 'herdr-core connected')
        recover()
      } else app.log.warn({ socket, reason: detail }, 'herdr-core lost; reconnecting')
    },
  })
  // The topics and the recaps of the conversations: one key, one model. Without the key neither is made.
  const model =
    config.openrouterApiKey === ''
      ? undefined
      : {
          key: config.openrouterApiKey,
          model: config.topicModel,
          url: config.openrouterUrl,
          zdr: config.zeroDataRetention,
        }
  const agents = new Agents(
    hcHost(hc),
    config.agents,
    app.log,
    model && openrouterTopics(model),
    model &&
      openrouterRecaps(
        model,
        recapPrompt(recapPromptFile(config.recapPromptFile), (file, reason) => {
          app.log.warn({ file, reason }, "the recap prompt file is not used; the module's example is")
        }),
      ),
    config.recapEvery,
    process.platform === 'darwin' && config.localCodexFullAccess,
    undefined,
    config.localPiSummaryAgent,
  )
  app.addHook('onClose', async () => {
    agents.close()
    hc.close()
  })

  // The routes are the daemon's methods when it answers, else those of the copy this module ships with; either way
  // the module starts, and reaches the daemon when it is there.
  let doc: unknown
  try {
    await hc.connect()
    doc = await hc.call('rpc.discover')
  } catch (err) {
    if (!(err instanceof HcError)) throw err
    app.log.warn({ socket, reason: err.message }, 'herdr-core is not reachable; its routes answer 503 until it is')
    hc.connectInBackground()
    doc = bundledDoc()
  }
  // The listeners of onCall, told in turn; one that fails is logged and the others are still told.
  const listeners = new Set<CallListener>()
  const answered = async (call: Call) => {
    for (const listener of listeners) {
      try {
        await listener(call)
      } catch (err) {
        app.log.warn({ err, method: call.method }, 'a listener of terminals calls failed')
      }
    }
  }

  const methods = methodsOf(doc)
  for (const method of methods) addRoute(app, hc, method, answered)
  attachRoute(app, hc)
  eventsRoute(app, hc)
  agentRoutes(app, agents, Refusal)

  return {
    call: async (method, params = {}) => {
      const result = await hc.call(method, params)
      await answered({ method, params, result })
      return result
    },
    connected: () => hc.connected,
    methods: () => methods.map((m) => m.name),
    events: (filter = {}) => eventStream(hc, filter),
    attach: (params) => attachStream(hc, params),
    onCall: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    agents: {
      list: () => agents.list(),
      get: (id, from) => agents.get(id, from),
      subscribe: (listener) => agents.subscribe(listener),
      image: (id, index, n = 0) => agents.image(id, index, n),
      serveMcp: (handler) => agents.serveMcp(handler),
      found: () => found,
      ask: (agent, title, options, signal) => agents.ask(agent, title, options, signal),
    },
  }
}

export default terminals

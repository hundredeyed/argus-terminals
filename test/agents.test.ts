// The ACP agents of the terminals module (modules/terminals/agents.ts) against a local host: each agent's terminal is
// a child process running the module's own script, with test/fake-acp.ts as the agent. What is tested is what the
// module promises: a conversation, permissions, a restart of the server that loses nothing (a new Agents over the
// same files), a resumed agent, and the routes' refusals against the fake herdr-core.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { Type, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance } from 'fastify'

import { buildServer } from '../../../src/server.ts'
import { auth, onlyModules, testConfig, TOKEN, within } from '../../../test/helpers.ts'
import { agentRoutes } from '../agent-routes.ts'
import { Agents } from '../agents.ts'
import type { AgentError, AgentEvent, AgentHost, Entry, TerminalFacts } from '../agents.ts'
import { codexEvidence, resumeConfig } from '../codex-permissions.ts'
import { OUT_FILTER } from '../out-filter.ts'
import type { Exchange, RecapMaker } from '../recaps.ts'
import { managed, runtimeAction, Runtimes, tag } from '../runtimes.ts'
import type { Attachment } from '../streams.ts'
import type { TopicAsk, TopicMaker } from '../topics.ts'
import { fixtureId, rollout } from './codex-rollout.ts'
import { fakeHc } from './fake-hc.ts'
import type { FakeHc } from './fake-hc.ts'

const TMP = path.join(import.meta.dirname, '.tmp')
const FAKE = path.join(import.meta.dirname, 'fake-acp.ts')
const WAIT_MS = 5000
const quiet = { warn: () => undefined }
// What the module runs in the guest before the adapter (agents.ts): the agent's folder made, then entered.
const IN_FOLDER = 'mkdir -p -- "$0" && cd -- "$0" && exec "$@"'

const killGroup = (pid: number) => {
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
}

interface Running {
  child: ChildProcessWithoutNullStreams
  facts: TerminalFacts
}

// Terminals as child processes: what herdr-core does for the module, minus the terminal itself.
function localHost(root: string): AgentHost & { children: Map<string, Running> } {
  const children = new Map<string, Running>()
  let next = 0
  return {
    children,
    run: async ({ argv, cwd, env, name, labels, on }) => {
      next += 1
      const address = `${on ? on + '/' : ''}t${String(next)}`
      const [program = '', ...rest] = argv
      // Its own process group, as a terminal's: the script ends the group when the agent is done.
      const child = spawn(program, rest, { cwd, env: { ...process.env, ...env, FAKE_ACP_DIR: root }, detached: true })
      const running: Running = { child, facts: { address, state: 'live', cwd, name, labels } }
      child.on('exit', () => {
        running.facts.state = 'finished'
      })
      children.set(address, running)
      return address
    },
    attach: async (terminal) => {
      const running = children.get(terminal)
      if (running === undefined) throw new Error(`no terminal ${terminal}`)
      const chunks: Uint8Array[] = []
      const waiting: ((result: IteratorResult<Uint8Array>) => void)[] = []
      let ended = running.facts.state !== 'live'
      const push = (chunk: Uint8Array) => {
        const wake = waiting.shift()
        if (wake === undefined) chunks.push(chunk)
        else wake({ value: chunk, done: false })
      }
      const end = () => {
        ended = true
        for (const wake of waiting.splice(0)) wake({ value: undefined, done: true })
      }
      running.child.stdout.on('data', push)
      running.child.once('exit', end)
      const attachment: Attachment = {
        terminal: running.facts,
        output: {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              const chunk = chunks.shift()
              if (chunk !== undefined) return Promise.resolve({ value: chunk, done: false })
              if (ended) return Promise.resolve({ value: undefined, done: true })
              return new Promise((resolve) => waiting.push(resolve))
            },
          }),
        },
        ended: Promise.resolve(null),
        write: (input) => {
          if (running.child.stdin.writable) running.child.stdin.write(input)
        },
        resize: () => undefined,
        focus: () => undefined,
        close: () => {
          running.child.stdout.off('data', push)
          end()
        },
      }
      return attachment
    },
    read: async (file, _on, from) => {
      if (!fs.existsSync(file)) return { lines: [], next: from }
      const bytes = fs.readFileSync(file).subarray(from)
      const end = bytes.lastIndexOf(0x0a)
      if (end < 0) return { lines: [], next: from }
      return { lines: bytes.subarray(0, end).toString('utf8').split('\n'), next: from + end + 1 }
    },
    home: async () => root,
    terminals: async () => [...children.values()].map((r) => r.facts),
    get: async (terminal) => children.get(terminal)?.facts ?? null,
    kill: async (terminal) => {
      const pid = children.get(terminal)?.child.pid
      if (pid !== undefined) killGroup(pid)
    },
    remove: async (terminal) => {
      children.delete(terminal)
    },
    picture: async (file) => fs.readFileSync(file),
    exec: async (argv) => {
      const [program = '', ...rest] = argv
      const done = spawnSync(program, rest, { encoding: 'utf8' })
      return { code: done.status ?? -1, output: `${done.stdout}${done.stderr}` }
    },
    forget: async (dir) => {
      fs.rmSync(dir, { recursive: true, force: true })
    },
    label: async (terminal, labels) => {
      const running = children.get(terminal)
      if (running === undefined) throw new Error(`no terminal ${terminal}`)
      running.facts.labels = { ...running.facts.labels, ...labels }
    },
  }
}

const hosts = new Set<ReturnType<typeof localHost>>()
const managers = new Set<Agents>()
afterEach(() => {
  for (const agents of managers) agents.close()
  managers.clear()
  for (const host of hosts)
    for (const { child } of host.children.values()) if (child.pid !== undefined) killGroup(child.pid)
  hosts.clear()
})

function setup(): {
  host: ReturnType<typeof localHost>
  root: string
  agents: (topics?: TopicMaker, recaps?: RecapMaker, recapEvery?: number) => Agents
} {
  fs.mkdirSync(TMP, { recursive: true })
  const root = fs.mkdtempSync(path.join(TMP, 'agents-'))
  const host = localHost(root)
  hosts.add(host)
  // A new Agents over the same host is what a restarted server is.
  const agents = (topics?: TopicMaker, recaps?: RecapMaker, recapEvery?: number) => {
    const made = new Agents(
      host,
      {
        fake: { argv: [process.execPath, FAKE] },
        queue: { argv: [process.execPath, FAKE], env: { FAKE_ACP_NO_STEERING: '1' } },
        plain: { argv: [process.execPath, FAKE], env: { FAKE_ACP_PLAIN: '1' } },
        pi: { argv: [process.execPath, FAKE], env: { FAKE_ACP_PLAIN: '1' } },
        tools: { argv: [process.execPath, FAKE], env: { FAKE_ACP_MCP: '1' } },
      },
      quiet,
      topics,
      recaps,
      recapEvery,
    )
    managers.add(made)
    return made
  }
  return { host, root, agents }
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  await within(
    (async () => {
      while (!(await check())) await new Promise((resolve) => setTimeout(resolve, 20))
    })(),
    WAIT_MS,
    what,
  )
}

// The entries without their times, which the tests of the conversation itself do not look at.
const entriesOf = async (agents: Agents, id: string): Promise<Entry[]> =>
  (await agents.get(id)).entries.map((entry) => {
    const plain = { ...entry }
    delete plain.at
    return plain
  })
const toolOf = (entries: Entry[]) => entries.find((entry) => entry.kind === 'tool')
const lastTurn = async (agents: Agents, id: string): Promise<string | undefined> => {
  const last = (await entriesOf(agents, id)).at(-1)
  return last?.kind === 'turn' ? last.stopReason : undefined
}

test('an agent opens a session, answers a prompt and ends its turn, with events on the way', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const events: AgentEvent[] = []
  manager.subscribe((event) => events.push(event))
  const started = await manager.start({ kind: 'fake', cwd: root, name: 'echo' })
  assert.equal(started.state, 'live')
  assert.match(started.sessionId ?? '', /^s\d+$/)
  assert.deepEqual(
    started.modes.map((m) => m.id),
    ['default', 'auto'],
  )
  await manager.prompt(started.id, 'hello')
  await until(async () => (await lastTurn(manager, started.id)) === 'end_turn', 'the turn ended')
  assert.deepEqual(await entriesOf(manager, started.id), [
    { kind: 'user', text: 'hello' },
    { kind: 'agent', text: 'echo: hello' },
    { kind: 'turn', stopReason: 'end_turn' },
  ])
  const { agent } = await manager.get(started.id)
  assert.equal(agent.busy, false)
  assert.deepEqual(agent.usage, { used: 10, size: 1000 })
  assert.ok(events.some((e) => e.type === 'append' && e.text === 'hello'))
  assert.ok(events.some((e) => e.type === 'entry' && e.entry.kind === 'turn'))
})

const piOptions = { model: 'openai-codex/test' }
const address = { address: '127.0.0.1', family: 4 }

test('Pi retries only DNS, then sends each prompt once in order, checking a held prompt at dispatch', async (t) => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'pi', cwd: root, options: piOptions })
  let checks = 0
  t.mock.method(dns, 'lookup', async (host: string) => {
    assert.equal(host, 'chatgpt.com')
    checks++
    if (checks === 1) throw new Error('ENOTFOUND')
    return address
  })
  const first = manager.prompt(id, 'first')
  assert.equal((await manager.get(id)).agent.doing, 'waiting for DNS')
  const queued = await manager.prompt(id, 'second')
  assert.deepEqual(
    queued.held.map((entry) => entry.text),
    ['second'],
  )
  assert.deepEqual(await entriesOf(manager, id), [])
  await within(first, WAIT_MS, 'DNS recovered')
  await until(
    async () => (await entriesOf(manager, id)).filter((entry) => entry.kind === 'turn').length === 2,
    'two turns',
  )
  assert.equal(checks, 3)
  assert.deepEqual(
    (await entriesOf(manager, id)).filter((entry) => entry.kind === 'user').map((entry) => entry.text),
    ['first', 'second'],
  )
})

test('a hung lookup expires at 90 seconds and a late answer cannot send a prompt', async (t) => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'pi', cwd: root, options: piOptions })
  const pending = Promise.withResolvers<typeof address>()
  t.mock.method(dns, 'lookup', () => pending.promise)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const refused = assert.rejects(manager.prompt(id, 'expired'), { statusCode: 503, code: 'TERMINALS_AGENT_DNS' })
  t.mock.timers.tick(89_999)
  assert.equal((await manager.get(id)).agent.busy, true)
  t.mock.timers.tick(1)
  await refused
  t.mock.timers.reset()
  pending.resolve(address)
  await manager.prompt(id, 'new')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the new turn ended')
  assert.deepEqual(
    (await entriesOf(manager, id)).filter((entry) => entry.kind === 'user').map((entry) => entry.text),
    ['new'],
  )
})

test('cancellation and a disconnected caller both stop pending DNS before dispatch', async (t) => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'pi', cwd: root, options: piOptions })
  const pending = Promise.withResolvers<typeof address>()
  t.mock.method(dns, 'lookup', () => pending.promise)
  const first = manager.prompt(id, 'cancel')
  await manager.prompt(id, 'held')
  manager.cancel(id)
  await assert.rejects(first, { code: 'TERMINALS_AGENT_CANCELLED' })
  const caller = new AbortController()
  const second = manager.prompt(id, 'left', [], [], caller.signal)
  caller.abort()
  await assert.rejects(second, { code: 'TERMINALS_AGENT_CANCELLED' })
  pending.resolve(address)
  const { agent, entries } = await manager.get(id)
  assert.equal(agent.busy, false)
  assert.deepEqual(agent.held, [])
  assert.deepEqual(entries, [])
})

test('only Pi on the Codex subscription checks DNS, including an initial prompt', async (t) => {
  const { root, agents } = setup()
  const manager = agents()
  const lookup = t.mock.method(dns, 'lookup', async () => address)
  await manager.start({ kind: 'plain', cwd: root, options: piOptions, prompt: 'other kind' })
  await manager.start({ kind: 'pi', cwd: root, options: { model: 'other/test' }, prompt: 'other provider' })
  assert.equal(lookup.mock.callCount(), 0)
  await manager.start({ kind: 'pi', cwd: root, options: piOptions, prompt: 'first' })
  assert.equal(lookup.mock.callCount(), 1)
})

test('a prompt during a turn of an agent that takes no steering waits for its end, then is a turn of its own', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id, steering } = await manager.start({ kind: 'plain', cwd: root })
  assert.equal(steering, false)
  await manager.prompt(id, 'permission please')
  await until(async () => (await manager.get(id)).agent.pending.length === 1, 'the permission was asked')
  await manager.prompt(id, 'second')
  await manager.prompt(id, 'third')
  const during = await manager.get(id)
  assert.deepEqual(
    during.agent.held.map((held) => [held.text, held.images, held.files]),
    [
      ['second', 0, 0],
      ['third', 0, 0],
    ],
  )
  assert.ok(!during.entries.some((entry) => entry.kind === 'user' && entry.text === 'second'))
  // The turn ends: each held prompt gets a turn, in the order they came.
  manager.decide(id, '#901', 'allow')
  await until(
    async () => (await entriesOf(manager, id)).filter((entry) => entry.kind === 'turn').length === 3,
    'the three turns ended',
  )
  assert.deepEqual((await entriesOf(manager, id)).slice(-6), [
    { kind: 'user', text: 'second' },
    { kind: 'agent', text: 'echo: second' },
    { kind: 'turn', stopReason: 'end_turn' },
    { kind: 'user', text: 'third' },
    { kind: 'agent', text: 'echo: third' },
    { kind: 'turn', stopReason: 'end_turn' },
  ])
  const after = await manager.get(id)
  assert.deepEqual(after.agent.held, [])
  assert.equal(after.agent.busy, false)
})

test('advance cancels one turn and delivers the original queue, including attachments, exactly once', async (t) => {
  const { root, agents } = setup()
  const manager = agents()
  const app = Fastify().withTypeProvider<TypeBoxTypeProvider>()
  t.after(() => app.close())
  await app.register(websocket)
  agentRoutes(app, manager, Type.Object({}))
  const { id } = await manager.start({ kind: 'queue', cwd: root })
  await manager.prompt(id, 'slow')
  await until(async () => (await entriesOf(manager, id)).length === 2, 'the first turn started')
  await manager.prompt(id, 'photo', [{ mimeType: 'image/png', data: 'AA==' }])
  await manager.prompt(id, 'notes', [], [{ uri: 'file:///a.txt', mimeType: 'text/plain', text: 'sample' }])
  const list = await app.inject({ method: 'POST', url: '/agent.list', payload: {} })
  const held = list.json<{ agents: { held: { advanceToken?: string }[] }[] }>().agents[0]?.held
  const head = held?.[0]?.advanceToken
  assert.ok(head)
  const advance = (advanceToken?: string) =>
    app.inject({ method: 'POST', url: '/agent.advance', payload: { agent: id, advanceToken } })
  assert.equal((await advance()).statusCode, 400)
  assert.equal((await advance(held[1]?.advanceToken)).statusCode, 409)
  const accepted = await advance(head)
  assert.equal(accepted.statusCode, 202)
  assert.deepEqual(accepted.json(), { accepted: true })
  assert.equal((await advance(head)).statusCode, 409)
  await until(
    async () => (await entriesOf(manager, id)).filter((entry) => entry.kind === 'turn').length === 3,
    'each queued prompt had a turn',
  )
  const entries = await entriesOf(manager, id)
  assert.deepEqual(
    entries.filter((e) => e.kind === 'turn').map((e) => e.stopReason),
    ['cancelled', 'end_turn', 'end_turn'],
  )
  assert.deepEqual(
    entries.filter((e) => e.kind === 'user').map((e) => e.text),
    ['slow', 'photo', 'notes'],
  )
  assert.deepEqual(
    entries
      .filter((e) => e.kind === 'agent')
      .slice(-2)
      .map((e) => e.text),
    ['echo: [image/png]photo', 'echo: [file:///a.txt: sample]notes'],
  )
  assert.deepEqual((await manager.get(id)).agent.held, [])
})

test('advance never interrupts the next turn if the previous one just finished', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'plain', cwd: root })
  await manager.prompt(id, 'permission please')
  await until(async () => (await manager.get(id)).agent.pending.length === 1, 'permission')
  const head = (await manager.prompt(id, 'slow')).held[0]?.advanceToken
  assert.ok(head)
  await manager.prompt(id, 'last')
  manager.decide(id, '#901', 'allow')
  await until(async () => (await manager.get(id)).agent.held.length === 1, 'the next turn started')
  assert.throws(
    () => {
      manager.advance(id, head)
    },
    { code: 'TERMINALS_QUEUE_CHANGED' },
  )
  const next = (await manager.get(id)).agent.held[0]?.advanceToken
  assert.ok(next)
  manager.advance(id, next)
  assert.throws(
    () => {
      manager.advance(id, next)
    },
    { code: 'TERMINALS_QUEUE_CHANGED' },
  )
  await until(async () => (await entriesOf(manager, id)).filter((e) => e.kind === 'turn').length === 3, 'all done')
})

test('cancel drops the prompts that waited for the turn to end', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'plain', cwd: root })
  await manager.prompt(id, 'slow')
  await manager.prompt(id, 'again')
  assert.equal((await manager.get(id)).agent.held.length, 1)
  manager.cancel(id)
  await until(async () => (await lastTurn(manager, id)) === 'cancelled', 'the turn was cancelled')
  const { agent, entries } = await manager.get(id)
  assert.deepEqual(agent.held, [])
  assert.equal(agent.busy, false)
  assert.ok(!entries.some((entry) => entry.kind === 'user' && entry.text === 'again'))
})

test('a prompt during a turn goes into that turn of an agent that takes steering; its entry comes once taken', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id, steering } = await manager.start({ kind: 'fake', cwd: root })
  assert.equal(steering, true)
  await manager.prompt(id, 'slow')
  await until(async () => (await entriesOf(manager, id)).length === 2, 'the turn brought its first words')
  // Answered once the agent has taken it into its turn.
  await manager.prompt(id, 'look at this instead')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  const expected: Entry[] = [
    { kind: 'user', text: 'slow' },
    { kind: 'agent', text: 'working' },
    { kind: 'user', text: 'look at this instead' },
    { kind: 'agent', text: 'steered: look at this instead' },
    { kind: 'turn', stopReason: 'end_turn' },
  ]
  assert.deepEqual(await entriesOf(manager, id), expected)
  assert.equal((await manager.get(id)).agent.busy, false)
  // The same from the files, as after a restart; and the next prompt is a turn of its own.
  const again = agents()
  await again.recover()
  assert.deepEqual(await entriesOf(again, id), expected)
  await again.prompt(id, 'after')
  await until(async () => (await entriesOf(again, id)).length === 8, 'the next turn ended')
  assert.deepEqual((await entriesOf(again, id)).slice(5), [
    { kind: 'user', text: 'after' },
    { kind: 'agent', text: 'echo: after' },
    { kind: 'turn', stopReason: 'end_turn' },
  ])
})

test('a permission waits for its answer, and a restart of the server keeps it asked', async () => {
  const { root, agents } = setup()
  const first = agents()
  const { id } = await first.start({ kind: 'fake', cwd: root, mode: 'auto' })
  await first.prompt(id, 'permission please')
  await until(async () => (await first.get(id)).agent.pending.length === 1, 'the permission was asked')
  first.close()

  // The server comes back: the agent never stopped, and the files hold the question.
  const second = agents()
  await second.recover()
  const { agent, entries } = await second.get(id)
  assert.equal(agent.mode, 'auto')
  assert.equal(agent.busy, true)
  assert.deepEqual(
    agent.pending.map((p) => [p.request, p.title, p.options.map((o) => o.optionId)]),
    [['#901', 'Write probe.txt', ['allow', 'reject']]],
  )
  assert.deepEqual(
    entries.map((e) => e.kind),
    ['user', 'tool'],
  )
  assert.throws(() => second.decide(id, '#901', 'maybe'), { code: 'TERMINALS_PERMISSION_OPTION' })
  second.decide(id, '#901', 'allow')
  await until(async () => (await lastTurn(second, id)) === 'end_turn', 'the turn ended')
  const after = await entriesOf(second, id)
  assert.deepEqual(after.at(1), {
    kind: 'tool',
    id: 'tc1',
    title: 'Write probe.txt',
    tool: 'edit',
    status: 'completed',
  })
  assert.deepEqual(after.at(2), { kind: 'agent', text: 'wrote it' })
})

test("a permission the server asks on an agent's behalf: pending like its own, answered here, never sent to it", async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]
  const asked = manager.ask(id, 'start an agent "helper"', options)
  await until(async () => (await manager.get(id)).agent.pending.length === 1, 'it is pending')
  const [pending] = (await manager.get(id)).agent.pending
  if (pending === undefined) throw new Error('nothing is pending')
  assert.ok(pending.request.startsWith('argus:'))
  assert.equal(pending.title, 'start an agent "helper"')
  assert.equal((await manager.get(id)).agent.waiting?.reason, 'permission')
  manager.decide(id, pending.request, 'allow')
  assert.equal(await asked, 'allow')
  assert.equal((await manager.get(id)).agent.pending.length, 0)
  // Nothing of it was sent to the agent.
  const sent = fs.readFileSync(path.join(root, '.local/state/argus-agents', id, 'in.jsonl'), 'utf8')
  assert.equal(sent.includes('argus:'), false)
  // A cancel of the turn answers it as nothing; so does a signal.
  const second = manager.ask(id, 'again', options)
  await until(async () => (await manager.get(id)).agent.pending.length === 1, 'it is pending again')
  manager.cancel(id)
  assert.equal(await second, undefined)
  const stop = new AbortController()
  const third = manager.ask(id, 'once more', options, stop.signal)
  stop.abort()
  assert.equal(await third, undefined)
  assert.equal((await manager.get(id)).agent.pending.length, 0)
  await assert.rejects(manager.ask('nobody', 'x', options), { code: 'TERMINALS_AGENT_NOT_FOUND' })
})

test('a request the client does not offer is refused, and the turn goes on', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  await manager.prompt(id, 'fs')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  assert.deepEqual((await entriesOf(manager, id)).at(1), { kind: 'agent', text: 'no fs' })
})

test('an agent that died in its turn is resumed: history once, the lost turn marked, the session goes on', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  await manager.prompt(id, 'one')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the first turn ended')
  await manager.prompt(id, 'die')
  await until(async () => (await manager.get(id)).agent.state === 'finished', 'the agent ended')
  await assert.rejects(manager.prompt(id, 'more'), { code: 'TERMINALS_AGENT_ENDED' })

  const resumed = await manager.resume(id)
  assert.equal(resumed.state, 'live')
  await manager.prompt(id, 'again')
  await until(async () => (await entriesOf(manager, id)).length === 8, 'the third turn ended')
  const expected: Entry[] = [
    { kind: 'user', text: 'one' },
    { kind: 'agent', text: 'echo: one' },
    { kind: 'turn', stopReason: 'end_turn' },
    { kind: 'user', text: 'die' },
    { kind: 'turn', stopReason: 'interrupted' },
    { kind: 'user', text: 'again' },
    { kind: 'agent', text: 'echo: again' },
    { kind: 'turn', stopReason: 'end_turn' },
  ]
  assert.deepEqual(await entriesOf(manager, id), expected)

  // And a server started after all that reads the same conversation from the files.
  const later = agents()
  await later.recover()
  assert.deepEqual(await entriesOf(later, id), expected)
})

function codexAgents(host: AgentHost, enabled = true, initial = 'agent', mode?: string) {
  const adapter = { argv: [process.execPath, FAKE], env: { FAKE_ACP_CODEX_MODE: initial }, mode }
  const made = new Agents(host, { codex: adapter, other: adapter }, quiet, undefined, undefined, 10, enabled)
  managers.add(made)
  return made
}

test('local Codex defaults before a first prompt, with explicit modes and other hosts left alone', async () => {
  const { root, host } = setup()
  const manager = codexAgents(host)
  const request = { kind: 'codex', cwd: root }
  const fromNuit = await manager.start({ ...request, instructions: 'test' })
  assert.equal(fromNuit.mode, 'agent-full-access')
  assert.equal(current(await manager.option(fromNuit.id, 'model', 'opus'), 'mode'), 'agent-full-access')
  const peer = await manager.start({ ...request, options: { model: 'opus' }, prompt: 'first' })
  assert.equal(peer.mode, 'agent-full-access')
  await until(async () => (await lastTurn(manager, peer.id)) === 'end_turn', 'first prompt')
  const records = fs
    .readFileSync(path.join(root, '.local/state/argus-agents', peer.id, 'in.jsonl'), 'utf8')
    .trim()
    .split('\n')
  assert.deepEqual(
    records.map((line) => JSON.parse(line).method),
    ['initialize', 'session/new', 'session/set_mode', 'session/set_config_option', 'session/prompt'],
  )
  assert.equal((await manager.start({ ...request, mode: 'workspace-write' })).mode, 'workspace-write')
  assert.equal((await manager.start({ ...request, options: { mode: 'read-only' } })).mode, 'read-only')
  assert.equal((await manager.start({ ...request, on: 'work' })).mode, 'agent')
  assert.equal((await manager.start({ ...request, kind: 'other' })).mode, 'agent')
  assert.equal((await codexAgents(host, false).start(request)).mode, 'agent')
  assert.equal(
    (await codexAgents(host, true, 'permission-profile:review').start(request)).mode,
    'permission-profile:review',
  )
  assert.equal((await codexAgents(host, true, 'agent', 'read-only').start(request)).mode, 'read-only')
})

test('a retained local Codex start with a rejected option ends before its first prompt', async () => {
  const { root, host } = setup()
  const manager = codexAgents(host)
  await assert.rejects(
    manager.start({ kind: 'codex', cwd: root, options: { unknown: 'bad' }, prompt: 'first', discardFailed: false }),
    /no option unknown/,
  )
  await until(async () => manager.list()[0]?.state === 'finished', 'failed setup ended')
  const failed = manager.list()[0]
  assert.ok(failed && failed.error?.includes('no option unknown'))
  assert.deepEqual(await entriesOf(manager, failed.id), [])
})

test('Codex restores the last selected mode and session on resume, without changing a live agent on recovery', async () => {
  const { root, host } = setup()
  const manager = codexAgents(host)
  const { id, sessionId } = await manager.start({ kind: 'codex', cwd: root, prompt: 'first' })
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'first turn')
  const entries = await entriesOf(manager, id)
  await manager.kill(id)
  await until(async () => (await manager.get(id)).agent.state === 'finished', 'first exit')
  const resumed = await manager.resume(id)
  assert.equal(resumed.mode, 'agent-full-access')
  assert.equal(resumed.sessionId, sessionId)
  assert.deepEqual(await entriesOf(manager, id), entries)
  assert.equal((await manager.option(id, 'mode', 'workspace-write')).mode, 'workspace-write')
  manager.close()
  const reattached = codexAgents(host)
  await reattached.recover()
  assert.equal((await reattached.get(id)).agent.mode, 'workspace-write')
  await reattached.kill(id)
  await until(async () => (await reattached.get(id)).agent.state === 'finished', 'second exit')
  assert.equal((await reattached.resume(id)).mode, 'workspace-write')
  assert.equal((await reattached.mode(id, 'read-only')).mode, 'read-only')
  assert.deepEqual(await entriesOf(reattached, id), entries)
})

test('enabling the local default never upgrades an older Codex session', async () => {
  const { root, host } = setup()
  const previous = codexAgents(host, false)
  const { id } = await previous.start({ kind: 'codex', cwd: root })
  previous.close()
  const now = codexAgents(host)
  await now.recover()
  assert.equal((await now.get(id)).agent.mode, 'agent')
  await now.kill(id)
  await until(async () => (await now.get(id)).agent.state === 'finished', 'the old session exited')
  assert.equal((await now.resume(id)).mode, 'agent')
})

test('an agent in an hvm workspace: hvm exec carries the adapter there, and a restart and a resume keep the workspace', async () => {
  const { host, root, agents } = setup()
  // hvm as the module calls it: exec --stdin NAME -- CMD..., the command run here on this machine.
  const bin = path.join(root, 'bin')
  const guest = path.join(root, 'guest')
  const calls = path.join(root, 'hvm.log')
  fs.mkdirSync(bin)
  // The agent's folder is not there: the start makes it.
  fs.writeFileSync(
    path.join(bin, 'hvm'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >>"${calls}"\n[ "$1 $2 $4" = "exec --stdin --" ] || exit 2\nshift 4\nexec "$@"\n`,
    { mode: 0o755 },
  )
  const before = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${before ?? ''}`
  try {
    const manager = agents()
    // The kind's own environment reaches the adapter through env(1): this one makes the fake take no steering.
    const started = await manager.start({ kind: 'plain', cwd: guest, workspace: 'box' })
    const { id } = started
    assert.equal(started.workspace, 'box')
    assert.equal(started.cwd, guest)
    assert.ok(fs.statSync(guest).isDirectory(), 'the agent folder was made')
    // The terminal itself is on the host, in the home folder: the agent's folder may not exist there.
    assert.equal(host.children.get(started.terminal)?.facts.cwd, await host.home(undefined))
    const node = process.execPath
    assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [
      `exec --stdin box -- sh -c ${IN_FOLDER} ${guest} env FAKE_ACP_PLAIN=1 ${node} ${FAKE}`,
    ])
    await manager.prompt(id, 'one')
    await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the first turn ended')

    const later = agents()
    await later.recover()
    const found = (await later.get(id)).agent
    assert.equal(found.workspace, 'box')
    assert.equal(found.cwd, guest)

    await later.kill(id)
    await until(async () => (await later.get(id)).agent.state === 'finished', 'the agent ended')
    const resumed = await later.resume(id)
    assert.equal(resumed.workspace, 'box')
    assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 2)
    const isolated = await codexAgents(host).start({ kind: 'codex', cwd: guest, workspace: 'box' })
    assert.equal(isolated.mode, 'agent')
    await later.prompt(id, 'two')
    await until(async () => (await lastTurn(later, id)) === 'end_turn', 'the second turn ended')
    assert.deepEqual((await entriesOf(later, id)).at(-2), { kind: 'agent', text: 'echo: two' })
  } finally {
    process.env.PATH = before
  }
})

test('a fresh agent gets a workspace of its own: hvm apply makes it from the spec of its kind, then the agent starts in it', async () => {
  const { host, root } = setup()
  const bin = path.join(root, 'bin')
  const calls = path.join(root, 'hvm.log')
  fs.mkdirSync(bin)
  // hvm: apply only says what it was asked (a spec that is not there fails as hvm does); exec runs in DIR here.
  fs.writeFileSync(
    path.join(bin, 'hvm'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >>"${calls}"\ncase "$1" in\napply) [ "$3" != /gone/hvm.yaml ] || { echo 'hvm: open /gone/hvm.yaml: no such file' >&2; exit 1; } ;;\nexec) shift 4; exec "$@" ;;\n*) exit 2 ;;\nesac\n`,
    { mode: 0o755 },
  )
  const before = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${before ?? ''}`
  try {
    const manager = new Agents(
      host,
      {
        fake: { argv: [process.execPath, FAKE], spec: '/specs/fake/hvm.yaml', cwd: root },
        lost: { argv: [process.execPath, FAKE], spec: '/gone/hvm.yaml' },
        plain: { argv: [process.execPath, FAKE] },
      },
      quiet,
    )
    managers.add(manager)
    assert.deepEqual(manager.places(), {
      fake: { cwd: root, spec: '/specs/fake/hvm.yaml' },
      lost: { spec: '/gone/hvm.yaml' },
    })

    const started = await manager.start({ kind: 'fake', cwd: root, fresh: true })
    const workspace = `fake-${started.id.slice(1)}`
    assert.equal(started.workspace, workspace)
    assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [
      `apply -f /specs/fake/hvm.yaml --name ${workspace}`,
      `exec --stdin ${workspace} -- sh -c ${IN_FOLDER} ${root} ${process.execPath} ${FAKE}`,
    ])
    await manager.prompt(started.id, 'one')
    await until(async () => (await lastTurn(manager, started.id)) === 'end_turn', 'the turn ended')

    // What cannot be: no spec to make it from, a workspace named as well, an apply hvm refuses (its words in the error).
    await assert.rejects(manager.start({ kind: 'plain', cwd: root, fresh: true }), { code: 'TERMINALS_AGENT_PLACE' })
    await assert.rejects(manager.start({ kind: 'fake', cwd: root, fresh: true, workspace: 'box' }), {
      code: 'TERMINALS_AGENT_PLACE',
    })
    await assert.rejects(manager.start({ kind: 'lost', cwd: root, fresh: true }), (err: any) => {
      assert.equal(err.code, 'TERMINALS_WORKSPACE_FAILED')
      assert.match(err.message, /hvm apply -f \/gone\/hvm.yaml --name lost-[0-9a-f]{8} failed \(1\): hvm: open/)
      return true
    })
    assert.equal(manager.list().length, 1)
  } finally {
    process.env.PATH = before
  }
})

test('instructions join the system prompt, and stay with the agent when it is resumed', async () => {
  const { root, agents } = setup()
  const manager = agents()
  manager.serveMcp(Object.assign(async () => ({}), { instructions: async () => ' Ask the operator.' }))
  const { id } = await manager.start({ kind: 'tools', cwd: root, instructions: 'Answer in a2ui blocks.' })
  await manager.prompt(id, 'instructions?')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the first turn ended')
  assert.deepEqual((await entriesOf(manager, id)).at(1), {
    kind: 'agent',
    text: 'append: Answer in a2ui blocks. Ask the operator.',
  })
  await manager.kill(id)
  await until(async () => (await manager.get(id)).agent.state === 'finished', 'the agent ended')
  await manager.resume(id)
  await manager.prompt(id, 'instructions again?')
  await until(async () => (await entriesOf(manager, id)).length === 6, 'the second turn ended')
  assert.deepEqual((await entriesOf(manager, id)).at(4), {
    kind: 'agent',
    text: 'append: Answer in a2ui blocks. Ask the operator.',
  })
})

test('a search finds entries in every conversation, finished ones too, with the words around them', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const first = await manager.start({ kind: 'fake', cwd: root, name: 'first' })
  await manager.prompt(first.id, 'Миграция базы billing')
  await until(async () => (await lastTurn(manager, first.id)) === 'end_turn', 'the first turn ended')
  await manager.kill(first.id)
  await until(async () => (await manager.get(first.id)).agent.state === 'finished', 'first ended')
  const second = await manager.start({ kind: 'fake', cwd: root, name: 'second' })
  await manager.prompt(second.id, `${'x'.repeat(60)} the MIGRATION plan`)
  await until(async () => (await lastTurn(manager, second.id)) === 'end_turn', 'the second turn ended')

  // A server started afresh still finds the finished agent's words in its files.
  const later = agents()
  await later.recover()
  const hits = await later.search('миграция')
  assert.deepEqual(
    hits.map((h) => [h.name, h.index, h.kind]),
    [
      ['first', 1, 'agent'],
      ['first', 0, 'user'],
    ],
  )
  const [plan] = await later.search('migration', 1)
  assert.ok(plan !== undefined)
  assert.equal(plan.name, 'second')
  assert.ok(plan.text.startsWith('…'))
  assert.match(plan.text, /MIGRATION plan/)
})

// The current value of one of an agent's settings.
const current = (view: { options: unknown[] }, id: string) =>
  (view.options as { id: string; currentValue: unknown }[]).find((o) => o.id === id)?.currentValue

const choices = (view: { options: unknown[] }) =>
  (view.options as { id: string; options: unknown[] }[]).find((o) => o.id === 'model')?.options

test('settings: options given at the start are set, and agent.option changes one', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const started = await manager.start({ kind: 'fake', cwd: root, options: { model: 'opus' } })
  assert.equal(current(started, 'model'), 'opus')
  assert.equal(current(started, 'effort'), 'high')
  const changed = await manager.option(started.id, 'effort', 'max')
  assert.equal(current(changed, 'effort'), 'max')
  await assert.rejects(manager.option(started.id, 'nope', 'x'), { code: 'TERMINALS_AGENT_ERROR' })
})

test("settings: a kind's own models are added to the choices of the model setting, and the agent takes one", async () => {
  const { host, root } = setup()
  const manager = new Agents(
    host,
    {
      fake: { argv: [process.execPath, FAKE] },
      more: {
        argv: [process.execPath, FAKE],
        models: [
          { value: 'opus' },
          { value: 'big-one', name: 'Big one', description: 'The largest' },
          { value: 'plain-id' },
        ],
      },
    },
    quiet,
  )
  managers.add(manager)
  // Models are no place of a kind.
  assert.deepEqual(manager.places(), {})
  const own = [
    { value: 'default', name: 'Default' },
    { value: 'opus', name: 'Opus' },
    { value: 'sonnet', name: 'Sonnet' },
  ]
  const started = await manager.start({ kind: 'more', cwd: root })
  // After the agent's own, one it lists already not twice, a name of its own or the value.
  const all = [
    ...own,
    { value: 'big-one', name: 'Big one', description: 'The largest' },
    { value: 'plain-id', name: 'plain-id' },
  ]
  assert.deepEqual(choices(started), all)
  const changed = await manager.option(started.id, 'model', 'big-one')
  assert.equal(current(changed, 'model'), 'big-one')
  assert.deepEqual(choices(changed), all)
  // The other settings are as the agent gave them, and a kind without models has the agent's list.
  assert.equal(current(changed, 'effort'), 'high')
  assert.deepEqual(choices(await manager.start({ kind: 'fake', cwd: root })), own)
})

test('what an agent left in the background shows while it is not busy, till the task ends; the files give the same', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  assert.deepEqual((await manager.get(id)).agent.background, [])
  const seen: number[] = []
  manager.subscribe((event) => {
    if (event.type === 'agent' && event.agent.id === id && seen.at(-1) !== event.agent.background.length)
      seen.push(event.agent.background.length)
  })
  // A task that stays: the turn ends, the agent is not busy, and the task is there with the call it came from.
  await manager.prompt(id, 'background kept')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  const { agent } = await manager.get(id)
  assert.equal(agent.busy, false)
  const [task] = agent.background
  assert.deepEqual(agent.background, [
    { id: 'b1', type: 'local_bash', title: 'Sleep, then say so', call: 'toolu_bg', since: task?.since },
  ])
  assert.ok(!Number.isNaN(Date.parse(task?.since ?? '')))
  assert.deepEqual(seen, [0, 1])

  // A restart of the server reads the same from the files, with the time it was first seen.
  const again = agents()
  await again.recover()
  assert.deepEqual((await again.get(id)).agent.background, agent.background)

  // The start may come before the list; and when the task ends the list is empty and the agent begins a turn by itself.
  await again.prompt(id, 'background start first')
  await until(async () => (await lastTurn(again, id)) === 'end_turn', 'the second turn ended')
  assert.deepEqual(
    (await again.get(id)).agent.background.map((one) => [one.id, one.call, one.since]),
    [['b1', 'toolu_bg', task?.since]],
  )
  await until(async () => (await again.get(id)).agent.background.length === 0, 'the task ended')
  await until(async () => said((await entriesOf(again, id)).at(-2)) === 'the task ended', 'the agent said so by itself')

  // An agent that ends takes its tasks with it, and the next run of its program begins with none.
  await again.prompt(id, 'background kept, once more')
  await until(async () => (await again.get(id)).agent.background.length === 1, 'a task is there again')
  await again.kill(id)
  await until(async () => (await again.get(id)).agent.state === 'finished', 'the agent ended')
  assert.deepEqual((await again.get(id)).agent.background, [])
  assert.deepEqual((await again.resume(id)).background, [])
  const third = agents()
  await third.recover()
  assert.deepEqual((await third.get(id)).agent.background, [])
})

test("an agent's name is free: its terminal gets the nearest name herdr-core takes, the agent keeps its own", async () => {
  const { host, root, agents } = setup()
  const manager = agents()
  const named = async (name: string) => {
    const agent = await manager.start({ kind: 'fake', cwd: root, name })
    assert.equal(agent.name, name)
    return host.children.get(agent.terminal)?.facts.name
  }
  assert.equal(await named('Runshield'), 'runshield')
  assert.equal(await named('  My agent, №2!  '), 'my-agent-2')
  assert.match((await named('отчёт')) ?? '', /^agent-a[0-9a-f]{8}$/)
  assert.match((await named('T7')) ?? '', /^agent-a[0-9a-f]{8}$/)
  assert.equal(await named('x'.repeat(40)), 'x'.repeat(32))
  // And a restart finds the agent under its own name, from the label.
  const later = agents()
  await later.recover()
  assert.ok(later.list().some((agent) => agent.name === 'Runshield'))
})

test('a rename is announced, outlives a restart of the server, and names the terminal of a resumed agent', async () => {
  const { root, agents, host } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root, name: 'first' })
  const events: AgentEvent[] = []
  manager.subscribe((event) => events.push(event))
  const renamed = await manager.rename(id, 'billing migration')
  assert.equal(renamed.name, 'billing migration')
  assert.ok(events.some((e) => e.type === 'agent' && e.agent.name === 'billing migration'))
  await assert.rejects(manager.rename('nobody', 'x'), { code: 'TERMINALS_AGENT_NOT_FOUND' })

  const later = agents()
  await later.recover()
  assert.equal((await later.get(id)).agent.name, 'billing migration')

  await later.kill(id)
  await until(async () => (await later.get(id)).agent.state === 'finished', 'the agent ended')
  await later.rename(id, 'billing, done')
  await later.resume(id)
  const terminal = (await later.get(id)).agent.terminal
  assert.equal(host.children.get(terminal)?.facts.name, 'billing-done')
  assert.equal((await later.get(id)).agent.name, 'billing, done')
})

test('pictures go with a prompt to an agent that takes them; the entry keeps their type and size', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id, images } = await manager.start({ kind: 'fake', cwd: root })
  assert.equal(images, true)
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg=='
  await assert.rejects(manager.prompt(id, ''), { code: 'TERMINALS_AGENT_EMPTY' })
  await manager.prompt(id, 'what is this?', [{ mimeType: 'image/png', data: png }])
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  const expected: Entry[] = [
    { kind: 'user', text: 'what is this?', images: [{ mimeType: 'image/png', bytes: 70 }] },
    { kind: 'agent', text: 'echo: [image/png]what is this?' },
    { kind: 'turn', stopReason: 'end_turn' },
  ]
  assert.deepEqual(await entriesOf(manager, id), expected)
  // Only a picture, no words.
  await manager.prompt(id, '', [{ mimeType: 'image/jpeg', data: png }])
  await until(async () => (await entriesOf(manager, id)).length === 6, 'the second turn ended')
  assert.deepEqual((await entriesOf(manager, id)).at(3), {
    kind: 'user',
    text: '',
    images: [{ mimeType: 'image/jpeg', bytes: 70 }],
  })

  // The prompt's picture is not in its entry; agent.image gives it, by the entry's index.
  assert.ok(!JSON.stringify(await entriesOf(manager, id)).includes(png))
  assert.deepEqual(await manager.image(id, 0, 0), { mimeType: 'image/png', data: png })
  assert.deepEqual(await manager.image(id, 3, 0), { mimeType: 'image/jpeg', data: png })
  await assert.rejects(manager.image(id, 3, 1), { code: 'TERMINALS_IMAGE_NOT_FOUND' })

  // Rebuilt from the files, as after a server restart: the same entries and pictures, and it still takes pictures.
  const again = agents()
  await again.recover()
  const { agent } = await again.get(id)
  assert.equal(agent.images, true)
  assert.deepEqual((await entriesOf(again, id)).slice(0, 3), expected)
  assert.deepEqual(await again.image(id, 3, 0), { mimeType: 'image/jpeg', data: png })
})

test('files go with a prompt as embedded resources; the entry keeps their name, type and size', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id, files } = await manager.start({ kind: 'fake', cwd: root })
  assert.equal(files, true)
  await manager.prompt(
    id,
    'read these',
    [],
    [
      { uri: 'file:///Users/me/notes%20today.md', mimeType: 'text/markdown', text: '# Привет' },
      {
        uri: 'file:///Users/me/spec.pdf',
        mimeType: 'application/pdf',
        data: Buffer.from('%PDF-1.7').toString('base64'),
      },
    ],
  )
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  const expected: Entry[] = [
    {
      kind: 'user',
      text: 'read these',
      files: [
        { name: 'notes today.md', mimeType: 'text/markdown', bytes: 14 },
        { name: 'spec.pdf', mimeType: 'application/pdf', bytes: 8 },
      ],
    },
    {
      kind: 'agent',
      text: 'echo: [file:///Users/me/notes%20today.md: # Привет][file:///Users/me/spec.pdf: 8 bytes]read these',
    },
    { kind: 'turn', stopReason: 'end_turn' },
  ]
  assert.deepEqual(await entriesOf(manager, id), expected)
  const again = agents()
  await again.recover()
  assert.deepEqual(await entriesOf(again, id), expected)
})

test('an agent that takes neither pictures nor files refuses them', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const plain = await manager.start({ kind: 'plain', cwd: root })
  assert.equal(plain.images, false)
  assert.equal(plain.files, false)
  await assert.rejects(manager.prompt(plain.id, 'x', [{ mimeType: 'image/png', data: 'AA==' }]), {
    code: 'TERMINALS_AGENT_NO_IMAGES',
  })
  await assert.rejects(
    manager.prompt(plain.id, 'x', [], [{ uri: 'file:///a.txt', mimeType: 'text/plain', text: 'a' }]),
    { code: 'TERMINALS_AGENT_NO_FILES' },
  )
})

// Entries as JSON gives them, the tools' input left out.
const withoutInput = (entries: Entry[]): unknown =>
  JSON.parse(JSON.stringify(entries.map((e) => (e.kind === 'tool' ? { ...e, input: undefined } : e))))

test("a subagent: its calls and words carry its Agent call, apart from the agent's words; listed while at work", async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  await manager.prompt(id, 'subagent')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  const expected = [
    { kind: 'user', text: 'subagent' },
    { kind: 'agent', text: 'sending an explorer' },
    {
      kind: 'tool',
      id: 'tcA',
      title: 'look around',
      name: 'Agent',
      subagent: 'Explore',
      tool: 'think',
      status: 'completed',
    },
    {
      kind: 'tool',
      id: 'tcB',
      title: 'grep Invoice',
      name: 'Grep',
      parent: 'tcA',
      tool: 'search',
      status: 'completed',
    },
    { kind: 'agent', text: 'found 3 places', parent: 'tcA' },
    { kind: 'agent', text: ' (waiting)done' },
    { kind: 'turn', stopReason: 'end_turn' },
  ]
  assert.deepEqual(withoutInput(await entriesOf(manager, id)), expected)
  assert.deepEqual((await manager.get(id)).agent.subagents, [])
  // The same from the files, as after a restart.
  const again = agents()
  await again.recover()
  assert.deepEqual(withoutInput(await entriesOf(again, id)), expected)

  // At work: listed; a cancelled turn leaves none.
  await again.prompt(id, 'subagent slow')
  await until(async () => (await again.get(id)).agent.subagents.length === 1, 'the subagent at work')
  assert.deepEqual((await again.get(id)).agent.subagents, [
    { id: 'tcA', type: 'Explore', title: 'look around', status: 'in_progress' },
  ])
  again.cancel(id)
  await until(async () => (await lastTurn(again, id)) === 'cancelled', 'the turn cancelled')
  assert.deepEqual((await again.get(id)).agent.subagents, [])
})

test("a tool call's picture is kept out of its entry, which says its type and size; agent.image gives it", async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  await manager.prompt(id, 'screenshot')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg=='
  const check = async (from: Agents) => {
    const entries = await entriesOf(from, id)
    assert.deepEqual(entries[1], {
      kind: 'tool',
      id: 'tcS',
      title: 'Read shot.png',
      name: 'Read',
      tool: 'read',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'a picture' } },
        { type: 'content', content: { type: 'image', mimeType: 'image/png', bytes: 70 } },
      ],
      images: [{ mimeType: 'image/png', bytes: 70 }],
    })
    assert.ok(!JSON.stringify(entries).includes(png))
    assert.deepEqual(await from.image(id, 1, 0), { mimeType: 'image/png', data: png })
    await assert.rejects(from.image(id, 1, 1), { code: 'TERMINALS_IMAGE_NOT_FOUND' })
    await assert.rejects(from.image(id, 0, 0), { code: 'TERMINALS_IMAGE_NOT_FOUND' })
  }
  await check(manager)
  // The picture is a file beside out.jsonl, not base64 in it.
  const dir = path.join(root, '.local', 'state', 'argus-agents', id)
  assert.ok(!fs.readFileSync(path.join(dir, 'out.jsonl'), 'utf8').includes(png))
  assert.deepEqual(
    fs.readdirSync(path.join(dir, 'pictures')).map((name) => path.extname(name)),
    ['.png'],
  )
  // The same from the files, as after a restart.
  const again = agents()
  await again.recover()
  await check(again)
})

// What an entry says, when it is one that says something.
const said = (entry: Entry | undefined): string | undefined =>
  entry !== undefined && 'text' in entry ? entry.text : undefined

test("MCP over ACP: a session opened while a module serves is told of Argus's server; its requests reach the handler", async () => {
  const { root, agents } = setup()
  const manager = agents()
  const calls: { agent: string; message: Record<string, unknown> }[] = []
  // Without a handler, or with an adapter that takes no servers over ACP, the session gets none.
  const before = await manager.start({ kind: 'tools', cwd: root })
  await manager.prompt(before.id, 'mcp please')
  await until(async () => (await lastTurn(manager, before.id)) === 'end_turn', 'the first turn ended')
  assert.equal(said((await entriesOf(manager, before.id)).at(1)), 'no mcp')
  assert.equal(before.mcp, true)

  const stop = manager.serveMcp(async ({ agent, message }) => {
    calls.push({ agent: agent.id, message })
    return { result: { content: [{ type: 'text', text: `hello ${agent.name}` }] } }
  })
  const plain = await manager.start({ kind: 'plain', cwd: root })
  assert.equal(plain.mcp, false)
  await manager.prompt(plain.id, 'mcp please')
  await until(async () => (await lastTurn(manager, plain.id)) === 'end_turn', 'the plain turn ended')
  assert.equal(said((await entriesOf(manager, plain.id)).at(1)), 'no mcp')

  const { id, name } = await manager.start({ kind: 'tools', cwd: root, name: 'helper' })
  await manager.prompt(id, 'mcp please')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the tools turn ended')
  assert.equal(
    said((await entriesOf(manager, id)).at(1)),
    `mcp: {"result":{"content":[{"type":"text","text":"hello ${name}"}]}}`,
  )
  const [call, ...more] = calls
  assert.ok(call !== undefined)
  assert.equal(more.length, 0)
  assert.equal(call.agent, id)
  assert.deepEqual(
    { ...call.message, sessionId: undefined },
    {
      serverId: 'argus',
      requestId: 'q1',
      method: 'tools/call',
      params: {
        name: 'echo',
        arguments: { said: 'mcp please' },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      },
      sessionId: undefined,
    },
  )
  // A handler that throws gives the agent an error, and the turn goes on.
  stop()
  const failing = manager.serveMcp(async () => {
    throw new Error('broken')
  })
  const again = await manager.start({ kind: 'tools', cwd: root })
  await manager.prompt(again.id, 'mcp please')
  await until(async () => (await lastTurn(manager, again.id)) === 'end_turn', 'the failing turn ended')
  assert.equal(
    said((await entriesOf(manager, again.id)).at(1)),
    'mcp: {"code":-32603,"message":"the MCP request failed"}',
  )
  failing()
})

test('an agent that ends while its MCP request is served: the answer is dropped, and nothing is thrown', async () => {
  const { root, agents } = setup()
  const manager = agents()
  // A handler that answers when the test lets it, as a slow tool does.
  let release: ((outcome: Record<string, unknown>) => void) | undefined
  let asked = false
  const stop = manager.serveMcp(
    () =>
      new Promise((resolve) => {
        asked = true
        release = resolve
      }),
  )
  const { id } = await manager.start({ kind: 'tools', cwd: root })
  await manager.prompt(id, 'mcp please')
  await until(async () => asked, 'the request reached the handler')
  // The agent goes away meanwhile: killed here; a herdr-core lost when a laptop sleeps does the same to every agent.
  await manager.kill(id)
  await until(async () => (await manager.get(id)).agent.state === 'finished', 'the agent ended')
  // A rejection nobody takes stops the whole server (close-with-grace): there must be none.
  const rejections: unknown[] = []
  const onRejection = (reason: unknown) => {
    rejections.push(reason)
  }
  process.on('unhandledRejection', onRejection)
  release?.({ result: { content: [] } })
  await new Promise((resolve) => setTimeout(resolve, 100))
  process.off('unhandledRejection', onRejection)
  assert.deepEqual(rejections, [])
  stop()
})

test('commands: the slash commands the agent announces, with their hints', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const started = await manager.start({ kind: 'fake', cwd: root })
  await until(async () => (await manager.get(started.id)).agent.commands.length > 0, 'the commands')
  assert.deepEqual((await manager.get(started.id)).agent.commands, [
    { name: 'compact', description: 'Clear the history but keep a summary', hint: 'what to keep' },
    { name: 'review', description: 'Review the changes' },
  ])
  // Rebuilt from the files, as after a server restart.
  const again = agents()
  await again.recover()
  assert.equal((await again.get(started.id)).agent.commands.length, 2)
})

test('the routes: the kinds, and refusals in Fastify’s shape', async () => {
  fs.mkdirSync(TMP, { recursive: true })
  const fake: FakeHc = await fakeHc(path.join(fs.mkdtempSync(path.join(TMP, 'hc-')), 'hc.sock'))
  const app: FastifyInstance = await buildServer({
    config: testConfig({
      modulesDir: path.join(import.meta.dirname, '..', '..'),
      modules: onlyModules(path.join(import.meta.dirname, '..', '..'), {
        terminals: { socket: fake.socket, reconnectMs: 100 },
      }),
    }),
    token: TOKEN,
  })
  try {
    const post = (method: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: `/api/terminals/${method}`, headers: auth, payload })
    const updates = await app.inject({ method: 'GET', url: '/api/terminals/runtime.updates', headers: auth })
    assert.equal(updates.statusCode, 200)
    assert.deepEqual(updates.json(), { runtimes: [] })
    const update = { agent: 'missing', terminal: 't1', to: { client: '1.2.3', acp: '0.3.2' } }
    assert.equal((await post('runtime.update', update)).statusCode, 404)
    assert.equal((await post('runtime.update', { ...update, action: 'current' })).statusCode, 400)
    assert.equal((await post('runtime.update', { ...update, action: 'restart' })).statusCode, 404)
    assert.equal((await post('runtime.update', { ...update, to: { client: 'latest', acp: '0.3.2' } })).statusCode, 400)
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/terminals/runtime.update', payload: update })).statusCode,
      401,
    )
    const list = await post('agent.list', {})
    assert.equal(list.statusCode, 200)
    assert.deepEqual(list.json(), { agents: [], kinds: ['claude', 'codex', 'grok', 'pi'], places: {} })
    const missing = await post('agent.get', { agent: 'nobody' })
    assert.equal(missing.statusCode, 404)
    assert.deepEqual(missing.json(), {
      statusCode: 404,
      code: 'TERMINALS_AGENT_NOT_FOUND',
      error: 'Not Found',
      message: 'no agent "nobody"',
    })
    const kind = await post('agent.start', { kind: 'nope', cwd: '/tmp' })
    assert.equal(kind.statusCode, 400)
    assert.equal(kind.json().code, 'TERMINALS_AGENT_KIND')
    const empty = await post('agent.prompt', { agent: 'a', text: '' })
    assert.equal(empty.statusCode, 400)
    assert.equal(empty.json().code, 'TERMINALS_AGENT_EMPTY')
    // A screenshot is larger than Fastify's 1 MB a body may have by default: it reaches the agents.
    const big = await post('agent.prompt', {
      agent: 'nobody',
      text: '',
      images: [{ mimeType: 'image/png', data: 'A'.repeat(4 << 20) }],
    })
    assert.equal(big.statusCode, 404)
    const gif = await post('agent.prompt', {
      agent: 'nobody',
      text: 'x',
      images: [{ mimeType: 'image/bmp', data: 'A' }],
    })
    assert.equal(gif.statusCode, 400)
    const picture = await post('agent.image', { agent: 'nobody', index: 0 })
    assert.equal(picture.statusCode, 404)
    assert.equal(picture.json().code, 'TERMINALS_AGENT_NOT_FOUND')
  } finally {
    await app.close()
    await fake.close()
  }
})

test('a finished agent removed is forgotten with its files', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  await manager.prompt(id, 'die')
  await until(async () => (await manager.get(id)).agent.state === 'finished', 'the agent ended')
  const dir = path.join(root, '.local', 'state', 'argus-agents', id)
  assert.ok(fs.existsSync(path.join(dir, 'out.jsonl')))
  await manager.remove(id)
  assert.equal(fs.existsSync(dir), false)
  assert.deepEqual(
    manager.list().map((a) => a.id),
    [],
  )
})

test('whoever asks for an agent while its files are read waits for all of them', async () => {
  const { root, agents } = setup()
  const first = agents()
  const { id } = await first.start({ kind: 'fake', cwd: root })
  await first.prompt(id, 'die')
  await until(async () => (await first.get(id)).agent.state === 'finished', 'the agent ended')
  const whole = (await first.get(id)).entries.length
  assert.ok(whole > 0)
  first.close()

  // The server comes back: two clients ask at once, and the second is not answered with what was read so far.
  const second = agents()
  await second.recover()
  const [one, two] = await Promise.all([second.get(id), second.get(id)])
  assert.equal(one.entries.length, whole)
  assert.equal(two.entries.length, whole)
})

test('after a restart every agent is listed before the first of them is read', async () => {
  const { root, agents } = setup()
  const first = agents()
  const a = await first.start({ kind: 'fake', cwd: root })
  const b = await first.start({ kind: 'fake', cwd: root })
  first.close()

  const second = agents()
  const recovering = second.recover()
  await until(async () => second.list().length > 0, 'the agents were found')
  assert.deepEqual(
    second
      .list()
      .map((agent) => agent.id)
      .toSorted(),
    [a.id, b.id].toSorted(),
  )
  await recovering
})

// A session/update line as an agent writes it.
const update = (u: Record<string, unknown>) =>
  JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: u } })

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

test('every entry says when it began: in order, the same after it changes, and after a restart of the server', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  const before = new Date().toISOString()
  await manager.prompt(id, 'permission please')
  // The call waits to be allowed: its time is taken now, and compared once it is done.
  await until(async () => (await manager.get(id)).agent.pending.length === 1, 'the permission was asked')
  const early = toolOf((await manager.get(id)).entries)?.at
  await new Promise((resolve) => setTimeout(resolve, 20))
  manager.decide(id, '#901', 'allow')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  const { entries } = await manager.get(id)
  const times = entries.map((entry) => entry.at ?? '')
  for (const at of times) assert.match(at, ISO)
  assert.deepEqual(times, times.toSorted())
  assert.ok((times[0] ?? '') >= before)
  const call = toolOf(entries)
  assert.equal(call?.kind === 'tool' ? call.status : undefined, 'completed')
  assert.equal(call?.at, early)

  // A server started later reads the same times from the files.
  const later = agents()
  await later.recover()
  assert.deepEqual(
    (await later.get(id)).entries.map((entry) => entry.at),
    times,
  )
})

test('out.jsonl is written slimmer: pictures to files (one per picture), what is never read left out', async () => {
  assert.ok(!OUT_FILTER.includes("'"), 'the filter goes between single quotes in the script')
  fs.mkdirSync(TMP, { recursive: true })
  const dir = fs.mkdtempSync(path.join(TMP, 'filter-'))
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg=='
  const picture = { type: 'content', content: { type: 'image', mimeType: 'image/png', data: png } }
  const lines = [
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      rawOutput: 'the output again',
      content: [picture],
      _meta: { claudeCode: { toolName: 'Read', toolResponse: { the: 'output, once more' } } },
    }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', content: [picture] }),
    'not json',
    JSON.stringify({ jsonrpc: '2.0', id: '1', result: { stopReason: 'end_turn' } }),
  ]
  const ran = spawnSync(process.execPath, ['-e', OUT_FILTER, dir], { input: `${lines.join('\n')}\n` })
  assert.equal(ran.status, 0, ran.stderr.toString())
  const written = fs.readFileSync(path.join(dir, 'out.jsonl'), 'utf8')
  assert.equal(ran.stdout.toString(), written)
  const [first, second, plain, answer] = written
    .trimEnd()
    .split('\n')
    .map((line) => line)
  const files = fs.readdirSync(path.join(dir, 'pictures'))
  assert.equal(files.length, 1)
  const kept = {
    type: 'content',
    content: {
      type: 'image',
      mimeType: 'image/png',
      data: '',
      uri: `file://${path.join(dir, 'pictures', files[0] ?? '')}`,
      _meta: { argus: { bytes: 70 } },
    },
  }
  assert.deepEqual(JSON.parse(first ?? '').params.update, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 't1',
    content: [kept],
    _meta: { claudeCode: { toolName: 'Read' } },
  })
  assert.deepEqual(JSON.parse(second ?? '').params.update.content, [kept])
  assert.equal(plain, 'not json')
  // A line that is an object says when it was written, and is otherwise as it came.
  const { _at: stamp, ...came } = JSON.parse(answer ?? '')
  assert.match(stamp, ISO)
  assert.deepEqual(came, JSON.parse(lines[3] ?? ''))
  assert.match(JSON.parse(first ?? '')._at, ISO)
  assert.equal(fs.readFileSync(path.join(dir, 'pictures', files[0] ?? '')).toString('base64'), png)
})

test('the places: the kinds whose settings name a workspace, a folder or a mode, and no other', () => {
  const made = new Agents(
    localHost(fs.mkdtempSync(path.join(TMP, 'places-'))),
    {
      plain: { argv: ['x'] },
      guest: { argv: ['x'], workspace: 'box', cwd: '/root/app', mode: 'auto' },
      folder: { argv: ['x'], cwd: '/srv/app' },
    },
    quiet,
  )
  assert.deepEqual(made.places(), {
    guest: { workspace: 'box', cwd: '/root/app', mode: 'auto' },
    folder: { cwd: '/srv/app' },
  })
})

test('a kind with a mode of its own: its agents start in it, a start names another, and one it cannot be put in is ended', async () => {
  const { host, root } = setup()
  const made = new Agents(
    host,
    {
      free: { argv: [process.execPath, FAKE], mode: 'auto' },
      wrong: { argv: [process.execPath, FAKE], mode: 'nothing-asked' },
      out: { argv: [process.execPath, FAKE], env: { FAKE_ACP_LOGGED_OUT: '1' } },
      missing: { argv: ['no-such-acp-adapter'] },
    },
    quiet,
  )
  managers.add(made)
  assert.equal((await made.start({ kind: 'free', cwd: root })).mode, 'auto')
  assert.equal((await made.start({ kind: 'free', cwd: root, mode: 'default' })).mode, 'default')
  const removed: string[] = []
  made.subscribe((event) => {
    if (event.type === 'removed') removed.push(event.agent)
  })
  const before = made.list().length
  // Not left running in a mode nobody chose, and not left at all: the error is all there is of it.
  await assert.rejects(
    made.start({ kind: 'wrong', cwd: root }),
    /mode "nothing-asked" of the kind "wrong" could not be set: the agent offers default, auto/,
  )
  assert.equal(made.list().length, before)
  assert.equal(removed.length, 1)
  // No login where it runs: said so, and where; not left either.
  await assert.rejects(made.start({ kind: 'out', cwd: root }), (err: unknown) => {
    assert.ok(err instanceof Error && 'code' in err && err.code === 'TERMINALS_AGENT_LOGIN')
    assert.match(err.message, /^Authentication required: the out agent is not logged in on the server's machine\./)
    return true
  })
  assert.equal(made.list().length, before)
  // A program that is not there (a kind started in a workspace whose image lacks it): its stderr says so.
  await assert.rejects(made.start({ kind: 'missing', cwd: root }), (err: unknown) => {
    assert.ok(err instanceof Error && 'code' in err && err.code === 'TERMINALS_AGENT_FAILED')
    assert.match(err.message, /^the agent's program exited before it answered: .*no-such-acp-adapter/)
    return true
  })
  assert.equal(made.list().length, before)
  // Asked to, a failed one stays, finished, with its error.
  await assert.rejects(made.start({ kind: 'wrong', cwd: root, discardFailed: false }), /could not be set/)
  const left = made.list().find((agent) => agent.kind === 'wrong')
  assert.ok(left !== undefined && (left.state === 'finished' || left.error !== undefined))
})

test('waiting: a turn that ended unseen, a permission asked; seeing it ends the wait, a snooze puts it off, a restart keeps both', async () => {
  const { root, agents } = setup()
  const first = agents()
  const { id, seen } = await first.start({ kind: 'fake', cwd: root, mode: 'auto' })
  assert.equal(seen, 0)
  assert.equal(first.list()[0]?.waiting, undefined, 'a new agent waits for nothing')

  // A prompt is a reading of what came before it; the turn it starts ends unseen.
  await first.prompt(id, 'hello')
  assert.equal((await first.get(id)).agent.waiting, undefined, 'not while its turn is on')
  await until(async () => (await lastTurn(first, id)) === 'end_turn', 'the turn ended')
  const ended = (await first.get(id)).agent
  assert.equal(ended.seen, 1)
  assert.equal(ended.waiting?.reason, 'unread')
  assert.ok(!Number.isNaN(Date.parse(ended.waiting.since)))

  // Put off with no time: until it waits with something else.
  assert.throws(() => first.snooze(id, Date.now() - 1000), { code: 'TERMINALS_AGENT_SNOOZE' })
  const off = first.snooze(id, undefined)
  assert.equal(off.waiting, undefined)
  assert.deepEqual(off.snoozed, { reason: 'unread' })
  first.close()

  // The server comes back: the mark and the snooze were kept on the terminal.
  const second = agents()
  await second.recover()
  const back = (await second.get(id)).agent
  assert.equal(back.seen, 1)
  assert.deepEqual(back.snoozed, { reason: 'unread' })
  assert.equal(second.snooze(id, undefined, true).waiting?.reason, 'unread', 'woken, it waits again')
  second.snooze(id, undefined)

  // Another wait is not the one put off: a permission asked shows at once, before the unread words.
  await second.prompt(id, 'permission please')
  await until(async () => (await second.get(id)).agent.pending.length === 1, 'the permission was asked')
  const asked = (await second.get(id)).agent
  assert.equal(asked.waiting?.reason, 'permission')
  assert.equal(asked.snoozed, undefined)
  // Put off until a time: it waits again when the time has come, and the listeners are told.
  const told: AgentEvent[] = []
  second.subscribe((event) => told.push(event))
  assert.equal(second.snooze(id, Date.now() + 300).snoozed?.reason, 'permission')
  await until(
    () => told.some((e) => e.type === 'agent' && e.agent.waiting?.reason === 'permission'),
    'the snooze ended',
  )

  second.decide(id, '#901', 'allow')
  await until(async () => (await lastTurn(second, id)) === 'end_turn', 'the turn ended')
  assert.equal((await second.get(id)).agent.waiting?.reason, 'unread')
  // Seen in part, it still waits; seen whole, it does not, and the mark never goes back.
  const total = (await second.get(id)).agent.entries
  assert.equal((await second.seen(id, total - 1)).waiting?.reason, 'unread')
  const read = await second.seen(id)
  assert.equal(read.seen, total)
  assert.equal(read.waiting, undefined)
  assert.equal((await second.seen(id, 1)).seen, total)
  assert.throws(() => second.snooze(id, undefined), { code: 'TERMINALS_AGENT_NOT_WAITING' })
  await assert.rejects(second.seen('nobody'), { code: 'TERMINALS_AGENT_NOT_FOUND' })
})

test('a question the agent asks in a form: it waits with it, a restart keeps it, and it is answered, skipped, cancelled or taken back', async () => {
  const { root, agents } = setup()
  const first = agents()
  const { id } = await first.start({ kind: 'fake', cwd: root, mode: 'auto' })
  const lastWords = async (all: Agents) => {
    const { entries } = await all.get(id)
    return entries.flatMap((entry) => (entry.kind === 'agent' ? [entry.text] : [])).at(-1)
  }

  await first.prompt(id, 'a question')
  await until(async () => (await first.get(id)).agent.questions.length === 1, 'the question was asked')
  const asked = (await first.get(id)).agent
  const [question] = asked.questions
  assert.ok(question)
  assert.equal(question.message, 'Which environment?')
  assert.equal(question.toolCallId, 'tq1')
  assert.deepEqual(question.fields, ['question_0', 'question_0_custom'])
  assert.deepEqual(Object.keys((question.schema as { properties: object }).properties), question.fields)
  assert.equal(asked.waiting?.reason, 'question')
  assert.equal(asked.busy, true, 'its turn is still on')
  assert.throws(() => first.reply(id, '#nope', 'decline', undefined), { code: 'TERMINALS_QUESTION_NOT_FOUND' })
  first.close()

  // The server comes back: the question is read again from the agent's files, and answered then.
  const second = agents()
  await second.recover()
  const back = (await second.get(id)).agent
  assert.deepEqual(back.questions, asked.questions)
  assert.equal(back.waiting?.reason, 'question')
  const answered = second.reply(id, question.request, 'accept', { question_0: 'Staging', question_0_custom: 'soon' })
  assert.deepEqual(answered.questions, [])
  await until(async () => (await lastTurn(second, id)) === 'end_turn', 'the turn ended')
  assert.equal(await lastWords(second), 'answered: accept {"question_0":"Staging","question_0_custom":"soon"}')
  assert.throws(() => second.reply(id, question.request, 'decline', undefined), {
    code: 'TERMINALS_QUESTION_NOT_FOUND',
  })

  // Skipped: the agent is told so and goes on.
  await second.prompt(id, 'another question')
  await until(async () => (await second.get(id)).agent.questions.length === 1, 'the second question was asked')
  const [again] = (await second.get(id)).agent.questions
  assert.ok(again)
  second.reply(id, again.request, 'decline', undefined)
  await until(async () => (await lastWords(second)) === 'answered: decline null', 'the agent was told')

  // A turn cancelled while it asks: the question is answered cancel and is gone.
  await until(async () => (await lastTurn(second, id)) === 'end_turn', 'the turn ended')
  await second.prompt(id, 'a third question')
  await until(async () => (await second.get(id)).agent.questions.length === 1, 'the third question was asked')
  assert.deepEqual(second.cancel(id).questions, [])
  await until(async () => (await lastTurn(second, id)) === 'cancelled', 'the turn was cancelled')

  // Taken back by the agent itself: nobody is asked any more.
  await second.prompt(id, 'a question withdrawn')
  await until(async () => (await lastWords(second)) === 'took it back', 'the agent took it back')
  await until(async () => (await lastTurn(second, id)) === 'end_turn', 'the turn ended')
  const after = (await second.get(id)).agent
  assert.deepEqual(after.questions, [])
  assert.equal(after.waiting?.reason, 'unread')
})

test('a resumed agent asks under the ids of its run before: a permission and a question show again', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  await manager.prompt(id, 'permission please')
  await until(async () => (await manager.get(id)).agent.pending.length === 1, 'the permission was asked')
  const [first] = (await manager.get(id)).agent.pending
  assert.ok(first)
  manager.decide(id, first.request, 'allow')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  await manager.prompt(id, 'die')
  await until(async () => (await manager.get(id)).agent.state === 'finished', 'the agent ended')

  // The new run counts its requests from the start again: the same id is another request.
  await manager.resume(id)
  await manager.prompt(id, 'permission please')
  await until(async () => (await manager.get(id)).agent.pending.length === 1, 'the permission was asked again')
  const [second] = (await manager.get(id)).agent.pending
  assert.equal(second?.request, first.request)
  manager.decide(id, first.request, 'allow')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')

  await manager.prompt(id, 'a question')
  await until(async () => (await manager.get(id)).agent.questions.length === 1, 'the question was asked')
  // A server that comes back reads both runs from the files and still has the one question open.
  manager.close()
  const later = agents()
  await later.recover()
  const back = (await later.get(id)).agent
  assert.equal(back.questions.length, 1)
  assert.equal(back.pending.length, 0)
})

test('what an agent does: the tool call in progress, else thinking or writing; nothing between turns', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id, doing } = await manager.start({ kind: 'fake', cwd: root, mode: 'auto' })
  assert.equal(doing, null)
  const heard: (string | null)[] = []
  manager.subscribe((event) => {
    if (event.type === 'agent' && event.agent.id === id && heard.at(-1) !== event.agent.doing)
      heard.push(event.agent.doing)
  })
  // A turn with a tool call that waits for a permission: its title, until it is answered.
  await manager.prompt(id, 'permission please')
  await until(async () => (await manager.get(id)).agent.pending.length === 1, 'the permission was asked')
  assert.equal((await manager.get(id)).agent.doing, 'Write probe.txt')
  manager.decide(id, '#901', 'allow')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  assert.equal((await manager.get(id)).agent.doing, null)
  // A turn of words alone: writing, heard to the listeners as it changes.
  await manager.prompt(id, 'slow')
  await until(async () => (await entriesOf(manager, id)).at(-1)?.kind === 'agent', 'the turn brought its first words')
  assert.equal((await manager.get(id)).agent.doing, 'writing')
  manager.cancel(id)
  await until(async () => (await lastTurn(manager, id)) === 'cancelled', 'the turn was cancelled')
  assert.equal((await manager.get(id)).agent.doing, null)
  assert.deepEqual(heard.slice(0, 2), ['thinking', 'Write probe.txt'])
  assert.ok(heard.includes('writing'))
  assert.equal(heard.at(-1), null)
})

test('a conversation gets its topic after the first turn, kept over a restart; again only when due; never for an agent started without', async () => {
  const { root, agents } = setup()
  const asks: TopicAsk[] = []
  let answer: string | undefined | Error = 'Echo of a greeting'
  const maker: TopicMaker = async (ask) => {
    asks.push(ask)
    if (answer instanceof Error) throw answer
    return answer
  }
  const manager = agents(maker)
  const started = await manager.start({ kind: 'fake', cwd: root })
  assert.equal(started.topic, null)
  await manager.prompt(started.id, 'hello')
  await until(async () => (await manager.get(started.id)).agent.topic !== null, 'the topic was made')
  assert.equal((await manager.get(started.id)).agent.topic, 'Echo of a greeting')
  assert.deepEqual(asks, [{ prompts: ['hello'], answer: 'echo: hello' }])

  // More turns, but not five prompts and an hour: nothing more is asked.
  await manager.prompt(started.id, 'again')
  await until(
    async () => (await entriesOf(manager, started.id)).filter((e) => e.kind === 'turn').length === 2,
    'the second turn ended',
  )
  assert.equal(asks.length, 1)

  // A restart of the server finds the topic on the agent's terminal.
  const again = agents(maker)
  await again.recover()
  assert.equal((await again.get(started.id)).agent.topic, 'Echo of a greeting')

  // An agent started without topics is never asked about, and a restart keeps that.
  const silent = await again.start({ kind: 'fake', cwd: root, topic: false })
  await again.prompt(silent.id, 'hello')
  await until(async () => (await lastTurn(again, silent.id)) === 'end_turn', 'the turn ended')
  const third = agents(maker)
  await third.recover()
  await third.prompt(silent.id, 'more')
  await until(
    async () => (await entriesOf(third, silent.id)).filter((e) => e.kind === 'turn').length === 2,
    'its second turn ended',
  )
  assert.equal((await third.get(silent.id)).agent.topic, null)
  assert.equal(asks.length, 1)

  // A model that fails leaves no topic and stops nothing: the turn ends as ever.
  answer = new Error('OpenRouter answered 500')
  const other = await third.start({ kind: 'fake', cwd: root })
  await third.prompt(other.id, 'hello')
  await until(async () => asks.length === 2, 'the model was asked')
  await until(async () => (await lastTurn(third, other.id)) === 'end_turn', 'the turn ended')
  assert.equal((await third.get(other.id)).agent.topic, null)

  // Without a maker (no key) no agent has a topic.
  const { root: bare, agents: without } = setup()
  const plain = without()
  const one = await plain.start({ kind: 'fake', cwd: bare })
  await plain.prompt(one.id, 'hello')
  await until(async () => (await lastTurn(plain, one.id)) === 'end_turn', 'the turn ended')
  assert.equal((await plain.get(one.id)).agent.topic, null)
})

// An AgentError of that code and status.
const refused = (code: string, status: number) => (err: AgentError) => {
  assert.equal(err.code, code)
  assert.equal(err.statusCode, status)
  return true
}

test('a recap is made when asked, and again only after enough new prompts; a restarted server answers the kept one', async () => {
  const { root, agents } = setup()
  const asks: Exchange[][] = []
  let answer: string | undefined | Error = 'Echoes\n• two prompts echoed'
  const maker: RecapMaker = async (ask) => {
    asks.push(ask)
    if (answer instanceof Error) throw answer
    return answer
  }
  // A new recap after three new prompts.
  const manager = agents(undefined, maker, 3)
  await assert.rejects(manager.recap('a00000000', 20), refused('TERMINALS_AGENT_NOT_FOUND', 404))
  const started = await manager.start({ kind: 'fake', cwd: root })
  await assert.rejects(manager.recap(started.id, 20), refused('TERMINALS_RECAP_EMPTY', 409))
  let turns = 0
  const say = async (words: string) => {
    await manager.prompt(started.id, words)
    turns += 1
    await until(
      async () => (await entriesOf(manager, started.id)).filter((e) => e.kind === 'turn').length === turns,
      `turn ${String(turns)} ended`,
    )
  }
  await say('hello')
  // What was pressed on a form is no prompt of a person.
  await say('```a2ui-action\n{}\n```')
  await say('again')

  // A model that fails is said, and nothing is kept: the next ask tries again.
  answer = new Error('OpenRouter answered 500: down')
  await assert.rejects(manager.recap(started.id, 20), (err: AgentError) => {
    assert.equal(err.message, 'OpenRouter answered 500: down')
    return refused('TERMINALS_RECAP_FAILED', 502)(err)
  })
  answer = undefined
  await assert.rejects(manager.recap(started.id, 20), refused('TERMINALS_RECAP_FAILED', 502))
  assert.equal(asks.length, 2)

  answer = 'Echoes\n• two prompts echoed'
  // Two asks at once are one recap.
  const [first, same] = await Promise.all([manager.recap(started.id, 20), manager.recap(started.id, 20)])
  assert.deepEqual(same, first)
  assert.equal(first.recap, 'Echoes\n• two prompts echoed')
  assert.deepEqual([first.prompts, first.newer], [2, 0])
  assert.match(first.at, ISO)
  assert.equal(asks.length, 3)
  const [one, two, ...rest] = asks.at(-1) ?? []
  assert.deepEqual([one?.prompt, two?.prompt, rest.length], ['hello', 'again', 0])
  assert.match(one?.answer ?? '', /^echo: hello\n/)
  assert.equal(two?.answer, 'echo: again')

  // Asked again with nothing new, or for another count of prompts: the kept one, and the model is not asked.
  assert.deepEqual(await manager.recap(started.id, 20), first)
  assert.deepEqual(await manager.recap(started.id, 1), first)
  // Two new prompts are not enough, a form pressed is none: still the kept one, which says how many came since.
  answer = 'Echoes\n• five prompts echoed'
  await say('more')
  await say('```a2ui-action\n{}\n```')
  await say('and more')
  assert.deepEqual(await manager.recap(started.id, 20), { ...first, newer: 2 })
  assert.equal(asks.length, 3)

  // A restarted server has the recap from the agent's terminal, and does not ask the model either.
  const restarted = agents(undefined, maker, 3)
  await restarted.recover()
  assert.deepEqual(await restarted.recap(started.id, 20), { ...first, newer: 2 })
  assert.equal(asks.length, 3)

  // The third new prompt, and the next ask makes a new recap, of as many prompts as asked for.
  await say('and yet more')
  const later = await manager.recap(started.id, 4)
  assert.deepEqual([later.recap, later.prompts, later.newer], ['Echoes\n• five prompts echoed', 4, 0])
  assert.equal(asks.length, 4)
  assert.deepEqual(
    asks.at(-1)?.map((each) => each.prompt),
    ['again', 'more', 'and more', 'and yet more'],
  )
  assert.deepEqual(await manager.recap(started.id, 20), later)
  assert.equal(asks.length, 4)

  // Nothing of an agent started without topics is sent to a model; and without a maker (no key) no recap is made.
  const silent = await manager.start({ kind: 'fake', cwd: root, topic: false })
  await manager.prompt(silent.id, 'hello')
  await until(async () => (await lastTurn(manager, silent.id)) === 'end_turn', 'the turn ended')
  await assert.rejects(manager.recap(silent.id, 20), refused('TERMINALS_RECAP_OFF', 409))
  assert.equal(asks.length, 4)
  const plain = agents()
  await plain.recover()
  await assert.rejects(plain.recap(started.id, 20), refused('TERMINALS_RECAP_NO_KEY', 409))
})

test('a turn the agent begins by itself shows it busy, and ends with a turn entry of its own; the files give the same', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  const busy: boolean[] = []
  manager.subscribe((event) => {
    if (event.type === 'agent' && event.agent.id === id && busy.at(-1) !== event.agent.busy) busy.push(event.agent.busy)
  })
  await manager.prompt(id, 'own turn please')
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'the turn ended')
  // The agent says it works, with no prompt: it is busy, and what it does shows.
  await until(async () => {
    const { agent } = await manager.get(id)
    return agent.busy && agent.doing === 'writing'
  }, 'the agent is busy on a turn of its own')
  await until(async () => (await entriesOf(manager, id)).length === 5, 'its own turn ended')
  const expected: Entry[] = [
    { kind: 'user', text: 'own turn please' },
    { kind: 'agent', text: 'echo: own turn please' },
    { kind: 'turn', stopReason: 'end_turn' },
    { kind: 'agent', text: 'by myself, done' },
    { kind: 'turn', stopReason: 'end_turn', own: true },
  ]
  assert.deepEqual(await entriesOf(manager, id), expected)
  const rested = (await manager.get(id)).agent
  assert.deepEqual([rested.busy, rested.doing], [false, null])
  assert.deepEqual(busy, [true, false, true, false])

  // A prompt sent during such a turn is taken into it: the turn is the prompt's from there, and ends once.
  await manager.prompt(id, 'own turn again')
  await until(
    async () => said((await entriesOf(manager, id)).at(-1)) === 'by myself',
    'the agent began a turn of its own',
  )
  assert.equal((await manager.get(id)).agent.busy, true)
  await manager.prompt(id, 'meanwhile')
  await until(
    async () => (await entriesOf(manager, id)).filter((e) => e.kind === 'turn').length === 4,
    'the turn ended',
  )
  expected.push(
    { kind: 'user', text: 'own turn again' },
    { kind: 'agent', text: 'echo: own turn again' },
    { kind: 'turn', stopReason: 'end_turn' },
    { kind: 'agent', text: 'by myself' },
    { kind: 'user', text: 'meanwhile' },
    { kind: 'agent', text: 'echo: meanwhile' },
    { kind: 'turn', stopReason: 'end_turn' },
  )
  assert.deepEqual(await entriesOf(manager, id), expected)
  assert.equal((await manager.get(id)).agent.busy, false)

  // A restart of the server reads the same conversation from the files.
  const again = agents()
  await again.recover()
  assert.deepEqual(await entriesOf(again, id), expected)
  assert.equal((await again.get(id)).agent.busy, false)

  // An agent that ends in the middle of a turn of its own: the turn is marked interrupted once it is resumed.
  await again.prompt(id, 'own turn once more')
  await until(
    async () => said((await entriesOf(again, id)).at(-1)) === 'by myself',
    'the agent began a turn of its own',
  )
  assert.equal((await again.get(id)).agent.busy, true)
  await again.kill(id)
  await until(async () => (await again.get(id)).agent.state === 'finished', 'the agent ended')
  assert.equal((await again.get(id)).agent.busy, false)
  await again.resume(id)
  assert.deepEqual((await entriesOf(again, id)).slice(-3), [
    { kind: 'turn', stopReason: 'end_turn' },
    { kind: 'agent', text: 'by myself' },
    { kind: 'turn', stopReason: 'interrupted', own: true },
  ])
  assert.equal((await again.get(id)).agent.busy, false)
})

test('what an agent wrote between turns stays before the next prompt, as it came, when the files are read again', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'fake', cwd: root })
  await manager.prompt(id, 'unasked please')
  await until(async () => (await entriesOf(manager, id)).at(-1)?.kind === 'agent', 'the agent wrote on its own')
  await manager.prompt(id, 'next')
  await until(
    async () => (await entriesOf(manager, id)).filter((e) => e.kind === 'turn').length === 2,
    'the turn ended',
  )
  const expected: Entry[] = [
    { kind: 'user', text: 'unasked please' },
    { kind: 'agent', text: 'echo: unasked please' },
    { kind: 'turn', stopReason: 'end_turn' },
    { kind: 'agent', text: 'on my own' },
    { kind: 'user', text: 'next' },
    { kind: 'agent', text: 'echo: next' },
    { kind: 'turn', stopReason: 'end_turn' },
  ]
  assert.deepEqual(await entriesOf(manager, id), expected)
  // A restart of the server reads the same conversation, in the same order.
  const again = agents()
  await again.recover()
  assert.deepEqual(await entriesOf(again, id), expected)
  again.close()
  // A prompt of before 0.2.25 says only when it was sent: the order is then told by the times.
  const sent = path.join(root, '.local', 'state', 'argus-agents', id, 'in.jsonl')
  const before = fs.readFileSync(sent, 'utf8')
  assert.match(before, /"after":\d+/)
  fs.writeFileSync(sent, before.replaceAll(/,"after":\d+/g, ''))
  const older = agents()
  await older.recover()
  assert.deepEqual(await entriesOf(older, id), expected)
})

// Real launch, worker and ACP replay, but all binaries, downloads, homes and hvm are local fixtures.
function runtimeFixture(kind: 'claude' | 'codex' | 'pi', broken = false, scenario?: string) {
  const { root, host } = setup()
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const program = kind === 'claude' ? 'claude-agent-acp' : kind + '-acp'
  const script = (name: string, body: string) => {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o755 })
  }
  script(
    'hvm',
    `test "$1" = exec
shift
if [ "$1" = --stdin ]; then shift; fi
test "$1" = box
shift 2
exec "$@"`,
  )
  script(program, `exec "${process.execPath}" "${FAKE}"`)
  script(kind, 'echo 1.0.0')
  script(
    'npm',
    `test "$1" = install
test "$2" = --prefix
test "$PWD" = "$3"
echo stage >> "$HOME/actions"
mkdir -p node_modules/.bin
for pkg in "$@"; do
  case "$pkg" in
    @*/*@*) folder=node_modules/\${pkg%@*}; mkdir -p "$folder"
      printf '{"version":"%s"}' "\${pkg##*@}" > "$folder/package.json"
      case "$folder" in
        */claude-code-*) echo '#!/bin/sh' > "$folder/claude"; echo 'echo 2.0.0' >> "$folder/claude"; chmod +x "$folder/claude" ;;
        */codex|*/pi-coding-agent) printf '#!/bin/sh\\necho 2.0.0\\n' > node_modules/.bin/${kind}; chmod +x node_modules/.bin/${kind} ;;
      esac ;;
  esac
done
cat > node_modules/.bin/${program} <<'END'
#!/bin/sh
set -eu
${kind === 'claude' ? 'test "$CLAUDE_CODE_EXECUTABLE" = "$(command -v claude)"' : kind === 'codex' ? 'test "$CODEX_PATH" = "$(command -v codex)"' : 'test "$(pi --version)" = 2.0.0'}
${broken ? 'exit 1' : `exec "${process.execPath}" "${FAKE}"`}
END
chmod +x node_modules/.bin/${program}`,
  )
  const env = {
    HOME: root,
    PATH: bin + ':/usr/bin:/bin',
    FAKE_ACP_DIR: root,
    ...(scenario && kind === 'claude' && { FAKE_ACP_CATALOG: scenario }),
    ...(scenario &&
      kind === 'codex' && {
        CODEX_PATH: '',
        FAKE_CODEX_SWITCH: scenario,
        FAKE_ACP_CODEX_MODE: scenario === 'profile' ? 'permission-profile:review' : 'agent',
      }),
  }
  fs.symlinkSync(process.execPath, path.join(bin, 'node'))
  const calls: string[][] = []
  const run = host.run.bind(host)
  host.run = async (params) => run({ ...params, env: { ...params.env, ...env } })
  host.exec = async (args, on) => {
    calls.push([on ?? 'local', ...args])
    const r = spawnSync(args[0] ?? '', args.slice(1), { env, encoding: 'utf8', cwd: root })
    return { code: r.status ?? -1, output: r.stdout + r.stderr }
  }
  const release =
    scenario && kind === 'codex' ? { client: '0.179.0', acp: '2.17.0' } : { client: '2.0.0', acp: '2.0.0' }
  const runtimes = new Runtimes(host, async (pkg) => (pkg.endsWith('-acp') ? release.acp : release.client))
  // The protocol cases exercise ACP. Keep registry and installer processes out of their polling loop.
  if (scenario) {
    runtimes.baseline = async () =>
      kind === 'codex' ? { client: '0.177.3', acp: '2.14.0' } : { client: '1.0.0', acp: '1.0.0' }
    runtimes.active = async () => undefined
    runtimes.stage = async (_, pair) => {
      const modules = path.join(root, '.local/share/argus/runtimes', kind, tag(pair), 'node_modules')
      fs.mkdirSync(modules, { recursive: true })
      fs.symlinkSync(bin, path.join(modules, '.bin'))
    }
    runtimes.activate = async () => undefined
  }
  const manager = new Agents(
    host,
    { [kind]: { argv: [program] } },
    quiet,
    undefined,
    undefined,
    10,
    scenario === 'workspace-write' || scenario === 'full' || scenario === 'false-full',
    runtimes,
  )
  managers.add(manager)
  return { root, host, manager, calls, release, runtimes }
}

for (const kind of ['claude', 'codex', 'pi'] as const)
  test('runtime update and resume: ' + kind, async () => {
    const { root, manager, release, calls } = runtimeFixture(kind)
    const params = {
      kind,
      cwd: root,
      ...(kind !== 'claude' && { on: 'work' }),
      ...(kind === 'pi' && { workspace: 'box' }),
    }
    const a = await manager.start(params)
    await manager.option(a.id, 'model', 'opus')
    await manager.prompt(a.id, 'first')
    await until(async () => (await lastTurn(manager, a.id)) === 'end_turn', 'first turn')
    const history = await entriesOf(manager, a.id)
    const [offer] = await manager.runtimeUpdates()
    assert.ok(offer?.ready && offer.available)
    assert.equal(offer.action, 'update')
    assert.ok(!fs.existsSync(path.join(root, 'actions')))
    assert.throws(() => manager.updateRuntime(a.id, 'stale', release), /changed/)
    manager.updateRuntime(a.id, a.terminal, release)
    assert.throws(() => manager.updateRuntime(a.id, a.terminal, release), /busy/)
    await until(
      async () => ['updated', 'failed'].includes((await manager.runtimeUpdates())[0]?.phase ?? ''),
      'runtime updated',
    )
    const [done] = await manager.runtimeUpdates()
    assert.ok(done)
    assert.equal(done.phase, 'updated', done.detail ?? '')
    assert.equal(done.available, false)
    assert.equal(done.action, 'current')
    const b = (await manager.get(a.id)).agent
    assert.equal(b.sessionId, a.sessionId)
    assert.notEqual(b.terminal, a.terminal)
    assert.equal(current(b, 'model'), 'opus')
    assert.deepEqual(await entriesOf(manager, a.id), history)
    assert.equal(fs.readFileSync(path.join(root, 'actions'), 'utf8'), 'stage\n')
    assert.equal((await manager.start(params)).state, 'live')
    assert.ok((await manager.runtimeUpdates()).every((r) => r.managed))
    assert.ok(calls.every((c) => c[0] === (kind === 'claude' ? 'local' : 'work')))
    if (kind === 'pi') assert.ok(calls.every((c) => c.slice(1, 5).join(' ') === 'hvm exec box --'))
  })

for (const scenario of ['expanded', 'late', 'same', 'different', 'current', 'error', 'busy', 'stale', 'failed'])
  test('runtime Claude model catalog: ' + scenario, async () => {
    const { root, host, manager, release } = runtimeFixture('claude', false, scenario)
    const preserve = scenario === 'expanded' || scenario === 'failed'
    const a = await manager.start({
      kind: 'claude',
      cwd: root,
      ...(preserve && { mode: 'auto', options: { model: 'sonnet', effort: 'max' } }),
    })
    await manager.prompt(a.id, 'first')
    await until(async () => (await lastTurn(manager, a.id)) === 'end_turn', 'first turn')
    const history = await entriesOf(manager, a.id)
    manager.updateRuntime(a.id, a.terminal, release, 'update')
    await until(
      async () => ['updated', 'failed'].includes((await manager.runtimeUpdates())[0]?.phase ?? ''),
      'catalog check',
    )
    const [job] = await manager.runtimeUpdates()
    assert.equal(job?.phase, scenario === 'failed' ? 'failed' : 'updated', job?.detail ?? '')
    const b = (await manager.get(a.id)).agent
    assert.equal(b.state, 'live')
    assert.equal(b.sessionId, a.sessionId)
    assert.equal(b.mode, a.mode)
    assert.equal(current(b, 'model'), current(a, 'model'))
    assert.equal(current(b, 'effort'), current(a, 'effort'))
    assert.equal(b.busy, scenario === 'busy')
    assert.deepEqual(await entriesOf(manager, a.id), history)
    const sent = fs.readFileSync(path.join(root, '.local/state/argus-agents', a.id, 'in.jsonl'), 'utf8')
    const methods = sent
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { method: string }).method)
    const reopened = ['expanded', 'failed', 'stale'].includes(scenario)
    assert.deepEqual(
      methods.filter((m) => ['session/options', 'session/close', 'session/resume'].includes(m)),
      [
        ...(scenario === 'current' ? [] : ['session/options']),
        ...(reopened ? ['session/close', 'session/resume'] : []),
      ],
    )
    assert.equal(methods.filter((m) => m === 'session/prompt').length, 1)
    assert.equal(methods.filter((m) => m === 'session/load').length, scenario === 'failed' ? 2 : 1)
    if (['expanded', 'late', 'current'].includes(scenario)) {
      assert.deepEqual(choices(b)?.[1], { value: 'opus', name: 'Opus 2.0' })
      assert.equal(choices(b)?.length, 4)
    } else assert.deepEqual(choices(b), choices(a))
    if (scenario === 'stale' || scenario === 'error') assert.match(job.detail ?? '', /catalog/)
    if (scenario === 'failed') assert.match(job.detail ?? '', /Previous runtime resumed/)
    if (scenario === 'expanded' || scenario === 'late') {
      manager.close()
      const again = new Agents(host, { claude: { argv: ['claude-agent-acp'] } }, quiet)
      managers.add(again)
      await again.recover()
      const recovered = (await again.get(a.id)).agent
      assert.equal(recovered.sessionId, a.sessionId)
      assert.deepEqual(recovered.options, b.options)
      assert.deepEqual(await entriesOf(again, a.id), history)
    }
  })

for (const scenario of [
  'update',
  'restart',
  'normal',
  'other',
  'twice',
  'unknown',
  'profile',
  'read-only',
  'workspace-write',
  'remote',
  'vm',
  'custom',
  'changed',
  'missing',
  'rollback',
  'both',
])
  test('runtime Codex permissions: ' + scenario, async () => {
    const { root, manager, release, host, runtimes } = runtimeFixture('codex', false, scenario)
    const overrides: (string | undefined)[] = []
    const run = host.run.bind(host)
    host.run = async (params) => {
      assert.equal(params.env.INITIAL_AGENT_MODE, undefined)
      overrides.push(params.env.CODEX_CONFIG)
      return run(params)
    }
    const a = await manager.start({
      kind: 'codex',
      cwd: root,
      ...(scenario === 'remote' && { on: 'work' }),
      ...(scenario === 'vm' && { workspace: 'box' }),
      ...(scenario === 'read-only' && { mode: scenario }),
      ...(scenario === 'workspace-write' && { options: { mode: scenario } }),
    })
    await manager.option(a.id, 'model', 'sonnet')
    await manager.prompt(a.id, 'first')
    await until(async () => (await lastTurn(manager, a.id)) === 'end_turn', 'first turn')
    const history = await entriesOf(manager, a.id)
    const action = scenario === 'restart' ? 'restart' : 'update'
    if (action === 'restart') {
      await runtimes.stage({ kind: 'codex' }, release)
      runtimes.active = async () => release
      runtimes.verifyActive = async () => undefined
      runtimes.stage = async () => assert.fail('unexpected installation')
    }
    let activated = false
    runtimes.activate = async () => {
      activated = true
    }
    manager.updateRuntime(a.id, a.terminal, release, action)
    await until(
      async () => ['updated', 'failed'].includes((await manager.runtimeUpdates())[0]?.phase ?? ''),
      'switch finished',
    )
    const [job] = await manager.runtimeUpdates()
    const success = ['update', 'restart', 'normal', 'unknown'].includes(scenario)
    const retried = ['update', 'restart', 'twice', 'changed', 'unknown', 'rollback', 'both'].includes(scenario)
    assert.equal(job?.phase, success ? 'updated' : 'failed', job?.detail ?? '')
    const stopped = ['both', 'changed'].includes(scenario)
    const again = ['both', 'rollback'].includes(scenario)
    if (!success) {
      assert.match(job.detail ?? '', stopped ? /Could not confirm recovery/ : /Previous runtime resumed/)
      if (stopped) assert.match(job.detail ?? '', /Rollback: .*permissions/)
      if (scenario !== 'other') assert.match(job.detail ?? '', /permissions/)
    }
    assert.equal(activated, success && action === 'update')
    assert.deepEqual(overrides, [
      undefined,
      undefined,
      ...(retried ? [resumeConfig] : []),
      ...(success || scenario === 'changed' ? [] : [undefined]),
      ...(again ? [resumeConfig] : []),
    ])
    const b = (await manager.get(a.id)).agent
    assert.equal(b.state, stopped ? 'finished' : 'live')
    assert.equal(b.sessionId, a.sessionId)
    assert.equal(b.mode, a.mode)
    assert.equal(current(b, 'mode'), current(a, 'mode'))
    assert.equal(current(b, 'model'), 'sonnet')
    assert.deepEqual(await entriesOf(manager, a.id), history)
    const log = fs.readFileSync(path.join(root, '.local/state/argus-agents', a.id, 'in.jsonl'), 'utf8')
    const requests = log
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; params: { sessionId?: string } })
    assert.equal(requests.filter((m) => m.method === 'session/prompt').length, 1)
    assert.equal(requests.filter((m) => m.method === 'session/options').length, again ? 2 : retried ? 1 : 0)
    assert.deepEqual(
      requests.filter((m) => m.method === 'session/load').map((m) => m.params.sessionId),
      overrides.slice(1).map(() => a.sessionId),
    )
  })

test('Codex checks the effective policy and refuses ambiguous evidence', async () => {
  const { root } = setup()
  for (const scenario of ['git', 'review', 'conflict', 'custom', 'plain']) {
    const file = rollout(root, scenario)
    assert.equal(
      await codexEvidence(root, root, fixtureId),
      scenario === 'plain' ? 'equivalent' : scenario === 'custom' ? 'custom' : 'conflict',
    )
    fs.appendFileSync(file, '{')
    assert.equal(await codexEvidence(root, root, fixtureId), 'unknown')
  }
})

for (const scenario of ['resume', 'conflict', 'twice'])
  test('ordinary Codex resume: ' + scenario, async () => {
    const { root, host, manager, runtimes, release } = runtimeFixture('codex', false, scenario)
    const a = await manager.start({ kind: 'codex', cwd: root })
    await manager.prompt(a.id, 'first')
    await until(async () => (await lastTurn(manager, a.id)) === 'end_turn', 'first turn')
    const history = await entriesOf(manager, a.id)
    await manager.kill(a.id)
    await until(async () => (await manager.get(a.id)).agent.state === 'finished', 'first ended')
    await runtimes.stage({ kind: 'codex' }, release)
    runtimes.active = async () => release
    const run = host.run.bind(host)
    const configs: (string | undefined)[] = []
    host.run = async (params) => {
      configs.push(params.env.CODEX_CONFIG)
      return run(params)
    }
    if (scenario === 'resume') {
      const b = await manager.resume(a.id)
      assert.equal(b.sessionId, a.sessionId)
      assert.equal(b.state, 'live')
      assert.equal(b.mode, 'agent')
      assert.equal(await codexEvidence(root, root, fixtureId), 'plain')
    } else {
      await assert.rejects(manager.resume(a.id), scenario === 'conflict' ? /differ from the last turn/ : /permissions/)
      assert.equal((await manager.get(a.id)).agent.state, 'finished')
    }
    assert.deepEqual(configs, scenario === 'conflict' ? [] : [undefined, resumeConfig])
    assert.deepEqual(await entriesOf(manager, a.id), history)
  })

for (const scenario of ['full', 'false-full', 'opt-out', 'remote', 'vm'])
  test('explicit Codex resume: ' + scenario, async () => {
    const { root, manager, release, runtimes, host } = runtimeFixture('codex', false, scenario)
    const a = await manager.start({
      kind: 'codex',
      cwd: root,
      mode: 'agent',
      ...(scenario === 'vm' && { workspace: 'box' }),
      ...(scenario === 'remote' && { on: 'work' }),
    })
    await manager.kill(a.id)
    await until(async () => (await manager.get(a.id)).agent.state === 'finished', 'first ended')
    await runtimes.stage({ kind: 'codex' }, release)
    runtimes.active = async () => release
    runtimes.verifyActive = async () => undefined
    const selection = { sessionId: fixtureId, terminal: a.terminal, mode: 'agent-full-access' as const }
    const configs: string[] = []
    const run = host.run.bind(host)
    host.run = async (params) => {
      configs.push(params.env.CODEX_CONFIG ?? '')
      return run(params)
    }
    await assert.rejects(manager.resume(a.id, { ...selection, terminal: 'stale' }), /matching/)
    await assert.rejects(manager.resume(a.id, { ...selection, sessionId: 'wrong' }), /matching/)
    assert.equal(configs.length, 0)
    if (scenario === 'full') {
      const b = await manager.resume(a.id, selection)
      assert.equal(b.mode, selection.mode)
      assert.equal(b.sessionId, a.sessionId)
      assert.equal(b.state, 'live')
      assert.deepEqual(JSON.parse(configs[0] ?? ''), {
        approval_policy: 'never',
        approvals_reviewer: 'user',
        sandbox_mode: 'danger-full-access',
      })
    } else {
      await assert.rejects(manager.resume(a.id, selection), scenario === 'false-full' ? /Could not verify/ : /matching/)
      assert.equal((await manager.get(a.id)).agent.state, 'finished')
      assert.equal(configs.length, scenario === 'false-full' ? 1 : 0)
    }
  })

test('runtime update rolls back if the new adapter cannot load', async () => {
  const { root, manager, release } = runtimeFixture('claude', true)
  const a = await manager.start({ kind: 'claude', cwd: root })
  await manager.prompt(a.id, 'first')
  await until(async () => (await lastTurn(manager, a.id)) === 'end_turn', 'first turn')
  const history = await entriesOf(manager, a.id)
  manager.updateRuntime(a.id, a.terminal, release)
  await until(async () => (await manager.runtimeUpdates())[0]?.phase === 'failed', 'failed upgrade')
  assert.match((await manager.runtimeUpdates())[0]?.detail ?? '', /Previous runtime resumed/)
  const b = (await manager.get(a.id)).agent
  assert.equal(b.state, 'live')
  assert.equal(b.sessionId, a.sessionId)
  assert.deepEqual(await entriesOf(manager, a.id), history)
  assert.equal(fs.existsSync(path.join(root, '.local/share/argus/runtimes/claude/current')), false)
})

test('runtime update refuses pending work and unoffered packages before stopping', async () => {
  const { root, manager, release } = runtimeFixture('claude')
  const a = await manager.start({ kind: 'claude', cwd: root })
  manager.updateRuntime(a.id, a.terminal, { ...release, client: '9.0.0' })
  await until(async () => (await manager.runtimeUpdates())[0]?.phase === 'failed', 'version refused')
  assert.ok(!fs.existsSync(path.join(root, 'actions')))
  await manager.prompt(a.id, 'permission')
  await until(async () => (await manager.get(a.id)).agent.pending.length === 1, 'permission')
  assert.throws(() => manager.updateRuntime(a.id, a.terminal, release), /busy/)
  assert.equal((await manager.get(a.id)).agent.terminal, a.terminal)
})

test('runtime update never interrupts new work during staging', async () => {
  const { root, host, manager, release } = runtimeFixture('claude')
  const a = await manager.start({ kind: 'claude', cwd: root })
  const exec = host.exec.bind(host)
  const staged = Promise.withResolvers<boolean>()
  const proceed = Promise.withResolvers<boolean>()
  host.exec = async (args, on) => {
    if (args.includes('stage')) {
      staged.resolve(true)
      await proceed.promise
      return { code: 0, output: 'ARGUS_RUNTIME {"ok":true}' }
    }
    return exec(args, on)
  }
  manager.updateRuntime(a.id, a.terminal, release)
  await within(staged.promise, WAIT_MS, 'staging')
  await manager.prompt(a.id, 'permission')
  await until(async () => (await manager.get(a.id)).agent.pending.length === 1, 'permission')
  proceed.resolve(true)
  await until(async () => (await manager.runtimeUpdates())[0]?.phase === 'failed', 'switch refused')
  const b = (await manager.get(a.id)).agent
  assert.equal(b.terminal, a.terminal)
  assert.equal(b.pending.length, 1)
  assert.equal(b.state, 'live')
})

test('runtime action compares both components and never reports an uncertain match as current', () => {
  const pair = { client: '2.0.0', acp: '1.2.0' }
  const older = { ...pair, acp: '1.1.9' }
  const newer = { ...pair, client: '2.1.0' }
  assert.equal(runtimeAction(pair, pair), 'current')
  assert.equal(runtimeAction(older, pair, older), 'update')
  assert.equal(runtimeAction(older, pair, pair), 'restart')
  assert.equal(runtimeAction({ acp: older.acp }, pair, pair), 'restart')
  assert.notEqual(runtimeAction({ client: pair.client }, pair), 'current')
  assert.notEqual(runtimeAction({}, pair), 'current')
  assert.equal(runtimeAction(newer, pair), undefined)
  assert.equal(runtimeAction(older, pair, newer), undefined)
})

test('runtime routes install once, then restart only the selected peer on the active pair', async (t) => {
  const { root, manager, calls, release } = runtimeFixture('codex')
  const app = Fastify().withTypeProvider<TypeBoxTypeProvider>()
  t.after(() => app.close())
  await app.register(websocket)
  agentRoutes(app, manager, Type.Object({}))
  const params = { kind: 'codex', cwd: root }
  const a = await manager.start(params)
  const b = await manager.start(params)
  const c = await manager.start(params)
  const post = (agent: typeof a, action: string) =>
    app.inject({
      method: 'POST',
      url: '/runtime.update',
      payload: { agent: agent.id, terminal: agent.terminal, to: release, action },
    })
  const rows = async () => {
    const response = await app.inject({ method: 'GET', url: '/runtime.updates' })
    assert.equal(response.statusCode, 200)
    return response.json<{ runtimes: Awaited<ReturnType<Agents['runtimeUpdates']>> }>().runtimes
  }
  assert.ok((await rows()).every((row) => row.action === 'update' && row.available))
  assert.equal((await post(a, 'update')).statusCode, 202)
  await until(async () => (await rows()).some((row) => row.agent === a.id && row.phase === 'updated'), 'installed')
  await manager.prompt(c.id, 'permission')
  await until(async () => (await manager.get(c.id)).agent.pending.length === 1, 'permission')
  calls.length = 0
  const after = await rows()
  assert.equal(calls.filter((call) => call.includes('current')).length, 1)
  assert.equal(after.find((r) => r.agent === a.id)?.action, 'current')
  const peer = after.find((r) => r.agent === b.id)
  assert.ok(peer?.action === 'restart' && peer.available && peer.ready)
  const busy = after.find((r) => r.agent === c.id)
  assert.ok(busy?.action === 'restart' && busy.available && !busy.ready)
  assert.equal((await post(c, 'restart')).statusCode, 409)
  assert.equal((await post(b, 'restart')).statusCode, 202)
  await until(async () => (await rows()).some((row) => row.agent === b.id && row.phase === 'updated'), 'restarted')
  const resumed = (await manager.get(b.id)).agent
  assert.equal(resumed.sessionId, b.sessionId)
  assert.notEqual(resumed.terminal, b.terminal)
  assert.equal((await manager.get(c.id)).agent.terminal, c.terminal)
  assert.equal((await rows()).find((r) => r.agent === b.id)?.action, 'current')
  assert.ok(calls.some((call) => call.includes('verify')))
  assert.ok(!calls.some((call) => call.includes('stage') || call.includes('activate')))
  assert.equal(fs.readFileSync(path.join(root, 'actions'), 'utf8'), 'stage\n')
})

test('runtime restart checks the active pair on the selected VM and never falls back to installation', async () => {
  const { root, manager, host, release, calls } = runtimeFixture('pi')
  const args = { kind: 'pi', cwd: root, on: 'work', workspace: 'box' }
  const a = await manager.start(args)
  const b = await manager.start(args)
  const remote = await manager.start({ kind: 'pi', cwd: root, on: 'work' })
  const local = await manager.start({ kind: 'pi', cwd: root })
  const exec = host.exec.bind(host)
  host.exec = async (argv, on) => {
    if (argv.includes('current') && (on !== 'work' || argv[0] !== 'hvm'))
      return { code: 0, output: 'ARGUS_RUNTIME {"release":""}' }
    return exec(argv, on)
  }
  manager.updateRuntime(a.id, a.terminal, release)
  await until(async () => (await manager.runtimeUpdates()).some((r) => r.phase === 'updated'), 'installed')
  const rows = await manager.runtimeUpdates()
  assert.equal(rows.find((r) => r.agent === b.id)?.action, 'restart')
  for (const other of [remote, local]) assert.equal(rows.find((r) => r.agent === other.id)?.action, 'update')
  calls.length = 0
  const base = path.join(root, '.local/share/argus/runtimes/pi')
  const pointer = path.join(base, 'current')
  const selected = fs.readFileSync(pointer, 'utf8')
  const rejected = async () => {
    manager.updateRuntime(b.id, b.terminal, release, 'restart')
    await until(
      async () => (await manager.runtimeUpdates()).some((r) => r.agent === b.id && r.phase === 'failed'),
      'restart refused',
    )
    assert.equal((await manager.get(b.id)).agent.terminal, b.terminal)
    assert.ok(!calls.some((call) => call.includes('stage') || call.includes('activate')))
    assert.equal(fs.readFileSync(path.join(root, 'actions'), 'utf8'), 'stage\n')
  }
  fs.unlinkSync(pointer)
  await rejected()
  fs.writeFileSync(pointer, '2.0.0-1.0.0')
  await rejected()
  fs.writeFileSync(pointer, selected)
  fs.renameSync(path.join(base, selected), path.join(base, 'missing'))
  const failed = (await manager.runtimeUpdates()).find((r) => r.agent === b.id)
  assert.ok(failed?.problem && !failed.action && !failed.available)
  await rejected()
  assert.ok(calls.every((c) => c[0] === 'work' && c.slice(1, 5).join(' ') === 'hvm exec box --'))
})

test('Pi keeps the original turn and queue through an early end_turn and flushes late output before dispatch', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'pi', cwd: root })
  await manager.prompt(id, 'pi-test auto')
  await until(async () => (await manager.get(id)).agent.doing === 'compacting context', 'automatic compaction')
  const queued = await manager.prompt(id, 'next')
  assert.equal(queued.held.length, 1)
  await until(async () => (await entriesOf(manager, id)).filter((e) => e.kind === 'turn').length === 2, 'both turns')
  const entries = await entriesOf(manager, id)
  assert.deepEqual(
    entries.map((e) => e.kind),
    ['user', 'agent', 'turn', 'user', 'agent', 'turn'],
  )
  assert.deepEqual(entries[1], { kind: 'agent', text: 'after compaction' })
  assert.deepEqual(entries[2], { kind: 'turn', stopReason: 'end_turn' })
  assert.equal((await manager.get(id)).agent.error, undefined)
  manager.close()
  const recovered = agents()
  await recovered.recover()
  assert.deepEqual(await entriesOf(recovered, id), entries)
})

test('Pi manual compaction stays busy past RPC timeout, even across a server restart', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id, sessionId } = await manager.start({ kind: 'pi', cwd: root })
  await manager.prompt(id, 'pi-test manual')
  await until(async () => (await manager.get(id)).agent.doing === 'compacting context', 'manual compaction')
  manager.close()
  const recovered = agents()
  await recovered.recover()
  const { agent } = await recovered.get(id)
  assert.equal(agent.busy, true)
  assert.equal(agent.doing, 'compacting context')
  assert.equal(agent.sessionId, sessionId)
  await until(async () => (await lastTurn(recovered, id)) === 'end_turn', 'late manual success')
  assert.equal((await entriesOf(recovered, id)).length, 2)
  assert.equal((await recovered.get(id)).agent.busy, false)
  for (const text of ['pi-test manual failed', 'pi-test auto exit', 'pi-test timeout']) {
    await recovered.prompt(id, text)
    await until(async () => (await lastTurn(recovered, id)) === 'error', 'Pi failure')
    assert.match((await recovered.get(id)).agent.error ?? '', /Pi/)
  }
})

test('An empty Pi turn is an error and pauses held prompts until an explicit advance', async () => {
  const { root, agents } = setup()
  const manager = agents()
  const { id } = await manager.start({ kind: 'pi', cwd: root })
  await manager.prompt(id, 'pi-test empty')
  const token = (await manager.prompt(id, 'next')).held[0]?.advanceToken
  assert.ok(token)
  await until(async () => (await lastTurn(manager, id)) === 'error', 'empty turn')
  const { agent, entries } = await manager.get(id)
  assert.match(agent.error ?? '', /no output/)
  assert.equal(agent.busy, false)
  assert.equal(agent.held.length, 1)
  assert.equal(entries.length, 2)
  await assert.rejects(manager.prompt(id, 'bypass'), { code: 'TERMINALS_QUEUE_PAUSED' })
  manager.advance(id, token)
  assert.throws(
    () => {
      manager.advance(id, token)
    },
    { code: 'TERMINALS_QUEUE_CHANGED' },
  )
  await until(async () => (await lastTurn(manager, id)) === 'end_turn', 'released')
  assert.equal((await manager.get(id)).agent.error, undefined)
  assert.deepEqual(
    (await entriesOf(manager, id)).filter((e) => e.kind === 'user').map((e) => e.text),
    ['pi-test empty', 'next'],
  )
  const plain = await manager.start({ kind: 'plain', cwd: root })
  await manager.prompt(plain.id, 'pi-test empty')
  await until(async () => (await lastTurn(manager, plain.id)) === 'end_turn', 'other adapter')
})

test('managed pi-acp sees only fixed progress events alongside the original RPC stream', () => {
  const { root } = setup()
  const bin = path.join(root, '.local/share/argus/runtimes/pi/1.11.0-0.5.0/node_modules/.bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(
    path.join(bin, 'pi'),
    `#!/bin/sh
read -r request
echo '{"type":"compaction_start","reason":"threshold"}'
echo '{"type":"compaction_end","result":{"summary":"private"}}'
echo '{"type":"agent_settled","aborted":false}'
echo '{"id":"123","type":"response","command":"prompt","success":false,"error":"private"}'
`,
    { mode: 0o700 },
  )
  fs.writeFileSync(
    path.join(bin, 'pi-acp'),
    `
const pi = require('node:child_process').spawn('pi',['--mode','rpc'])
let received = ''
pi.stdout.on('data', chunk => { received += chunk })
pi.on('spawn', () => setImmediate(() => pi.stdin.end('go\\n')))
pi.on('close', () => { if (!received.includes('private')) process.exitCode = 1 })
`,
  )
  const adapter = { argv: ['pi-acp'] }
  const [sh, ...args] = managed(adapter, 'pi', { client: '1.11.0', acp: '0.5.0' }).argv
  assert.ok(sh)
  const result = spawnSync(sh, args, {
    env: { HOME: root, PATH: process.env.PATH },
    encoding: 'utf8',
    timeout: WAIT_MS,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown),
    ['auto', 'completed', 'settled', 'rejected', 'exited'].map((event) => ({
      jsonrpc: '2.0',
      method: '_argus/pi',
      params: { event },
    })),
  )
})

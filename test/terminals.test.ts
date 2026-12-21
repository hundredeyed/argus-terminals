// The terminals module against a fake herdr-core (test/fake-hc.ts): its routes, its errors, the connection's loss and
// return, the two WebSocket streams with their credit, and its API for other modules.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { Ajv } from 'ajv'
import type { FastifyInstance } from 'fastify'

import { buildServer } from '../../../src/server.ts'
import { auth, makeModules, onlyModules, status, testConfig, TOKEN, within } from '../../../test/helpers.ts'
import { hcHost } from '../agent-routes.ts'
import { EXAMPLES } from '../examples.ts'
import { Hc } from '../hc.ts'
import { socketPath } from '../index.ts'
import { methodsOf } from '../openrpc.ts'
import { fakeHc } from './fake-hc.ts'
import type { FakeHc } from './fake-hc.ts'

const MODULES = path.join(import.meta.dirname, '..', '..')
const TMP = path.join(import.meta.dirname, '.tmp')
const WAIT_MS = 3000

const apps = new Set<FastifyInstance>()
const fakes = new Set<FakeHc>()
afterEach(async () => {
  for (const app of apps) await app.close()
  apps.clear()
  for (const fake of fakes) await fake.close()
  fakes.clear()
})

// A socket path in a fresh folder, short enough for any system's limit.
function socketIn(): string {
  fs.mkdirSync(TMP, { recursive: true })
  return path.join(fs.mkdtempSync(path.join(TMP, 'hc-')), 'hc.sock')
}

async function start(socket: string, extra: { modulesDir?: string } = {}): Promise<FastifyInstance> {
  const app = await buildServer({
    config: testConfig({
      modulesDir: extra.modulesDir ?? MODULES,
      // In the repository's modules folder only terminals runs; a test's own folder runs what it holds.
      modules:
        extra.modulesDir === undefined
          ? onlyModules(MODULES, { terminals: { socket, reconnectMs: 100 } })
          : {
              hello: { enabled: false, settings: {} },
              notes: { enabled: false, settings: {} },
              terminals: { enabled: true, settings: { socket, reconnectMs: 100 } },
            },
    }),
    token: TOKEN,
  })
  apps.add(app)
  return app
}

async function withFake(): Promise<{ fake: FakeHc; app: FastifyInstance }> {
  const fake = await fakeHc(socketIn())
  fakes.add(fake)
  return { fake, app: await start(fake.socket) }
}

const post = (app: FastifyInstance, method: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: `/api/terminals/${method}`, headers: auth, payload })

// Polls until check() is true, for at most ms.
async function until(check: () => boolean | Promise<boolean>, what: string, ms = WAIT_MS): Promise<void> {
  await within(
    (async () => {
      while (!(await check())) await new Promise((resolve) => setTimeout(resolve, 20))
    })(),
    ms,
    what,
  )
}

test('every herdr-core method is a route, described by herdr-core; the two streams are WebSockets', async () => {
  const { app } = await withFake()
  assert.deepEqual({ ...(await status(app)) }.terminals, ['running', undefined])
  const skill = (await app.inject({ url: '/core/skill/terminals', headers: auth })).json()
  const doc = JSON.parse(fs.readFileSync(path.join(MODULES, 'terminals', 'herdr-core.openrpc.json'), 'utf8'))
  const methods = (doc.methods as { name: string; description: string }[]).filter((m) => m.name !== 'hello')
  // Every herdr-core method, and the agents' own routes (agent.start ... agent.rm and the agent.events WebSocket).
  const agentRoutes: unknown[] = skill.endpoints.filter((e: { url: string }) =>
    e.url.startsWith('/api/terminals/agent.'),
  )
  assert.equal(agentRoutes.length, 20)
  // A refusal of an agents' route has a code, which tells a client it from a server without the route.
  const recap = await app.inject({
    method: 'POST',
    url: '/api/terminals/agent.recap',
    headers: auth,
    payload: { agent: 'a00000000' },
  })
  assert.equal(recap.statusCode, 404)
  assert.equal(recap.json().code, 'TERMINALS_AGENT_NOT_FOUND')
  const runtimes: string[] = skill.endpoints
    .filter((e: { url: string }) => e.url.startsWith('/api/terminals/runtime.'))
    .map((e: { url: string; method: string }) => e.method + ' ' + e.url)
  assert.deepEqual(runtimes.toSorted(), ['GET /api/terminals/runtime.updates', 'POST /api/terminals/runtime.update'])
  assert.equal(skill.endpoints.length, methods.length + agentRoutes.length + runtimes.length)
  for (const m of methods) {
    const streamed = m.name === 'terminal.attach' || m.name === 'events.subscribe'
    const endpoint = skill.endpoints.find((e: { url: string }) => e.url === `/api/terminals/${m.name}`)
    assert.ok(endpoint !== undefined, m.name)
    assert.equal(endpoint.method, streamed ? 'GET' : 'POST', m.name)
    assert.equal(endpoint.websocket, streamed, m.name)
    if (!streamed) assert.equal(endpoint.description, m.description)
  }
  const run = skill.endpoints.find((e: { url: string }) => e.url === '/api/terminals/terminal.run')
  assert.equal(run.schema.body.type, 'object')
  assert.ok('argv' in run.schema.body.properties)
  assert.doesNotMatch(JSON.stringify(skill.endpoints), /\$ref/)
})

test("every method has an example body and answer, each fitting herdr-core's schema, shown with its endpoint", async () => {
  const doc = JSON.parse(fs.readFileSync(path.join(MODULES, 'terminals', 'herdr-core.openrpc.json'), 'utf8'))
  const ajv = new Ajv({ strict: false, validateFormats: false })
  const methods = methodsOf(doc)
  assert.deepEqual(
    methods.map((m) => m.name).filter((name) => !Object.hasOwn(EXAMPLES, name)),
    [],
  )
  for (const m of methods) {
    const example = EXAMPLES[m.name]
    assert.ok(example !== undefined)
    const body = ajv.compile(m.body)
    assert.ok(body(example.body), `${m.name} body: ${ajv.errorsText(body.errors)}`)
    const answer = ajv.compile(m.answer)
    assert.ok(answer(example.answer), `${m.name} answer: ${ajv.errorsText(answer.errors)}`)
  }
  const { app } = await withFake()
  const skill = (await app.inject({ url: '/core/skill/terminals', headers: auth })).json()
  const run = skill.endpoints.find((e: { url: string }) => e.url === '/api/terminals/terminal.run')
  assert.deepEqual(run.schema.body.examples, [EXAMPLES['terminal.run']?.body])
  assert.deepEqual(run.schema.response[200].examples, [EXAMPLES['terminal.run']?.answer])
})

test('a call goes to herdr-core with the body as its params, and the answer comes back as it is', async () => {
  const { fake, app } = await withFake()
  const run = await post(app, 'terminal.run', { argv: ['claude'], name: 'agent' })
  assert.equal(run.statusCode, 200, run.body)
  assert.deepEqual(run.json(), { address: 't2', name: 'agent', argv: ['claude'], labels: {} })
  assert.deepEqual(fake.calls.at(-1), { method: 'terminal.run', params: { argv: ['claude'], name: 'agent' } })
  const list = await post(app, 'terminal.list')
  assert.deepEqual(
    list.json().terminals.map((t: { address: string }) => t.address),
    ['t1', 't2'],
  )
})

test("herdr-core's errors come back in Fastify's shape, with TERMINALS_<KIND> codes; a bad body never reaches it", async () => {
  const { fake, app } = await withFake()
  const missing = await post(app, 'terminal.get', { terminal: 't99' })
  assert.equal(missing.statusCode, 404)
  assert.deepEqual(missing.json(), {
    statusCode: 404,
    code: 'TERMINALS_NOT_FOUND',
    error: 'Not Found',
    message: 'no terminal "t99" (see `hc ls --all`)',
  })
  const other = await post(app, 'doc.get', { name: 'x' })
  assert.equal(other.statusCode, 400)
  assert.equal(other.json().code, 'TERMINALS_INVALID_PARAMS')

  const calls = fake.calls.length
  const bad = await post(app, 'terminal.get', { nope: 1 })
  assert.equal(bad.statusCode, 400)
  assert.equal(bad.json().code, 'FST_ERR_VALIDATION')
  assert.equal(fake.calls.length, calls)
})

test('without herdr-core at start the module runs, its routes answer 503, and it connects once herdr-core is there', async () => {
  const socket = socketIn()
  const app = await start(socket)
  assert.deepEqual({ ...(await status(app)) }.terminals, ['running', undefined])
  // The routes come from the copy of herdr-core's API the module ships.
  const skill = (await app.inject({ url: '/core/skill/terminals', headers: auth })).json()
  assert.ok(skill.endpoints.length > 20)
  const down = await post(app, 'terminal.list')
  assert.equal(down.statusCode, 503)
  assert.deepEqual(down.json(), {
    statusCode: 503,
    code: 'TERMINALS_UNAVAILABLE',
    error: 'Service Unavailable',
    message: 'herdr-core is not connected',
  })
  fakes.add(await fakeHc(socket))
  await until(async () => (await post(app, 'terminal.list')).statusCode === 200, 'the module reconnected')
})

test('a client that gives up on a call herdr-core can cancel gets it cancelled there', async () => {
  const { fake, app } = await withFake()
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const abort = new AbortController()
  const asked = fetch(`${address}/api/terminals/machine.exec`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ line: 'sleep 1000' }),
    signal: abort.signal,
  }).catch(() => 'aborted')
  await until(() => fake.calls.some((c) => c.method === 'machine.exec'), 'the exec reached herdr-core')
  abort.abort()
  assert.equal(await asked, 'aborted')
  await until(() => fake.cancelled.length === 1, 'the cancel')
})

test('the calls that carry file contents take bodies beyond the 1 MiB the others take', async () => {
  const { app } = await withFake()
  const big = 'x'.repeat(2 << 20)
  const write = await post(app, 'file.write', { path: '/tmp/x', data: big })
  assert.equal(write.json().code, 'TERMINALS_INVALID_PARAMS') // reached herdr-core (the fake does not write files)
  const get = await post(app, 'terminal.get', { terminal: big })
  assert.equal(get.statusCode, 413)
})

test('a lost connection fails the calls on it with 503, and the module connects again', async () => {
  const { fake, app } = await withFake()
  assert.equal((await post(app, 'server.status')).statusCode, 200)
  fake.drop()
  await until(async () => (await post(app, 'server.status')).statusCode === 503, 'the loss was seen')
  await until(async () => (await post(app, 'server.status')).statusCode === 200, 'the module reconnected')
})

// The messages of a WebSocket, read one at a time with a time bound.
function reader(ws: WebSocket): (what: string) => Promise<string | Buffer> {
  const queue: (string | Buffer)[] = []
  const waiting: ((m: string | Buffer) => void)[] = []
  ws.binaryType = 'arraybuffer'
  ws.addEventListener('message', (event: MessageEvent) => {
    const data: unknown = event.data
    const message = typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer)
    const next = waiting.shift()
    if (next === undefined) queue.push(message)
    else next(message)
  })
  return (what) => {
    const queued = queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    return within(new Promise((resolve) => waiting.push(resolve)), WAIT_MS, what)
  }
}

async function open(app: FastifyInstance, url: string): Promise<WebSocket> {
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const ws = new WebSocket(`${address.replace('http', 'ws')}${url}`, ['argus', `argus-token.${TOKEN}`])
  await within(
    new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', reject)
    }),
    WAIT_MS,
    'the WebSocket opened',
  )
  return ws
}

test("attach gives a terminal's screen as bytes, takes keys, resizes, credits what it passed on, and detaches", async () => {
  const { fake, app } = await withFake()
  const ws = await open(app, '/api/terminals/terminal.attach?terminal=t1&cols=100&rows=30')
  const next = reader(ws)
  assert.deepEqual(JSON.parse(String(await next('the attached message'))), {
    attached: { address: 't1', name: 'shell', argv: ['sh'], labels: { role: 'test' } },
  })
  // The first paint came in the same read as the attach reply: it is not lost.
  assert.equal(String(await next('the first paint')), 'paint of t1\r\n')
  assert.deepEqual(fake.calls.at(-1), {
    method: 'terminal.attach',
    params: { terminal: 't1', cols: 100, rows: 30, observe: false, history: 0 },
  })
  ws.send(new TextEncoder().encode('ls\r'))
  assert.equal(String(await next('the echo')), 'echo:ls\r')
  ws.send(JSON.stringify({ resize: [120, 40] }))
  await until(() => fake.frames.some((f) => f.kind === 3), 'the RESIZE frame')
  const resize = fake.frames.find((f) => f.kind === 3)
  assert.deepEqual([resize?.payload.readUInt16LE(0), resize?.payload.readUInt16LE(2)], [120, 40])
  const channel = resize?.channel ?? 0
  await until(() => fake.credit.get(channel) === 'paint of t1\r\n'.length + 'echo:ls\r'.length, 'the credit')

  fake.finish('t1', { exit: 0 })
  assert.deepEqual(JSON.parse(String(await next('the closed message'))), { closed: { exit: 0 } })
})

test('a client that closes the attach WebSocket detaches its viewer in herdr-core', async () => {
  const { fake, app } = await withFake()
  const ws = await open(app, '/api/terminals/terminal.attach?terminal=t1')
  const next = reader(ws)
  await next('the attached message')
  ws.close()
  await until(() => fake.frames.some((f) => f.kind === 2), 'the CLOSE frame')
})

test('attach to a terminal herdr-core does not have says so, then closes', async () => {
  const { app } = await withFake()
  const ws = await open(app, '/api/terminals/terminal.attach?terminal=t99')
  const next = reader(ws)
  assert.equal(JSON.parse(String(await next('the error'))).error.code, 'TERMINALS_NOT_FOUND')
})

test('events give the matching terminals, then every change, and credit each event read', async () => {
  const { fake, app } = await withFake()
  const ws = await open(app, '/api/terminals/events.subscribe?label=role%3Dtest')
  const next = reader(ws)
  const subscribed = JSON.parse(String(await next('the snapshot')))
  assert.equal(subscribed.subscribed.seq, 1)
  assert.deepEqual(fake.calls.at(-1), { method: 'events.subscribe', params: { labels: { role: 'test' } } })
  assert.deepEqual(JSON.parse(String(await next('the first event'))), {
    jsonrpc: '2.0',
    method: 'event',
    params: { type: 'status', terminal: 't1', data: { status: 'idle' }, seq: 2 },
  })
  fake.event({ type: 'title', terminal: 't1', data: { title: 'vim' }, seq: 3 })
  assert.equal(JSON.parse(String(await next('the pushed event'))).params.data.title, 'vim')
  await until(() => [...fake.credit.values()].some((bytes) => bytes > 0), 'the credit')
})

test('another module calls herdr-core through the API: calls, events and an attach', async () => {
  const fake = await fakeHc(socketIn())
  fakes.add(fake)
  const caller = await makeModules({
    caller: {
      needs: { modules: { terminals: '*' } },
      code: `export default async (app) => {
        const { terminals } = app.modules
        app.get('/try', { schema: { description: 'uses the terminals API' } }, async () => {
          const list = await terminals.call('terminal.list')
          const events = await terminals.events({ terminal: 't1' })
          const first = await events[Symbol.asyncIterator]().next()
          events.close()
          const attached = await terminals.attach({ terminal: 't1', cols: 80, rows: 24 })
          const paint = await attached.output[Symbol.asyncIterator]().next()
          attached.close()
          let missing
          try { await terminals.call('terminal.get', { terminal: 't99' }) } catch (err) { missing = err.kind }
          return {
            connected: terminals.connected(),
            count: list.terminals.length,
            event: first.value.params.type,
            paint: Buffer.from(paint.value).toString(),
            missing,
            methods: terminals.methods().includes('terminal.run'),
          }
        })
      }`,
    },
  })
  // The caller and the terminals module, side by side in one modules folder.
  fs.cpSync(path.join(MODULES, 'terminals'), path.join(caller, 'terminals'), { recursive: true })
  const app = await start(fake.socket, { modulesDir: caller })
  const answer = await app.inject({ url: '/api/caller/try', headers: auth })
  assert.equal(answer.statusCode, 200, answer.body)
  assert.deepEqual(answer.json(), {
    connected: true,
    count: 1,
    event: 'status',
    paint: 'paint of t1\r\n',
    missing: 'not_found',
    methods: true,
  })
})

test('onCall tells a listener of every answered call, from a route or the API, before the caller gets the answer', async () => {
  const fake = await fakeHc(socketIn())
  fakes.add(fake)
  const listener = await makeModules({
    listener: {
      needs: { modules: { terminals: '*' } },
      code: `export default async (app) => {
        const { terminals } = app.modules
        const seen = []
        const stop = terminals.onCall(async (call) => {
          await new Promise((resolve) => setTimeout(resolve, 20))
          seen.push([call.method, call.params.terminal ?? null, call.result.turn ?? null])
        })
        terminals.onCall(() => { throw new Error('a broken listener') })
        app.get('/seen', { schema: { description: 'what the listener saw' } }, async () => seen)
        app.get('/api-send', { schema: { description: 'a send through the API' } }, async () => {
          const result = await terminals.call('terminal.send', { terminal: 't1', text: 'two' })
          const count = seen.length
          stop()
          await terminals.call('terminal.list')
          return { turn: result.turn, count, after: seen.length }
        })
      }`,
    },
  })
  fs.cpSync(path.join(MODULES, 'terminals'), path.join(listener, 'terminals'), { recursive: true })
  const app = await start(fake.socket, { modulesDir: listener })
  const sent = await app.inject({
    method: 'POST',
    url: '/api/terminals/terminal.send',
    headers: auth,
    payload: { terminal: 't1', text: 'one' },
  })
  assert.equal(sent.statusCode, 200, sent.body)
  assert.equal(sent.json().turn, 1)
  // The listener ran before the answer; a failing listener changed nothing.
  assert.deepEqual((await app.inject({ url: '/api/listener/seen', headers: auth })).json(), [
    ['terminal.send', 't1', 1],
  ])
  const failed = await app.inject({
    method: 'POST',
    url: '/api/terminals/terminal.get',
    headers: auth,
    payload: { terminal: 't9' },
  })
  assert.equal(failed.statusCode, 404)
  assert.equal(
    (await app.inject({ url: '/api/listener/seen', headers: auth })).json().length,
    1,
    'a refused call is not told',
  )
  assert.deepEqual((await app.inject({ url: '/api/listener/api-send', headers: auth })).json(), {
    turn: 2,
    count: 2,
    after: 2,
  })
})

test('the socket is the one hc would use: the setting, else HC_SOCKET, else the runtime folder, else the state folder', () => {
  const home = os.homedir()
  assert.equal(socketPath({ socket: '/s.sock', reconnectMs: 1000 }, { HC_SOCKET: '/e.sock' }), '/s.sock')
  assert.equal(socketPath({ reconnectMs: 1000 }, { HC_SOCKET: '/e.sock' }), '/e.sock')
  assert.equal(
    socketPath({ reconnectMs: 1000 }, { XDG_RUNTIME_DIR: '/run/user/7', HC_SESSION: 'work' }),
    '/run/user/7/herdr-core/work.sock',
  )
  // Without a runtime folder (as on macOS), the state folder holds it.
  if (!fs.existsSync(`/run/user/${String(os.userInfo().uid)}`)) {
    assert.equal(
      socketPath({ session: 'lab', reconnectMs: 1000 }, { XDG_STATE_HOME: '/st' }),
      '/st/herdr-core/lab/lab.sock',
    )
    assert.equal(socketPath({ reconnectMs: 1000 }, {}), path.join(home, '.local/state/herdr-core/default/default.sock'))
  }
})

test("an agent's file is read by bytes: complete lines, from where the last read ended, past any size", async () => {
  const fake = await fakeHc(socketIn())
  fakes.add(fake)
  const hc = new Hc({ socket: fake.socket, reconnectMs: 100 })
  await hc.connect()
  try {
    const host = hcHost(hc)
    const file = path.join(fs.mkdtempSync(path.join(TMP, 'read-')), 'out.jsonl')
    // Not written yet.
    assert.deepEqual(await host.read(file, undefined, 0), { lines: [], next: 0 })
    fs.writeFileSync(file, '{"a":1}\n{"б":"два"}\n{"half')
    const first = await host.read(file, undefined, 0)
    assert.deepEqual(first.lines, ['{"a":1}', '{"б":"два"}'])
    assert.equal(first.next, Buffer.byteLength('{"a":1}\n{"б":"два"}\n'))
    // The line still being written comes once it is whole.
    assert.deepEqual(await host.read(file, undefined, first.next), { lines: [], next: first.next })
    fs.appendFileSync(file, '":true}\n')
    const second = await host.read(file, undefined, first.next)
    assert.deepEqual(second.lines, ['{"half":true}'])
    assert.equal(second.next, fs.statSync(file).size)

    // A file of many megabytes: every read starts at the byte the last one ended on (on a megabyte's edge or not),
    // and its answers, frames of megabytes that come in many pieces, give every line once.
    const big = path.join(path.dirname(file), 'big.jsonl')
    const lines = Array.from({ length: 9000 }, (_, i) => JSON.stringify({ i, text: 'ж'.repeat(500 + (i % 97)) }))
    // Two megabytes exactly before the next line, so one read starts on the edge.
    lines[0] = 'x'.repeat(2 * 1024 * 1024 - 1)
    fs.writeFileSync(big, `${lines.join('\n')}\n`)
    const got: string[] = []
    for (let at = 2 * 1024 * 1024, reads = 0; ; reads += 1) {
      assert.ok(reads < 100, 'the reading ends')
      const part = await host.read(big, undefined, at)
      if (part.next === at) break
      for (const line of part.lines) got.push(line)
      at = part.next
    }
    assert.equal(got.length, lines.length - 1)
    assert.deepEqual(got, lines.slice(1))
    // From a byte that is on no edge, and from past the end.
    const from = Buffer.byteLength(`${lines.slice(0, 5000).join('\n')}\n`)
    assert.equal((await host.read(big, undefined, from)).lines[0], lines[5000])
    const size = fs.statSync(big).size
    assert.deepEqual(await host.read(big, undefined, size), { lines: [], next: size })
    assert.deepEqual(await host.read(big, undefined, size + 5), { lines: [], next: size + 5 })
  } finally {
    hc.close()
  }
})

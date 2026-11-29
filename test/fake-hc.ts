// A small herdr-core for the terminals module's tests: its socket, its handshake and its framed protocol
// ([channel u32 LE][kind u8][length u32 LE][payload]), with a few methods behind them. It answers rpc.discover with
// the OpenRPC document the module ships, keeps terminals in memory, echoes what is typed into an attached terminal,
// and records what the module sent: calls, frames on stream channels, credit.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const DATA = 0
const CREDIT = 1
const CLOSE = 2

const DOC = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, '..', 'herdr-core.openrpc.json'), 'utf8'),
) as unknown

const frame = (channel: number, kind: number, payload: Uint8Array | string): Buffer => {
  const body = typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(payload)
  const head = Buffer.alloc(9)
  head.writeUInt32LE(channel, 0)
  head.writeUInt8(kind, 4)
  head.writeUInt32LE(body.length, 5)
  return Buffer.concat([head, body])
}

export interface Terminal {
  address: string
  name: string | null
  argv: string[]
  labels: Record<string, string>
  // Given for a terminal the agents are to find (they read its state and folder).
  state?: string
  cwd?: string
}

export interface FakeHc {
  socket: string
  calls: { method: string; params: Record<string, unknown> }[]
  frames: { channel: number; kind: number; payload: Buffer }[] // what the module sent on stream channels
  credit: Map<number, number> // channel -> bytes acknowledged
  cancelled: number[] // the ids of calls the module asked to give up ($/cancelRequest)
  terminals: Terminal[]
  // An event to every subscriber, as herdr-core sends one: a JSON-RPC notification on its own line.
  event(params: Record<string, unknown>): void
  // Output of a terminal to every viewer attached to it.
  output(address: string, bytes: string): void
  // Ends every attach to a terminal, as herdr-core does when its program ends.
  finish(address: string, reason: Record<string, unknown>): void
  // Cuts every connection: the module must see the loss and come back.
  drop(): void
  close(): Promise<void>
}

class RpcError extends Error {
  readonly kind: string
  constructor(kind: string, message: string) {
    super(message)
    this.kind = kind
  }
}

export async function fakeHc(socket: string): Promise<FakeHc> {
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  fs.rmSync(socket, { force: true })
  const connections = new Set<net.Socket>()
  const viewers = new Map<number, { socket: net.Socket; address: string }>()
  const subscribers = new Map<number, net.Socket>()
  let nextChannel = 1
  let turns = 0
  const fake: FakeHc = {
    socket,
    calls: [],
    frames: [],
    credit: new Map(),
    cancelled: [],
    terminals: [{ address: 't1', name: 'shell', argv: ['sh'], labels: { role: 'test' } }],
    event(params) {
      const line = `${JSON.stringify({ jsonrpc: '2.0', method: 'event', params })}\n`
      for (const [channel, conn] of subscribers) conn.write(frame(channel, DATA, line))
    },
    output(address, bytes) {
      for (const [channel, viewer] of viewers)
        if (viewer.address === address) viewer.socket.write(frame(channel, DATA, bytes))
    },
    finish(address, reason) {
      for (const [channel, viewer] of viewers) {
        if (viewer.address !== address) continue
        viewer.socket.write(frame(channel, CLOSE, JSON.stringify(reason)))
        viewers.delete(channel)
      }
    },
    drop() {
      for (const conn of connections) conn.destroy()
    },
    close() {
      fake.drop()
      return new Promise((resolve) =>
        server.close(() => {
          resolve()
        }),
      )
    },
  }

  const find = (address: unknown): Terminal => {
    const t = fake.terminals.find((x) => x.address === address || x.name === address)
    if (t === undefined) throw new RpcError('not_found', `no terminal "${String(address)}" (see \`hc ls --all\`)`)
    return t
  }

  // The reply, and the frames a stream sends at once, written together as herdr-core's writer may.
  const handle = (
    conn: net.Socket,
    method: string,
    params: Record<string, unknown>,
  ): { result: unknown; after?: Buffer[] } => {
    switch (method) {
      case 'rpc.discover':
        return { result: DOC }
      case 'server.status':
        return { result: { version: '0.1.21', live: fake.terminals.length } }
      case 'terminal.list':
        return { result: { terminals: fake.terminals, machines: [], hidden_finished: 0 } }
      case 'terminal.get':
        return { result: find(params.terminal) }
      case 'terminal.run': {
        const argv = Array.isArray(params.argv) ? params.argv.map(String) : []
        const t: Terminal = {
          address: `t${String(fake.terminals.length + 1)}`,
          name: typeof params.name === 'string' ? params.name : null,
          argv,
          labels: {},
        }
        fake.terminals.push(t)
        // RunResult is the terminal itself.
        return { result: t }
      }
      case 'terminal.send': {
        // SendResult: the turn the text went in on.
        find(params.terminal)
        turns += 1
        return { result: { turn: turns, started: true, status: 'working', wait: null } }
      }
      case 'terminal.attach': {
        const t = find(params.terminal)
        const channel = nextChannel++
        viewers.set(channel, { socket: conn, address: t.address })
        return {
          result: { channel, terminal: t, resize_notifications: false, automatic_input: false },
          after: [frame(channel, DATA, `paint of ${t.address}\r\n`)],
        }
      }
      case 'events.subscribe': {
        const channel = nextChannel++
        subscribers.set(channel, conn)
        const first = {
          jsonrpc: '2.0',
          method: 'event',
          params: { type: 'status', terminal: 't1', data: { status: 'idle' }, seq: 2 },
        }
        return {
          result: { seq: 1, terminals: fake.terminals, channel },
          after: [frame(channel, DATA, `${JSON.stringify(first)}\n`)],
        }
      }
      case 'machine.exec': {
        // Run for real, here; a machine of its own is not known to the fake.
        if (typeof params.on === 'string') throw new RpcError('machine_unknown', `no machine "${params.on}"`)
        const argv = Array.isArray(params.argv) ? params.argv.map(String) : ['sh', '-c', String(params.line)]
        const [program = 'true', ...args] = argv
        // herdr-core keeps 8 MB of what a program writes; Node's own limit of 1 MB would fail a read of that size.
        const ran = spawnSync(program, args, {
          cwd: typeof params.cwd === 'string' ? params.cwd : undefined,
          maxBuffer: 64 * 1024 * 1024,
        })
        return {
          result: {
            code: ran.status,
            signal: null,
            ms: 1,
            stdout: ran.stdout.toString('base64'),
            stderr: ran.stderr.toString('base64'),
            timed_out: false,
            truncated: false,
          },
        }
      }
      case 'file.read': {
        if (typeof params.on === 'string') throw new RpcError('machine_unknown', `no machine "${params.on}"`)
        const file = String(params.path)
        if (!fs.existsSync(file)) throw new RpcError('not_found', `no file ${file}`)
        const all = fs.readFileSync(file, 'utf8').split('\n')
        if (all.at(-1) === '') all.pop()
        const offset = typeof params.offset === 'number' ? params.offset : 1
        const limit = typeof params.limit === 'number' ? params.limit : all.length
        const lines = all.slice(offset - 1, offset - 1 + limit)
        return {
          result: {
            text: lines.map((l) => `${l}\n`).join(''),
            first: offset,
            last: offset + lines.length - 1,
            lines: all.length,
          },
        }
      }
      default:
        throw new RpcError('invalid_params', `the fake herdr-core does not do ${method}`)
    }
  }

  const server = net.createServer((conn) => {
    connections.add(conn)
    conn.on('close', () => {
      connections.delete(conn)
      for (const [channel, viewer] of viewers) if (viewer.socket === conn) viewers.delete(channel)
      for (const [channel, sub] of subscribers) if (sub === conn) subscribers.delete(channel)
    })
    conn.on('error', () => {})
    let buffer = Buffer.alloc(0)
    let framed = false
    conn.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (!framed) {
        const end = buffer.indexOf(0x0a)
        if (end === -1) return
        buffer = buffer.subarray(end + 1)
        framed = true
        const hello = {
          generation: 1,
          version: '0.1.21',
          core: { id: 'fake', name: 'fake' },
          framed: true,
          methods: [],
          features: ['framed', 'attach', 'events'],
        }
        conn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, result: hello })}\n`)
      }
      while (buffer.length >= 9) {
        const channel = buffer.readUInt32LE(0)
        const kind = buffer.readUInt8(4)
        const length = buffer.readUInt32LE(5)
        if (buffer.length < 9 + length) return
        const payload = Buffer.from(buffer.subarray(9, 9 + length))
        buffer = buffer.subarray(9 + length)
        if (channel !== 0) {
          fake.frames.push({ channel, kind, payload })
          if (kind === CREDIT) fake.credit.set(channel, (fake.credit.get(channel) ?? 0) + payload.readUInt32LE(0))
          // Typing into a viewer comes back as its output.
          if (kind === DATA && viewers.has(channel))
            conn.write(frame(channel, DATA, `echo:${payload.toString('utf8')}`))
          if (kind === CLOSE) {
            viewers.delete(channel)
            subscribers.delete(channel)
          }
          continue
        }
        const request = JSON.parse(payload.toString('utf8')) as {
          id?: number
          method: string
          params?: Record<string, unknown>
        }
        if (request.method === '$/cancelRequest' && typeof request.params?.id === 'number') {
          fake.cancelled.push(request.params.id)
          continue
        }
        if (request.id === undefined) continue
        const params = request.params ?? {}
        fake.calls.push({ method: request.method, params })
        // An exec of `sleep` never ends on its own: only a cancel stops it, and then nothing is answered. Other
        // execs run here (see handle).
        if (request.method === 'machine.exec' && typeof params.line === 'string' && params.line.startsWith('sleep'))
          continue
        try {
          const { result, after = [] } = handle(conn, request.method, params)
          conn.write(
            Buffer.concat([frame(0, DATA, JSON.stringify({ jsonrpc: '2.0', id: request.id, result })), ...after]),
          )
        } catch (err) {
          const errorKind = err instanceof RpcError ? err.kind : 'internal'
          const message = err instanceof Error ? err.message : String(err)
          const reply = { jsonrpc: '2.0', id: request.id, error: { code: -32000, message, data: { kind: errorKind } } }
          conn.write(frame(0, DATA, JSON.stringify(reply)))
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  return fake
}

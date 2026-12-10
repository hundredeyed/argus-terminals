// One connection to herdr-core, the daemon that keeps the terminals: JSON-RPC 2.0 over its Unix socket, switched to
// framed mode by `hello`. Every frame is [channel u32 LE][kind u8][length u32 LE][payload]. Channel 0 carries the calls
// and their replies; a stream (an attach, an event subscription) gets a channel of its own, whose DATA the reader
// acknowledges with CREDIT so the daemon keeps sending. The connection is made again when it is lost: calls made
// meanwhile fail at once with `unavailable`, and every open stream ends (the daemon ends them too).
import net from 'node:net'

export const DATA = 0
const CREDIT = 1
const CLOSE = 2
export const RESIZE = 3
export const FOCUS = 4
export const FACTS = 5
// Kind 6, AUTOMATIC_INPUT (a terminal's own replies to queries), is not sent: input goes as DATA.

const HEADER = 9
const MAX_PAYLOAD = 16 << 20
// The most bytes kept for a channel before anyone listens on it: the daemon's own first window.
const EARLY_LIMIT = 256 * 1024

function encode(channel: number, kind: number, payload: Uint8Array): Buffer {
  const frame = Buffer.alloc(HEADER + payload.length)
  frame.writeUInt32LE(channel, 0)
  frame.writeUInt8(kind, 4)
  frame.writeUInt32LE(payload.length, 5)
  frame.set(payload, HEADER)
  return frame
}

// An error herdr-core answered, with its stable kind (`not_found`, `invalid_params`, ...), or one of this
// connection's own: `unavailable` (no daemon, or the line was lost) and `protocol` (it said something unreadable).
export class HcError extends Error {
  readonly kind: string
  readonly data: unknown

  constructor(kind: string, message: string, data?: unknown) {
    super(message)
    this.kind = kind
    this.data = data
  }
}

// What a stream's owner hears on its channel.
export interface StreamHandler {
  frame(kind: number, payload: Buffer): void
  // The stream is over: the daemon closed it (`reason`, its CLOSE payload), or the connection was lost.
  end(reason: Buffer | null): void
}

interface Settle {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

export interface HcOptions {
  socket: string
  reconnectMs: number
  onState?: (state: 'connected' | 'lost', detail: string) => void
}

export class Hc {
  #opts: HcOptions
  #socket: net.Socket | null = null
  #framed = false
  #buffer = Buffer.alloc(0)
  // What came since the buffer was last read, not yet joined to it, and how many bytes the buffer must hold before
  // the next frame can be read. Joining every piece as it came copied a frame of megabytes (a read of an agent's
  // file) once per piece: 11 of the 17 s reading a 254 MB file went there (2026-12-10).
  #arrived: Buffer[] = []
  #arrivedBytes = 0
  #need = 0
  #nextId = 1
  #calls = new Map<number, Settle>()
  #streams = new Map<number, StreamHandler>()
  // Frames of a channel nobody listens on yet: a stream's first frames can come in the same read as the reply that
  // opened it, before the caller had a turn to listen. Kept until listen() or a CLOSE, at most EARLY_LIMIT bytes.
  #early = new Map<number, { frames: [number, Buffer][]; bytes: number }>()
  #closing = false
  #timer: NodeJS.Timeout | undefined
  #hello: Record<string, unknown> | null = null

  constructor(opts: HcOptions) {
    this.#opts = opts
  }

  get connected(): boolean {
    return this.#framed
  }

  // What the daemon said about itself on the last handshake: version, methods, features.
  get hello(): Record<string, unknown> | null {
    return this.#hello
  }

  // Connects once; rejects when the daemon cannot be reached. Later losses reconnect on their own.
  async connect(): Promise<void> {
    await this.#open()
  }

  // Keeps trying, every reconnectMs, until a connection is made or close() is called.
  connectInBackground(): void {
    this.#schedule()
  }

  close(): void {
    this.#closing = true
    clearTimeout(this.#timer)
    this.#socket?.destroy()
    this.#lost('the connection was closed')
  }

  // A JSON-RPC call on channel 0. With `ms`, one not answered by then is given up (and the daemon asked to give it
  // up too): a caller that runs calls one after another is not held forever by one.
  call(method: string, params: Record<string, unknown> = {}, ms?: number): Promise<unknown> {
    const { id, result } = this.begin(method, params)
    if (ms === undefined) return result
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const settle = this.#calls.get(id)
        if (settle === undefined) return
        this.#calls.delete(id)
        this.cancel(id)
        reject(new HcError('timeout', `${method} got no answer in ${String(ms)} ms`))
      }, ms)
    })
    return Promise.race([result, late]).finally(() => {
      clearTimeout(timer)
    })
  }

  // A call, with its id, so that it can be cancelled.
  begin(method: string, params: Record<string, unknown> = {}): { id: number; result: Promise<unknown> } {
    const socket = this.#socket
    const id = this.#nextId++
    if (socket === null || !this.#framed) {
      return { id, result: Promise.reject(new HcError('unavailable', 'herdr-core is not connected')) }
    }
    const request = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    const result = new Promise<unknown>((resolve, reject) => {
      this.#calls.set(id, { resolve, reject })
      socket.write(encode(0, DATA, Buffer.from(request)))
    })
    return { id, result }
  }

  // Whether a call is still waiting for its answer.
  pending(id: number): boolean {
    return this.#calls.has(id)
  }

  // Asks the daemon to give up a call it is still running (an exec, a put, a send held for a draft).
  cancel(id: number): void {
    this.#socket?.write(
      encode(0, DATA, Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } }))),
    )
  }

  // Listens on a channel a call opened; the frames that came before are delivered first.
  listen(channel: number, handler: StreamHandler): void {
    this.#streams.set(channel, handler)
    const early = this.#early.get(channel)
    this.#early.delete(channel)
    for (const [kind, payload] of early?.frames ?? []) this.#stream(channel, kind, payload)
  }

  send(channel: number, kind: number, payload: Uint8Array = new Uint8Array()): void {
    if (this.#framed) this.#socket?.write(encode(channel, kind, payload))
  }

  // Acknowledges bytes read from a stream, so the daemon sends more.
  credit(channel: number, bytes: number): void {
    const payload = Buffer.alloc(4)
    payload.writeUInt32LE(bytes, 0)
    this.send(channel, CREDIT, payload)
  }

  // Ends a stream from this side: the daemon detaches the viewer or ends the subscription.
  closeStream(channel: number): void {
    this.#streams.delete(channel)
    this.#early.delete(channel)
    this.send(channel, CLOSE)
  }

  #schedule(): void {
    if (this.#closing) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      this.#open().catch(() => {
        this.#schedule()
      })
    }, this.#opts.reconnectMs)
    this.#timer.unref()
  }

  #open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.#opts.socket)
      let settled = false
      const fail = (err: Error) => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new HcError('unavailable', `cannot reach herdr-core at ${this.#opts.socket}: ${err.message}`))
      }
      socket.once('error', fail)
      socket.once('connect', () => {
        // The handshake is the one plain line; the reply is a line too, and framing starts after it.
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'hello', params: { framed: true } })}\n`)
      })
      socket.on('data', (chunk: Buffer) => {
        this.#arrived.push(chunk)
        this.#arrivedBytes += chunk.length
        if (this.#framed && this.#buffer.length + this.#arrivedBytes < this.#need) return
        this.#buffer = Buffer.concat([this.#buffer, ...this.#arrived])
        this.#arrived = []
        this.#arrivedBytes = 0
        if (!this.#framed) {
          const end = this.#buffer.indexOf(0x0a)
          if (end === -1) return
          const line = this.#buffer.subarray(0, end).toString('utf8')
          this.#buffer = this.#buffer.subarray(end + 1)
          let reply: unknown
          try {
            reply = JSON.parse(line)
          } catch {
            fail(new Error('its handshake reply is not JSON'))
            return
          }
          const result = isObject(reply) && isObject(reply.result) ? reply.result : null
          if (result === null || result.framed !== true) {
            const error = isObject(reply) && isObject(reply.error) ? String(reply.error.message) : 'no framed mode'
            fail(new Error(`its handshake was refused: ${error}`))
            return
          }
          settled = true
          this.#hello = result
          this.#socket = socket
          this.#framed = true
          socket.off('error', fail)
          socket.on('error', () => {
            // 'close' follows, and handles the loss.
          })
          socket.on('close', () => {
            if (this.#socket === socket) this.#lost('the connection to herdr-core was lost')
          })
          this.#opts.onState?.('connected', typeof result.version === 'string' ? result.version : '')
          resolve()
        }
        this.#frames()
      })
      socket.once('close', () => {
        fail(new Error('it closed the connection'))
      })
    })
  }

  #frames(): void {
    this.#need = 0
    while (this.#buffer.length >= HEADER) {
      const channel = this.#buffer.readUInt32LE(0)
      const kind = this.#buffer.readUInt8(4)
      const length = this.#buffer.readUInt32LE(5)
      if (length > MAX_PAYLOAD) {
        this.#socket?.destroy(new Error(`a frame of ${String(length)} bytes`))
        return
      }
      if (this.#buffer.length < HEADER + length) {
        this.#need = HEADER + length
        return
      }
      const payload = this.#buffer.subarray(HEADER, HEADER + length)
      this.#buffer = this.#buffer.subarray(HEADER + length)
      if (channel === 0) this.#reply(payload)
      else this.#stream(channel, kind, Buffer.from(payload))
    }
  }

  #reply(payload: Buffer): void {
    let message: unknown
    try {
      message = JSON.parse(payload.toString('utf8'))
    } catch {
      return
    }
    if (!isObject(message) || typeof message.id !== 'number') return
    const settle = this.#calls.get(message.id)
    if (settle === undefined) return
    this.#calls.delete(message.id)
    if (isObject(message.error)) {
      const { error } = message
      const data = error.data
      const kind = isObject(data) && typeof data.kind === 'string' ? data.kind : 'error'
      settle.reject(new HcError(kind, typeof error.message === 'string' ? error.message : kind, data))
    } else settle.resolve(message.result)
  }

  #stream(channel: number, kind: number, payload: Buffer): void {
    const handler = this.#streams.get(channel)
    if (handler === undefined) {
      if (kind === CLOSE) {
        this.#early.delete(channel)
        return
      }
      const early = this.#early.get(channel) ?? { frames: [], bytes: 0 }
      if (early.bytes + payload.length > EARLY_LIMIT) return
      early.frames.push([kind, payload])
      early.bytes += payload.length
      this.#early.set(channel, early)
      return
    }
    if (kind === CLOSE) {
      this.#streams.delete(channel)
      handler.end(payload)
    } else handler.frame(kind, payload)
  }

  #lost(detail: string): void {
    const wasFramed = this.#framed
    this.#framed = false
    this.#socket = null
    this.#buffer = Buffer.alloc(0)
    this.#arrived = []
    this.#arrivedBytes = 0
    this.#need = 0
    this.#early.clear()
    for (const settle of this.#calls.values()) settle.reject(new HcError('unavailable', detail))
    this.#calls.clear()
    const streams = [...this.#streams.values()]
    this.#streams.clear()
    for (const stream of streams) stream.end(null)
    if (wasFramed) this.#opts.onState?.('lost', detail)
    this.#schedule()
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

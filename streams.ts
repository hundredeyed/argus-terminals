// The two streams of herdr-core: a terminal's screen (terminal.attach) and the terminals' changes (events.subscribe).
// Each is a WebSocket for clients and an async iterator for other modules. Both read the daemon's stream with credit:
// bytes are acknowledged once they are passed on, so a slow reader slows the daemon instead of piling up here.
import { Type } from '@fastify/type-provider-typebox'
import type { ArgusApp } from 'argus'

import { DATA, FACTS, FOCUS, HcError, RESIZE, isObject } from './hc.ts'
import type { Hc } from './hc.ts'
import { answerOf } from './openrpc.ts'

export interface AttachParams {
  terminal: string
  cols: number
  rows: number
  observe?: boolean // watch without becoming the viewer that sets the size
  history?: number // scrollback lines to show first
  [param: string]: unknown // the other params of terminal.attach, passed on as they are
}

export interface Attachment {
  terminal: unknown // the terminal's facts, from the attach reply
  output: AsyncIterable<Uint8Array> // raw VT bytes: the first paint, then live output; ends with the stream
  ended: Promise<unknown> // why the stream ended: herdr-core's reason, or null when the connection was lost
  write(input: Uint8Array | string): void
  resize(cols: number, rows: number): void
  focus(focused: boolean): void
  close(): void
}

export interface EventFilter {
  terminal?: string
  children_of?: string
  labels?: Record<string, string>
}

export interface EventStream extends AsyncIterable<Record<string, unknown>> {
  seq: number // events after this sequence follow
  terminals: unknown[] // the matching terminals when the subscription began
  close(): void
}

// A queue a stream pushes into and a reader pulls from; `taken` runs as each item is pulled.
function queue<T>(taken: (item: T) => void): {
  push(item: T): void
  end(): void
  iterator: AsyncIterable<T>
} {
  const items: T[] = []
  const waiting: ((result: IteratorResult<T>) => void)[] = []
  let ended = false
  return {
    push(item) {
      const next = waiting.shift()
      if (next === undefined) items.push(item)
      else {
        taken(item)
        next({ value: item, done: false })
      }
    },
    end() {
      ended = true
      for (const next of waiting.splice(0)) next({ value: undefined, done: true })
    },
    iterator: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const item = items.shift()
          if (item !== undefined) {
            taken(item)
            return Promise.resolve({ value: item, done: false })
          }
          if (ended) return Promise.resolve({ value: undefined, done: true })
          return new Promise<IteratorResult<T>>((resolve) => waiting.push(resolve))
        },
      }),
    },
  }
}

const sizeFrame = (cols: number, rows: number): Buffer => {
  const payload = Buffer.alloc(4)
  payload.writeUInt16LE(cols, 0)
  payload.writeUInt16LE(rows, 2)
  return payload
}

const reasonOf = (payload: Buffer | null): unknown => {
  if (payload === null || payload.length === 0) return null
  try {
    return JSON.parse(payload.toString('utf8'))
  } catch {
    return payload.toString('utf8')
  }
}

export async function attachStream(hc: Hc, params: AttachParams): Promise<Attachment> {
  const reply = await hc.call('terminal.attach', params)
  if (!isObject(reply) || typeof reply.channel !== 'number')
    throw new HcError('protocol', 'terminal.attach gave no channel')
  const { channel } = reply
  const { promise: ended, resolve: resolveEnded } = Promise.withResolvers<unknown>()
  const output = queue<Buffer>((chunk) => {
    hc.credit(channel, chunk.length)
  })
  let open = true
  hc.listen(channel, {
    frame(kind, payload) {
      if (kind === DATA) output.push(payload)
    },
    end(reason) {
      open = false
      output.end()
      resolveEnded(reasonOf(reason))
    },
  })
  return {
    terminal: reply.terminal,
    output: output.iterator,
    ended,
    write: (input) => {
      if (open) hc.send(channel, DATA, typeof input === 'string' ? Buffer.from(input) : input)
    },
    resize: (cols, rows) => {
      if (open) hc.send(channel, RESIZE, sizeFrame(cols, rows))
    },
    focus: (focused) => {
      if (open) hc.send(channel, FOCUS, Buffer.from([focused ? 1 : 0]))
    },
    close: () => {
      if (!open) return
      open = false
      hc.closeStream(channel)
      output.end()
      resolveEnded('closed')
    },
  }
}

export async function eventStream(hc: Hc, filter: EventFilter): Promise<EventStream> {
  const reply = await hc.call('events.subscribe', { ...filter })
  if (!isObject(reply) || typeof reply.channel !== 'number')
    throw new HcError('protocol', 'events.subscribe gave no channel')
  const { channel } = reply
  // Each event is a line; its bytes, newline included, are acknowledged when it is read.
  const events = queue<{ event: Record<string, unknown>; bytes: number }>(({ bytes }) => {
    hc.credit(channel, bytes)
  })
  let partial = Buffer.alloc(0)
  let open = true
  hc.listen(channel, {
    frame(kind, payload) {
      if (kind !== DATA) return
      partial = Buffer.concat([partial, payload])
      for (let end = partial.indexOf(0x0a); end !== -1; end = partial.indexOf(0x0a)) {
        const line = partial.subarray(0, end)
        partial = partial.subarray(end + 1)
        try {
          const event: unknown = JSON.parse(line.toString('utf8'))
          if (isObject(event)) events.push({ event, bytes: line.length + 1 })
          else hc.credit(channel, line.length + 1)
        } catch {
          hc.credit(channel, line.length + 1)
        }
      }
    },
    end() {
      open = false
      events.end()
    },
  })
  const iterator = events.iterator[Symbol.asyncIterator]()
  return {
    seq: typeof reply.seq === 'number' ? reply.seq : 0,
    terminals: Array.isArray(reply.terminals) ? (reply.terminals as unknown[]) : [],
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        const next = await iterator.next()
        return next.done === true ? { value: undefined, done: true } : { value: next.value.event, done: false }
      },
    }),
    close: () => {
      if (!open) return
      open = false
      hc.closeStream(channel)
      events.end()
    },
  }
}

// Whether a WebSocket's client has left, asked at any time after.
function leaving(socket: { once(event: 'close', listener: () => void): unknown }): () => boolean {
  let left = false
  socket.once('close', () => {
    left = true
  })
  return () => left
}

// A refusal on a WebSocket: the error in Fastify's shape as a text message, then the close.
function refuseSocket(
  socket: { send(data: string): void; close(code: number, reason: string): void },
  err: unknown,
): void {
  const answer =
    err instanceof HcError
      ? answerOf(err)
      : { statusCode: 500, code: 'TERMINALS_INTERNAL', error: 'Internal Server Error', message: 'internal error' }
  socket.send(JSON.stringify({ error: answer }))
  socket.close(answer.statusCode === 503 ? 1013 : 1008, answer.code)
}

const AttachQuery = Type.Object(
  {
    terminal: Type.String({ minLength: 1, maxLength: 200, description: 'The terminal: t7, a name, or machine/t7.' }),
    cols: Type.Integer({ minimum: 1, maximum: 65_535, default: 80, description: "The viewer's width in cells." }),
    rows: Type.Integer({ minimum: 1, maximum: 65_535, default: 24, description: "The viewer's height in cells." }),
    observe: Type.Boolean({ default: false, description: 'Watch without becoming the viewer that sets the size.' }),
    history: Type.Integer({ minimum: 0, maximum: 100_000, default: 0, description: 'Scrollback lines to show first.' }),
  },
  { additionalProperties: false, examples: [{ terminal: 't7', cols: 120, rows: 40 }] },
)

const isCells = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535

// A control message from the client: {"resize":[cols,rows]}, {"focus":true}, {"facts":{...}} or {"input":"text"}.
function control(hc: Hc, channel: number, text: string): boolean {
  let message: unknown
  try {
    message = JSON.parse(text)
  } catch {
    return false
  }
  if (!isObject(message)) return false
  const { resize, focus, facts, input } = message
  if (Array.isArray(resize)) {
    const size: unknown[] = resize
    const [cols, rows] = size
    if (size.length !== 2 || !isCells(cols) || !isCells(rows)) return false
    hc.send(channel, RESIZE, sizeFrame(cols, rows))
  } else if (typeof focus === 'boolean') hc.send(channel, FOCUS, Buffer.from([focus ? 1 : 0]))
  else if (isObject(facts)) hc.send(channel, FACTS, Buffer.from(JSON.stringify(facts)))
  else if (typeof input === 'string') hc.send(channel, DATA, Buffer.from(input))
  else return false
  return true
}

export function attachRoute(app: ArgusApp, hc: Hc): void {
  app.get(
    '/terminal.attach',
    {
      websocket: true,
      schema: {
        description:
          'A live terminal\'s screen as a WebSocket (herdr-core\'s terminal.attach). Binary messages from the server are the terminal\'s raw VT bytes, the first paint then live output, for a terminal emulator such as xterm.js; binary messages to it are keystrokes. Text messages are JSON: first {"attached": terminal}, then {"resize":[cols,rows]} for each size change herdr-core sends on the stream, and {"closed": reason} as the stream ends; to it, {"resize":[cols,rows]}, {"focus":true}, {"facts":{...}} or {"input":"text"}, and any other text closes it (1003). A refusal is {"error":{statusCode,code,error,message}}, then the close.',
        querystring: AttachQuery,
      },
    },
    async (socket, request) => {
      const { terminal, cols, rows, observe, history } = request.query
      // A client that leaves before herdr-core answers: the viewer it opened is closed as soon as it is known.
      const gone = leaving(socket)
      let channel: number
      try {
        const reply = await hc.call('terminal.attach', { terminal, cols, rows, observe, history })
        if (!isObject(reply) || typeof reply.channel !== 'number')
          throw new HcError('protocol', 'terminal.attach gave no channel')
        channel = reply.channel
        if (gone()) {
          hc.closeStream(channel)
          return
        }
        socket.send(JSON.stringify({ attached: reply.terminal }))
      } catch (err) {
        if (!gone()) refuseSocket(socket, err)
        return
      }
      let open = true
      hc.listen(channel, {
        frame(kind, payload) {
          if (kind === DATA) {
            socket.send(payload, { binary: true }, () => {
              hc.credit(channel, payload.length)
            })
          } else if (kind === RESIZE && payload.length === 4) {
            socket.send(JSON.stringify({ resize: [payload.readUInt16LE(0), payload.readUInt16LE(2)] }))
          }
        },
        end(reason) {
          open = false
          socket.send(JSON.stringify({ closed: reasonOf(reason) }))
          socket.close(1000, 'the terminal stream ended')
        },
      })
      socket.on('message', (data, isBinary) => {
        if (!open) return
        const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
        if (isBinary) hc.send(channel, DATA, bytes)
        else if (!control(hc, channel, bytes.toString('utf8'))) socket.close(1003, 'unknown control message')
      })
      socket.on('close', () => {
        if (!open) return
        open = false
        hc.closeStream(channel)
      })
    },
  )
}

const EventsQuery = Type.Object(
  {
    terminal: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: 'Only this terminal.' })),
    children_of: Type.Optional(
      Type.String({ minLength: 1, maxLength: 200, description: 'Only children of this terminal.' }),
    ),
    label: Type.Optional(
      Type.Array(Type.String({ pattern: '^[^=]+=.*$', maxLength: 400 }), {
        maxItems: 50,
        description: 'Only terminals carrying all of these labels, each key=value; repeatable.',
      }),
    ),
  },
  { additionalProperties: false, examples: [{ label: ['role=reviewer'] }] },
)

export function eventsRoute(app: ArgusApp, hc: Hc): void {
  app.get(
    '/events.subscribe',
    {
      websocket: true,
      schema: {
        description:
          'The terminals\' changes as a WebSocket (herdr-core\'s events.subscribe). Every message is JSON text: first {"subscribed":{seq, terminals}}, the matching terminals now; then each notification as herdr-core sends it, {"method":"event"|"heartbeat"|"missed", "params":{...}}: created, lost, restarted, keep, finished, removed, status, turn, title, labels, size or doc, a heartbeat every 15 s, and missed with a fresh snapshot for a reader that fell behind. A refusal is {"error":{statusCode,code,error,message}}, then the close; the socket closes when herdr-core ends the stream or is lost.',
        querystring: EventsQuery,
      },
    },
    async (socket, request) => {
      const { terminal, children_of, label } = request.query
      const labels = Object.fromEntries(
        (label ?? []).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
      )
      const gone = leaving(socket)
      let stream: EventStream
      try {
        stream = await eventStream(hc, {
          ...(terminal !== undefined && { terminal }),
          ...(children_of !== undefined && { children_of }),
          labels,
        })
      } catch (err) {
        if (!gone()) refuseSocket(socket, err)
        return
      }
      if (gone()) {
        stream.close()
        return
      }
      socket.send(JSON.stringify({ subscribed: { seq: stream.seq, terminals: stream.terminals } }))
      socket.on('close', () => {
        stream.close()
      })
      for await (const event of stream) {
        if (socket.readyState !== socket.OPEN) break
        socket.send(JSON.stringify(event))
      }
      if (socket.readyState === socket.OPEN) socket.close(1000, 'the event stream ended')
    },
  )
}

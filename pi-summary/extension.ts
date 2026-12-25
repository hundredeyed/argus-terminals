import { randomUUID } from 'node:crypto'

// Pi resolves the SDK import from the same installation that loads this extension.
import { convertToLlm, serializeConversation } from '@earendil-works/pi-coding-agent'

import { prepare } from './checkpoint.ts'

interface Message {
  role: string
}
interface BeforeCompaction {
  preparation: {
    messagesToSummarize: Message[]
    turnPrefixMessages: Message[]
    previousSummary?: string
    firstKeptEntryId: string
    tokensBefore: number
  }
  signal: AbortSignal
  branchEntries: { type: string; id: string; message?: Message; details?: { argusProtected?: unknown } }[]
  customInstructions?: string
}

interface Context {
  sessionManager: { getSessionId(): string }
  ui: { setStatus(key: string, text: string): void }
  model: unknown
  modelRegistry: {
    complete(
      model: unknown,
      context: unknown,
      options: unknown,
    ): Promise<{
      stopReason: string
      content: { type: string; text?: string }[]
      usage: unknown
    }>
  }
}
interface Pi {
  on(event: 'session_start', handler: (event: unknown, ctx: Context) => void): void
  on(event: 'session_before_compact', handler: (event: BeforeCompaction, ctx: Context) => Promise<unknown>): void
}

export default function boundedSummary(pi: Pi) {
  const selected = process.env.ARGUS_PI_SUMMARY_SESSION
  if (!selected) return
  pi.on('session_start', (_, ctx) => {
    if (ctx.sessionManager.getSessionId() === selected) ctx.ui.setStatus('argus.summary', 'ready')
  })
  pi.on('session_before_compact', async (event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== selected) return
    try {
      const { preparation: p, signal, branchEntries } = event
      signal.throwIfAborted()
      const prior = branchEntries.findLast((e) => e.type === 'compaction')
      const byMessage = new Map(branchEntries.filter((e) => e.type === 'message').map((e) => [e.message, e.id]))
      const prefix = p.turnPrefixMessages
      const messages = [...p.messagesToSummarize, ...prefix]
      const sources = messages.map((m, i) => ({
        id: byMessage.get(m) ?? 'part-' + String(i),
        role: m.role,
        text: serializeConversation(convertToLlm([m])) || '[' + m.role + ' attachment]',
      }))
      const first = prefix.find((m) => m.role === 'user')
      const request = prepare({
        previous: p.previousSummary ?? '',
        protectedItems: prior?.details?.argusProtected ?? [],
        sources,
        splitRequest: first ? sources[messages.indexOf(first)]?.id : undefined,
        focus: event.customInstructions,
      })
      const response = await ctx.modelRegistry.complete(
        ctx.model,
        {
          systemPrompt: request.systemPrompt,
          messages: [{ role: 'user', content: request.payload, timestamp: Date.now() }],
        },
        { signal, cacheRetention: 'none', sessionId: randomUUID(), maxTokens: 16000, maxRetries: 0, transport: 'sse' },
      )
      signal.throwIfAborted()
      if (response.stopReason !== 'stop') throw new Error('Incomplete response')
      const raw = response.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('')
      return {
        compaction: {
          ...request.accept(raw),
          firstKeptEntryId: p.firstKeptEntryId,
          tokensBefore: p.tokensBefore,
          usage: response.usage,
        },
      }
    } catch {
      // Throwing lets Pi fall back to its unbounded default. Cancel explicitly instead.
      if (!event.signal.aborted) ctx.ui.setStatus('argus.summary', 'rejected')
      return { cancel: true }
    }
  })
}

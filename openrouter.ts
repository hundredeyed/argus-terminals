// The one place that reaches OpenRouter: a chat model is asked, and what it said comes back. The topics and the
// recaps of the agents' conversations are made through it (topics.ts, recaps.ts). Nothing is asked without a key.

export interface ChatMessage {
  role: 'system' | 'user'
  content: string
}

/** Asks the model; undefined when it said nothing. Throws when it could not be asked, in words without the key. */
export type Chat = (
  messages: ChatMessage[],
  limits: { maxTokens: number; timeoutMs: number },
) => Promise<string | undefined>

export interface OpenrouterOptions {
  key: string
  model: string
  url: string
  // Only providers that keep no data and train on none are asked.
  zdr: boolean
  fetch?: typeof fetch
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** A chat model of OpenRouter. The key goes in one header and is never in an error's message. */
export function openrouterChat(options: OpenrouterOptions): Chat {
  const call = options.fetch ?? fetch
  const url = `${options.url.replace(/\/+$/, '')}/chat/completions`
  return async (messages, limits) => {
    let response: Response
    try {
      response = await call(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: options.model,
          messages,
          max_tokens: limits.maxTokens,
          temperature: 0.2,
          reasoning: { enabled: false },
          ...(options.zdr && { provider: { zdr: true, data_collection: 'deny' } }),
        }),
        signal: AbortSignal.timeout(limits.timeoutMs),
      })
    } catch (err) {
      // The cause may quote the request; only its kind is passed on.
      const reason = err instanceof Error && err.name === 'TimeoutError' ? 'did not answer in time' : 'was not reached'
      // oxlint-disable-next-line preserve-caught-error -- the cause may quote the request, which carries the key
      throw new Error(`OpenRouter ${reason}`)
    }
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const said = isObject(body) && isObject(body.error) ? body.error.message : undefined
      throw new Error(
        `OpenRouter answered ${String(response.status)}${typeof said === 'string' ? `: ${said.slice(0, 300)}` : ''}`,
      )
    }
    const [choice] = isObject(body) && Array.isArray(body.choices) ? (body.choices as unknown[]) : []
    const message = isObject(choice) ? choice.message : undefined
    const content = isObject(message) ? message.content : undefined
    return typeof content === 'string' ? content : undefined
  }
}

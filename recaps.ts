// The recap of an agent's conversation: a few lines that say what the work is, what was done and what is left, for
// the operator who comes back to it. Made by the topics' model through OpenRouter, only when a client asks
// (agent.recap). What to send and what to keep of the answer are decided here, pure; openrouterRecaps asks the model.
// What the model is told to write is not in the code: it is a file of the server's configuration (recapPrompt).
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { openrouterChat } from './openrouter.ts'
import type { ChatMessage, OpenrouterOptions } from './openrouter.ts'

/** A prompt of the operator and what the agent said till the next one (its words only, no tool calls). */
export interface Exchange {
  prompt: string
  answer: string
}

/**
 * A recap as agent.recap answers it: its lines, how many prompts it covers, when it was made (ISO 8601), and how many
 * prompts the agent was sent after it was made.
 */
export interface Recap {
  recap: string
  prompts: number
  at: string
  newer: number
}

/** A recap as kept for its agent: `count` is how many prompts the conversation had when it was made. */
export interface KeptRecap {
  recap: string
  prompts: number
  at: string
  count: number
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

// The label of a terminal a recap is kept in, so a restarted server does not pay for it again.
export const recapLabel = (kept: KeptRecap): string => JSON.stringify(kept)
export function recapOf(label: string | undefined): KeptRecap | undefined {
  if (label === undefined || label === '') return undefined
  let read: unknown
  try {
    read = JSON.parse(label)
  } catch {
    return undefined
  }
  if (!isRecord(read)) return undefined
  const { recap, prompts, at, count } = read
  return typeof recap === 'string' && typeof prompts === 'number' && typeof at === 'string' && typeof count === 'number'
    ? { recap, prompts, at, count }
    : undefined
}

/** Makes a recap; undefined when the model gave nothing usable. Throws when it could not be asked. */
export type RecapMaker = (ask: Exchange[]) => Promise<string | undefined>

// How much of a prompt (its start) and of an answer (its end, where an agent says what it did) the model reads.
const PROMPT_CHARS = 800
const ANSWER_CHARS = 700
const RECAP_LINES = 8
const LINE_CHARS = 300
const TIMEOUT_MS = 40_000

const head = (words: string, most: number): string => (words.length > most ? `${words.slice(0, most)}…` : words)
const tail = (words: string, most: number): string => (words.length > most ? `…${words.slice(-most)}` : words)

/** What the model is given of the exchanges: the start of each prompt, the end of each answer. */
export function recapAsk(exchanges: Exchange[]): Exchange[] {
  return exchanges.map((each) => ({
    prompt: head(each.prompt.trim(), PROMPT_CHARS),
    answer: tail(each.answer.trim(), ANSWER_CHARS),
  }))
}

// What the model is told is the operator's to say, so it is no part of the code and no part of this repository: it is
// a file of the server's configuration, beside the server's config file unless the setting recapPromptFile names
// another. The module brings an example of it (recap-prompt.example.md), which the file is made from the first time
// a recap is asked for, as the core makes a config from its example. Read each time a recap is made, so a change
// needs no restart; recaps are made seldom.
const EXAMPLE = path.join(import.meta.dirname, 'recap-prompt.example.md')
const PROMPT_CHARS_MOST = 20_000

/** Reads what the model is told to write. */
export type RecapPrompt = () => Promise<string>

/** Where the prompt file is: the one named (`~/` is the home folder), else `recap-prompt.md` of Argus's config folder. */
export function recapPromptFile(named: string): string {
  if (named.startsWith('~/')) return path.join(os.homedir(), named.slice(2))
  if (named !== '') return named
  const xdg = process.env.XDG_CONFIG_HOME ?? ''
  return path.join(xdg === '' ? path.join(os.homedir(), '.config') : xdg, 'argus', 'recap-prompt.md')
}

const isMissing = (err: unknown): boolean => err instanceof Error && 'code' in err && err.code === 'ENOENT'

/**
 * The prompt in `file`. A file that is not there is made from the example. One that cannot be used (empty, too long,
 * not readable, or not there and not made) is told to `warn` with the reason, and the example's words are used.
 */
export function recapPrompt(file: string, warn: (file: string, reason: string) => void): RecapPrompt {
  return async () => {
    const example = (await fs.readFile(EXAMPLE, 'utf8').catch(() => '')).trim()
    if (example === '') throw new Error('the recap prompt example of the terminals module was not read')
    let reason: string
    try {
      const words = (await fs.readFile(file, 'utf8')).trim()
      if (words !== '' && words.length <= PROMPT_CHARS_MOST) return words
      reason = words === '' ? 'it is empty' : `it is longer than ${String(PROMPT_CHARS_MOST)} characters`
    } catch (err) {
      if (!isMissing(err)) reason = 'it could not be read'
      else {
        try {
          await fs.mkdir(path.dirname(file), { recursive: true })
          // `wx`: never over a file somebody made meanwhile.
          await fs.writeFile(file, `${example}\n`, { flag: 'wx' })
          return example
        } catch {
          reason = 'it is not there and could not be made'
        }
      }
    }
    warn(file, reason)
    return example
  }
}

/** The messages of the request: what the model is told (the prompt file), and the conversation to recap. */
export function recapMessages(ask: Exchange[], told: string): ChatMessage[] {
  const parts = [
    `Below are the last ${String(ask.length)} messages of the person, oldest first, each with the end of what the agent answered.`,
  ]
  ask.forEach((each, index) => {
    const n = String(index + 1)
    parts.push(`<message ${n}>\n${each.prompt}\n</message>`)
    if (each.answer !== '') parts.push(`<answer ${n}>\n${each.answer}\n</answer>`)
  })
  return [
    { role: 'system', content: told },
    { role: 'user', content: parts.join('\n\n') },
  ]
}

/** A recap out of what the model said: its lines, bare of markdown, points beginning with "• "; undefined for none. */
export function cleanRecap(said: string): string | undefined {
  const lines = said
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('```'))
    .map((line) =>
      line
        .replace(/^#+\s*/u, '')
        .replace(/^[-*•–]\s+/u, '• ')
        .replaceAll(/\*\*|__/gu, '')
        .replaceAll(/\s+/gu, ' '),
    )
    .filter((line) => line !== '' && line !== '•')
    .slice(0, RECAP_LINES)
    .map((line) => head(line, LINE_CHARS))
  return lines.length === 0 ? undefined : lines.join('\n')
}

/** Recaps from a chat model (openrouter.ts): the model and the key of the topics. */
export function openrouterRecaps(options: OpenrouterOptions, prompt: RecapPrompt): RecapMaker {
  const chat = openrouterChat(options)
  return async (ask) => {
    const said = await chat(recapMessages(ask, await prompt()), { maxTokens: 700, timeoutMs: TIMEOUT_MS })
    return said === undefined ? undefined : cleanRecap(said)
  }
}

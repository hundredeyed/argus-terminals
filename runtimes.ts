import type { Adapter, AgentHost, AgentView } from './agents.ts'
import { isObject } from './hc.ts'
import { piProgress } from './pi-progress.ts'
import { WORKER } from './runtime-worker.ts'

const packages = {
  claude: ['@anthropic-ai/claude-code', '@agentclientprotocol/claude-agent-acp'],
  codex: ['@openai/codex', '@agentclientprotocol/codex-acp'],
  pi: ['@earendil-works/pi-coding-agent', '@geohar/pi-acp'],
} as const

export type RuntimeKind = keyof typeof packages
export interface Target {
  kind: RuntimeKind
  on?: string | undefined
  workspace?: string | undefined
}
export interface Release {
  client: string
  acp: string
}
type Versions = Partial<Release>
const exact = (v: unknown): v is string => typeof v === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v)
export const tag = (v: Release) => v.client + '-' + v.acp
export function parseTag(value: string | undefined): Release | undefined {
  const [client, acp, ...rest] = (value ?? '').split('-')
  return exact(client) && exact(acp) && rest.length === 0 ? { client, acp } : undefined
}

const program = (kind: RuntimeKind) => (kind === 'claude' ? 'claude-agent-acp' : kind + '-acp')
export function target(
  kind: string,
  adapter: Adapter | undefined,
  on?: string,
  workspace?: string,
): Target | undefined {
  if (!adapter || (kind !== 'claude' && kind !== 'codex' && kind !== 'pi')) return
  const [exe, ...args] = adapter.argv
  const standard =
    exe === 'npx' &&
    args.some((a) => a.startsWith(packages[kind][1] + '@')) &&
    args.every(
      (a) =>
        ['-p', '-y', program(kind)].includes(a) ||
        packages[kind].some((name) => a.startsWith(name + '@') && exact(a.slice(name.length + 1))),
    )
  if (!standard && !(args.length === 0 && exe?.split('/').at(-1) === program(kind))) return
  return { kind, on, workspace }
}

// The paths belong to the machine or guest running the agent, never the Argus host.
export function managed(adapter: Adapter, kind: RuntimeKind, release: Release, summarySession?: string): Adapter {
  const observe = kind === 'pi' && release.acp === '0.5.0'
  const scoped = kind === 'pi' && summarySession !== undefined
  const script = [
    'bin="$HOME/.local/share/argus/runtimes/$1/$2/node_modules/.bin"',
    'export PATH="$bin:$PATH"',
    'case "$1" in claude) export CLAUDE_CODE_EXECUTABLE="$bin/claude" DISABLE_AUTOUPDATER=1 ;; codex) export CODEX_PATH="$bin/codex" ;; esac',
    ...(scoped
      ? [
          'export ARGUS_ORIGINAL_PI_PATH="$PATH" ARGUS_PI_EXTENSION="$5/extension.ts" ARGUS_PI_SUMMARY_SESSION="$6"',
          'export PATH="$5/bin:$PATH"',
        ]
      : []),
    observe ? 'exec node --import "$4" "$bin/$3"' : 'exec "$bin/$3"',
  ].join('\n')
  return {
    ...adapter,
    argv: [
      '/bin/sh',
      '-c',
      script,
      'argus-runtime',
      kind,
      tag(release),
      program(kind),
      ...(observe || scoped ? [observe ? piProgress : ''] : []),
      ...(scoped ? [import.meta.dirname + '/pi-summary', summarySession] : []),
    ],
  }
}

function before(left: string, right: string) {
  const a = left.split('.').map(Number),
    b = right.split('.').map(Number)
  return a.some((v, i) => v < (b[i] ?? 0) && a.slice(0, i).every((n, j) => n === b[j]))
}
function upgrade(from: Versions, to: Release): boolean {
  if ((from.client && before(to.client, from.client)) || (from.acp && before(to.acp, from.acp))) return false
  return from.client !== to.client || from.acp !== to.acp
}

export type RuntimeAction = 'update' | 'restart' | 'current'

// A process can lag behind its environment. Never offer a component downgrade or
// interpret a missing version as evidence that the process is up to date.
export function runtimeAction(from: Versions, to: Release, active?: Release): RuntimeAction | undefined {
  if (from.client === to.client && from.acp === to.acp) return 'current'
  if (!upgrade(from, to)) return
  if (active && tag(active) === tag(to)) return 'restart'
  if (!active || upgrade(active, to)) return 'update'
  return
}

export function idle(view: AgentView): boolean {
  return (
    view.state === 'live' &&
    !!view.sessionId &&
    !view.busy &&
    !view.held.length &&
    !view.pending.length &&
    !view.questions.length &&
    !view.background.length &&
    !view.subagents.length
  )
}

async function latest(name: string): Promise<string> {
  const response = await fetch('https://registry.npmjs.org/' + name.replace('/', '%2f') + '/latest', {
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  })
  if (!response.ok) throw new Error('npm registry unavailable')
  const pkg: unknown = await response.json()
  if (!isObject(pkg) || pkg.name !== name || !exact(pkg.version)) throw new Error('Invalid npm release')
  return pkg.version
}

export class Runtimes {
  readonly #host: AgentHost
  readonly #lookup: (name: string) => Promise<string>
  readonly #cache = new Map<RuntimeKind, { until: number; value: Promise<Release> }>()
  readonly #baseline = new Map<string, { until: number; value: Promise<Versions> }>()
  constructor(host: AgentHost, lookup = latest) {
    this.#host = host
    this.#lookup = lookup
  }

  latest(kind: RuntimeKind, refresh = false): Promise<Release> {
    const cached = this.#cache.get(kind)
    if (cached && cached.until > Date.now() && !refresh) return cached.value
    const [cli, acp] = packages[kind]
    const value = Promise.all([this.#lookup(cli), this.#lookup(acp)]).then(([client, adapter]) => ({
      client,
      acp: adapter,
    }))
    const entry = { until: Date.now() + 3_600_000, value }
    this.#cache.set(kind, entry)
    void value.catch(() => {
      entry.until = Date.now() + 60_000
    })
    return value
  }

  async #run(place: Target, action: string, release?: Versions, configured = '') {
    const { kind, on, workspace } = place
    const args = [
      'node',
      '--input-type=commonjs',
      '-e',
      WORKER,
      '--',
      action,
      kind,
      ...packages[kind],
      release?.client ?? '',
      release?.acp ?? '',
      configured,
    ]
    const run = workspace === undefined ? args : ['hvm', 'exec', workspace, '--', ...args]
    const done = await this.#host.exec(run, on)
    const line = done.output.split('\n').find((s) => s.startsWith('ARGUS_RUNTIME '))
    if (!line) throw new Error('Cannot reach runtime in target environment. Check Node and workspace.')
    const result: unknown = JSON.parse(line.slice('ARGUS_RUNTIME '.length))
    if (!isObject(result)) throw new Error('Bad runtime response')
    if (done.code !== 0 || result.error)
      throw new Error(typeof result.error === 'string' ? result.error : 'Runtime command failed')
    return result
  }

  async active(place: Target, offered?: Release): Promise<Release | undefined> {
    const { release } = await this.#run(place, 'current', offered)
    if (release === '') return
    const active = parseTag(typeof release === 'string' ? release : undefined)
    if (!active) throw new Error('Invalid active release')
    return active
  }

  baseline(place: Target, adapter: Adapter, refresh = false): Promise<Versions> {
    const key = JSON.stringify(place)
    const cached = this.#baseline.get(key)
    if (cached && cached.until > Date.now() && !refresh) return cached.value
    const [cli, acp] = packages[place.kind]
    const pinned = (name: string) => adapter.argv.find((a) => a.startsWith(name + '@'))?.slice(name.length + 1)
    const override = place.kind === 'claude' ? adapter.env?.CLAUDE_CODE_EXECUTABLE : adapter.env?.CODEX_PATH
    const version = pinned(cli)
    const adapterVersion = pinned(acp)
    // The pinned Claude adapter bundles this exact SDK binary unless an executable was configured.
    const client =
      version ?? (place.kind === 'claude' && adapterVersion === '0.112.0' && !override ? '2.1.331' : undefined)
    const value = this.#run(place, 'baseline', client ? { client } : {}, override).then((info) => {
      const c = exact(info.client) ? info.client : client
      const a = adapterVersion ?? info.acp
      return { ...(exact(c) && { client: c }), ...(exact(a) && { acp: a }) }
    })
    this.#baseline.set(key, { until: Date.now() + 300000, value })
    return value
  }

  async stage(place: Target, release: Release) {
    if (!(await this.#run(place, 'stage', release)).ok) throw new Error('Release verification failed')
  }

  async verifyActive(place: Target, release: Release) {
    if (!(await this.#run(place, 'verify', release)).ok) throw new Error('Active release verification failed')
  }

  async activate(place: Target, release: Release, previous?: Release) {
    if (!(await this.#run(place, 'activate', release, previous ? tag(previous) : '')).ok)
      throw new Error('Activation failed')
  }
}

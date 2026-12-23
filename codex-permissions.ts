// ACP mode names do not describe the effective Codex sandbox. Only the local default
// rollout store is eligible. Never infer a permission from a project file or an ACP label.
import { createReadStream } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual as equal } from 'node:util'

import { isObject } from './hc.ts'

type Fields = Record<string, unknown>
export type Evidence = 'full' | 'unknown' | 'conflict' | 'custom' | 'equivalent' | 'plain'

const sandbox = {
  type: 'workspace-write',
  network_access: false,
  exclude_tmpdir_env_var: false,
  exclude_slash_tmp: false,
}
const approval = { approval_policy: 'on-request', approvals_reviewer: 'auto_review' }

// The adapter passes this to thread/resume. INITIAL_AGENT_MODE alone only changes
// the displayed selection and can leave a different policy active in Codex.
export const resumeConfig = JSON.stringify({
  ...approval,
  sandbox_mode: sandbox.type,
  sandbox_workspace_write: {
    writable_roots: [],
    network_access: false,
    exclude_tmpdir_env_var: false,
    exclude_slash_tmp: false,
  },
})

function classify(turn: Fields, settings: Fields, cwd: string): Evidence {
  for (const key of ['cwd', 'approval_policy', 'approvals_reviewer', 'permission_profile']) {
    if (turn[key] === null || turn[key] === undefined || settings[key] === null || settings[key] === undefined)
      return 'unknown'
    if (!equal(turn[key], settings[key])) return 'conflict'
  }
  if (turn.cwd !== cwd || !equal(settings.runtime_workspace_roots, [cwd])) return 'conflict'
  if (
    (turn.active_permission_profile !== null && turn.active_permission_profile !== undefined) ||
    settings.requested_approvals_reviewer !== approval.approvals_reviewer ||
    turn.approval_policy !== approval.approval_policy ||
    turn.approvals_reviewer !== approval.approvals_reviewer ||
    !equal(turn.sandbox_policy, sandbox)
  )
    return 'custom'
  const entries = [
    { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
    { path: { type: 'path', path: cwd }, access: 'write' },
    ...['slash_tmp', 'tmpdir'].map((kind) => ({ path: { type: 'special', value: { kind } }, access: 'write' })),
    ...['.git', '.agents', '.codex', '.aws'].map((name) => ({
      path: { type: 'path', path: path.join(cwd, name) },
      access: 'read',
      missing_path_behavior: 'skip',
    })),
  ]
  if (
    !equal(turn.file_system_sandbox_policy, { kind: 'restricted', entries }) ||
    !equal(turn.permission_profile, {
      type: 'managed',
      network: 'restricted',
      file_system: { type: 'restricted', entries },
    })
  )
    return 'custom'
  const active = settings.active_permission_profile
  if (active === null || active === undefined) return 'plain'
  return isObject(active) &&
    typeof active.id === 'string' &&
    active.id.length > 0 &&
    equal(active, { id: active.id, extends: ':workspace' })
    ? 'equivalent'
    : 'custom'
}

// UUIDv7 embeds the creation date. Read only the matching rollout, including when
// its local date differs from UTC. Ambiguous, truncated and foreign data prove nothing.
export async function codexEvidence(home: string, cwd: string, id: string, explicitFull = false): Promise<Evidence> {
  if (!/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id)) return 'unknown'
  try {
    const time = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
    const base = path.join(await realpath(home), '.codex', 'sessions')
    const files: string[] = []
    for (const offset of [-1, 0, 1]) {
      const date = new Date(time + offset * 86400000).toISOString().slice(0, 10)
      const dir = path.join(base, ...date.split('-'))
      const names = await readdir(dir).catch((err: unknown) => {
        if (isObject(err) && err.code === 'ENOENT') return []
        throw err
      })
      for (const name of names)
        if (name.startsWith('rollout-' + date + 'T') && name.endsWith('-' + id + '.jsonl'))
          files.push(path.join(dir, name))
    }
    const file = files[0]
    if (!file || files.length !== 1 || (await realpath(file)) !== file || (await realpath(cwd)) !== cwd)
      return 'unknown'
    const before = await stat(file)
    if (!before.isFile()) return 'unknown'
    let meta = false,
      turn: Fields | undefined,
      settings: Fields | undefined
    const input = createReadStream(file)
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        const row: unknown = JSON.parse(line)
        if (!isObject(row) || !isObject(row.payload)) return 'unknown'
        const p = row.payload
        if (row.type === 'session_meta') {
          if (meta || p.id !== id || p.session_id !== id || p.cwd !== cwd || !equal(p.runtime_workspace_roots, [cwd]))
            return 'unknown'
          meta = true
        } else if (!meta) return 'unknown'
        else if (row.type === 'turn_context') turn = p
        else if (row.type === 'event_msg' && p.type === 'thread_settings_applied') {
          if (p.thread_id !== id || !isObject(p.thread_settings)) return 'unknown'
          settings = p.thread_settings
        }
      }
    } finally {
      input.destroy()
    }
    const after = await stat(file)
    if (
      !turn ||
      !settings ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    )
      return 'unknown'
    if (
      explicitFull &&
      settings.cwd === cwd &&
      equal(settings.runtime_workspace_roots, [cwd]) &&
      settings.approval_policy === 'never' &&
      settings.approvals_reviewer === 'user' &&
      (settings.active_permission_profile === undefined || settings.active_permission_profile === null) &&
      equal(settings.permission_profile, { type: 'disabled' })
    )
      return 'full'
    return classify(turn, settings, cwd)
  } catch {
    return 'unknown'
  }
}

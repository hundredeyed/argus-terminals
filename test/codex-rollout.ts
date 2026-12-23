import fs from 'node:fs'
import path from 'node:path'

export const fixtureId = '01940000-0000-7000-8000-000000000001'

export function rollout(cwd: string, scenario: string, resumed = false) {
  const dir = path.join(cwd, '.codex/sessions/2024/12/25')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'rollout-2024-12-25T22-46-27-' + fixtureId + '.jsonl')
  const entries = [
    { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
    { path: { type: 'path', path: cwd }, access: 'write' },
    ...['slash_tmp', 'tmpdir'].map((kind) => ({ path: { type: 'special', value: { kind } }, access: 'write' })),
    ...['.git', '.agents', '.codex', '.aws'].map((name) => ({
      path: { type: 'path', path: path.join(cwd, name) },
      access: 'read',
      missing_path_behavior: 'skip',
    })),
    ...(scenario === 'custom' ? [{ path: { type: 'path', path: path.join(cwd, 'private') }, access: 'deny' }] : []),
  ]
  const base = { cwd, runtime_workspace_roots: [cwd] }
  const policy = {
    cwd,
    approval_policy: 'on-request',
    approvals_reviewer: 'auto_review',
    permission_profile: { type: 'managed', network: 'restricted', file_system: { type: 'restricted', entries } },
  }
  const settings = {
    ...base,
    ...structuredClone(policy),
    requested_approvals_reviewer: 'auto_review',
    ...(!resumed && { active_permission_profile: { id: 'fixture', extends: ':workspace' } }),
  }
  if (scenario === 'conflict' || (resumed && scenario === 'changed')) settings.permission_profile.network = 'enabled'
  if (scenario === 'review') settings.approvals_reviewer = 'user'
  if (scenario === 'git')
    settings.permission_profile.file_system.entries.push({
      path: { type: 'path', path: path.join(cwd, '.git') },
      access: 'write',
    })
  if (scenario === 'full' && resumed)
    Object.assign(settings, {
      approval_policy: 'never',
      approvals_reviewer: 'user',
      requested_approvals_reviewer: 'user',
      permission_profile: { type: 'disabled' },
    })
  const rows = [
    { type: 'session_meta', payload: { ...base, id: fixtureId, session_id: fixtureId } },
    {
      type: 'turn_context',
      payload: {
        ...policy,
        file_system_sandbox_policy: { kind: 'restricted', entries },
        sandbox_policy: {
          type: 'workspace-write',
          network_access: false,
          exclude_tmpdir_env_var: false,
          exclude_slash_tmp: false,
        },
      },
    },
    {
      type: 'event_msg',
      payload: { type: 'thread_settings_applied', thread_id: fixtureId, thread_settings: settings },
    },
  ]
  if (!resumed) fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  else fs.appendFileSync(file, JSON.stringify(rows.at(-1)) + '\n')
  return file
}

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { countTokens } from 'gpt-tokenizer/encoding/o200k_base'

import { limit, prepare } from '../pi-summary/checkpoint.ts'
import { managed } from '../runtimes.ts'

const rule = { kind: 'rule', text: 'Never publish. Read only.', source: 'prior' }
const job = { kind: 'open', text: 'Awaiting confirmation. Never resubmit. https://example.invalid/23', source: 'prior' }
const request = { kind: 'request', text: 'Review status', source: 'new' }
function response(...items: unknown[]) {
  return JSON.stringify({ items })
}
const input = {
  previous: 'synthetic',
  protectedItems: [rule, job],
  sources: [
    { id: 'new', role: 'user', text: 'Review status' },
    { id: 'data', role: 'toolResult', text: 'No confirmation' },
  ],
  splitRequest: 'new',
}

test('Pi carries open work and restrictions across checkpoints without copying completed logs', () => {
  let previous = 'Archive. '.repeat(17000)
  let protectedItems = [rule, job]
  for (let round = 0; round < 5; round++) {
    const check = prepare({ ...input, previous, protectedItems })
    const done = Array.from({ length: 450 }, (_, i) => ({
      kind: 'done',
      source: 'data',
      text: `Case ${round}-${i} verified. No outstanding issue. Report filed. Keep the test artifact for the next audit.`,
    }))
    const result = check.accept(response(request, ...done))
    assert.ok(countTokens(result.summary) <= limit)
    assert.match(result.summary, /Never publish/)
    assert.match(result.summary, /Never resubmit/)
    assert.ok(result.summary.includes(request.text))
    assert.ok(!result.summary.includes(previous))
    assert.deepEqual(result.details.argusProtected, [rule, job])
    previous = result.summary
    protectedItems = result.details.argusProtected
  }
})

test('Pi replaces an open record with new evidence and keeps its source link', () => {
  const changed = prepare({
    ...input,
    sources: [...input.sources, { id: 'confirmed', role: 'user', text: 'Case closed.' }],
  }).accept(response(request, { kind: 'done', source: 'confirmed', text: 'Case closed.', replaces: 2 }))
  assert.deepEqual(changed.details.argusProtected, [rule])
  assert.match(changed.summary, /Case closed. https:\/\/example.invalid\/23/)
  assert.doesNotMatch(changed.summary, /Awaiting confirmation/)
})

test('Pi rejects incomplete, oversized, ungrounded or conflicting updates', () => {
  const { accept } = prepare(input)
  for (const raw of [
    '{',
    response(),
    response({ ...request, source: 'old' }),
    response({ ...request, text: 'too long '.repeat(10000) }),
    response(request, { ...job, source: 'missing' }),
    response(request, { ...job, source: 'new', text: 'https://example.invalid/invented' }),
    response(request, { ...rule, replaces: 1, source: 'data' }),
    response(request, { ...job, replaces: 2, source: 'old' }),
    response(request, { ...job, source: 'new', replaces: 2 }, { ...job, source: 'new', replaces: 2 }),
  ]) {
    assert.throws(() => accept(raw))
  }
})

test('only the selected managed Pi RPC process receives the extension, with its normal PATH restored', (t) => {
  const root = path.join(import.meta.dirname, '.tmp')
  fs.mkdirSync(root, { recursive: true })
  const home = fs.mkdtempSync(path.join(root, 'scope-'))
  t.after(() => {
    fs.rmSync(home, { force: true, recursive: true })
  })
  const release = { client: '1.11.0', acp: '0.5.0' }
  const bin = path.join(home, '.local/share/argus/runtimes/pi/1.11.0-0.5.0/node_modules/.bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(
    path.join(bin, 'pi-acp'),
    `
const cp=require('node:child_process')
for(const argv of [['--mode','rpc'],['list']]){
 const result=cp.spawnSync('pi',argv,{encoding:'utf8'})
 process.stdout.write(result.stdout)
}
`,
  )
  fs.writeFileSync(
    path.join(bin, 'pi'),
    `#!/bin/sh
printf '%s|%s|%s\\n' "$*" "$ARGUS_PI_SUMMARY_SESSION" "$(command -v pi)"
`,
    { mode: 0o700 },
  )
  for (const id of ['sample-id', undefined]) {
    const [cmd, ...args] = managed({ argv: ['pi-acp'] }, 'pi', release, id).argv
    assert.ok(cmd)
    const result = spawnSync(cmd, args, { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } })
    assert.equal(result.status, 0, result.stderr)
    const expected = id ? ' --extension ' + path.resolve(import.meta.dirname, '../pi-summary/extension.ts') : ''
    assert.equal(result.stdout, `--mode rpc${expected}|${id ?? ''}|${bin}/pi\nlist||${bin}/pi\n`)
  }
})

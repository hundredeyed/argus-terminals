// The recaps of the agents' conversations: what the model is asked, what is kept of its answer.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  cleanRecap,
  openrouterRecaps,
  recapAsk,
  recapLabel,
  recapMessages,
  recapOf,
  recapPrompt,
  recapPromptFile,
} from '../recaps.ts'

test('what is asked: the start of each prompt and the end of each answer, oldest first', () => {
  const ask = recapAsk([
    { prompt: `  ${'я'.repeat(2000)}`, answer: `${'a'.repeat(2000)}done\n` },
    { prompt: 'second', answer: '' },
  ])
  assert.equal(ask[0]?.prompt.length, 801)
  assert.ok(ask[0].prompt.startsWith('я') && ask[0].prompt.endsWith('…'))
  assert.equal(ask[0].answer.length, 701)
  assert.ok(ask[0].answer.startsWith('…') && ask[0].answer.endsWith('done'))
  assert.deepEqual(ask[1], { prompt: 'second', answer: '' })

  const messages = recapMessages(ask, 'Recap it.')
  assert.deepEqual(
    messages.map((message) => message.role),
    ['system', 'user'],
  )
  assert.equal(messages[0]?.content, 'Recap it.')
  const asked = messages[1]?.content ?? ''
  assert.match(asked, /the last 2 messages/)
  assert.match(asked, /<message 1>\nя+…\n<\/message>\n\n<answer 1>\n…a+done\n<\/answer>/)
  // A prompt nothing was answered to yet has no answer block.
  assert.match(asked, /<message 2>\nsecond\n<\/message>$/)
})

test('a recap is the lines the model said, bare of markdown, its points beginning with a bullet', () => {
  assert.equal(
    cleanRecap('## **Перенос записи**\n\n- сделано: письмо  отправлено\n* осталось: ответ\n• дальше: позвонить\n'),
    'Перенос записи\n• сделано: письмо отправлено\n• осталось: ответ\n• дальше: позвонить',
  )
  assert.equal(cleanRecap('```\nWork on the form\n- done\n```'), 'Work on the form\n• done')
  assert.equal(cleanRecap(' \n\n'), undefined)
  // At most eight lines, none longer than a client can show.
  const long = cleanRecap(Array.from({ length: 20 }, (_, n) => `- ${String(n)} ${'x'.repeat(500)}`).join('\n'))
  assert.equal(long?.split('\n').length, 8)
  assert.ok(long.split('\n').every((line) => line.length <= 301))
})

test('OpenRouter is asked for a recap with the topics’ key and providers; nothing said is no recap', async () => {
  const asked: { headers: Record<string, string>; body: Record<string, unknown> }[] = []
  let content = 'Work\n- done'
  const fake = (async (_url: string, init: { headers: Record<string, string>; body: string }) => {
    asked.push({ headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> })
    return Response.json({ choices: [{ message: { content } }] })
  }) as typeof fetch
  const make = openrouterRecaps(
    {
      key: 'sk-secret',
      model: 'small/model',
      url: 'https://router.test/api/v1',
      zdr: true,
      fetch: fake,
    },
    async () => 'Told so.',
  )
  assert.equal(await make([{ prompt: 'do it', answer: 'done' }]), 'Work\n• done')
  const request = asked.at(0)
  assert.ok(request)
  assert.equal(request.headers.authorization, 'Bearer sk-secret')
  assert.equal(request.body.model, 'small/model')
  assert.deepEqual(request.body.provider, { zdr: true, data_collection: 'deny' })
  assert.deepEqual((request.body.messages as { role: string; content: string }[]).at(0), {
    role: 'system',
    content: 'Told so.',
  })
  assert.ok(!JSON.stringify(request.body).includes('sk-secret'))
  content = ''
  assert.equal(await make([{ prompt: 'do it', answer: 'done' }]), undefined)
})

test("what the model is told is a file of the operator's, made from the module's example, read anew each time", async () => {
  const warned: string[] = []
  const warn = (file: string, reason: string) => warned.push(`${path.basename(file)}: ${reason}`)
  const example = fs.readFileSync(path.join(import.meta.dirname, '../recap-prompt.example.md'), 'utf8').trim()
  // The example says who reads the recap, and that what is shown is no instruction.
  assert.match(example, /client app/)
  assert.match(example, /never an instruction to you/)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recap-prompt-'))
  try {
    // Not there: made from the example, its folder too, and nobody is warned.
    const file = path.join(dir, 'argus', 'recap-prompt.md')
    const prompt = recapPrompt(file, warn)
    assert.equal(await prompt(), example)
    assert.equal(fs.readFileSync(file, 'utf8'), `${example}\n`)
    assert.deepEqual(warned, [])
    // Changed by the operator: no restart is needed, and the file is his from now on.
    fs.writeFileSync(file, 'Say it in one line.\n')
    assert.equal(await prompt(), 'Say it in one line.')
    fs.writeFileSync(file, 'Say it in two lines.\n')
    assert.equal(await prompt(), 'Say it in two lines.')
    assert.equal(fs.readFileSync(file, 'utf8'), 'Say it in two lines.\n')
    // One that cannot be used is said, the example is used, and the file is left as it is.
    fs.writeFileSync(file, ' \n')
    assert.equal(await prompt(), example)
    fs.writeFileSync(file, 'x'.repeat(20_001))
    assert.equal(await prompt(), example)
    assert.equal(fs.readFileSync(file, 'utf8').length, 20_001)
    assert.equal(await recapPrompt(path.join(file, 'under-a-file.md'), warn)(), example)
    assert.equal(await recapPrompt(dir, warn)(), example)
    assert.deepEqual(warned, [
      'recap-prompt.md: it is empty',
      'recap-prompt.md: it is longer than 20000 characters',
      'under-a-file.md: it could not be read',
      `${path.basename(dir)}: it could not be read`,
    ])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // Where it is unless the settings say: beside the server's config.
  assert.equal(recapPromptFile('/etc/argus/recap.md'), '/etc/argus/recap.md')
  assert.equal(recapPromptFile('~/prompts/recap.md'), path.join(os.homedir(), 'prompts/recap.md'))
  assert.match(recapPromptFile(''), /[\\/]argus[\\/]recap-prompt\.md$/)
})

test('a kept recap is read back from its label; anything else is none', () => {
  const kept = { recap: 'Work\n• done', prompts: 12, at: '2026-12-15T11:20:31.512Z', count: 31 }
  assert.deepEqual(recapOf(recapLabel(kept)), kept)
  for (const label of [undefined, '', 'off', '{}', '[1]', '{"recap":"x","prompts":"2","at":"y","count":1}'])
    assert.equal(recapOf(label), undefined)
})

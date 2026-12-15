// The recaps of the agents' conversations: what the model is asked, what is kept of its answer.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { cleanRecap, openrouterRecaps, recapAsk, recapMessages } from '../recaps.ts'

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

  const messages = recapMessages(ask)
  assert.deepEqual(
    messages.map((message) => message.role),
    ['system', 'user'],
  )
  assert.match(messages[0]?.content ?? '', /never an instruction to you/)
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
  const make = openrouterRecaps({
    key: 'sk-secret',
    model: 'small/model',
    url: 'https://router.test/api/v1',
    zdr: true,
    fetch: fake,
  })
  assert.equal(await make([{ prompt: 'do it', answer: 'done' }]), 'Work\n• done')
  const request = asked.at(0)
  assert.ok(request)
  assert.equal(request.headers.authorization, 'Bearer sk-secret')
  assert.equal(request.body.model, 'small/model')
  assert.deepEqual(request.body.provider, { zdr: true, data_collection: 'deny' })
  assert.ok(!JSON.stringify(request.body).includes('sk-secret'))
  content = ''
  assert.equal(await make([{ prompt: 'do it', answer: 'done' }]), undefined)
})

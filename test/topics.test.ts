// The topics of the agents' conversations: when one is due, what the model is asked, what is kept of its answer.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { cleanTopic, openrouterTopics, topicAsk, topicDue, topicLabel, topicMessages, topicOf } from '../topics.ts'

const HOUR = 3_600_000

test('a topic is due after the first turn, then only after five more prompts and an hour, both', () => {
  const now = 1_800_000_000_000
  assert.equal(topicDue(undefined, 0, now), false)
  assert.equal(topicDue(undefined, 1, now), true)
  const topic = { text: 'x', at: now - HOUR, prompts: 3 }
  assert.equal(topicDue(topic, 8, now), true)
  assert.equal(topicDue(topic, 7, now), false)
  assert.equal(topicDue({ ...topic, at: now - HOUR + 1 }, 20, now), false)
  // Nothing happened since: never asked again, however old the topic.
  assert.equal(topicDue({ ...topic, at: 0 }, 3, now), false)
})

test('what is asked: the first prompt and the start of its answer at first, later the last prompts with the topic there is', () => {
  const long = 'я'.repeat(2000)
  const first = topicAsk(undefined, [long, 'second'], 'a'.repeat(2000))
  assert.equal(first.prompts.length, 1)
  assert.equal(first.prompts[0]?.length, 601)
  assert.equal(first.answer?.length, 601)
  assert.equal(first.topic, undefined)

  // A long conversation that has no topic yet (one from before topics were made) is named from its last prompts.
  const old = topicAsk(undefined, ['1', '2', '3', '4', '5', '6', '7', '8'], 'an old answer')
  assert.deepEqual(old, { prompts: ['3', '4', '5', '6', '7', '8'] })

  const again = topicAsk({ text: 'Review of the form', at: 0, prompts: 2 }, ['1', '2', '3'], 'an answer')
  assert.deepEqual(again, { prompts: ['1', '2', '3'], topic: 'Review of the form' })

  const messages = topicMessages(again)
  assert.deepEqual(
    messages.map((message) => message.role),
    ['system', 'user'],
  )
  assert.match(messages[0]?.content ?? '', /3 to 6 words/)
  assert.match(messages[1]?.content ?? '', /The topic so far: Review of the form/)
  assert.match(messages[1]?.content ?? '', /<message 3>\n3\n<\/message>/)
  assert.match(topicMessages(first)[1]?.content ?? '', /<answer>\na+…\n<\/answer>/)
})

test('a topic is the first line of what the model said, bare; nothing usable is no topic', () => {
  assert.equal(cleanTopic('"Перенос записи в больницу."\n\nExplanation'), 'Перенос записи в больницу')
  assert.equal(cleanTopic('  **Fix   the login  form**  '), 'Fix the login form')
  assert.equal(cleanTopic('«Счёт за хостинг»'), 'Счёт за хостинг')
  assert.equal(cleanTopic(' \n "" \n'), undefined)
  assert.equal(cleanTopic('x'.repeat(200))?.length, 80)
})

test('a topic is kept in a label with its time and its count of prompts', () => {
  const topic = { text: 'Счёт: за хостинг 2027', at: 1_800_000_000_000, prompts: 12 }
  assert.equal(topicLabel(topic), '1800000000000:12:Счёт: за хостинг 2027')
  assert.deepEqual(topicOf(topicLabel(topic)), topic)
  for (const label of [undefined, '', 'off', '12:abc', 'x:1:y']) assert.equal(topicOf(label), undefined)
})

test('OpenRouter is asked with the key in a header, the model and the providers that keep nothing; its refusal is said without the key', async () => {
  const asked: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = []
  let answer: { status: number; body: unknown } = {
    status: 200,
    body: { choices: [{ message: { content: '"Счёт за хостинг"\n' } }] },
  }
  const fake = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    asked.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> })
    return new Response(JSON.stringify(answer.body), { status: answer.status })
  }) as typeof fetch
  const options = { key: 'sk-secret', model: 'small/model', url: 'https://router.test/api/v1/', fetch: fake }
  const make = openrouterTopics({ ...options, zdr: true })
  assert.equal(await make({ prompts: ['оплатить счёт за хостинг'] }), 'Счёт за хостинг')
  const request = asked.at(0)
  assert.ok(request)
  assert.equal(request.url, 'https://router.test/api/v1/chat/completions')
  assert.equal(request.headers.authorization, 'Bearer sk-secret')
  assert.equal(request.body.model, 'small/model')
  assert.deepEqual(request.body.provider, { zdr: true, data_collection: 'deny' })
  assert.ok(!JSON.stringify(request.body).includes('sk-secret'))

  await openrouterTopics({ ...options, zdr: false })({ prompts: ['x'] })
  assert.equal(asked.at(-1)?.body.provider, undefined)

  // Nothing said is no topic; a refusal is an error with OpenRouter's words and without the key.
  answer = { status: 200, body: { choices: [{ message: { content: '' } }] } }
  assert.equal(await make({ prompts: ['x'] }), undefined)
  answer = { status: 404, body: { error: { message: 'No endpoints found matching your data policy' } } }
  await assert.rejects(make({ prompts: ['x'] }), (err: Error) => {
    assert.match(err.message, /OpenRouter answered 404: No endpoints found/)
    assert.ok(!err.message.includes('sk-secret'))
    return true
  })
  const down = (async () => {
    throw new Error('connect ECONNREFUSED with Bearer sk-secret')
  }) as typeof fetch
  await assert.rejects(openrouterTopics({ ...options, zdr: true, fetch: down })({ prompts: ['x'] }), (err: Error) => {
    assert.equal(err.message, 'OpenRouter was not reached')
    return true
  })
})

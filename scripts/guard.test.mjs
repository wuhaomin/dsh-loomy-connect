/** Tests for the upstream guard and the WorkBuddy / Trae protocol codecs. */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GuardError,
  UpstreamGuard,
  createTraeSseTransformer,
  decodeTcValue,
  normalizeHeaders,
  parseRetryAfter,
  parseTraeAuthText,
  parseTraeModels,
  parseWorkBuddyAuth,
  parseWorkBuddyModels,
  prepareTraeBody,
  prepareWorkBuddyBody,
} from '../lib/index.js'

function fakeClock(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    sleep: async (ms, signal) => {
      if (signal?.aborted === true) throw signal.reason ?? new Error('aborted')
      now += ms
    },
    advance: (ms) => { now += ms },
  }
}

const ok = () => Promise.resolve(new Response('ok', { status: 200 }))

test('guard enforces minimum interval and minute quota', async () => {
  const clock = fakeClock()
  const guard = new UpstreamGuard({
    minIntervalMs: 100,
    maxRequestsPerMinute: 2,
    maxConcurrency: 1,
    now: clock.now,
    sleep: clock.sleep,
  })
  const started = clock.now()
  await guard.run(1, ok)
  await guard.run(1, ok)
  assert.ok(clock.now() - started >= 100)
  await assert.rejects(
    () => guard.run(1, ok),
    error => error instanceof GuardError && error.kind === 'quota_exceeded',
  )
  clock.advance(60_000)
  await guard.run(1, ok)
  assert.equal(guard.stats().requests, 3)
  assert.equal(guard.stats().rejected, 1)
})

test('guard retries 429 with Retry-After and counts one logical request', async () => {
  const clock = fakeClock()
  const guard = new UpstreamGuard({
    minIntervalMs: 0, maxRetries: 2, retryBaseMs: 10, now: clock.now, sleep: clock.sleep,
  })
  let calls = 0
  const response = await guard.run(1, () => {
    calls += 1
    return calls === 1
      ? Promise.resolve(new Response('slow down', { status: 429, headers: { 'Retry-After': '2' } }))
      : ok()
  })
  assert.equal(response.status, 200)
  assert.equal(calls, 2)
  assert.equal(guard.stats().requests, 1)
  assert.equal(guard.stats().retries, 1)
  assert.equal(parseRetryAfter('2', clock.now), 2000)
})

test('guard opens the circuit after repeated failures and probes half-open', async () => {
  const clock = fakeClock()
  const guard = new UpstreamGuard({
    minIntervalMs: 0, maxRetries: 0, failureThreshold: 2, cooldownMs: 1000, now: clock.now, sleep: clock.sleep,
  })
  const bad = () => Promise.resolve(new Response('failed', { status: 500 }))
  await guard.run(1, bad)
  await guard.run(1, bad)
  assert.equal(guard.stats().circuit, 'open')
  await assert.rejects(
    () => guard.run(1, ok),
    error => error instanceof GuardError && error.kind === 'circuit_open',
  )
  clock.advance(1000)
  assert.equal(guard.stats().circuit, 'half-open')
  await guard.run(1, ok)
  assert.equal(guard.stats().circuit, 'closed')
})

test('guard bounds simultaneous in-flight upstream calls', async () => {
  const clock = fakeClock()
  const guard = new UpstreamGuard({
    minIntervalMs: 0, maxConcurrency: 1, now: clock.now, sleep: clock.sleep,
  })
  let active = 0
  let peak = 0
  let releaseFirst
  let markFirstEntered
  const firstEntered = new Promise(resolve => { markFirstEntered = resolve })
  const first = guard.run(1, () => {
    active += 1
    peak = Math.max(peak, active)
    markFirstEntered()
    return new Promise(resolve => { releaseFirst = () => { active -= 1; resolve(new Response('ok')) } })
  })
  const second = guard.run(1, () => {
    active += 1
    peak = Math.max(peak, active)
    active -= 1
    return ok()
  })
  await firstEntered
  assert.equal(peak, 1)
  releaseFirst()
  await Promise.all([first, second])
  assert.equal(peak, 1)
})

test('header normalization rejects smuggling and empty values', () => {
  const headers = normalizeHeaders({
    Authorization: 'Bearer abc',
    'X-Bad\r\nInjected': 'evil',
    'X-Empty': '',
    'X-User-Id': ' 42 ',
  })
  assert.deepEqual(headers, { Authorization: 'Bearer abc', 'X-User-Id': '42' })
})

test('WorkBuddy auth and catalog parsing', () => {
  const auth = parseWorkBuddyAuth(JSON.stringify({
    auth: { accessToken: 'tok', refreshToken: 'ref', expiresAt: 1800000000000, domain: 'example.com' },
    account: { uid: 'u1', nickname: 'Nick' },
  }))
  assert.equal(auth?.accessToken, 'tok')
  assert.equal(auth?.uid, 'u1')
  assert.equal(auth?.nickname, 'Nick')
  const models = parseWorkBuddyModels(JSON.stringify({
    models: [
      { id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.79 credits', tags: ['badge:夜间折扣:#1E90FF'], maxInputTokens: 1000000, maxOutputTokens: 48000, supportsImages: true },
      { id: 'hidden', name: 'Hidden', maxInputTokens: 1000, maxOutputTokens: 1000, disabled: true },
    ],
    agents: [{ name: 'cli', models: ['glm-5.3', 'hidden'] }],
  }))
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'glm-5.3')
  assert.equal(models[0].rate, 'x0.79')
  assert.equal(models[0].promo, '夜间折扣')
  const body = JSON.parse(prepareWorkBuddyBody(JSON.stringify({
    model: 'glm-5.3', messages: [{ role: 'developer', content: 'hi' }], tool_choice: { type: 'function', function: { name: 'bash' } },
  })))
  assert.equal(body.stream, true)
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.tool_choice, 'bash')
})

test('Trae auth (plaintext + invalid tc), model list and body conversion', () => {
  const auth = parseTraeAuthText(JSON.stringify({
    'telemetry.machineId': 'm1',
    telemetry: { machineId: 'm1', devDeviceId: 'd1' },
    'iCubeAuthInfo://icube.cloudide': JSON.stringify({ token: 'jwt', refreshToken: 'r1', userId: 'u1', expiredAt: '2030-01-01T00:00:00.000Z' }),
  }))
  assert.equal(auth?.token, 'jwt')
  assert.equal(auth?.userId, 'u1')
  assert.equal(auth?.device.telemetryMachineId, 'm1')
  assert.equal(decodeTcValue('not-a-tc-value'), undefined)
  const models = parseTraeModels(JSON.stringify({ model_configs: [{ name: 'glm-5.2', display_name: 'GLM 5.2', context_length: 1000000 }] }))
  assert.equal(models[0]?.id, 'glm-5.2')
  const body = JSON.parse(prepareTraeBody(JSON.stringify({
    model: 'glm-5.2',
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'first' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'second' }],
  })))
  assert.equal(body.model_name, 'glm-5.2')
  assert.equal(body.user_input, 'second')
  assert.equal(body.current_turn, 1)
  assert.equal(body.chat_history.length, 3)
})

test('Trae SSE translation handles CN event frames and SG bare data frames', async () => {
  const cn = 'event:output\ndata:{"response":"hello"}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n'
  const res = new Response(new Blob([cn]).stream().pipeThrough(createTraeSseTransformer('glm-5.2')))
  const text = await res.text()
  assert.match(text, /"content":"hello"/)
  assert.match(text, /"finish_reason":"stop"/)
  assert.match(text, /data: \[DONE\]/)
  const sg = 'data:{"response":"hi"}\ndata:{"finish_reason":"stop"}\n'
  const res2 = new Response(new Blob([sg]).stream().pipeThrough(createTraeSseTransformer('glm-5.2')))
  const text2 = await res2.text()
  assert.match(text2, /"content":"hi"/)
  assert.match(text2, /data: \[DONE\]/)
})

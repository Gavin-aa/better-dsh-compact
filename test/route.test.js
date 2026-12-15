import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSwitchHandler, SWITCH_PATH, ROUTE_PREFIX } from '../lib/route.js'
import { createSessionSwitches } from '../lib/switches.js'
import { apply } from '../lib/host.js'

/** Start the handler on an ephemeral loopback port and hand its base URL to `run`. */
async function withServer(run) {
  const dir = mkdtempSync(join(tmpdir(), 'better-compact-route-'))
  const file = join(dir, 'better-compact-sessions.json')
  const store = createSessionSwitches({ file: () => file })
  const handler = createSwitchHandler(store)
  const server = createServer((req, res) => { handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await run({ base, file })
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

const post = (base, body, headers = { 'content-type': 'application/json' }) => fetch(`${base}${SWITCH_PATH}`, {
  method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
})

test('the route prefix and path are what the client calls', () => {
  assert.equal(ROUTE_PREFIX, '/api/better-compact')
  assert.equal(SWITCH_PATH, '/api/better-compact/switch')
})

test('GET reports the default without creating a file', async () => {
  await withServer(async ({ base, file }) => {
    const response = await fetch(`${base}${SWITCH_PATH}?sessionId=sess-a`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { ok: true, sessionId: 'sess-a', auto: true })
    assert.throws(() => readFileSync(file, 'utf8'), /ENOENT/)
  })
})

test('POST false is saved, acknowledged and then read back as false', async () => {
  await withServer(async ({ base, file }) => {
    const response = await post(base, { sessionId: 'sess-a', auto: false })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, sessionId: 'sess-a', auto: false })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, sessions: { 'sess-a': { auto: false } } })

    const read = await fetch(`${base}${SWITCH_PATH}?sessionId=sess-a`)
    assert.deepEqual(await read.json(), { ok: true, sessionId: 'sess-a', auto: false })
    const other = await fetch(`${base}${SWITCH_PATH}?sessionId=sess-b`)
    assert.equal((await other.json()).auto, true)
  })
})

test('POST true switches back on and clears the stored entry', async () => {
  await withServer(async ({ base, file }) => {
    await post(base, { sessionId: 'sess-a', auto: false })
    const response = await post(base, { sessionId: 'sess-a', auto: true })
    assert.deepEqual(await response.json(), { ok: true, sessionId: 'sess-a', auto: true })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).sessions, {})
  })
})

test('a missing or malformed session id is a 400, not a silent default', async () => {
  await withServer(async ({ base }) => {
    const missing = await fetch(`${base}${SWITCH_PATH}`)
    assert.equal(missing.status, 400)
    assert.equal((await missing.json()).ok, false)

    const bad = await post(base, { sessionId: '', auto: false })
    assert.equal(bad.status, 400)
    assert.match((await bad.json()).error, /sessionId/)
  })
})

test('auto must be a boolean', async () => {
  await withServer(async ({ base }) => {
    const response = await post(base, { sessionId: 'sess-a', auto: 'false' })
    assert.equal(response.status, 400)
    assert.match((await response.json()).error, /true or false/)
  })
})

test('a non-JSON content type is refused so a cross-site form cannot flip the switch', async () => {
  await withServer(async ({ base, file }) => {
    const response = await post(base, JSON.stringify({ sessionId: 'sess-a', auto: false }), { 'content-type': 'text/plain' })
    assert.equal(response.status, 415)
    assert.throws(() => readFileSync(file, 'utf8'), /ENOENT/)
  })
})

test('malformed JSON and oversized bodies are rejected', async () => {
  await withServer(async ({ base }) => {
    const malformed = await post(base, '{ nope')
    assert.equal(malformed.status, 400)
    const huge = await post(base, { sessionId: 'sess-a', auto: false, pad: 'x'.repeat(5000) })
    assert.equal(huge.status, 413)
  })
})

test('other methods, other paths and the bare prefix answer JSON errors', async () => {
  await withServer(async ({ base }) => {
    const put = await fetch(`${base}${SWITCH_PATH}`, { method: 'PUT' })
    assert.equal(put.status, 405)
    assert.equal(put.headers.get('allow'), 'GET, POST')

    const elsewhere = await fetch(`${base}${ROUTE_PREFIX}/nope`)
    assert.equal(elsewhere.status, 404)

    const bare = await fetch(`${base}${ROUTE_PREFIX}`)
    assert.equal(bare.status, 404)
    assert.equal((await bare.json()).ok, false)
  })
})

test('the Host row registers the prefix route on webServer and hands back its disposer', () => {
  const registered = []
  let disposed = 0
  const effects = []
  const ctx = {
    get: name => (name === 'webServer' ? { register: (route) => { registered.push(route); return () => { disposed += 1 } } } : undefined),
    effect: (fn) => { effects.push(fn()) },
  }
  apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].kind, 'prefix')
  assert.equal(registered[0].path, ROUTE_PREFIX)
  assert.equal(typeof registered[0].handler, 'function')
  assert.equal(effects.length, 1)
  effects[0]()
  assert.equal(disposed, 1)
})

test('the Host row applies without throwing when the profile has no web server', () => {
  let effects = 0
  const ctx = { get: () => undefined, effect: () => { effects += 1 } }
  apply(ctx)
  assert.equal(effects, 0)
})

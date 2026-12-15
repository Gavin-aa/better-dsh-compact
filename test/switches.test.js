import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSessionSwitches, defaultSwitchesFile, DEFAULT_AUTO_COMPACT, isValidSessionId } from '../lib/switches.js'

/** @returns {() => string} resolver for a switch file in a fresh temp directory. */
function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'better-compact-switches-'))
  return () => join(dir, 'better-compact-sessions.json')
}

test('an unrecorded session is on by default', () => {
  assert.equal(DEFAULT_AUTO_COMPACT, true)
  const store = createSessionSwitches({ file: tempFile })
  assert.equal(store.isAutoEnabled('never-seen'), true)
  assert.deepEqual(store.knownOff(), [])
})

test('switching off is remembered across a restart', () => {
  const file = tempFile()
  const store = createSessionSwitches({ file })
  assert.equal(store.setAuto('sess-a', false), false)
  assert.equal(store.isAutoEnabled('sess-a'), false)
  assert.equal(store.isAutoEnabled('sess-b'), true)
  const saved = JSON.parse(readFileSync(file(), 'utf8'))
  assert.deepEqual(saved, { version: 1, sessions: { 'sess-a': { auto: false } } })

  const restarted = createSessionSwitches({ file })
  assert.equal(restarted.isAutoEnabled('sess-a'), false)
  assert.equal(restarted.isAutoEnabled('sess-b'), true)
  assert.deepEqual(restarted.knownOff(), ['sess-a'])
})

test('switching back on removes the override instead of writing the default', () => {
  const file = tempFile()
  const store = createSessionSwitches({ file })
  store.setAuto('sess-a', false)
  assert.equal(store.setAuto('sess-a', true), true)
  assert.equal(store.isAutoEnabled('sess-a'), true)
  assert.deepEqual(JSON.parse(readFileSync(file(), 'utf8')).sessions, {})
})

test('setting the value a session already has is a no-op without a write', () => {
  const file = tempFile()
  const store = createSessionSwitches({ file })
  assert.equal(store.setAuto('sess-a', true), true)
  assert.throws(() => readFileSync(file(), 'utf8'), /ENOENT/)
})

test('only explicit offs are stored', () => {
  const file = tempFile()
  const store = createSessionSwitches({ file })
  store.setAuto('off-1', false)
  store.setAuto('off-2', false)
  store.setAuto('on-1', true)
  assert.deepEqual(JSON.parse(readFileSync(file(), 'utf8')).sessions, {
    'off-1': { auto: false },
    'off-2': { auto: false },
  })
})

test('invalid session ids and values are rejected before touching the file', () => {
  const file = tempFile()
  const store = createSessionSwitches({ file })
  assert.equal(isValidSessionId(''), false)
  assert.equal(isValidSessionId('x'.repeat(201)), false)
  assert.equal(isValidSessionId('bad\nid'), false)
  assert.equal(isValidSessionId('ok-id_123'), true)
  assert.throws(() => store.setAuto('', false), /invalid session id/)
  assert.throws(() => store.setAuto('ok', 'no'), /boolean/)
})

test('a corrupt file is ignored and the default stands', () => {
  const file = tempFile()
  writeFileSync(file(), '{ not json', 'utf8')
  const warnings = []
  const store = createSessionSwitches({ file, warn: message => warnings.push(message) })
  assert.equal(store.isAutoEnabled('sess-a'), true)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /unreadable/)
})

test('a file that cannot be saved rolls the in-memory value back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'better-compact-switches-'))
  const file = () => dir // the target path is a directory: rename onto it fails
  const store = createSessionSwitches({ file })
  assert.throws(() => store.setAuto('sess-a', false), /could not save the switch/)
  assert.equal(store.isAutoEnabled('sess-a'), true)
  rmSync(dir, { recursive: true, force: true })
})

test('defaultSwitchesFile follows DSH_HOME at call time', () => {
  const before = process.env.DSH_HOME
  const dir = mkdtempSync(join(tmpdir(), 'better-compact-home-'))
  process.env.DSH_HOME = dir
  try {
    assert.equal(defaultSwitchesFile(), join(dir, 'better-compact-sessions.json'))
  } finally {
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
  }
})

test('creating the first override creates the directory too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'better-compact-switches-'))
  const file = () => join(dir, 'nested', 'deeper', 'better-compact-sessions.json')
  const store = createSessionSwitches({ file })
  store.setAuto('sess-a', false)
  const restarted = createSessionSwitches({ file })
  assert.equal(restarted.isAutoEnabled('sess-a'), false)
  rmSync(dir, { recursive: true, force: true })
})

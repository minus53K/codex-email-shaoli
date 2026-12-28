import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, ensureConfig, loadConfig, mergeConfig, publicConfig, describeReadiness, saveConfig } from '../lib/config.js'
import { loadState, saveState } from '../lib/state.js'

let home
before(() => { home = mkdtempSync(join(tmpdir(), 'shaoli-test-')); process.env.SHAOLI_HOME = home })
after(() => { rmSync(home, { recursive: true, force: true }); delete process.env.SHAOLI_HOME })

test('首次 ensureConfig 落盘模板，二次调用不覆盖', () => {
  const first = ensureConfig()
  assert.equal(existsSync(join(home, 'codex-email-shaoli', 'config.json')), true)
  assert.deepEqual(first, DEFAULTS)
  const mutated = { ...first, enabled: true }
  saveConfig(mutated)
  assert.equal(loadConfig().enabled, true)
  assert.equal(ensureConfig().enabled, true, 'ensureConfig 不得覆盖用户已有配置')
})

test('mergeConfig 两层合并并保留未知键', () => {
  const merged = mergeConfig(DEFAULTS, {
    imap: { host: 'imap.example.com' },
    future: { keep: 1 },
  })
  assert.equal(merged.imap.host, 'imap.example.com')
  assert.equal(merged.imap.port, DEFAULTS.imap.port, '未覆盖的兄弟键保持默认')
  assert.deepEqual(merged.future, { keep: 1 })
})

test('publicConfig 永不泄露凭据', () => {
  const seeded = structuredClone(DEFAULTS)
  seeded.imap.pass = 'super-secret-imap'
  seeded.smtp.pass = 'super-secret-smtp'
  seeded.operator.keyHash = 'a'.repeat(64)
  const view = JSON.stringify(publicConfig(seeded))
  assert.equal(view.includes('super-secret'), false)
  assert.equal(view.includes('a'.repeat(64)), false)
})

test('describeReadiness 列出全部缺失项', () => {
  const missing = describeReadiness(structuredClone(DEFAULTS))
  assert.ok(missing.some((item) => item.includes('imap.user')))
  assert.ok(missing.some((item) => item.includes('operator.keyHash')))
  assert.ok(missing.some((item) => item.includes('白名单')))
})

test('损坏的 state.json 回落空态而不是抛异常', () => {
  saveState({ schemaVersion: 1, sentinel: 42 })
  assert.equal(loadState(console).sentinel, 42)
  writeFileSync(join(home, 'codex-email-shaoli', 'state.json'), '{broken', 'utf8')
  const quiet = { warn() {} }
  assert.equal(loadState(quiet).schemaVersion, 1)
  assert.equal(loadState(quiet).sentinel, undefined)
})

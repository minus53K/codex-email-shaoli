import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { readSource } from '../lib/mailbox.js'

test('readSource：Buffer 直通（imapflow 2.12 + QQ 实测形状，曾经在此逐字节爆炸）', async () => {
  const buf = Buffer.from('X-Dsh: 1\r\n\r\n你好', 'utf8')
  assert.equal(await readSource(buf), buf)
})

test('readSource：Uint8Array 转 Buffer', async () => {
  const out = await readSource(new Uint8Array([1, 2, 3]))
  assert.deepEqual([...out], [1, 2, 3])
})

test('readSource：可读流聚合', async () => {
  const stream = Readable.from([Buffer.from('ab'), Buffer.from('cd')])
  assert.equal((await readSource(stream)).toString(), 'abcd')
})

test('readSource：异步迭代器逐段产出', async () => {
  const fake = { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true }) }) }
  assert.equal((await readSource(fake)).length, 0)
})

test('readSource：null 安全、怪形状报错', async () => {
  assert.equal(await readSource(null), null)
  assert.equal(await readSource(undefined), null)
  await assert.rejects(() => readSource({ odd: true }), /无法识别的 source 形状/)
})

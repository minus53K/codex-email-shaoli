import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCommand, COMMANDS } from '../lib/parser.js'

test('空正文报错并指向 help', () => {
  const r = parseCommand('   \n  ')
  assert.equal(r.ok, false)
  assert.match(r.error, /正文为空/)
})

test('未知命令：给出前缀相近的建议', () => {
  const r = parseCommand('lst minha')
  assert.equal(r.ok, false)
  assert.match(r.error, /ls/)
})

test('别名：帮助 / pwd → help', () => {
  assert.equal(parseCommand('帮助').name, 'help')
  assert.equal(parseCommand('PWD').name, 'help')
})

test('大小写与尾随标点归一', () => {
  assert.equal(parseCommand('HELP。').name, 'help')
  assert.equal(parseCommand('Ws').name, 'ws')
})

test('ls：工作区必填，数字参数解析为条数', () => {
  assert.equal(parseCommand('ls').ok, false)
  const r = parseCommand('ls minha 10')
  assert.equal(r.ok, true)
  assert.equal(r.name, 'ls')
  assert.deepEqual(r.argv, ['minha'])
  assert.equal(r.n, 10)
})

test('log：会话必填，数字参数解析为页码', () => {
  assert.equal(parseCommand('log').ok, false)
  const r = parseCommand('log 0a4f322f 2')
  assert.equal(r.page, 2)
  assert.deepEqual(r.argv, ['0a4f322f'])
})

test('执行类命令已实现', () => {
  for (const name of ['new', 'send', 'stop']) assert.equal(COMMANDS[name].implemented, true)
})

test('new/send：首参后整段为 body（保留多行）', () => {
  const r = parseCommand('new minha 做这件事\n第二行细节')
  assert.equal(r.name, 'new')
  assert.deepEqual(r.argv, ['minha'])
  assert.equal(r.body, '做这件事\n第二行细节')
  const s = parseCommand('send aaaa1111 继续')
  assert.equal(s.body, '继续')
  assert.equal(parseCommand('new minha').ok, false, '缺正文要报错而不是建空会话')
  assert.equal(parseCommand('send aaaa1111').ok, false)
})

test('stop 只要会话 ID', () => {
  assert.equal(parseCommand('stop').ok, false, 'stop 无参数应报错')
  const r = parseCommand('stop aaaa1111')
  assert.equal(r.ok, true)
  assert.deepEqual(r.argv, ['aaaa1111'])
})

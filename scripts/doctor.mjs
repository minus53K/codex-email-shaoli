import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppServer } from '../lib/rpc.js'

const rpc = new AppServer()
let folder
try {
  const plan = await rpc.connect()
  const models = await rpc.call('model/list', {})
  console.log('ChatGPT:', plan, 'Models:', models.data.length)
  if (process.argv.includes('--smoke')) {
    folder = mkdtempSync(join(tmpdir(), 'shaoli-verify-'))
    const result = await rpc.call('thread/start', {
      ephemeral: true, modelProvider: 'openai', cwd: folder, sandbox: 'read-only', approvalPolicy: 'never',
    })
    const threadId = result.thread.id
    let answer = ''
    const done = Promise.withResolvers()
    const timer = setTimeout(() => done.reject(new Error('等待模型响应超时')), 75000)
    try {
      rpc.on('event', (name, data) => {
        if (data.threadId !== threadId) return
        if (name === 'item/completed' && data.item.type === 'agentMessage') answer = data.item.text
        if (name === 'turn/completed') done.resolve(data.turn.status)
      })
      await rpc.call('turn/start', {
        threadId, input: [{ type: 'text', text: 'Connectivity check. Reply with only SHAOLI_OK. Do not use any tools.' }],
      })
      const status = await done.promise
      console.log('Model:', result.model, 'Status:', status, 'Matched:', answer.trim() === 'SHAOLI_OK')
      if (status !== 'completed' || !answer.includes('SHAOLI_OK')) process.exitCode = 1
    } finally { clearTimeout(timer) }
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  const child = rpc.proc
  rpc.close()
  if (child && child.exitCode === null && child.signalCode === null) await once(child, 'exit')
  if (folder) {
    for (let attempt = 0; attempt < 12; attempt++) {
      try { rmdirSync(folder); break } catch {
        if (attempt === 11) console.warn('临时文件夹暂时被占用：' + folder)
        else await delay(300)
      }
    }
  }
}

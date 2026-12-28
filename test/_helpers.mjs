/**
 * 测试基建：假 SMTP 服务器（本地明文，需配 allowInsecure）。
 * 协议要点：续答必须"码 + 空格 + 文本"才是合法的 33x，裸码会被严格客户端当噪声。
 */
import net from 'node:net'

export function startFakeSmtp() {
  const received = []
  const server = net.createServer((socket) => {
    let buffer = ''
    let mode = null
    let authStep = 0
    const send = (s) => socket.write(s)
    const handleLine = (line) => {
      const up = line.toUpperCase()
      if (up.startsWith('EHLO')) return send('250-fake\r\n250 AUTH LOGIN PLAIN\r\n')
      if (up.startsWith('HELO')) return send('250 fake\r\n')
      if (up === 'AUTH LOGIN') { authStep = 1; return send('334 VXNlcm5hbWU6\r\n') }
      if (authStep === 1 || authStep === 2) { authStep += 1; return send(authStep === 3 ? '235 ok\r\n' : '334 UGFzc3dvcmQ6\r\n') }
      if (up.startsWith('MAIL FROM') || up.startsWith('RCPT TO')) return send('250 ok\r\n')
      if (up === 'DATA') { mode = 'data'; send('354 go\r\n'); return 'data' }
      if (up.startsWith('QUIT')) { send('221 bye\r\n'); socket.end(); return 'stop' }
      return null
    }
    send('220 fake smtp\r\n')
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      for (;;) {
        if (mode === 'data') {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end < 0) return
          received.push(buffer.slice(0, end))
          buffer = buffer.slice(end + 5)
          mode = null
          send('250 accepted\r\n')
          continue
        }
        const nl = buffer.indexOf('\r\n')
        if (nl < 0) return
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 2)
        const out = handleLine(line)
        if (out === 'stop') return
        if (out === 'data') continue
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      received,
      decode(index) {
        const raw = this.received[index] ?? ''
        const headerEnd = raw.indexOf('\r\n\r\n')
        return {
          headers: raw.slice(0, headerEnd),
          body: Buffer.from(raw.slice(headerEnd + 4).replace(/\r?\n/g, ''), 'base64').toString('utf8'),
        }
      },
      close: () => new Promise((r) => server.close(r)),
    }))
  })
}

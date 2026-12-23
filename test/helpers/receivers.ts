import { createServer as createHttpServer } from 'node:http'
import { type AddressInfo, createServer } from 'node:net'

/** A web server that writes down what it gets, in place of Slack or a monitoring service. */
export async function startWebReceiver() {
  const calls: { method: string; path: string; body: any }[] = []
  const answer = { status: 200 }
  const server = createHttpServer((request, response) => {
    let body = ''
    request.setEncoding('utf8').on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      calls.push({ method: request.method!, path: request.url!, body: body ? JSON.parse(body) : null })
      response.writeHead(answer.status).end('ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    answer,
    stop: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

/** The smallest mail server that a mail client accepts. */
export async function startMailReceiver() {
  const mails: { from: string; to: string[]; text: string }[] = []
  const server = createServer((socket) => {
    const say = (line: string) => socket.write(`${line}\r\n`)
    let buffer = ''
    let reading = false
    let mail = { from: '', to: [] as string[], text: '' }
    say('220 test ready')
    socket.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        if (reading) {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end < 0) return
          mails.push({ ...mail, text: buffer.slice(0, end) })
          mail = { from: '', to: [], text: '' }
          buffer = buffer.slice(end + 5)
          reading = false
          say('250 stored')
          continue
        }
        const end = buffer.indexOf('\r\n')
        if (end < 0) return
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (/^(EHLO|HELO)/i.test(line)) say('250 test')
        else if (/^MAIL FROM:/i.test(line)) {
          mail.from = line.slice(10)
          say('250 ok')
        } else if (/^RCPT TO:/i.test(line)) {
          mail.to.push(line.slice(8))
          say('250 ok')
        } else if (/^DATA/i.test(line)) {
          reading = true
          say('354 go on')
        } else if (/^QUIT/i.test(line)) {
          say('221 bye')
          socket.end()
        } else say('250 ok')
      }
    })
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, mails, stop: () => server.close() }
}

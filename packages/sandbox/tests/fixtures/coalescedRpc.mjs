const frame = (message) => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

let input = Buffer.alloc(0)
let ready = false

process.stdout.write(frame({ id: 'guest:hello', method: 'sandbox.hello', params: { version: 1 } }))

process.stdin.on('data', (chunk) => {
  input = Buffer.concat([input, chunk])
  for (;;) {
    const headerEnd = input.indexOf('\r\n\r\n')
    if (headerEnd < 0) return
    const length = Number(/Content-Length: (\d+)/i.exec(input.subarray(0, headerEnd).toString())[1])
    if (input.length < headerEnd + 4 + length) return
    const msg = JSON.parse(input.subarray(headerEnd + 4, headerEnd + 4 + length).toString())
    input = input.subarray(headerEnd + 4 + length)
    if (!ready && msg.id === 'guest:hello') {
      ready = true
      process.stdout.write(frame({ method: 'sandbox.ready', params: { version: 1 } }))
      continue
    }
    if (msg.method === 'sandbox.shutdown') {
      process.stdin.pause()
      return
    }
    if (msg.method === 'fixture.coalesced') {
      process.stdout.write(
        Buffer.concat([
          frame({ method: 'fixture.ignoredNotification', params: {} }),
          frame({ id: msg.id, result: { value: 41 } })
        ])
      )
    }
  }
})

// Stands in for Deepgram: takes audio on a WebSocket and hears "hello world". Run: fake_voice.mjs
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

createServer().on('upgrade', (req, socket) => {
  const asked = new URL(req.url, 'http://x').searchParams
  if (req.headers.authorization !== 'Token dg-test' || asked.get('encoding') !== 'linear16' || asked.get('sample_rate') !== '16000' || asked.get('model') !== 'nova-3') {
    return socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  }
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  const say = (transcript, more) => {
    const text = Buffer.from(JSON.stringify({ type: 'Results', channel: { alternatives: [{ transcript }] }, ...more }))
    socket.write(Buffer.concat([text.length < 126 ? Buffer.from([0x81, text.length]) : Buffer.from([0x81, 126, text.length >> 8, text.length & 255]), text]))
  }
  // What is no JSON is passed over.
  socket.write(Buffer.from([0x81, 2, 0x7b, 0x7b]))
  let left = Buffer.alloc(0)
  let heard = 0
  let odd = false
  socket.on('error', () => {})
  socket.on('data', data => {
    left = Buffer.concat([left, data])
    while (left.length >= 6) {
      const short = left[1] & 127
      const head = short === 126 ? 4 : short === 127 ? 10 : 2
      if (left.length < head + 4) return
      const size = short === 126 ? left.readUInt16BE(2) : short === 127 ? Number(left.readBigUInt64BE(2)) : short
      if (left.length < head + 4 + size) return
      const mask = left.subarray(head, head + 4)
      const body = Buffer.from(left.subarray(head + 4, head + 4 + size)).map((byte, i) => byte ^ mask[i % 4])
      const kind = left[0] & 15
      left = left.subarray(head + 4 + size)
      if (kind === 8) return socket.end(Buffer.from([0x88, 0]))
      if (kind === 2) {
        // The stand-in recorder plays one value only, so a header or a shifted byte is noticed.
        for (let i = 0; i + 1 < body.length; i += 2) odd ||= Math.abs(body.readInt16LE(i)) !== 2000
        heard += body.length
        say('hello wor', { is_final: false })
      }
      if (kind === 1 && JSON.parse(body).type === 'Finalize') {
        // The same moment twice counts once.
        for (const from_finalize of [false, true]) say(odd ? 'noise' : `hello\nworld ${heard}`, { is_final: true, from_finalize, start: 0 })
      }
    }
  })
}).listen(0, '127.0.0.1', function () { console.log(this.address().port) })

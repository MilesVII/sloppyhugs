// Command line: `node src/main.js serve` and `node src/main.js set-password`.
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { Hub } from './hub.js'
import { Store } from './store.js'
import { createServer } from './web.js'

const env = process.env
const config = {
  db: env.HUGS_DB || 'hugs.db',
  host: env.HUGS_HOST || '127.0.0.1',
  port: Number(env.HUGS_PORT || 8787),
  // Take client addresses from X-Forwarded-For. Only safe behind a proxy that sets it.
  trustProxy: env.HUGS_TRUST_PROXY === '1',
  // Seconds before a quiet live session is closed.
  liveIdle: Number(env.HUGS_LIVE_IDLE || 180),
}
// The address agents use, such as https://hugs.example.com
config.publicUrl = (env.HUGS_PUBLIC_URL || `http://localhost:${config.port}`).replace(/\/+$/, '')

function fail(message) {
  console.error(message)
  process.exit(1)
}

/** Read the new password twice without echo, or once from a pipe. */
async function readPassword() {
  const silent = new Writable({ write(chunk, encoding, done) { done() } })
  const terminal = process.stdin.isTTY
  const input = createInterface({ input: process.stdin, output: silent, terminal })
  input.on('SIGINT', () => fail('\nCancelled. Nothing was changed.'))
  const lines = input[Symbol.asyncIterator]()
  const ask = async (label) => {
    if (terminal) process.stderr.write(label)
    const { value = '' } = await lines.next()
    if (terminal) process.stderr.write('\n')
    return value.trim()
  }
  const password = await ask('New admin password: ')
  if (terminal && await ask('Again: ') !== password) fail('The passwords differ. Nothing was changed.')
  input.close()
  return password
}

async function setPassword() {
  const password = await readPassword()
  if (password.length < 10) fail('Use at least 10 characters. Nothing was changed.')
  const store = new Store(config.db)
  await store.setAdminPassword(password)
  store.close()
  console.log('Admin password set.')
}

function serve() {
  if (!(config.liveIdle > 0)) fail('HUGS_LIVE_IDLE must be a number of seconds.')
  const store = new Store(config.db)
  store.closeStaleConnections()
  const hub = new Hub(store, config.liveIdle)
  const server = createServer({ store, hub, ...config })

  server.on('error', (error) => fail(`Cannot listen on ${config.host}:${config.port}: ${error.message}`))
  server.listen(config.port, config.host, () => {
    console.log(`Listening on ${config.host}:${config.port}, public address ${config.publicUrl}`)
    if (!store.hasAdminPassword()) console.log("No admin password yet: run 'node src/main.js set-password'.")
  })

  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    hub.shutdown('server stopped') // moves unreceived live messages to mail
    server.close(() => { store.close(); process.exit(0) })
    server.closeIdleConnections()
    setTimeout(() => { store.close(); process.exit(0) }, 3000).unref()
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

const command = process.argv[2]
if (command === 'serve') serve()
else if (command === 'set-password') await setPassword()
else fail('Usage: node src/main.js serve | set-password')

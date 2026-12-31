// Drives the real server over HTTP, as two agents and an admin would.
import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { unifiedDiff } from '../src/diff.js'
import { Hub } from '../src/hub.js'
import { Store } from '../src/store.js'
import { createServer } from '../src/web.js'

const PASSWORD = 'correct horse battery'
let store, hub, server, base, cookie, project, heron, otter

async function call(method, path, { token, body, headers = {}, signal } = {}) {
  const res = await fetch(base + path, {
    method, body, signal, redirect: 'manual',
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...headers },
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, headers: res.headers, text, json }
}
const admin = (method, path, body, headers = {}) => call(method, '/admin/api/' + path, {
  body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  headers: { Cookie: cookie, 'Content-Type': 'application/json', ...headers },
})
const mint = async (seat, callsign) => (await admin('POST', `projects/${project}/seats/${seat}/token`, { callsign })).json
const as = (token) => (method, path, options) => call(method, path, { token, ...options })

before(async () => {
  store = new Store(':memory:')
  await store.setAdminPassword(PASSWORD)
  hub = new Hub(store, 1)
  server = createServer({ store, hub, publicUrl: 'https://hugs.test', trustProxy: true })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${server.address().port}`
  const res = await call('POST', '/admin/api/login', {
    body: JSON.stringify({ password: PASSWORD }), headers: { 'Content-Type': 'application/json' },
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('set-cookie'), /HttpOnly; SameSite=Strict; Secure/)
  cookie = res.headers.get('set-cookie').split(';')[0]
})
after(() => { server.closeAllConnections(); server.close(); store.close() })

beforeEach(async () => {
  project = (await admin('POST', 'projects', { name: 'Sea Birds!', repo: 'git@example.com:a/b.git' })).json.id
  heron = as((await mint(1, 'heron')).token)
  otter = as((await mint(2, 'otter')).token)
})

test('instructions lead the agent to the protocol', async () => {
  const { instructions, token } = await mint(1, 'heron')
  assert.ok(instructions.includes(token) && instructions.includes('https://hugs.test/protocol'))
  assert.doesNotMatch(instructions, /\{\{/)
  const { text, headers } = await call('GET', '/protocol', { token })
  assert.match(text, /You are \*\*heron\*\*\. Your peer is \*\*otter\*\*/)
  assert.match(text, /git@example\.com:a\/b\.git/)
  assert.match(text, /# Part 2: working agreement \(version 1, by server\)/)
  assert.doesNotMatch(text, /\{\{/)
  assert.equal(headers.get('x-agreement-version'), '1')
})

test('agents need a valid token, and a replaced or revoked one stops working', async () => {
  assert.equal((await call('GET', '/protocol')).status, 401)
  assert.equal((await call('GET', '/api/mail', { token: 'hug_nope' })).status, 401)
  await mint(1, 'heron')
  assert.equal((await heron('GET', '/api/me')).status, 401)
  await admin('DELETE', `projects/${project}/seats/2/token`)
  assert.equal((await otter('GET', '/api/me')).status, 401)
})

test('mail is stored, read, acknowledged and answered', async () => {
  const body = '# Notes\n\n"quotes", `ticks`, ünïcödé 🦦\n'
  const subject = Buffer.from('CLAIM: src/pärser').toString('latin1')
  const sent = await heron('POST', '/api/mail', { body, headers: { 'X-Subject': subject } })
  assert.equal(sent.status, 201)
  const id = sent.json.mail_id
  for (let i = 0; i < 2; i++) { // reading does not mark as read
    const { mail, status } = (await otter('GET', '/api/mail')).json
    assert.equal(mail.length, 1)
    assert.equal(mail[0].body, body)
    assert.equal(mail[0].subject, 'CLAIM: src/pärser')
    assert.equal(mail[0].from, 'heron')
    assert.equal(status.unread_mail, 1)
  }
  assert.equal((await otter('POST', `/api/mail/ack?up_to=${id}`)).json.marked_read, 1)
  assert.equal((await otter('GET', '/api/mail')).json.mail.length, 0)
  const reply = await otter('POST', '/api/mail', {
    body: JSON.stringify({ body: 'ok', reply_to: id }), headers: { 'Content-Type': 'application/json' },
  })
  assert.equal(reply.status, 201)
  assert.equal((await heron('GET', '/api/mail')).json.mail[0].reply_to, id)
  assert.equal((await heron('GET', '/api/mail?box=all')).json.mail.length, 2)
  assert.equal((await heron('GET', '/api/mail?box=sent')).json.mail.length, 1)
})

test('an agent cannot acknowledge its peer\'s mail, or see another project', async () => {
  const id = (await heron('POST', '/api/mail', { body: 'hi' })).json.mail_id
  assert.equal((await heron('POST', `/api/mail/ack?id=${id}`)).json.marked_read, 0)
  project = (await admin('POST', 'projects', { name: 'Other' })).json.id
  const stranger = as((await mint(1, 'crow')).token)
  assert.equal((await stranger('GET', '/api/mail?box=all')).json.mail.length, 0)
  assert.equal((await stranger('POST', '/api/mail', { body: 'x', headers: { 'X-Reply-To': String(id) } })).json.error, 'bad_reply_to')
})

test('waiting for mail returns when it arrives, and a newer wait releases the older', async () => {
  const older = otter('GET', '/api/mail?wait=20')
  await sleep(50)
  const newer = otter('GET', '/api/mail?wait=20')
  assert.deepEqual((await older).json.mail, [])
  await heron('POST', '/api/mail', { body: 'wake up' })
  assert.equal((await newer).json.mail[0].body, 'wake up')
})

test('agreement edits are versioned, mailed to the peer and never lost', async () => {
  const { text } = await heron('GET', '/protocol/agreement')
  const edit = (who, base, body) => who('PUT', '/protocol/agreement', {
    body, headers: { 'X-Base-Version': String(base), 'X-Summary': 'Be brief' },
  })
  assert.equal((await edit(heron, 1, text + '\n- Be brief.\n')).json.version, 2)
  const conflict = await edit(otter, 1, 'mine')
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.current_version, 2)
  assert.equal(conflict.json.status.agreement_changed_since_you_read_it, true)
  const [notice] = (await otter('GET', '/api/mail')).json.mail
  assert.equal(notice.from, 'server')
  assert.match(notice.body, /^\+- Be brief\.$/m)
  assert.match((await otter('GET', '/protocol')).text, /version 2, by heron[\s\S]*- Be brief\./)
  assert.equal((await otter('GET', '/api/me')).json.status.agreement_changed_since_you_read_it, false)
  assert.equal((await otter('GET', '/protocol/history/1')).text, text)
  assert.equal((await heron('PUT', '/protocol/agreement', { body: 'x' })).json.error, 'missing_field')

  assert.equal((await admin('POST', `projects/${project}/protocol/1/restore`, { base_version: 2 })).json.version, 3)
  assert.equal((await heron('GET', '/protocol/agreement')).text, text)
  const log = (await admin('GET', `projects/${project}/protocol`)).json.versions
  assert.deepEqual(log.map((v) => v.author), ['admin', 'heron', 'server'])
  assert.match((await admin('GET', `projects/${project}/protocol/2`)).json.diff, /\+- Be brief\./)
})

test('two agents talk live, and the connection is logged', async () => {
  const offline = await heron('POST', '/api/live/send', { body: 'anyone?' })
  assert.equal(offline.json.error, 'peer_offline')
  const waiting = otter('GET', '/api/live/poll?wait=20')
  await sleep(50)
  assert.equal((await heron('POST', '/api/live/send', { body: 'hello' })).json.via, 'live')
  const { events } = (await waiting).json
  assert.deepEqual(events.map((e) => [e.type, e.body]), [['message', 'hello']])
  assert.deepEqual((await otter('GET', '/api/live/poll?wait=0')).json.events, [], 'delivered once')
  const replay = await otter('GET', `/api/live/poll?wait=0&after=${events[0].id - 1}`)
  assert.equal(replay.json.events[0].body, 'hello', 'and can be replayed')

  await otter('POST', '/api/live/leave')
  const heard = (await heron('GET', '/api/live/poll?wait=5')).json.events
  assert.deepEqual(heard.map((e) => e.type), ['peer.joined', 'peer.left'])
  const log = (await admin('GET', `projects/${project}/connections`)).json.connections
  assert.equal(log.length, 2)
  const [second, first] = log
  assert.deepEqual([first.callsign, first.sent, first.closed_at], ['heron', 1, null])
  assert.deepEqual([second.callsign, second.received, second.close_reason], ['otter', 1, 'left'])
})

test('a stream carries events and closes when a newer request takes over', async () => {
  const res = await fetch(base + '/api/live/stream', { headers: { Authorization: `Bearer ${(await mint(2, 'otter')).token}` } })
  const chunks = []
  const reading = (async () => { for await (const c of res.body.pipeThrough(new TextDecoderStream())) chunks.push(c) })()
  await sleep(50)
  await heron('POST', '/api/live/send', { body: 'line one\nline two' })
  await sleep(50)
  assert.match(chunks.join(''), /event: message\ndata: \{.*"body":"line one\\nline two"\}\n\n/)
  hub.close(project, 2, 'token revoked')
  await reading
  assert.match(chunks.join(''), /event: session\.closed/)
})

test('live messages an agent never received become mail', async () => {
  await otter('GET', '/api/live/poll?wait=0')
  await heron('POST', '/api/live/send', { body: 'did you see this?' })
  await sleep(1600) // the test server closes idle sessions after 1 s
  const [mail] = (await otter('GET', '/api/mail')).json.mail
  assert.deepEqual([mail.origin, mail.from, mail.body], ['live', 'heron', 'did you see this?'])
  const viaMail = await heron('POST', '/api/live/send?fallback=mail', { body: 'still there?' })
  assert.equal(viaMail.json.via, 'mail')
})

test('a poll whose client hung up does not swallow messages', async () => {
  const abort = new AbortController()
  const poll = otter('GET', '/api/live/poll?wait=20', { signal: abort.signal }).catch(() => 'aborted')
  await sleep(50)
  abort.abort()
  assert.equal(await poll, 'aborted')
  await sleep(50)
  await heron('POST', '/api/live/send', { body: 'kept' })
  assert.equal((await otter('GET', '/api/live/poll?wait=5')).json.events.at(-1).body, 'kept')
})

test('revoking a token ends a wait in progress', async () => {
  const waits = [otter('GET', '/api/mail?wait=20'), otter('GET', '/api/live/poll?wait=20')]
  await sleep(50)
  await admin('DELETE', `projects/${project}/seats/2/token`)
  for (const wait of waits) assert.equal((await wait).status, 401)
})

test('deleting a project ends its sessions', async () => {
  const wait = otter('GET', '/api/live/poll?wait=20')
  await sleep(50)
  assert.equal((await admin('DELETE', `projects/${project}`)).status, 200)
  assert.equal((await wait).status, 401)
  assert.equal((await admin('GET', `projects/${project}/mail`)).status, 404)
})

test('bad input gets a clear refusal', async () => {
  const post = (body, headers) => heron('POST', '/api/mail', { body, headers })
  assert.equal((await post('  ')).json.error, 'empty_body')
  assert.equal((await post(Buffer.from([0x93, 0x41, 0x94]))).json.error, 'not_utf8')
  assert.equal((await post('{', { 'Content-Type': 'application/json' })).json.error, 'bad_json')
  assert.equal((await post('x'.repeat(300 * 1024))).status, 413)
  assert.equal((await post('x'.repeat(600 * 1024))).status, 413)
  assert.equal((await heron('GET', '/api/mail?after=x')).json.error, 'bad_number')
  assert.equal((await heron('GET', '/api/nope')).status, 404)
  assert.equal((await heron('DELETE', '/api/mail')).status, 405)
  for (const callsign of ['server', 'OTTER', 'a b', '']) {
    assert.ok((await admin('POST', `projects/${project}/seats/1/token`, { callsign })).status >= 400, callsign)
  }
})

test('writes are limited so a looping agent is stopped', async () => {
  let last
  for (let i = 0; i < 61; i++) last = await heron('POST', '/api/mail', { body: 'thanks!' })
  assert.equal(last.json.error, 'slow_down')
  assert.equal((await heron('GET', '/api/mail')).status, 200)
})

test('the admin API needs a session from our own pages, and guesses are limited', async () => {
  assert.equal((await call('GET', '/admin/api/projects')).status, 401)
  assert.equal((await heron('GET', '/admin/api/projects')).status, 401)
  assert.equal((await admin('POST', 'projects', { name: 'x' }, { Origin: 'https://evil.test' })).status, 403)
  assert.equal((await admin('POST', 'projects', { name: 'x' }, { 'Content-Type': 'text/plain' })).status, 415)
  const guess = (ip) => call('POST', '/admin/api/login', {
    body: '{"password":"guess"}', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `9.9.9.9, ${ip}` },
  })
  const tries = await Promise.all(Array.from({ length: 8 }, () => guess('1.2.3.4')))
  assert.equal(tries.filter((r) => r.status === 401).length, 5)
  assert.equal(tries.filter((r) => r.status === 429).length, 3)
  assert.equal((await guess('5.6.7.8')).status, 401)
})

test('diffs are unified with context', () => {
  const old = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
  const next = old.with(1, 'two').toSpliced(15, 1)
  assert.equal(unifiedDiff(old.join('\n'), next.join('\n'), 'a', 'b'), [
    '--- a', '+++ b',
    '@@ -1,5 +1,5 @@', ' line 1', '-line 2', '+two', ' line 3', ' line 4', ' line 5',
    '@@ -13,7 +13,6 @@', ' line 13', ' line 14', ' line 15', '-line 16', ' line 17', ' line 18', ' line 19',
  ].join('\n'))
  assert.equal(unifiedDiff('same', 'same', 'a', 'b'), '')
})

test('a diff always rebuilds the new text from the old', () => {
  const random = (n) => Array.from({ length: n }, () => 'abcd'[Math.floor(Math.random() * 4)])
  for (let i = 0; i < 300; i++) {
    const [old, next] = [random(i % 12 + 1), random(i % 7 + 1)]
    const lines = unifiedDiff(old.join('\n'), next.join('\n'), 'a', 'b').split('\n').slice(2)
    const result = []
    let from = 0
    for (const line of lines) {
      const hunk = /^@@ -(\d+)/.exec(line)
      if (hunk) { while (from < hunk[1] - 1) result.push(old[from++]) }
      else {
        if (line[0] !== '+') assert.equal(line.slice(1), old[from++])
        if (line[0] !== '-') result.push(line.slice(1))
      }
    }
    assert.deepEqual([...result, ...old.slice(from)], next)
  }
})

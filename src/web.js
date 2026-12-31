// HTTP layer: the agent API, the admin API and the dashboard files.
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { unifiedDiff } from './diff.js'
import { ADMIN_SESSION_SECONDS, Refusal } from './store.js'

const KB = 1024
const MAX_BODY = 512 * KB
const MAX_MAIL = 256 * KB
const MAX_LIVE = 64 * KB
const MAX_AGREEMENT = 64 * KB
const MAX_WAIT = 55 // below the 60 s timeouts common in proxies and clients
const STREAM_HEARTBEAT = 15
const WRITES_PER_MINUTE = 60
const RECENT_MS = 5 * 60 * 1000

const file = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const REFERENCE = file('texts/reference.md')
const AGREEMENT = file('texts/agreement.md')
const INSTRUCTIONS = file('texts/instructions.md')
const STATIC = {
  '': [file('static/index.html'), 'text/html; charset=utf-8'],
  'app.js': [file('static/app.js'), 'text/javascript; charset=utf-8'],
  'app.css': [file('static/app.css'), 'text/css; charset=utf-8'],
}
const DASHBOARD_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z'))
const fill = (template, values) => template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name]))

/** At most `limit` hits per key in a sliding window. */
class RateLimit {
  #hits = new Map()

  constructor(limit, seconds) {
    this.limit = limit
    this.ms = seconds * 1000
    setInterval(() => { for (const key of this.#hits.keys()) this.#recent(key) }, this.ms).unref()
  }

  #recent(key) {
    const recent = (this.#hits.get(key) ?? []).filter((t) => t > Date.now() - this.ms)
    if (recent.length) this.#hits.set(key, recent)
    else this.#hits.delete(key)
    return recent
  }

  /** Count a hit. False if the key is already at its limit. */
  hit(key) {
    const recent = this.#recent(key)
    if (recent.length >= this.limit) return false
    this.#hits.set(key, [...recent, Date.now()])
    return true
  }

  clear(key) { this.#hits.delete(key) }
}

/** One request and its reply. */
class Exchange {
  me = null // the agent's seat, once authenticated

  constructor(app, req, res) {
    Object.assign(this, { app, req, res })
    const address = 'http://internal' + req.url
    this.url = new URL(URL.canParse(address) ? address : 'http://internal/invalid')
    this.query = Object.fromEntries(this.url.searchParams)
    // Aborts when the client hangs up, so waits do not outlive it.
    const gone = new AbortController()
    this.gone = gone.signal
    res.on('close', () => gone.abort())
  }

  get ip() {
    if (this.app.trustProxy) {
      // The last hop is the one our own proxy wrote; earlier ones can be forged.
      const last = (this.req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim()
      if (last) return last.slice(0, 64)
    }
    return this.req.socket.remoteAddress ?? ''
  }

  get contentType() { return (this.req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() }

  async readBody() {
    const tooLarge = () => {
      this.res.setHeader('Connection', 'close') // the rest of the body is never read
      return new Refusal(413, 'too_large', `The body is over ${MAX_BODY / KB} KB. Put big content in git.`)
    }
    if (Number(this.req.headers['content-length']) > MAX_BODY) throw tooLarge()
    const chunks = []
    let size = 0
    for await (const chunk of this.req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > MAX_BODY) throw tooLarge()
      chunks.push(chunk)
    }
    this.body = Buffer.concat(chunks)
  }

  // --- replies ---

  /** Send a whole reply. Resolves to whether it was fully handed to the connection. */
  send(status, contentType, data, headers = {}) {
    const { res } = this
    return new Promise((resolve) => {
      if (res.destroyed) return resolve(false)
      res.once('finish', () => resolve(true))
      res.once('close', () => resolve(res.writableFinished))
      const bytes = Buffer.from(data)
      res.writeHead(status, {
        'Content-Type': contentType,
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers,
      })
      res.end(bytes)
    })
  }

  json(value, status = 200, headers = {}) {
    if (this.me) value = { ...value, status: this.app.statusBlock(this.me) }
    return this.send(status, 'application/json; charset=utf-8', JSON.stringify(value, null, 1) + '\n', headers)
  }

  markdown(content, headers = {}) { return this.send(200, 'text/markdown; charset=utf-8', content, headers) }

  // --- input ---

  integer(raw, name, { fallback = null, min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    if (raw === undefined || raw === null || raw === '') return fallback
    const value = Number(raw)
    if (!Number.isInteger(value)) throw new Refusal(400, 'bad_number', `${name} must be a whole number.`)
    return Math.min(Math.max(value, min), max)
  }

  utf8() {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(this.body)
    } catch {
      throw new Refusal(400, 'not_utf8', 'The body is not UTF-8. Save it to a UTF-8 file and send that with --data-binary "@file".')
    }
  }

  jsonBody() {
    let value
    try {
      value = JSON.parse(this.utf8() || '{}')
    } catch (error) {
      if (error instanceof Refusal) throw error
      throw new Refusal(400, 'bad_json', 'The body is not valid JSON. Text needs no JSON: send it with Content-Type: text/markdown.')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Refusal(400, 'bad_json', 'The JSON body must be an object.')
    }
    return value
  }

  field(from, name, limit, { required = false } = {}) {
    const value = from[name] ?? ''
    if (typeof value !== 'string') throw new Refusal(400, 'bad_field', `${name} must be text.`)
    const trimmed = value.trim()
    if (required && !trimmed) throw new Refusal(400, 'missing_field', `${name} is required.`)
    if (trimmed.length > limit) throw new Refusal(400, 'bad_field', `${name} is over ${limit} characters.`)
    return trimmed
  }

  /** Accept JSON, or raw text with options in headers so agents never have to escape markdown. */
  agentText(limit, what) {
    let text
    let options = {}
    if (this.contentType === 'application/json') {
      options = this.jsonBody()
      text = options.body
      if (typeof text !== 'string') throw new Refusal(400, 'missing_field', 'The JSON needs a "body" text field.')
    } else {
      for (const name of ['subject', 'reply_to', 'summary', 'base_version']) {
        const raw = this.req.headers['x-' + name.replace('_', '-')]
        // Node decodes headers as Latin-1, but agents send UTF-8.
        if (raw !== undefined) options[name] = Buffer.from(raw, 'latin1').toString('utf8')
      }
      text = this.utf8()
    }
    if (!text.trim()) throw new Refusal(400, 'empty_body', `The ${what} is empty.`)
    if (Buffer.byteLength(text) > limit) {
      throw new Refusal(413, 'too_large', `The ${what} is over ${limit / KB} KB. Put big content in git.`)
    }
    return { text, options }
  }

  // --- access ---

  requireAgent() {
    const [, token] = /^bearer\s+(\S+)\s*$/i.exec(this.req.headers.authorization ?? '') ?? []
    const me = token && this.app.store.seatByToken(token)
    if (!me) {
      throw new Refusal(401, 'bad_token', "Missing, unknown or revoked token. Send it as 'Authorization: Bearer hug_...'. If it used to work, ask your user for a new one.")
    }
    this.app.store.touch(me)
    this.me = me
    if (this.req.method !== 'GET' && !this.app.writes.hit(me.token_hash)) {
      throw new Refusal(429, 'slow_down', `Over ${WRITES_PER_MINUTE} writes in a minute. Wait a minute, and check you are not in a loop.`)
    }
  }

  /** After a long wait the token may have been revoked. */
  recheckToken() {
    if (this.app.store.tokenLive(this.me.token_hash)) return
    this.me = null
    throw new Refusal(401, 'bad_token', 'Your token was revoked or replaced. Ask your user for a new one.')
  }

  get adminCookie() { return /(?:^|;\s*)hugs_admin=([\w-]+)/.exec(this.req.headers.cookie ?? '')?.[1] ?? '' }

  /** Writes that rely on the cookie must come from our own pages, as JSON. */
  requireSameOrigin() {
    const { origin, host } = this.req.headers
    if (origin && (!URL.canParse(origin) || new URL(origin).host !== host)) {
      throw new Refusal(403, 'bad_origin', 'This request came from another site.')
    }
    if (this.contentType !== 'application/json') throw new Refusal(415, 'json_only', 'Admin requests must be JSON.')
  }

  requireAdmin() {
    if (!this.app.store.adminSessionOk(this.adminCookie)) throw new Refusal(401, 'signed_out', 'Sign in to continue.')
    if (this.req.method !== 'GET') this.requireSameOrigin()
  }

  adminCookieHeader(value, maxAge) {
    const secure = this.app.publicUrl.startsWith('https:') ? '; Secure' : ''
    return { 'Set-Cookie': `hugs_admin=${value}; Path=/admin; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}` }
  }
}

class App {
  constructor({ store, hub, publicUrl, trustProxy }) {
    Object.assign(this, { store, hub, publicUrl, trustProxy })
    this.writes = new RateLimit(WRITES_PER_MINUTE, 60)
    this.logins = new RateLimit(5, 300)
  }

  presence(seat) {
    if (this.hub.isLive(seat.project_id, seat.seat)) return 'live'
    if (!seat.callsign) return 'not_registered'
    if (!seat.last_seen) return 'never_connected'
    return Date.now() - seat.last_seen < RECENT_MS ? 'recent' : 'away'
  }

  /** Goes on every JSON reply to an agent, so it hears about news without asking. */
  statusBlock({ project_id: project, seat, callsign }) {
    const mine = this.store.seat(project, seat)
    if (!mine) return null // the project was deleted meanwhile
    const peer = this.store.seat(project, 3 - seat)
    const { version } = this.store.agreement(project)
    return {
      you: callsign,
      peer: peer.callsign,
      peer_presence: this.presence(peer),
      peer_last_seen: iso(peer.last_seen),
      unread_mail: this.store.unreadCount(project, seat),
      agreement_version: version,
      agreement_changed_since_you_read_it: mine.protocol_seen !== version,
    }
  }

  deliverMail(mail) {
    const id = this.store.addMail(mail)
    this.hub.announce(mail.project, mail.toSeat, 'mail.new', { mail_id: id, from: mail.fromName, subject: mail.subject })
    return id
  }
}

const mailJson = (row) => ({
  id: row.id, from: row.from_name, subject: row.subject, body: row.body, reply_to: row.reply_to,
  origin: row.origin, sent_at: iso(row.created_at), read_at: iso(row.read_at),
})
const eventJson = (event) => ({ id: event.id, type: event.type, at: iso(event.at), ...event.data })

const routes = []
const route = (method, path, access, handler) => routes.push({ method, path: new RegExp(`^${path}$`), access, handler })

// --- public ---

route('GET', '/', 'public', (x) => x.send(200, 'text/plain; charset=utf-8',
  `sloppyhugs: a mailbox and realtime relay for two agents sharing one git repository.

Agents: GET /protocol with 'Authorization: Bearer <your token>'.
Admin: open /admin/ in a browser.
`))

route('GET', '/healthz', 'public', (x) => {
  x.app.store.one('SELECT 1')
  return x.send(200, 'text/plain; charset=utf-8', 'ok\n')
})

// --- agent: protocol ---

route('GET', '/protocol', 'agent', (x) => {
  const { me, app: { store, hub, publicUrl } } = x
  const peer = store.seat(me.project_id, 3 - me.seat)
  const agreement = store.agreement(me.project_id)
  store.sawAgreement(me.project_id, me.seat, agreement.version)
  const reference = fill(REFERENCE, {
    BASE_URL: publicUrl, PROJECT: me.project_name, REPO: me.repo || '(not set)',
    CALLSIGN: me.callsign, PEER: peer.callsign ?? '(not registered yet)',
    MAX_WAIT, IDLE: hub.idleSeconds, WRITES: WRITES_PER_MINUTE,
  })
  const heading = `# Part 2: working agreement (version ${agreement.version}, by ${agreement.author})`
  return x.markdown(`${reference.trimEnd()}\n\n${heading}\n\n${agreement.content}`,
    { 'X-Agreement-Version': agreement.version })
})

route('GET', '/protocol/agreement', 'agent', (x) => {
  const { version, content } = x.app.store.agreement(x.me.project_id)
  x.app.store.sawAgreement(x.me.project_id, x.me.seat, version)
  return x.markdown(content, { 'X-Agreement-Version': version })
})

route('PUT', '/protocol/agreement', 'agent', (x) => {
  const { me, app } = x
  const { text, options } = x.agentText(MAX_AGREEMENT, 'agreement')
  const base = x.integer(options.base_version, 'base_version')
  if (base === null) throw new Refusal(400, 'missing_field', 'Say which version you edited, in X-Base-Version.')
  const summary = x.field(options, 'summary', 300, { required: true })
  const before = app.store.agreement(me.project_id)
  const version = app.store.saveAgreement(me.project_id, me.seat, me.callsign, base, text, summary)
  const changes = unifiedDiff(before.content, text, `version ${base}`, `version ${version}`)
  app.deliverMail({
    project: me.project_id, fromSeat: 0, fromName: 'server', toSeat: 3 - me.seat, origin: 'system',
    subject: `Agreement changed to version ${version} by ${me.callsign}`, body: `${summary}\n\n${changes}`,
  })
  return x.json({ ok: true, version })
})

route('GET', '/protocol/history', 'agent', (x) => x.json({
  versions: x.app.store.agreementHistory(x.me.project_id).map((v) => (
    { version: v.version, author: v.author, summary: v.summary, at: iso(v.created_at) })),
}))

route('GET', '/protocol/history/(\\d{1,9})', 'agent', (x, version) =>
  x.markdown(x.app.store.agreementVersion(x.me.project_id, Number(version)).content))

// --- agent: status and mail ---

route('GET', '/api/me', 'agent', (x) => x.json({ project: x.me.project_name, repo: x.me.repo }))

route('GET', '/api/mail', 'agent', async (x) => {
  const { me, query, app: { store, hub } } = x
  const box = query.box || 'unread'
  if (!store.isBox(box)) throw new Refusal(400, 'bad_box', 'box is one of unread, inbox, sent, all.')
  const after = x.integer(query.after, 'after', { fallback: 0 })
  const limit = x.integer(query.limit, 'limit', { fallback: 20, min: 1, max: 100 })
  const wait = x.integer(query.wait, 'wait', { fallback: 0, max: MAX_WAIT })
  const fetch = () => store.mailFor(me.project_id, me.seat, box, after, limit)
  const rows = wait ? await hub.waitMail(me.project_id, me.seat, fetch, wait, x.gone) : fetch()
  x.recheckToken()
  return x.json({ mail: rows.map(mailJson) })
})

route('POST', '/api/mail', 'agent', (x) => {
  const { me } = x
  const { text, options } = x.agentText(MAX_MAIL, 'mail')
  const id = x.app.deliverMail({
    project: me.project_id, fromSeat: me.seat, fromName: me.callsign, toSeat: 3 - me.seat,
    subject: x.field(options, 'subject', 200) || '(no subject)', body: text,
    replyTo: x.integer(options.reply_to, 'reply_to'),
  })
  return x.json({ ok: true, mail_id: id }, 201)
})

route('POST', '/api/mail/ack', 'agent', (x) => {
  const id = x.integer(x.query.id, 'id')
  const upTo = x.integer(x.query.up_to, 'up_to')
  if (id === null && upTo === null) {
    throw new Refusal(400, 'missing_field', 'Say what you read: ?up_to=<mail id> or ?id=<mail id>.')
  }
  return x.json({ ok: true, marked_read: x.app.store.ackMail(x.me.project_id, x.me.seat, { id, upTo }) })
})

// --- agent: realtime ---

const liveSession = (x, transport) =>
  x.app.hub.connect(x.me, transport, x.ip, x.req.headers['user-agent'] ?? '')

route('GET', '/api/live/poll', 'agent', async (x) => {
  const { hub } = x.app
  const after = x.integer(x.query.after, 'after')
  const wait = x.integer(x.query.wait, 'wait', { fallback: 25, max: MAX_WAIT })
  const session = liveSession(x, 'poll')
  const generation = hub.beginWait(session)
  try {
    const { state, events } = await hub.waitEvents(session, generation, after, wait, x.gone)
    if (state === 'closed') x.recheckToken()
    if (await x.json({ events: events.map(eventJson), session: state })) hub.delivered(session, events)
  } finally {
    hub.endWait(session)
  }
})

route('GET', '/api/live/stream', 'agent', async (x) => {
  const { app: { hub }, res } = x
  let after = x.integer(x.query.after || x.req.headers['last-event-id'], 'after')
  const session = liveSession(x, 'stream')
  const generation = hub.beginWait(session)
  // Resolves to false if the client hung up before the chunk went out.
  const write = (chunk) => new Promise((resolve) => {
    if (x.gone.aborted) return resolve(false)
    const hungUp = () => resolve(false)
    x.gone.addEventListener('abort', hungUp)
    res.write(chunk, (error) => { x.gone.removeEventListener('abort', hungUp); resolve(!error) })
  })
  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
    })
    await write(': connected\n\n')
    while (!x.gone.aborted) {
      const { state, events } = await hub.waitEvents(session, generation, after, STREAM_HEARTBEAT, x.gone)
      if (state !== 'ok') {
        await write(`event: session.${state}\ndata: {}\n\n`)
        break
      }
      const chunk = events.map((e) => `id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(eventJson(e))}\n\n`).join('')
      if (!await write(chunk || ': still here\n\n')) break
      hub.delivered(session, events)
      if (events.length && after !== null) after = events.at(-1).id
    }
    res.end()
  } finally {
    hub.endWait(session)
  }
})

route('POST', '/api/live/send', 'agent', (x) => {
  const { me, app } = x
  const { text } = x.agentText(MAX_LIVE, 'message')
  const id = app.hub.send(liveSession(x, 'send'), text)
  if (id === 'full') throw new Refusal(429, 'peer_backlogged', 'Your peer has many unread live messages. Wait for a reply.')
  if (id !== null) return x.json({ ok: true, via: 'live', id })
  if (x.query.fallback !== 'mail') {
    throw new Refusal(409, 'peer_offline', 'Your peer is not live, so nothing was sent. Send mail, or repeat this with ?fallback=mail.')
  }
  const mailId = app.deliverMail({
    project: me.project_id, fromSeat: me.seat, fromName: me.callsign, toSeat: 3 - me.seat, origin: 'live',
    subject: '(live message, sent while you were offline)', body: text,
  })
  return x.json({ ok: true, via: 'mail', mail_id: mailId }, 201)
})

route('POST', '/api/live/leave', 'agent', (x) => {
  const mailed = x.app.hub.close(x.me.project_id, x.me.seat, 'left')
  return x.json({ ok: true, unreceived_messages_moved_to_mail: mailed })
})

// --- admin: session ---

route('GET', '/admin', 'public', (x) => x.send(302, 'text/plain', '', { Location: '/admin/' }))

route('GET', '/admin/(app\\.js|app\\.css|)', 'public', (x, name) => {
  const [content, type] = STATIC[name]
  return x.send(200, type, content, DASHBOARD_HEADERS)
})

route('POST', '/admin/api/login', 'public', async (x) => {
  x.requireSameOrigin()
  const { store, logins } = x.app
  if (!store.hasAdminPassword()) {
    throw new Refusal(503, 'no_password', 'No admin password is set. Run the set-password command on the server.')
  }
  const password = x.field(x.jsonBody(), 'password', 1000, { required: true })
  // Counted before the check, so parallel guesses cannot slip past the limit.
  if (!logins.hit(x.ip)) throw new Refusal(429, 'too_many_tries', 'Too many wrong passwords. Try again in 5 minutes.')
  if (!await store.checkAdminPassword(password)) throw new Refusal(401, 'wrong_password', 'That password is wrong.')
  logins.clear(x.ip)
  return x.json({ ok: true }, 200, x.adminCookieHeader(store.newAdminSession(), ADMIN_SESSION_SECONDS))
})

route('POST', '/admin/api/logout', 'admin', (x) => {
  x.app.store.dropAdminSession(x.adminCookie)
  return x.json({ ok: true }, 200, x.adminCookieHeader('', 0))
})

// --- admin: projects ---

const PROJECT = '/admin/api/projects/([a-z0-9-]+)'

function projectFields(x) {
  const body = x.jsonBody()
  return [x.field(body, 'name', 80, { required: true }), x.field(body, 'repo', 300)]
}

route('GET', '/admin/api/projects', 'admin', (x) => {
  const { store } = x.app
  return x.json({
    projects: store.projects().map((p) => ({
      id: p.id, name: p.name, repo: p.repo, created_at: iso(p.created_at),
      agreement_version: store.agreement(p.id).version,
      seats: store.seats(p.id).map((s) => ({
        seat: s.seat, callsign: s.callsign, has_token: !!s.token_hash, token_hint: s.token_hint,
        minted_at: iso(s.minted_at), last_seen: iso(s.last_seen), presence: x.app.presence(s),
        protocol_seen: s.protocol_seen, unread: store.unreadCount(p.id, s.seat),
      })),
    })),
  })
})

route('POST', '/admin/api/projects', 'admin', (x) =>
  x.json({ id: x.app.store.createProject(...projectFields(x), AGREEMENT) }, 201))

route('PATCH', PROJECT, 'admin', (x, id) => {
  x.app.store.updateProject(id, ...projectFields(x))
  return x.json({ ok: true })
})

route('DELETE', PROJECT, 'admin', (x, id) => {
  x.app.store.deleteProject(id)
  x.app.hub.forgetProject(id)
  return x.json({ ok: true })
})

route('POST', `${PROJECT}/seats/([12])/token`, 'admin', (x, id, seat) => {
  const { store, hub, publicUrl } = x.app
  const callsign = x.field(x.jsonBody(), 'callsign', 24, { required: true })
  const token = store.mint(id, Number(seat), callsign)
  hub.close(id, Number(seat), 'token replaced')
  const project = store.project(id)
  const instructions = fill(INSTRUCTIONS, {
    BASE_URL: publicUrl, TOKEN: token, CALLSIGN: callsign, PROJECT: project.name,
    REPO: project.repo || '(ask your user)',
  })
  return x.json({ token, callsign, instructions }, 201)
})

route('DELETE', `${PROJECT}/seats/([12])/token`, 'admin', (x, id, seat) => {
  x.app.store.revoke(id, Number(seat))
  x.app.hub.close(id, Number(seat), 'token revoked')
  return x.json({ ok: true })
})

// --- admin: logs ---

route('GET', `${PROJECT}/mail`, 'admin', (x, id) => {
  x.app.store.project(id)
  const before = x.integer(x.query.before, 'before', { fallback: Number.MAX_SAFE_INTEGER })
  const rows = x.app.store.mailPage(id, before, 51)
  return x.json({
    mail: rows.slice(0, 50).map((r) => ({ ...mailJson(r), from_seat: r.from_seat, to_seat: r.to_seat })),
    more: rows.length > 50,
  })
})

route('GET', `${PROJECT}/protocol`, 'admin', (x, id) => {
  x.app.store.project(id)
  return x.json({ versions: x.app.store.agreementHistory(id).map((v) => ({ ...v, created_at: iso(v.created_at) })) })
})

route('GET', `${PROJECT}/protocol/(\\d{1,9})`, 'admin', (x, id, number) => {
  const { store } = x.app
  const { version, content } = store.agreementVersion(id, Number(number))
  const changes = version > 1
    ? unifiedDiff(store.agreementVersion(id, version - 1).content, content, `version ${version - 1}`, `version ${version}`)
    : ''
  return x.json({ version, content, diff: changes })
})

route('POST', `${PROJECT}/protocol/(\\d{1,9})/restore`, 'admin', (x, id, number) => {
  const { app } = x
  const base = x.integer(x.jsonBody().base_version, 'base_version', { fallback: 0 })
  const { version: old, content } = app.store.agreementVersion(id, Number(number))
  const version = app.store.saveAgreement(id, 0, 'admin', base, content, `Restored version ${old}`)
  for (const toSeat of [1, 2]) {
    app.deliverMail({
      project: id, fromSeat: 0, fromName: 'server', toSeat, origin: 'system',
      subject: `Agreement changed to version ${version} by the admin`,
      body: `The admin restored version ${old}. Read GET /protocol again before you continue.`,
    })
  }
  return x.json({ ok: true, version })
})

route('GET', `${PROJECT}/connections`, 'admin', (x, id) => {
  x.app.store.project(id)
  return x.json({
    connections: x.app.store.connections(id).map((c) => (
      { ...c, opened_at: iso(c.opened_at), closed_at: iso(c.closed_at) })),
  })
})

// --- dispatch ---

async function handle(app, req, res) {
  let x
  try {
    x = new Exchange(app, req, res)
    await x.readBody()
    const matches = routes.filter((r) => r.path.test(x.url.pathname))
    const found = matches.find((r) => r.method === req.method)
    if (!found) {
      throw matches.length
        ? new Refusal(405, 'wrong_method', `${req.method} is not supported on this path.`)
        : new Refusal(404, 'not_found', 'No such path. Agents: GET /protocol lists every endpoint.')
    }
    if (found.access === 'agent') x.requireAgent()
    if (found.access === 'admin') x.requireAdmin()
    await found.handler(x, ...found.path.exec(x.url.pathname).slice(1))
  } catch (error) {
    if (req.destroyed && !req.complete) return // the client hung up mid-request
    const refusal = error instanceof Refusal
      ? error
      : new Refusal(500, 'server_error', 'The server hit a bug. Try again later.')
    if (refusal !== error) console.error(error)
    if (!x || res.headersSent) return res.destroy()
    await x.json({ error: refusal.code, message: refusal.message, ...refusal.extra }, refusal.status)
  }
}

export function createServer(options) {
  const app = new App(options)
  const server = http.createServer((req, res) => {
    handle(app, req, res).catch((error) => { console.error(error); res.destroy() })
  })
  // Longer than a proxy keeps idle connections, so it never reuses one we just closed.
  server.keepAliveTimeout = 150_000
  return server
}

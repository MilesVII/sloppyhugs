// Realtime relay. Live messages pass through memory only; the store logs who connected and when.
//
// A live session starts when an agent first polls, streams or sends, and ends when it leaves, goes idle,
// or has its token replaced. Messages it never received are turned into mail, so nothing is lost.

const KEEP_EVENTS = 500 // replay window per session, for ?after=
const MAX_UNDELIVERED = 200 // beyond this the sender is told to slow down

const keyOf = (project, seat) => `${project}/${seat}`

class Session {
  events = []
  lastActive = Date.now()
  waiting = 0 // open poll or stream requests
  generation = 0 // the newest poll or stream wins; older ones are released
  closed = false

  constructor(project, seat, callsign, connection) {
    Object.assign(this, { project, seat, callsign, connection })
  }

  undelivered() { return this.events.filter((e) => !e.delivered) }
}

export class Hub {
  #sessions = new Map()
  #mailWaits = new Map() // seat key -> number of the newest mail wait
  #waiters = new Set()
  #seq = Math.floor(Date.now() / 1000) // seeded from the clock so ids keep rising across restarts

  constructor(store, idleSeconds) {
    this.store = store
    this.idleSeconds = idleSeconds
    this.timer = setInterval(() => this.#closeIdle(), Math.min(5000, idleSeconds * 250))
    this.timer.unref()
  }

  // --- waiting ---

  #wake() { for (const check of [...this.#waiters]) check() }

  /** Resolve with the first truthy check(), or with null after `seconds` or when `signal` aborts. */
  #waitFor(check, seconds, signal) {
    const now = check()
    if (now || seconds <= 0 || signal.aborted) return Promise.resolve(now || null)
    return new Promise((resolve) => {
      const finish = (value) => {
        this.#waiters.delete(attempt)
        clearTimeout(timer)
        signal.removeEventListener('abort', giveUp)
        resolve(value)
      }
      const attempt = () => { const value = check(); if (value) finish(value) }
      const giveUp = () => finish(null)
      const timer = setTimeout(giveUp, seconds * 1000)
      signal.addEventListener('abort', giveUp)
      this.#waiters.add(attempt)
    })
  }

  // --- sessions ---

  isLive(project, seat) { return this.#sessions.has(keyOf(project, seat)) }

  /** The agent's live session, opened if needed. */
  connect(me, transport, ip, userAgent) {
    const key = keyOf(me.project_id, me.seat)
    let session = this.#sessions.get(key)
    if (!session) {
      const connection = this.store.openConnection(me.project_id, me.seat, me.callsign, transport, ip, userAgent)
      session = new Session(me.project_id, me.seat, me.callsign, connection)
      this.#sessions.set(key, session)
      this.announce(me.project_id, 3 - me.seat, 'peer.joined', { from: me.callsign })
    }
    session.lastActive = Date.now()
    return session
  }

  /** End a session, and release any mail wait the agent holds. Returns how many messages became mail. */
  close(project, seat, reason) {
    const key = keyOf(project, seat)
    this.#mailWaits.set(key, (this.#mailWaits.get(key) ?? 0) + 1)
    const session = this.#sessions.get(key)
    let mailed = 0
    if (session) {
      this.#sessions.delete(key)
      session.closed = true
      for (const event of session.undelivered()) {
        if (event.type !== 'message') continue
        const mailId = this.store.addMail({
          project, fromSeat: 3 - seat, fromName: event.data.from, toSeat: seat,
          subject: '(live message, not received in time)', body: event.data.body, origin: 'live',
        })
        this.#push(project, 3 - seat, 'message.mailed', { live_id: event.id, mail_id: mailId })
        mailed++
      }
      this.store.closeConnection(session.connection, reason)
      this.#push(project, 3 - seat, 'peer.left', { from: session.callsign, reason })
    }
    this.#wake()
    return mailed
  }

  /** Drop a deleted project's sessions without writing to rows that no longer exist. */
  forgetProject(project) {
    for (const seat of [1, 2]) {
      const key = keyOf(project, seat)
      const session = this.#sessions.get(key)
      if (session) session.closed = true
      this.#sessions.delete(key)
      this.#mailWaits.delete(key)
    }
    this.#wake()
  }

  shutdown(reason) {
    clearInterval(this.timer)
    for (const session of [...this.#sessions.values()]) this.close(session.project, session.seat, reason)
  }

  #closeIdle() {
    const cutoff = Date.now() - this.idleSeconds * 1000
    for (const s of [...this.#sessions.values()]) {
      if (!s.waiting && s.lastActive < cutoff) this.close(s.project, s.seat, 'idle')
    }
  }

  // --- events ---

  #push(project, seat, type, data) {
    const session = this.#sessions.get(keyOf(project, seat))
    if (!session) return null
    const event = { id: ++this.#seq, type, data, at: Date.now(), delivered: false }
    session.events.push(event)
    if (session.events.length > KEEP_EVENTS) session.events.shift()
    return event.id
  }

  /** Tell a seat something happened, and wake anyone waiting for mail. */
  announce(project, seat, type, data) {
    this.#push(project, seat, type, data)
    this.#wake()
  }

  /** Relay to the peer. Returns the event id, null if the peer is not live, or 'full'. */
  send(from, body) {
    const peer = this.#sessions.get(keyOf(from.project, 3 - from.seat))
    if (!peer) return null
    if (peer.undelivered().length >= MAX_UNDELIVERED) return 'full'
    const id = this.#push(peer.project, peer.seat, 'message', { from: from.callsign, body })
    this.store.countLive(from.connection, { sent: 1 })
    this.#wake()
    return id
  }

  /** Register a poll or stream as the session's newest, releasing any older one. */
  beginWait(session) {
    session.waiting++
    session.generation++
    this.#wake()
    return session.generation
  }

  endWait(session) {
    session.waiting--
    session.lastActive = Date.now()
  }

  /** Wait for events. Returns { state: 'ok' | 'superseded' | 'closed', events }. */
  async waitEvents(session, generation, after, seconds, signal) {
    const check = () => {
      if (session.closed) return { state: 'closed', events: [] }
      if (session.generation !== generation) return { state: 'superseded', events: [] }
      const events = after === null ? session.undelivered() : session.events.filter((e) => e.id > after)
      return events.length ? { state: 'ok', events } : null
    }
    return await this.#waitFor(check, seconds, signal) ?? { state: 'ok', events: [] }
  }

  /** Call once the events have actually been written to the agent's connection. */
  delivered(session, events) {
    let received = 0
    for (const event of events) {
      if (event.delivered) continue
      event.delivered = true
      if (event.type === 'message') received++
    }
    if (received && !session.closed) this.store.countLive(session.connection, { received })
  }

  /** Wait until fetch() returns rows. A newer wait by the same agent releases this one. */
  async waitMail(project, seat, fetch, seconds, signal) {
    const key = keyOf(project, seat)
    const mine = (this.#mailWaits.get(key) ?? 0) + 1
    this.#mailWaits.set(key, mine)
    this.#wake()
    const check = () => {
      if (this.#mailWaits.get(key) !== mine) return []
      const rows = fetch()
      return rows.length ? rows : null
    }
    return await this.#waitFor(check, seconds, signal) ?? []
  }
}

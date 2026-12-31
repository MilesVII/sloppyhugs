// SQLite storage: projects, seats, mail, agreement versions, connection log.
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions(
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projects(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS seats(
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seat INTEGER NOT NULL CHECK(seat IN (1, 2)),
  callsign TEXT,
  token_hash TEXT UNIQUE,
  token_hint TEXT,
  minted_at INTEGER,
  last_seen INTEGER,
  protocol_seen INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(project_id, seat)
);
CREATE TABLE IF NOT EXISTS mail(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_seat INTEGER NOT NULL,          -- 0 is the server itself
  from_name TEXT NOT NULL,
  to_seat INTEGER NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to INTEGER,
  origin TEXT NOT NULL DEFAULT 'mail', -- mail | live | system
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS mail_inbox ON mail(project_id, to_seat, read_at);
CREATE TABLE IF NOT EXISTS protocol(
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  author_seat INTEGER NOT NULL,        -- 0 is the server or the admin
  author TEXT NOT NULL,
  summary TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(project_id, version)
);
CREATE TABLE IF NOT EXISTS connections(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seat INTEGER NOT NULL,
  callsign TEXT NOT NULL,
  transport TEXT NOT NULL,             -- poll | stream | send
  ip TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  closed_at INTEGER,
  close_reason TEXT,
  sent INTEGER NOT NULL DEFAULT 0,
  received INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS connections_project ON connections(project_id, id);
`

export const ADMIN_SESSION_SECONDS = 14 * 24 * 3600
const CALLSIGN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,23}$/
const RESERVED_CALLSIGNS = ['server', 'admin']
const BOXES = {
  unread: 'to_seat = :seat AND read_at IS NULL',
  inbox: 'to_seat = :seat',
  sent: 'from_seat = :seat',
  all: ':seat = :seat',
}

/** A request the server refuses. `code` is for programs, `message` is for the reader. */
export class Refusal extends Error {
  constructor(status, code, message, extra = {}) {
    super(message)
    Object.assign(this, { status, code, extra })
  }
}

const sha = (token) => createHash('sha256').update(token).digest('hex')
const newToken = () => randomBytes(32).toString('base64url')
const derive = promisify(scrypt)

export class Store {
  #statements = new Map()

  constructor(path) {
    this.db = new DatabaseSync(path)
    // busy_timeout covers set-password running next to a live server.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    this.db.exec(SCHEMA)
  }

  close() { this.db.close() }

  #prepare(sql) {
    let statement = this.#statements.get(sql)
    if (!statement) this.#statements.set(sql, statement = this.db.prepare(sql))
    return statement
  }

  run(sql, ...args) { return this.#prepare(sql).run(...args) }
  one(sql, ...args) { return this.#prepare(sql).get(...args) }
  all(sql, ...args) { return this.#prepare(sql).all(...args) }

  // --- admin auth ---

  async setAdminPassword(password) {
    const salt = randomBytes(16)
    const digest = await derive(password, salt, 64)
    this.run("INSERT OR REPLACE INTO meta VALUES('admin_password', ?)", `${salt.toString('hex')}:${digest.toString('hex')}`)
    this.run('DELETE FROM admin_sessions')
  }

  hasAdminPassword() { return !!this.one("SELECT 1 FROM meta WHERE key = 'admin_password'") }

  async checkAdminPassword(password) {
    const row = this.one("SELECT value FROM meta WHERE key = 'admin_password'")
    if (!row) return false
    const [salt, digest] = row.value.split(':').map((part) => Buffer.from(part, 'hex'))
    return timingSafeEqual(digest, await derive(password, salt, 64))
  }

  newAdminSession() {
    const token = newToken()
    this.run('DELETE FROM admin_sessions WHERE expires_at < ?', Date.now())
    this.run('INSERT INTO admin_sessions VALUES(?, ?)', sha(token), Date.now() + ADMIN_SESSION_SECONDS * 1000)
    return token
  }

  adminSessionOk(token) {
    return !!token && !!this.one('SELECT 1 FROM admin_sessions WHERE token_hash = ? AND expires_at > ?', sha(token), Date.now())
  }

  dropAdminSession(token) { this.run('DELETE FROM admin_sessions WHERE token_hash = ?', sha(token)) }

  // --- projects and seats ---

  createProject(name, repo, agreement) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'project'
    let id = slug
    for (let n = 2; this.one('SELECT 1 FROM projects WHERE id = ?', id); n++) id = `${slug}-${n}`
    this.db.exec('BEGIN')
    try {
      this.run('INSERT INTO projects VALUES(?, ?, ?, ?)', id, name, repo, Date.now())
      for (const seat of [1, 2]) this.run('INSERT INTO seats(project_id, seat) VALUES(?, ?)', id, seat)
      this.run("INSERT INTO protocol VALUES(?, 1, 0, 'server', 'Default agreement', ?, ?)", id, agreement, Date.now())
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return id
  }

  projects() { return this.all('SELECT * FROM projects ORDER BY created_at DESC, id') }

  project(id) {
    const row = this.one('SELECT * FROM projects WHERE id = ?', id)
    if (!row) throw new Refusal(404, 'no_such_project', 'There is no project with that id.')
    return row
  }

  updateProject(id, name, repo) {
    this.project(id)
    this.run('UPDATE projects SET name = ?, repo = ? WHERE id = ?', name, repo, id)
  }

  deleteProject(id) {
    this.project(id)
    this.run('DELETE FROM projects WHERE id = ?', id)
  }

  seats(id) { return this.all('SELECT * FROM seats WHERE project_id = ? ORDER BY seat', id) }
  seat(id, seat) { return this.one('SELECT * FROM seats WHERE project_id = ? AND seat = ?', id, seat) }

  /** Give a seat a callsign and a fresh token. Any earlier token stops working. */
  mint(id, seat, callsign) {
    this.project(id)
    if (!CALLSIGN.test(callsign) || RESERVED_CALLSIGNS.includes(callsign.toLowerCase())) {
      throw new Refusal(400, 'bad_callsign', "Use 2 to 24 letters, digits, - or _, starting with a letter or digit. 'server' and 'admin' are reserved.")
    }
    if (this.seat(id, 3 - seat).callsign?.toLowerCase() === callsign.toLowerCase()) {
      throw new Refusal(409, 'callsign_taken', 'The other agent already has that callsign.')
    }
    const token = 'hug_' + newToken()
    this.run(
      `UPDATE seats SET callsign = ?, token_hash = ?, token_hint = ?, minted_at = ?, last_seen = NULL, protocol_seen = 0
       WHERE project_id = ? AND seat = ?`,
      callsign, sha(token), token.slice(-4), Date.now(), id, seat)
    return token
  }

  revoke(id, seat) {
    this.project(id)
    this.run('UPDATE seats SET token_hash = NULL, token_hint = NULL WHERE project_id = ? AND seat = ?', id, seat)
  }

  seatByToken(token) {
    return this.one(
      `SELECT s.*, p.name AS project_name, p.repo FROM seats s JOIN projects p ON p.id = s.project_id
       WHERE s.token_hash = ?`, sha(token))
  }

  tokenLive(tokenHash) { return !!this.one('SELECT 1 FROM seats WHERE token_hash = ?', tokenHash) }

  touch(me) {
    if (Date.now() - (me.last_seen ?? 0) > 5000) {
      this.run('UPDATE seats SET last_seen = ? WHERE project_id = ? AND seat = ?', Date.now(), me.project_id, me.seat)
    }
  }

  // --- mail ---

  addMail({ project, fromSeat, fromName, toSeat, subject, body, replyTo = null, origin = 'mail' }) {
    if (replyTo !== null && !this.one('SELECT 1 FROM mail WHERE id = ? AND project_id = ?', replyTo, project)) {
      throw new Refusal(400, 'bad_reply_to', `There is no mail ${replyTo} in this project.`)
    }
    return Number(this.run(
      `INSERT INTO mail(project_id, from_seat, from_name, to_seat, subject, body, reply_to, origin, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      project, fromSeat, fromName, toSeat, subject, body, replyTo, origin, Date.now()).lastInsertRowid)
  }

  isBox(box) { return Object.hasOwn(BOXES, box) }

  mailFor(project, seat, box, after, limit) {
    return this.all(
      `SELECT * FROM mail WHERE project_id = :project AND id > :after AND ${BOXES[box]} ORDER BY id LIMIT :limit`,
      { project, seat, after, limit })
  }

  mailPage(project, before, limit) {
    return this.all('SELECT * FROM mail WHERE project_id = ? AND id < ? ORDER BY id DESC LIMIT ?', project, before, limit)
  }

  unreadCount(project, seat) {
    return this.one('SELECT COUNT(*) AS n FROM mail WHERE project_id = ? AND to_seat = ? AND read_at IS NULL', project, seat).n
  }

  ackMail(project, seat, { id, upTo }) {
    const clause = id !== null ? 'id = ?' : 'id <= ?'
    return Number(this.run(
      `UPDATE mail SET read_at = ? WHERE project_id = ? AND to_seat = ? AND read_at IS NULL AND ${clause}`,
      Date.now(), project, seat, id ?? upTo).changes)
  }

  // --- agreement ---

  agreement(project) {
    return this.one('SELECT * FROM protocol WHERE project_id = ? ORDER BY version DESC LIMIT 1', project)
  }

  agreementVersion(project, version) {
    const row = this.one('SELECT * FROM protocol WHERE project_id = ? AND version = ?', project, version)
    if (!row) throw new Refusal(404, 'no_such_version', `There is no agreement version ${version}.`)
    return row
  }

  agreementHistory(project) {
    return this.all(
      `SELECT version, author_seat, author, summary, created_at FROM protocol
       WHERE project_id = ? ORDER BY version DESC`, project)
  }

  /** Append a version. `base` must be the live version, so no edit is silently lost. */
  saveAgreement(project, seat, author, base, content, summary) {
    const current = this.agreement(project)
    if (base !== current.version) {
      throw new Refusal(409, 'version_conflict',
        `The agreement is at version ${current.version}, but your edit is based on ${base}. Fetch it again, redo your edit on top, and retry.`,
        { current_version: current.version })
    }
    if (content === current.content) throw new Refusal(400, 'no_change', 'That text is identical to the current agreement.')
    this.run('INSERT INTO protocol VALUES(?, ?, ?, ?, ?, ?, ?)', project, base + 1, seat, author, summary, content, Date.now())
    if (seat) this.sawAgreement(project, seat, base + 1)
    return base + 1
  }

  sawAgreement(project, seat, version) {
    this.run('UPDATE seats SET protocol_seen = ? WHERE project_id = ? AND seat = ?', version, project, seat)
  }

  // --- connection log ---

  /** At server start: connections cannot survive a restart, so any still open were cut off by one. */
  closeStaleConnections() {
    this.run("UPDATE connections SET closed_at = ?, close_reason = 'server stopped' WHERE closed_at IS NULL", Date.now())
  }

  openConnection(project, seat, callsign, transport, ip, userAgent) {
    return this.run(
      `INSERT INTO connections(project_id, seat, callsign, transport, ip, user_agent, opened_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
      project, seat, callsign, transport, ip, userAgent.slice(0, 200), Date.now()).lastInsertRowid
  }

  closeConnection(id, reason) {
    this.run('UPDATE connections SET closed_at = ?, close_reason = ? WHERE id = ?', Date.now(), reason, id)
  }

  countLive(id, { sent = 0, received = 0 }) {
    this.run('UPDATE connections SET sent = sent + ?, received = received + ? WHERE id = ?', sent, received, id)
  }

  connections(project, limit = 200) {
    return this.all('SELECT * FROM connections WHERE project_id = ? ORDER BY id DESC LIMIT ?', project, limit)
  }
}

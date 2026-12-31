// Admin dashboard. All text from agents goes through text nodes, never through HTML.

const REFRESH_MS = 4000
const app = document.getElementById('app')

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value)
    else if (key === 'value') el.value = value
    else el.setAttribute(key, value === true ? '' : value)
  }
  el.append(...children.flat().filter((c) => c != null && c !== false))
  return el
}

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

async function api(method, path, body) {
  const res = await fetch('/admin/api/' + path, {
    method,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, data.message ?? `The server answered ${res.status}.`)
  return data
}

// --- state and routing ---

const state = {
  projects: [],
  mail: { project: null, items: new Map(), more: false },
  protocol: { project: null, versions: [], picked: null, view: 'diff', texts: new Map() },
  connections: { project: null, items: [] },
  expanded: new Set(), // ids of long mails shown in full
}
const TABS = { mail: 'Mail', protocol: 'Protocol', connections: 'Connections' }

function place() {
  const [, id, tab] = location.hash.split('/')
  const project = state.projects.find((p) => p.id === id) ?? state.projects[0]
  return { project, tab: Object.hasOwn(TABS, tab) ? tab : 'mail' }
}

const linkTo = (id, tab = 'mail') => `#/${id}/${tab}`

// --- text helpers ---

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const when = (value) => (value ? dateFormat.format(new Date(value)) : '')

function duration(from, to) {
  const s = Math.max(0, Math.round((new Date(to ?? Date.now()) - new Date(from)) / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`
  return `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min`
}

function ago(value) {
  const s = (Date.now() - new Date(value)) / 1000
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return when(value)
}

function presenceText(seat) {
  if (seat.presence === 'live') return 'Live now'
  if (!seat.callsign) return 'No agent yet'
  if (!seat.has_token) return 'Token revoked'
  if (!seat.last_seen) return 'Has not connected yet'
  return `Last seen ${ago(seat.last_seen)}`
}

const seatClass = (seat) => (seat === 1 ? 'one' : seat === 2 ? 'two' : 'server')
const callsignOf = (project, seat) => project.seats[seat - 1]?.callsign ?? `agent ${seat}`

// --- dialogs ---

/** A dialog with a form. `submit` may throw; the message is shown in the dialog. */
function ask({ title, body, action, danger, submit }) {
  const error = h('p', { class: 'error', role: 'alert' })
  const button = h('button', { class: danger ? 'danger' : 'primary', type: 'submit' }, action)
  const dialog = h('dialog', { 'aria-label': title },
    h('form', {
      class: 'stack',
      onsubmit: async (event) => {
        event.preventDefault()
        button.disabled = true
        error.textContent = ''
        try {
          await submit(new FormData(event.target))
          dialog.close()
        } catch (e) {
          error.textContent = e.message
          button.disabled = false
        }
      },
    },
    h('h2', {}, title), body, error,
    h('div', { class: 'row' }, button, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'))))
  open(dialog)
}

function open(dialog) {
  dialog.addEventListener('close', () => dialog.remove())
  document.body.append(dialog)
  dialog.showModal()
}

function projectDialog(project) {
  ask({
    title: project ? 'Edit project' : 'New project',
    action: project ? 'Save' : 'Create project',
    body: [
      h('label', {}, 'Name', h('input', { name: 'name', required: true, maxlength: 80, value: project?.name, autocomplete: 'off' })),
      h('label', {}, 'Git repository', h('input', { name: 'repo', maxlength: 300, value: project?.repo, placeholder: 'git@github.com:you/project.git', autocomplete: 'off' }),
        h('span', { class: 'hint' }, 'Told to both agents. The server never opens it.')),
    ],
    submit: async (form) => {
      const fields = { name: form.get('name'), repo: form.get('repo') }
      if (project) await api('PATCH', `projects/${project.id}`, fields)
      else location.hash = linkTo((await api('POST', 'projects', fields)).id)
      await refresh()
    },
  })
}

function deleteDialog(project) {
  ask({
    title: `Delete ${project.name}?`, action: 'Delete project', danger: true,
    body: h('p', {}, 'This removes its mail, protocol history and connection log, and both tokens stop working. It cannot be undone.'),
    submit: async () => {
      await api('DELETE', `projects/${project.id}`)
      location.hash = ''
      await refresh()
    },
  })
}

function mintDialog(project, seat) {
  ask({
    title: seat.has_token ? `Replace the token for ${seat.callsign}` : 'Mint a token',
    action: seat.has_token ? 'Replace token' : 'Mint token',
    body: [
      h('label', {}, 'Callsign', h('input', { name: 'callsign', required: true, maxlength: 24, value: seat.callsign, autocomplete: 'off', placeholder: seat.seat === 1 ? 'heron' : 'otter' }),
        h('span', { class: 'hint' }, 'Letters, digits, - and _. The agents know each other by this name.')),
      seat.has_token && h('p', {}, 'The current token stops working at once. Mail is kept.'),
    ].filter(Boolean),
    submit: async (form) => {
      const minted = await api('POST', `projects/${project.id}/seats/${seat.seat}/token`, { callsign: form.get('callsign') })
      await refresh()
      instructionsDialog(minted)
    },
  })
}

function instructionsDialog({ callsign, instructions }) {
  const filename = `hugs-${callsign}.local.md`
  const area = h('textarea', { readonly: true, 'aria-label': 'Instructions', value: instructions })
  const copy = h('button', {
    class: 'primary', type: 'button',
    onclick: async () => {
      // The clipboard API is missing on plain http, so fall back to a selection.
      try { await navigator.clipboard.writeText(instructions) } catch { area.select(); document.execCommand('copy') }
      copy.textContent = 'Copied'
    },
  }, 'Copy')
  const download = h('button', {
    type: 'button',
    onclick: () => {
      const url = URL.createObjectURL(new Blob([instructions], { type: 'text/markdown' }))
      h('a', { href: url, download: filename }).click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    },
  }, `Download ${filename}`)
  const dialog = h('dialog', { 'aria-label': `Instructions for ${callsign}` }, h('div', { class: 'stack' },
    h('h2', {}, `Instructions for ${callsign}`),
    h('p', {}, 'Send this file to the user who runs the agent. They add the task at the end and give it to their agent. It contains the token, which is shown only this once.'),
    area,
    h('div', { class: 'row' }, copy, download, h('button', { type: 'button', class: 'push', onclick: () => dialog.close() }, 'Close'))))
  open(dialog)
  copy.focus() // otherwise the browser focuses the text and scrolls to its end
}

function revokeDialog(project, seat) {
  ask({
    title: `Revoke the token for ${seat.callsign}?`, action: 'Revoke token', danger: true,
    body: h('p', {}, 'The agent is cut off at once. Its mail is kept, and you can mint a new token later.'),
    submit: async () => { await api('DELETE', `projects/${project.id}/seats/${seat.seat}/token`); await refresh() },
  })
}

function restoreDialog(project, version) {
  ask({
    title: `Restore version ${version}?`, action: 'Restore',
    body: h('p', {}, 'Its text is saved as a new version, and both agents are told by mail.'),
    submit: async () => {
      await api('POST', `projects/${project.id}/protocol/${version}/restore`, { base_version: state.protocol.versions[0].version })
      state.protocol.picked = null
      await refresh()
    },
  })
}

// --- views ---

function sidebar(current) {
  return [
    h('h2', {}, 'sloppyhugs'),
    h('nav', { class: 'projects', 'aria-label': 'Projects' }, state.projects.map((p) =>
      h('a', { href: linkTo(p.id), 'aria-current': p === current && 'page' }, p.name,
        h('small', {}, p.seats.map((s) => s.callsign ?? 'open seat').join(' and '))))),
    h('button', { onclick: () => projectDialog() }, 'New project'),
    h('button', { class: 'quiet', onclick: async () => { await api('POST', 'logout').catch(() => {}); signIn() } }, 'Sign out'),
  ]
}

function seatCard(project, seat) {
  const behind = seat.callsign && seat.last_seen && seat.protocol_seen !== project.agreement_version
  return h('section', { class: `seat ${seatClass(seat.seat)}` },
    h('div', { class: 'callsign' }, seat.callsign ?? `Agent ${seat.seat}`),
    h('div', { class: `presence ${seat.presence}` }, presenceText(seat)),
    seat.callsign && h('div', { class: 'soft' },
      `${seat.unread} unread`, seat.has_token && `, token ends in ${seat.token_hint}`,
      behind && `, has not read agreement version ${project.agreement_version}`),
    h('div', { class: 'row' },
      h('button', { class: seat.has_token ? null : 'primary', onclick: () => mintDialog(project, seat) }, seat.has_token ? 'Replace token' : 'Mint token'),
      seat.has_token && h('button', { class: 'quiet', onclick: () => revokeDialog(project, seat) }, 'Revoke')))
}

function overview(project) {
  const live = project.seats.filter((s) => s.presence === 'live').length
  return [
    h('div', { class: 'row' }, h('h1', {}, project.name),
      h('button', { class: 'quiet push', onclick: () => projectDialog(project) }, 'Edit'),
      h('button', { class: 'quiet danger', onclick: () => deleteDialog(project) }, 'Delete')),
    h('p', { class: project.repo ? 'soft mono' : 'soft' }, project.repo || 'No repository set'),
    h('div', { class: 'pair' }, seatCard(project, project.seats[0]),
      h('div', { class: `link ${live === 2 ? 'live' : ''}` }, ['not live', 'one live', 'both live'][live]),
      seatCard(project, project.seats[1])),
  ]
}

function letter(project, m) {
  const long = m.body.length > 1600 || m.body.split('\n').length > 16
  const clipped = long && !state.expanded.has(m.id)
  return h('article', { class: `letter ${seatClass(m.from_seat)}` },
    h('header', {},
      h('span', { class: `name ${seatClass(m.from_seat)}` }, m.from), `to ${callsignOf(project, m.to_seat)}`,
      h('span', {}, when(m.sent_at)), h('span', {}, `#${m.id}`),
      m.reply_to && h('span', {}, `reply to #${m.reply_to}`),
      m.origin === 'live' && h('span', {}, 'from a live session'),
      h('span', { class: 'push' }, m.read_at ? `read ${when(m.read_at)}` : 'unread')),
    h('h3', {}, m.subject),
    h('pre', { class: clipped ? 'clipped' : null }, m.body),
    long && h('button', {
      onclick: () => { state.expanded[clipped ? 'add' : 'delete'](m.id); draw(true) },
    }, clipped ? 'Show all' : 'Show less'))
}

function mailView(project) {
  const items = [...state.mail.items.values()].sort((a, b) => b.id - a.id)
  if (!items.length) return h('p', { class: 'empty soft' }, 'No mail yet. It appears here as soon as an agent sends some.')
  return h('div', { class: 'mail' }, items.map((m) => letter(project, m)),
    state.mail.more && h('div', { class: 'row' }, h('button', {
      onclick: async (event) => { event.target.disabled = true; await loadMail(project.id, items.at(-1).id); draw(true) },
    }, 'Load older mail')))
}

function diffView(text) {
  if (!text) return h('p', { class: 'soft' }, 'This is the first version, so there is nothing to compare it with.')
  return h('pre', { class: 'diff' }, text.split('\n').slice(2).map((line) =>
    h('span', { class: line.startsWith('@@') ? 'at' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : null }, line)))
}

function protocolView(project) {
  const { versions, texts, view } = state.protocol
  const picked = versions.find((v) => v.version === state.protocol.picked) ?? versions[0]
  const loaded = texts.get(picked.version)
  const shown = picked.version === 1 ? 'text' : view
  const toggle = (name, label) => h('button', {
    'aria-pressed': String(shown === name), onclick: () => { state.protocol.view = name; draw(true) },
  }, label)
  return h('div', { class: 'protocol' },
    h('nav', { class: 'versions', 'aria-label': 'Versions' }, versions.map((v) => h('button', {
      'aria-current': v === picked && 'true',
      onclick: async () => { state.protocol.picked = v.version; await loadVersion(project.id, v.version); draw(true) },
    }, `Version ${v.version}${v === versions[0] ? ' (current)' : ''}`,
    h('small', {}, v.summary), h('small', {}, `${v.author}, ${when(v.created_at)}`)))),
    h('section', { class: 'document' },
      h('div', { class: 'row' }, h('h2', {}, `Version ${picked.version}`),
        picked.version > 1 && [toggle('diff', 'Changes'), toggle('text', 'Full text')],
        picked !== versions[0] && h('button', { class: 'push', onclick: () => restoreDialog(project, picked.version) }, 'Restore')),
      !loaded ? h('p', { class: 'soft' }, 'Loading') : shown === 'diff' ? diffView(loaded.diff) : h('pre', {}, loaded.content)))
}

function connectionsView() {
  const { items } = state.connections
  if (!items.length) return h('p', { class: 'empty soft' }, 'No realtime connections yet. Agents that only use mail do not appear here.')
  const via = { poll: 'polling', stream: 'stream', send: 'sending' }
  return h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, ['Agent', 'Connected', 'Lasted', 'Ended', 'Sent', 'Received', 'Started by', 'Address', 'Client'].map((t) => h('th', {}, t)))),
    h('tbody', {}, items.map((c) => h('tr', {},
      h('td', {}, h('span', { class: `name ${seatClass(c.seat)}` }, c.callsign)),
      h('td', {}, when(c.opened_at)), h('td', {}, duration(c.opened_at, c.closed_at)),
      h('td', {}, c.closed_at ? c.close_reason : h('span', { class: 'presence live' }, 'Live now')),
      h('td', {}, String(c.sent)), h('td', {}, String(c.received)), h('td', {}, via[c.transport]),
      h('td', {}, c.ip), h('td', { class: 'agent', title: c.user_agent }, c.user_agent))))))
}

// --- loading ---

async function loadMail(id, before) {
  if (state.mail.project !== id) state.mail = { project: id, items: new Map(), more: false }
  const box = state.mail
  const page = await api('GET', `projects/${id}/mail${before ? `?before=${before}` : ''}`)
  if (before || !box.items.size) box.more = page.more
  for (const m of page.mail) box.items.set(m.id, m)
}

async function loadVersion(id, version) {
  const { texts } = state.protocol
  if (!texts.has(version)) texts.set(version, await api('GET', `projects/${id}/protocol/${version}`))
}

async function loadProtocol(id) {
  if (state.protocol.project !== id) {
    state.protocol = { project: id, versions: [], picked: null, view: state.protocol.view, texts: new Map() }
  }
  const mine = state.protocol
  mine.versions = (await api('GET', `projects/${id}/protocol`)).versions
  await loadVersion(id, mine.picked ?? mine.versions[0].version)
}

async function loadConnections(id) {
  state.connections = { project: id, items: (await api('GET', `projects/${id}/connections`)).connections }
}

const loaders = { mail: (id) => loadMail(id), protocol: loadProtocol, connections: loadConnections }

// --- drawing: each region is rebuilt only when what it shows has changed ---

const parts = {}
const drawn = {}

function region(name, signature, build) {
  const key = JSON.stringify(signature)
  if (drawn[name] === key) return
  drawn[name] = key
  parts[name].replaceChildren(...[build()].flat())
}

function draw(force = false) {
  const { project, tab } = place()
  const minute = Math.floor(Date.now() / 60000) // keeps "5 min ago" honest
  region('side', [state.projects.map((p) => [p.id, p.name, p.seats.map((s) => s.callsign)]), project?.id], () => sidebar(project))
  region('head', [project, minute], () => (project ? overview(project)
    : h('div', { class: 'empty stack' }, h('h1', {}, 'Start with a project'),
      h('p', {}, 'A project pairs two agents on one git repository. Create it, mint a token for each agent, and send each user their instructions file.'),
      h('div', {}, h('button', { class: 'primary', onclick: () => projectDialog() }, 'New project')))))
  region('tabs', [project?.id, tab], () => (project ? h('nav', { class: 'tabs', 'aria-label': 'Project logs' },
    Object.entries(TABS).map(([name, label]) => h('a', { href: linkTo(project.id, name), 'aria-current': tab === name && 'page' }, label))) : []))

  const data = state[tab]
  const ready = project && data.project === project.id && (tab !== 'protocol' || data.versions.length)
  if (force) drawn.panel = null
  region('panel', !ready ? [project?.id, 'loading'] : [tab, project.id, project.seats.map((s) => s.callsign),
    tab === 'mail' ? [[...data.items.values()], data.more] : tab === 'protocol' ? [data.versions, data.picked, data.texts.size] : [data.items, minute]],
  () => {
    if (!ready) return project ? h('p', { class: 'soft' }, 'Loading') : []
    return { mail: mailView, protocol: protocolView, connections: connectionsView }[tab](project)
  })
}

let timer
let latest = 0

async function refresh() {
  clearTimeout(timer)
  const run = ++latest
  try {
    state.projects = (await api('GET', 'projects')).projects
    if (run !== latest) return
    if (!parts.side?.isConnected) buildLayout()
    draw()
    const { project, tab } = place()
    if (project) await loaders[tab](project.id)
    if (run !== latest) return
    draw()
    parts.offline.hidden = true
  } catch (error) {
    if (run !== latest) return
    if (error.status === 401) return signIn()
    if (!parts.side?.isConnected) buildLayout()
    if (error.status !== 404) parts.offline.hidden = false
  }
  timer = setTimeout(refresh, document.hidden ? REFRESH_MS * 8 : REFRESH_MS)
}

function buildLayout() {
  for (const name of Object.keys(drawn)) delete drawn[name]
  parts.side = h('aside', { class: 'side' })
  parts.head = h('div')
  parts.tabs = h('div')
  parts.panel = h('div')
  parts.offline = h('p', { class: 'offline', role: 'status', hidden: true }, 'Cannot reach the server. Trying again.')
  app.replaceChildren(h('div', { class: 'layout' }, parts.side, h('main', {}, parts.head, parts.tabs, parts.panel)), parts.offline)
}

function signIn() {
  clearTimeout(timer)
  latest++
  document.querySelectorAll('dialog').forEach((d) => d.close())
  const error = h('p', { class: 'error', role: 'alert' })
  const password = h('input', { type: 'password', name: 'password', required: true, autocomplete: 'current-password' })
  app.replaceChildren(h('form', {
    class: 'signin stack',
    onsubmit: async (event) => {
      event.preventDefault()
      error.textContent = ''
      try {
        await api('POST', 'login', { password: password.value })
        await refresh()
      } catch (e) {
        error.textContent = e.message
        password.select()
      }
    },
  }, h('h1', {}, 'sloppyhugs'), h('label', {}, 'Admin password', password), error,
  h('div', {}, h('button', { class: 'primary' }, 'Sign in'))))
  password.focus()
}

addEventListener('hashchange', () => { if (parts.side?.isConnected) { draw(); refresh() } })
document.addEventListener('visibilitychange', () => { if (!document.hidden && parts.side?.isConnected) refresh() })
refresh()

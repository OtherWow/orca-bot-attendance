import { createI18n, type Key } from './i18n.ts'
import {
  isWorkflowActive,
  workflowKind,
  workflowOrigin,
  workflowColumns,
  callTiming,
  subjective,
  simulate,
  validChecks,
  lineDiff,
  threadFor,
  previousRound,
  newerWorkflowTarget,
  type Graph,
  type SessionCall,
  type SessionHistory,
  type SharedCall,
  type TraceEntry,
  type TraceStep,
  type ItemTurn,
  type NodeData,
  type Candidate,
  type Mail,
  type Check,
  type Version,
  type Letter,
  type Match,
  type WorkflowCatalog,
  type WorkflowRevision,
  type Edge
} from './workflow-model.ts'

const $ = (id: string) => document.getElementById(id)!
const view = $('viewport'),
  world = $('world'),
  inspector = $('inspector'),
  reader = $('reader')
const aside = document.querySelector('aside')!
const inBrowser = document.documentElement.dataset.surface === 'browser'
let ui = createI18n(orca.locale)
const t = (k: Key) => ui.t(k)
const esc = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
const btn = (action: string, label: string, attrs = '') =>
  `<button data-action="${esc(action)}" ${attrs}>${esc(label)}</button>`
const pill = (text: string, tone = 'dim') => `<span class="pill ${tone}">${esc(text)}</span>`
const stamp = (ms: number) => (ms ? ui.date(ms, false) + ' ' + ui.clock(ms) : '—')
function windowText(c: Pick<Candidate, 'start' | 'end'>) {
  if (!c.start) return c.end ? stamp(c.end) : ''
  if (!c.end || c.end <= c.start) return stamp(c.start)
  const elapsed = c.end - c.start
  return stamp(c.start) + ' – ' + stamp(c.end) + (elapsed >= 1000 ? ' · ' + ui.duration(elapsed) : '')
}
function dl(pairs: [Key, string][], compact = false) {
  return (
    '<dl>' +
    pairs
      .filter(([, value]) => value && value !== '—')
      .map(([key, value]) => {
        const identifier = compact && ['wfChatId', 'wfJobId', 'wfRun', 'wfDispatchId'].includes(key)
        const text = identifier
          ? `<code title="${esc(value)}">${esc(short(value))}</code>` +
            btn(
              'copyId:' + value,
              '⧉',
              `class="copy-id" title="${t('wfCopy')}" aria-label="${t('wfCopy')} ${t(key)}"`
            )
          : esc(value || '—')
        return '<dt>' + t(key) + '</dt><dd>' + text + '</dd>'
      })
      .join('') +
    '</dl>'
  )
}
const disabled = (flag: boolean) => (flag ? 'disabled' : '')
const section = (k: Key, body: string) => '<h3>' + t(k) + '</h3>' + body
const p = (text: string) => '<p>' + esc(text || '—') + '</p>'
const option = (id: string, title: string, active = false) =>
  `<option value="${esc(id)}" ${active ? 'selected' : ''}>${esc(title)}</option>`
const sel = (id: string, label: Key, opts: string) =>
  `<label>${t(label)}<select id="${id}">${opts}</select></label>`
let timeout = 0
function notify(key: Key = 'wfError') {
  $('toast').textContent = t(key)
  $('toast').hidden = false
  clearTimeout(timeout)
  timeout = window.setTimeout(() => ($('toast').hidden = true), 2800)
}
const basis: Record<Match['basis'], Key> = {
  time: 'wfTime',
  item: 'wfItem',
  session: 'wfSession',
  dispatch: 'wfDispatch',
  run: 'wfRun',
  turn: 'wfTurn'
}
const edgeLabels = {
  created: 'wfTurnCreated',
  shared: 'wfAlongside',
  handoff: 'wfHandoff',
  question: 'wfQuestion',
  reply: 'wfReply',
  dispatch: 'wfDispatch',
  rework: 'wfRework'
} as const
const codeLabels = {
  machine: 'wfMachine',
  reported: 'wfReported',
  unknown: 'wfUnknown',
  failed: 'wfFailed',
  notRun: 'wfNotRun',
  passed: 'wfPassed',
  block: 'wfGate',
  warn: 'wfAdvisory'
} as const
function badge(key: keyof typeof codeLabels) {
  return pill(
    t(codeLabels[key]),
    key === 'failed' || key === 'block'
      ? 'red'
      : key === 'machine'
        ? 'blue'
        : key === 'passed'
          ? 'green'
          : key === 'unknown'
            ? 'dim'
            : 'amber'
  )
}
const states: Record<string, Key> = {
  done: 'wfDone',
  interrupted: 'wfTurnInterrupted',
  completed: 'wfDone',
  canceled: 'cancellation',
  cancelled: 'cancellation',
  blocked: 'wfBlocked',
  waiting: 'wfWaiting',
  unanswered: 'wfUnanswered',
  inactive: 'wfInactive',
  answered: 'wfAnswered',
  posted: 'wfPosted',
  dropped: 'wfDropped',
  running: 'working',
  pending: 'wfWaiting',
  closed: 'wfDone',
  working: 'working',
  'needs-you': 'needs',
  needs_you: 'needs',
  failed: 'wfFailed',
  unknown: 'wfUnknown'
}
function state({ status }: Pick<NodeData, 'status'>) {
  if (!Object.hasOwn(states, status) || status === 'unknown') return ''
  let tone = 'dim'
  if (['working', 'running', 'posted'].includes(status)) tone = 'blue'
  if (['failed', 'dropped'].includes(status)) tone = 'red'
  if (['blocked', 'waiting', 'needs_you', 'needs-you', 'pending'].includes(status)) tone = 'amber'
  if (['done', 'completed', 'answered', 'closed'].includes(status)) tone = 'green'
  return pill(t(states[status]), tone)
}
const role = (n: Candidate) => n.role || (n.dispatch ? 'worker' : n.uid ? 'item' : 'peer')
const workflowLabel = (n: Candidate) =>
  workflowKind(n) === 'chat' ? t(n.purpose ? edgeLabels[n.purpose] : 'wfChat') : '#' + n.number
const tags = { worker: 'wfWorker', peer: 'wfPeer', chat: 'wfRoleChat', item: 'wfItem' } as const
const task = (n: Candidate) =>
  role(n) === 'item'
    ? t('wfItem') + ' #' + n.number
    : n.purpose
      ? t('wfChat') + ' · ' + workflowLabel(n)
      : t(tags[role(n)])
const short = (value: string) => (value.length > 14 ? value.slice(0, 8) + '…' : value)
function owner(n: Candidate) {
  if (role(n) === 'worker' && (n.owner === n.sid || n.owner === n.dispatch || !n.owner))
    return t('wfWorker') + ' · ' + (n.owner || n.dispatch || '').slice(0, 8)
  if (!n.owner || /^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(n.owner)) return t(tags[role(n)])
  return n.owner
}
let target: Match & WorkflowRevision = { basis: 'session', choices: [], epoch: '', seq: -1 },
  graph: Graph | undefined
let current = '',
  selectedEdge = '',
  tab = 'detail',
  generation = 0,
  targetRequest = 0
let turnPageSize = 9,
  stackedTurns = false,
  historyMode = false,
  selectedTurn = -1,
  turnPage = 0
const node = (id = current) => graph!.nodes.find((n) => n.id === id)!
const mail = (id: string) => graph!.messages.find((m) => m.id === id)!
const edge = () => graph!.edges.find((e) => e.id === selectedEdge)
const related = (id: string) => graph!.messages.filter((m) => m.to === id || m.from === id)
const catalogList = $('catalogList')
const catalogSearch = $('catalogSearch') as HTMLInputElement
const catalogRefresh = $('catalogRefresh') as HTMLButtonElement
// A search expands matching groups without changing the user's browsing layout.
const botExpansion = new Map<string, boolean>()
const searchExpansion = new Map<string, boolean>()
let catalog: WorkflowCatalog | undefined
let catalogOpen = inBrowser && innerWidth >= 860
const catalogFilters: Record<string, Key> = {
  all: 'wfCatalogAll',
  active: 'wfCatalogActive',
  item: 'wfCatalogItems',
  chat: 'wfCatalogChats'
}
let catalogFilter = 'all'
let catalogRequest = 0
let choosing = false

function groupOpen(id: string) {
  return catalogSearch.value.trim() ? (searchExpansion.get(id) ?? true) : (botExpansion.get(id) ?? false)
}

function catalogLabels() {
  const toggle = $('catalogToggle')
  toggle.title = t(catalogOpen ? 'wfCatalogHide' : 'wfCatalogShow')
  toggle.setAttribute('aria-label', toggle.title)
  toggle.setAttribute('aria-expanded', String(catalogOpen))
  $('catalogTitle').textContent = t('wfCatalogTitle')
  catalogRefresh.title = t('wfCatalogRefresh')
  catalogRefresh.setAttribute('aria-label', catalogRefresh.title)
  catalogSearch.placeholder = t('wfCatalogSearch')
  catalogSearch.setAttribute('aria-label', catalogSearch.placeholder)
  $('catalogFilter').setAttribute('aria-label', t('wfCatalogFilter'))
  $('catalogFilter')
    .querySelectorAll('button')
    .forEach((button) => {
      const mode = button.dataset.action!.split(':')[1]
      button.textContent = t(catalogFilters[mode])
      button.setAttribute('aria-pressed', String(mode === catalogFilter))
    })
}

function setCatalogOpen(open: boolean) {
  catalogOpen = open
  $('catalog').hidden = !open
  catalogLabels()
  if (open) renderCatalog()
  if (choosing && !target.choices.length) renderPicker()
  if (graph && innerWidth >= 860) fit(true)
}

function catalogItem(item: Candidate, selected: boolean) {
  const status = Object.hasOwn(states, item.status) ? item.status : 'unknown'
  const date = new Date(item.start + 8 * 3600_000)
  const time = item.start
    ? ui.pair(date.getUTCMonth() + 1) +
      '/' +
      ui.pair(date.getUTCDate()) +
      ' ' +
      ui.clock(item.start).slice(0, 5)
    : '—'
  return `<button type="button" class="cat-item${selected ? ' active' : ''}" data-action="pick:${esc(item.id)}"
    aria-current="${selected}" title="${esc(item.title)}">
    <span class="cat-dot s-${esc(status)}" aria-hidden="true"></span>
    <span class="${workflowKind(item) === 'chat' ? 'cat-chat ' + item.purpose : 'cat-number'}">${esc(workflowLabel(item))}</span><span class="cut">${esc(item.title)}</span>
    <span class="cat-meta"><span>${t(states[status])}</span><time>${time}</time></span>
  </button>`
}

function renderCatalog(resetScroll = false) {
  if (!catalogOpen) return
  if (!catalog) {
    catalogList.textContent = t(catalogRefresh.disabled ? 'wfLoading' : 'wfCatalogError')
    return
  }
  const query = catalogSearch.value.trim().toLowerCase()
  const selected = graph && node(graph.selected)
  const rootId = selected?.kind === 'chat' && selected.dispatch ? graph?.line : selected?.id
  const groups: string[] = []
  const empty: string[] = []
  for (const [index, bot] of catalog.bots.entries()) {
    const matchesBot = bot.name.toLowerCase().includes(query)
    if (!bot.total) {
      if (catalogFilter === 'all' && matchesBot)
        empty.push(`<div class="cut" title="${esc(bot.name)}">${esc(bot.name)}</div>`)
      continue
    }
    const rows = bot.items.filter((item) => {
      const kind = workflowKind(item)
      if (
        catalogFilter === 'active'
          ? !isWorkflowActive(item.status)
          : catalogFilter !== 'all' && catalogFilter !== kind
      )
        return false
      return (
        matchesBot ||
        [workflowLabel(item), item.title, t(catalogFilters[kind])].some((label) =>
          label.toLowerCase().includes(query)
        )
      )
    })
    if (!rows.length) continue
    if (choosing && !botExpansion.has(bot.id) && (bot.active || index < 2)) botExpansion.set(bot.id, true)
    const open = groupOpen(bot.id)
    const active = bot.active
      ? `<span class="cat-active" title="${ui.t('wfCatalogActiveCount', { count: bot.active })}">● ${ui.number(bot.active)}</span>`
      : ''
    groups.push(`<div class="cat-bot">
      <button type="button" class="cat-group" data-action="bot:${esc(bot.id)}" aria-expanded="${open}">
        <strong class="cut" title="${esc(bot.name)}">${esc(bot.name)}</strong>${active}
        <span class="cat-total" title="${ui.t('wfCatalogTotal', { count: bot.total })}">${ui.number(bot.total)}</span>
      </button>
      ${open ? rows.map((item) => catalogItem(item, item.id === rootId || item.id === selected?.uid)).join('') : ''}
    </div>`)
  }
  if (empty.length) {
    const open = groupOpen('')
    groups.push(`<div class="cat-empty">
      ${btn('emptyBots', ui.t('wfCatalogNoTasks', { count: empty.length }), `class="cat-group" aria-expanded="${open}"`)}
      ${open ? empty.join('') : ''}
    </div>`)
  }
  const top = catalogList.scrollTop
  const focused = catalogList.querySelector<HTMLElement>(':focus')?.dataset.action
  catalogList.innerHTML =
    groups.join('') || p(t(catalog.bots.length ? 'wfCatalogNoResults' : 'wfCatalogEmpty'))
  catalogList.scrollTop = resetScroll ? 0 : top
  if (focused)
    catalogList
      .querySelector<HTMLElement>(`[data-action="${CSS.escape(focused)}"]`)
      ?.focus({ preventScroll: true })
}

async function readCatalog(manual = false) {
  const request = ++catalogRequest
  catalogRefresh.disabled = true
  if (!catalog) renderCatalog()
  try {
    const result = await orca.plugin.request('attendance.workflowCatalog')
    if (request !== catalogRequest) return
    catalog = result
    if (choosing && !target.choices.length) renderPicker()
  } catch {
    if (manual && request === catalogRequest) notify('wfCatalogError')
  } finally {
    if (request === catalogRequest) {
      catalogRefresh.disabled = false
      renderCatalog()
    }
  }
}

catalogSearch.oninput = () => {
  searchExpansion.clear()
  renderCatalog(true)
}

function emptyPicker() {
  let latest: Candidate | undefined
  for (const bot of catalog?.bots ?? [])
    for (const item of bot.items) if (!latest || item.start > latest.start) latest = item
  const heading = '<h2>' + t('wfUnlinked') + '</h2>'
  if (!latest) return heading + p(t('wfEmpty'))
  const label = ui.t('wfCatalogOpenLatest', { task: workflowLabel(latest) + ' ' + latest.title })
  return (
    heading +
    p(t('wfCatalogPickHint')) +
    btn('pick:' + latest.id, label, 'class="accent"') +
    (catalogOpen ? '' : btn('catalog', t('wfCatalogShow')))
  )
}

const emptyFilters = { task: '', session: '', run: '', line: '' }
let filter = { ...emptyFilters }
let inspectorOpen = innerWidth >= 1100
let layoutId = ''
const filtersPanel = $('filtersPanel')
function showFilters(open: boolean) {
  filtersPanel.hidden = !open
  const toggle = $('filterToggle')
  toggle?.setAttribute('aria-expanded', String(open))
  if (open) {
    const anchor = innerWidth - toggle.getBoundingClientRect().right
    filtersPanel.style.right = Math.max(8, Math.min(anchor, innerWidth - filtersPanel.offsetWidth - 8)) + 'px'
  }
}
document.addEventListener('pointerdown', (event) => {
  if (!filtersPanel.hidden && !(event.target as Element).closest('#filterToggle,#filtersPanel'))
    showFilters(false)
})

function reset() {
  closeReader()
  logFocus = ''
  logFilter = { ...logDefault }
  logLocate = ''
  world.classList.remove('log-world')
  view.classList.remove('log-open')
  historyMode = false
  turnLinks = []
  choosing = false
  showFilters(false)
  graph = undefined
  $('subject').title = ''
  world.replaceChildren()
  aside.hidden = true
  for (const id of ['tools', 'legend', 'subject', 'actions', 'filters']) $(id).replaceChildren()
  $('picker').hidden = false
}
function choose() {
  generation++
  reset()
  choosing = true
  renderCatalog()
  renderPicker()
}
function renderPicker() {
  $('picker').innerHTML = target.choices.length
    ? '<h2>' +
      t('wfChoose') +
      '</h2>' +
      target.choices
        .map(
          (c, i) =>
            `<button data-action="choose:${i}"><strong>${esc(task(c))} · ${esc(c.title)}</strong>
    <small>${esc(owner(c))} · ${t(basis[target.basis])}</small><time>${windowText(c)}</time></button>`
        )
        .join('')
    : emptyPicker()
}
// Additional context belongs only to the display. Never put these nodes in
// the worker's message, evidence or draft scopes, or change a real call tree.
function showItemContext(g: Graph) {
  const activity = g.activity
  if (!activity || g.nodes.length !== 1 || g.edges.length) return
  const item = g.nodes[0]
  if (item.role !== 'item') return
  const add = (
    context: NonNullable<NodeData['context']>,
    owner: string,
    bot = '',
    sid = '',
    contextCall?: number
  ) => {
    const creator = context === 'creator'
    const id = '@' + context + '-' + g.nodes.length
    g.nodes.push({
      id,
      kind: 'chat',
      role: creator ? 'chat' : 'peer',
      context,
      contextCall,
      owner,
      bot,
      sid,
      uid: '',
      number: 0,
      version: 0,
      title: owner,
      status: 'unknown',
      start: creator ? item.start : 0,
      end: 0,
      evidence: [],
      request: '',
      input: '',
      output: '',
      source: ''
    })
    g.edges.push({
      id: 'link-' + id,
      from: creator ? id : item.id,
      to: creator ? item.id : id,
      kind: creator ? 'created' : 'shared'
    })
    if (creator) g.origin = id
  }
  const creator =
    activity.previous?.sid || (g.turns?.some((turn) => turn.events.includes('made')) && item.sid)
  if (creator) add('creator', item.owner, item.bot, creator)
  for (const [index, c] of activity.calls.entries()) add('partner', c.name, 'local/' + c.peer, '', index)
  if (activity.related.length) add('related', '')
}
type ReturnItem = { id: string; number: number; ref?: string; related?: boolean }
let returnItem: ReturnItem | undefined
async function load(id: string, parent?: ReturnItem, ref?: string) {
  const ticket = ++generation
  const restore = returnItem?.id === id ? returnItem : undefined
  const previousTop = catalogList.scrollTop
  reset()
  $('picker').textContent = t('wfLoading')
  const loadingTop = catalogList.scrollTop
  try {
    const packed = await orca.plugin.request('attendance.workflowGraph', { id })
    const bytes = Uint8Array.from(atob(packed), (c) => c.charCodeAt(0))
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
    const g: Graph = await new Response(stream).json()
    if (ticket !== generation) return
    g.origin ??= workflowOrigin(g, [g.line])
    if (!g.log) showItemContext(g)
    returnItem = parent
    graph = g
    if (layoutId !== id) {
      manualOffsets.clear()
      expanded.clear()
      layoutId = id
    }
    const linked = ref && g.edges.find((e) => e.ref === ref)
    if (g.log) {
      times = callTiming(g.log.calls)
      const hit =
        linked &&
        g.log.calls.findIndex(
          (c) => c.traceIndex != null && g.trace?.entries[c.traceIndex]?.edge === linked.id
        )
      if (typeof hit === 'number' && hit >= 0) logFocus = 'call:' + hit
      const first = g.log.calls.findIndex((c) => c.traceIndex != null)
      logLocate =
        logFocus || (g.log.sessions.some((s) => s.creator) ? 'made' : first >= 0 ? 'call:' + first : '')
    }
    const previous =
      restore &&
      g.nodes.find(
        (n) =>
          (restore.related && n.context === 'related') ||
          (n.contextCall != null && !!restore.ref && g.activity?.calls[n.contextCall]?.ref === restore.ref)
      )
    current = linked ? linked.to : previous?.id || id
    selectedTurn = -1
    turnPage = Math.max(0, (g.turns?.length || 0) - turnPageSize)
    botExpansion.set(node(g.selected).bot, true)
    selectedEdge = linked ? linked.id : ''
    if (ref && !linked) notify('wfCallMoved')
    if (linked) {
      inspectorOpen = true
      if (catalogOpen && innerWidth < 1100) setCatalogOpen(false)
    }
    tab = 'detail'
    filter = { ...emptyFilters }
    $('picker').hidden = true
    aside.hidden = !inspectorOpen
    toolbar()
    renderCatalog()
    if (previousTop > loadingTop && catalogList.scrollTop === loadingTop) catalogList.scrollTop = previousTop
    draw()
    inspect()
    fit(true)
  } catch {
    if (ticket !== generation) return
    returnItem = parent
    $('picker').hidden = false
    $('picker').innerHTML =
      t('wfError') +
      (parent ? btn('returnItem', ui.t('wfBackToItem', { number: parent.number })) : '') +
      btn('choose', t('wfChoose'))
  }
}
async function readTarget() {
  const request = ++targetRequest
  void readCatalog()
  const result = await orca.plugin.request('attendance.workflowTarget')
  if (request !== targetRequest || !newerWorkflowTarget(result, target)) return
  target = result
  ui = createI18n(orca.locale)
  document.documentElement.lang = ui.locale
  document.title = $('title').textContent = t('wfTitle')
  catalogLabels()
  if (!result.picker && target.choices.length === 1) await load(target.choices[0].id)
  else choose()
}
function tool(action: string, label: Key, path: string) {
  const title = t(label)
  return `<button data-action="${action}" title="${title}" aria-label="${title}">
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg><span>${title}</span></button>`
}
function toolbar() {
  if (!graph) return
  const g = graph,
    nodes = g.nodes,
    selected = node(g.selected)
  const source = target.choices.some((choice) => choice.id === g.selected)
    ? target.basis
    : workflowKind(selected) === 'chat'
      ? 'session'
      : 'item'
  $('title').textContent = t('wfTitle')
  $('subject').title = task(selected) + ' · ' + selected.title
  $('subject').innerHTML =
    pill(task(selected), workflowKind(selected) === 'chat' ? 'indigo' : 'blue') +
    '<span class="cut">' +
    esc(selected.title) +
    '</span>'
  const count = Object.values(filter).filter(Boolean).length
  const label = t(inspectorOpen ? 'wfHideInspector' : 'wfShowInspector')
  $('actions').innerHTML =
    `<button id="filterToggle" data-action="filters" aria-controls="filtersPanel" aria-expanded="${!filtersPanel.hidden}">
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
        <path d="M1 3h14M3 8h10M6 13h4"/></svg>${t('wfFilters')}${logOpen() ? logCount() : count ? '<b>' + count + '</b>' : ''}</button>` +
    btn('reload', '↻', `title="${t('wfReload')}" aria-label="${t('wfReload')}"`) +
    `<button id="inspectorToggle" data-action="inspector" title="${label}" aria-label="${label}"
      aria-expanded="${inspectorOpen}" aria-controls="drawer"><svg width="18" height="18" viewBox="0 0 20 20"
      fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
      <rect x="1.75" y="2.75" width="16.5" height="14.5" rx="2.5"/><path d="M12.5 3v14"/></svg></button>` +
    (orca.shell?.openExternal
      ? btn('browser', t('wfOpenBrowser'), `title="${t('wfOpenBrowser')}" aria-label="${t('wfOpenBrowser')}"`)
      : '') +
    (target.choices.length > 1
      ? btn('choose', t('wfChoose'), `title="${t('wfChoose')}" aria-label="${t('wfChoose')}"`)
      : '')
  const options = (entries: [string, string][], value: string) =>
    option('', t('wfAll')) +
    [...new Map(entries)]
      .filter(([id]) => id)
      .map(([id, title]) => option(id, title, value === id))
      .join('')
  if (logOpen()) {
    const { sessions, calls } = g.log!
    $('filterToggle').hidden = false
    $('filters').innerHTML =
      sel(
        'logSession',
        'wfSession',
        options(
          sessions.map((s, i) => [String(i), s.title || short(s.sid)]),
          logFilter.chat
        )
      ) +
      sel(
        'logFrom',
        'wfRecordFrom',
        options(
          calls.map((c) => [callFrom(c), callFrom(c)]),
          logFilter.from
        )
      ) +
      sel(
        'logTo',
        'wfRecordTo',
        options(
          calls.map((c) => [callTo(c), callTo(c)]),
          logFilter.to
        )
      ) +
      btn('clearFilters', t('wfClear')) +
      (g.gaps.length ? '<small class="amber">' + t('wfLogGap') + '</small>' : '')
    $('tools').replaceChildren()
    $('legend').replaceChildren()
    return
  }
  const lineIds = new Set([
    g.origin || g.line,
    g.line,
    ...nodes.filter((n) => g.edges.some((e) => e.from === n.id && e.kind !== 'reply')).map((n) => n.id)
  ])
  $('filters').innerHTML =
    sel(
      'line',
      'wfLine',
      options(
        [...lineIds].map((id) => [id, task(node(id)) + ' ' + node(id).title]),
        filter.line
      )
    ) +
    (nodes.some((n) => role(n) === 'item')
      ? sel(
          'task',
          'wfTask',
          options(
            nodes.filter((n) => role(n) === 'item').map((n) => [n.uid, '#' + n.number + ' ' + n.title]),
            filter.task
          )
        )
      : '') +
    (nodes.some((n) => n.sid)
      ? sel(
          'session',
          'wfSession',
          options(
            nodes.map((n) => [n.sid, owner(n) + ' · ' + short(n.sid)]),
            filter.session
          )
        )
      : '') +
    sel(
      'run',
      'wfNode',
      options(
        nodes.map((n) => [n.id, n.context ? contextName(n) : owner(n) + ' · ' + n.title]),
        filter.run
      )
    ) +
    btn('clearFilters', t('wfClear'), disabled(!count)) +
    (source === 'time' ? pill(t('wfTime'), 'amber') : '') +
    (g.gaps.length
      ? '<small class="amber">' + t('wfMissing') + ' · ' + esc(g.gaps.join(', ')) + '</small>'
      : '')
  $('tools').innerHTML =
    btn('minus', '−', `aria-label="${t('wfZoomOut')}" title="${t('wfZoomOut')}"`) +
    '<output id="zoom"></output>' +
    btn('plus', '+', `aria-label="${t('wfZoomIn')}" title="${t('wfZoomIn')}"`) +
    tool('fit', 'wfFit', 'M3 7V3h4m6 0h4v4M3 13v4h4m6 0h4v-4M7 8h6v4H7z') +
    tool('locate', 'wfMiddle', 'M10 1v4m0 10v4M1 10h4m10 0h4M4 10a6 6 0 1 0 12 0 6 6 0 1 0-12 0M9 10h2') +
    tool('relayout', 'wfLayout', 'M2 8h5v4H2zM13 3h5v4h-5zM13 13h5v4h-5zM7 10h3m3-5h-3v10h3')
  $('filterToggle').hidden = historyMode
  renderLegend()
  $('line').title = t('wfFilterDescendants')
}
$('filters').onchange = (event) => {
  const s = event.target as HTMLSelectElement
  if (logOpen()) {
    const field = s.id === 'logSession' ? 'chat' : s.id === 'logFrom' ? 'from' : 'to'
    logFilter[field] = s.value
    redrawLog()
    $(s.id).focus()
    return
  }
  filter = { ...filter, [s.id]: s.value }
  toolbar()
  draw()
  fit(true)
  $(s.id).focus()
}

let x = 0,
  y = 0,
  zoom = 1,
  width = 0,
  height = 0
type Point = { x: number; y: number }
type Placement = Point & { el: HTMLElement; width: number; height: number }
const positions = new Map<string, Placement>()
const expanded = new Set<string>()
const manualOffsets = new Map<string, { dx: number; dy: number }>()
let left = 0,
  top = 0
const paint = () => {
  world.style.transform = `translate(${x}px,${y}px) scale(${zoom})`
  const cell = Math.max(7, 16 * zoom)
  view.style.setProperty('--cell', cell + 'px')
  view.style.backgroundPosition = `${x}px ${y}px`
  if ($('zoom')) $('zoom').textContent = Math.round(zoom * 100) + '%'
}
let fittedWidth = 0,
  fittedHeight = 0
// The controls stay fixed while the world zooms. Measure them after each
// layout so wrapped controls on small windows cannot cover the selected node.
function canvasArea() {
  fittedWidth = view.clientWidth
  fittedHeight = view.clientHeight
  const header = $('legend').offsetHeight
  const top = header ? header + 24 : 12
  const bottom = $('tools').offsetTop - 12
  return { top, height: Math.max(1, bottom - top), width: Math.max(1, view.clientWidth - 32) }
}
function center(limit = 1) {
  const pos = positions.get(selectedTurn >= 0 ? turnKey(selectedTurn) : current)
  if (!pos) return
  const area = canvasArea()
  zoom = Math.max(0.015, Math.min(limit, area.width / pos.width, area.height / pos.height))
  x = view.clientWidth / 2 - (pos.x + pos.width / 2) * zoom
  y = area.top + area.height / 2 - (pos.y + pos.height / 2) * zoom
  paint()
}
function fit(initial = false) {
  if (logOpen()) return
  if (resizeTurns()) draw()
  const area = canvasArea()
  zoom = Math.max(0.015, Math.min(1, (area.width - 16) / width, area.height / height))
  if (initial && zoom < 0.58 && positions.has(current)) {
    const origin = !historyMode && graph?.origin && positions.get(graph.origin)
    if (!origin || origin === positions.get(current) || area.width < 460) return center(0.95)
  }
  x = (view.clientWidth - width * zoom) / 2 - left * zoom
  y = area.top + (area.height - height * zoom) / 2 - top * zoom
  paint()
}
function scale(factor: number, cx = view.clientWidth / 2, cy = view.clientHeight / 2) {
  const next = Math.max(0.015, Math.min(2.5, zoom * factor))
  x = cx - ((cx - x) * next) / zoom
  y = cy - ((cy - y) * next) / zoom
  zoom = next
  paint()
}
let drag: { x: number; y: number } | undefined,
  space = false
view.addEventListener(
  'wheel',
  (e) => {
    if (!graph || logOpen()) return
    if ((e.target as Element).closest('.node-preview, #tools')) return
    e.preventDefault()
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      x -= e.deltaX || e.deltaY
      y -= e.deltaX ? e.deltaY : 0
      paint()
    } else {
      const box = view.getBoundingClientRect()
      scale(Math.exp(-e.deltaY * 0.0016), e.clientX - box.left, e.clientY - box.top)
    }
  },
  { passive: false }
)
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !reader.hidden) closeReader()
  else if (e.key === 'Escape' && !filtersPanel.hidden) {
    showFilters(false)
    $('filterToggle').focus()
  } else if (e.key === 'Escape' && catalogOpen && innerWidth < 860 && !catalogSearch.value) {
    setCatalogOpen(false)
    $('catalogToggle').focus()
  }
  if (e.code === 'Space' && !(e.target as Element).closest('input,button,select,[role=button]')) {
    space = true
    e.preventDefault()
  }
})
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') space = false
})
let draggingNode:
  | { id: string; start: Point; pos: Placement; dx: number; dy: number; moved: boolean }
  | undefined
let suppressClick = false
function release() {
  drag = undefined
  draggingNode = undefined
  view.classList.remove('drag')
}
window.addEventListener('blur', () => {
  space = false
  release()
})
view.onpointerdown = (e) => {
  const el = e.target as Element
  suppressClick = false
  if (
    !graph ||
    logOpen() ||
    !e.isPrimary ||
    e.button !== 0 ||
    el.closest('button,select,#tools,.edge,.cable,.cable-hit,.node-preview')
  )
    return
  const card = !space && el.closest<HTMLElement>('.node')
  if (card) {
    const id = card.dataset.position || card.dataset.action!.slice(5)
    const offset = manualOffsets.get(id) || { dx: 0, dy: 0 }
    draggingNode = {
      id,
      start: { x: e.clientX, y: e.clientY },
      pos: { ...positions.get(id)! },
      ...offset,
      moved: false
    }
    card.setPointerCapture(e.pointerId)
    return
  }
  view.setPointerCapture(e.pointerId)
  drag = { x: e.clientX - x, y: e.clientY - y }
  view.classList.add('drag')
}
view.onpointermove = (e) => {
  if (!e.isPrimary) return
  if (draggingNode) {
    const d = draggingNode
    const mx = e.clientX - d.start.x,
      my = e.clientY - d.start.y
    if (!d.moved && Math.hypot(mx, my) <= 4) return
    d.moved = suppressClick = true
    view.classList.add('drag')
    manualOffsets.set(d.id, { dx: d.dx + mx / zoom, dy: d.dy + my / zoom })
    place(d.id, { ...d.pos, x: d.pos.x + mx / zoom, y: d.pos.y + my / zoom })
    route()
  } else if (drag) {
    x = e.clientX - drag.x
    y = e.clientY - drag.y
    paint()
  }
}
view.onlostpointercapture = release
view.onpointercancel = release
view.addEventListener(
  'click',
  (event) => {
    if (suppressClick && event.detail) event.stopPropagation()
    suppressClick = false
  },
  true
)

function subset(g: Graph) {
  const ids = new Set([filter.line])
  if (filter.line) {
    let prev = 0
    while (prev !== ids.size) {
      prev = ids.size
      for (const e of g.edges) if (ids.has(e.from) && e.kind !== 'reply') ids.add(e.to)
    }
  }
  return g.nodes.filter(
    (n) =>
      (!filter.task || n.uid === filter.task) &&
      (!filter.session || n.sid === filter.session) &&
      (!filter.run || n.id === filter.run) &&
      (!filter.line || ids.has(n.id))
  )
}
type Cable = {
  edge: Edge
  output: Point
  input: Point
  path: SVGPathElement
  hit: SVGPathElement
  control: HTMLElement
  labelWidth: number
  labelHeight: number
  tone: string
}
let cables: Cable[] = []
function place(id: string, pos: Placement) {
  positions.set(id, pos)
  pos.el.style.left = pos.x + 'px'
  pos.el.style.top = pos.y + 'px'
}

// Only update geometry during a drag. Socket centers are measured once per layout.
function route() {
  const cards = [...positions.values()]
  if (!cards.length) return
  const nodeWidth = cards[0].width
  const obstacles = cards.map((p) => ({ x: p.x, y: p.y, w: nodeWidth, h: p.height }))
  left = Math.min(...cards.map((p) => p.x))
  top = Math.min(...cards.map((p) => p.y))
  const ceiling = top
  let right = Math.max(...cards.map((p) => p.x + nodeWidth))
  const floor = Math.max(...cards.map((p) => p.y + p.height))
  let bottom = floor,
    above = 0,
    below = 0
  if (historyMode) routeTurns()
  for (const { edge: e, output, input, path, hit, control, tone, labelWidth: w, labelHeight: h } of cables) {
    const a = positions.get(e.from)!,
      b = positions.get(e.to)!
    const x1 = a.x + output.x,
      y1 = a.y + output.y
    const x2 = b.x + input.x,
      y2 = b.y + input.y
    const mx = (x1 + x2) / 2
    let my = (y1 + y2) / 2
    const back =
      e.kind === 'reply' ||
      x1 >= x2 ||
      cards.some(
        (p) =>
          p !== a &&
          p !== b &&
          p.x < x2 &&
          p.x + nodeWidth > x1 &&
          p.y < Math.max(y1, y2) &&
          p.y + p.height > Math.min(y1, y2)
      )
    const bend = Math.max(0, Math.min(220, (x2 - x1) * 0.48))
    let d = `M ${x1} ${y1} `
    if (back) {
      // Use the nearer side of the graph. Stagger the turns so parallel
      // replies do not share a long, indistinguishable vertical segment.
      const lower = a.y + a.height / 2 + b.y + b.height / 2 > ceiling + floor + 1
      const lane = lower ? below++ : above++
      const offset = 48 + lane * 38
      my = lower ? floor + offset : ceiling - offset
      const gutter = 30 + Math.min(22, lane * 8)
      const exit = x1 + gutter,
        enter = x2 - gutter
      const tangent = lower ? -26 : 26
      const outY = (y1 + my) / 2,
        inY = (y2 + my) / 2
      const span = (enter - exit) * 0.22
      d +=
        `C ${exit} ${y1} ${exit} ${outY + tangent} ${exit} ${outY} ` +
        `C ${exit} ${my} ${exit + span} ${my} ${mx} ${my} ` +
        `C ${enter - span} ${my} ${enter} ${my} ${enter} ${inY} ` +
        `C ${enter} ${inY + tangent} ${enter} ${y2} ${x2} ${y2}`
      left = Math.min(left, enter)
      right = Math.max(right, exit)
      top = Math.min(top, my - h / 2)
      bottom = Math.max(bottom, my + h / 2)
    } else {
      d += `C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
    }
    path.setAttribute('d', d)
    hit.setAttribute('d', d)
    path.classList.toggle('back', back)
    path.style.stroke = `var(--${tone})`
    // Keep text off the nodes and other labels. If the user drags the cards
    // too close, leave the cable clickable and the control keyboard accessible.
    let placed = false
    for (const u of back ? [0.5] : [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8]) {
      const v = 1 - u,
        k = u * u * (3 - 2 * u)
      const cx = back ? mx : x1 + k * (x2 - x1) + 3 * u * v * (v - u) * bend
      const cy = back ? my : y1 + k * (y2 - y1)
      const x = cx - w / 2,
        y = cy - h / 2
      if (obstacles.some((p) => x < p.x + p.w + 8 && x + w + 8 > p.x && y < p.y + p.h + 5 && y + h + 5 > p.y))
        continue
      control.style.left = cx + 'px'
      control.style.top = cy + 'px'
      obstacles.push({ x, y, w, h })
      placed = true
      break
    }
    control.classList.toggle('crowded', !placed)
    if (!placed) {
      control.style.left = mx + 'px'
      control.style.top = my + 'px'
    }
  }
  width = right - left
  height = bottom - top
}

const tones = {
  created: 'blue',
  shared: 'violet',
  handoff: 'blue',
  reply: 'amber',
  dispatch: 'green',
  question: 'violet',
  rework: 'violet'
} as const
const portLabels = {
  created: ['wfCreator', 'wfTurnCreated'],
  shared: ['wfAlongside', 'wfAlongside'],
  question: ['wfGetQuestion', 'wfAskQuestion'],
  reply: ['wfGetReply', 'wfSendReply'],
  handoff: ['wfGetHandoff', 'wfSendHandoff'],
  dispatch: ['wfGetDispatch', 'wfSendDispatch'],
  rework: ['wfGetRework', 'wfSendRework']
} as const
const linkedMail = (e: Edge) => (e.mail ? mail(e.mail) : undefined)
const roundTime = (e: Edge) => e.at || linkedMail(e)?.at || 0
const roundSummary = (e: Edge) =>
  e.summary?.trim() ||
  linkedMail(e)?.subject?.trim() ||
  graph!.trace?.entries.find((entry) => entry.edge === e.id)?.subject?.trim() ||
  (e.kind === 'dispatch' || (e.kind === 'rework' && node(e.to).dispatch)
    ? node(e.to).request || node(e.to).title
    : '')
const roundGroup = (e: Edge) => JSON.stringify([e.from, e.to, e.kind === 'reply'])
const roundNumber = (number: number) => ui.t('wfRoundNumber', { number })
const roundRoute = (e: Edge) => owner(node(e.from)) + ' → ' + owner(node(e.to))
function edgePill(group: Edge[], e: Edge) {
  const active = e.id === selectedEdge
  const paired = graph!.trace?.entries.some((x) => x.edge === e.id && x.returnEdge)
  const label =
    t(edgeLabels[e.kind]) +
    (paired ? ' ↔ ' + t('wfReply') : '') +
    (group.length > 1 ? ' · ' + (group.indexOf(e) + 1) + '/' + group.length : '')
  const hint =
    e.kind === 'shared'
      ? contextName(node(e.to))
      : e.kind === 'created'
        ? t('wfCreator')
        : ui.t('wfOpenRound', { route: roundRoute(e) })
  return `<div class="edge ${e.kind === 'shared' ? 'shared' : ''} ${active ? 'is-selected' : ''}">
    ${btn(
      'edge:' + e.id,
      label,
      `class="edge-pill ${tones[e.kind]}" aria-controls="drawer"
      aria-pressed="${active}" title="${esc(hint)}" aria-label="${esc(label + ' · ' + hint)}"`
    )}
    </div>`
}

function nodePreview(n: NodeData) {
  const extra = (value: string) => {
    const text = value?.trim() || ''
    const title = n.title.trim()
    if (!text || text === '—' || text === '[]' || text === '{}' || text === title) return ''
    if (title && text.startsWith(title) && /^\s*\n/.test(text.slice(title.length)))
      return text.slice(title.length).trim()
    return text
  }
  const output = extra(n.output)
  const request = extra(n.request)
  const content = output || request || extra(n.input)
  const label = output ? 'wfOutput' : request ? 'wfRequest' : 'wfInput'
  const record = n.evidence.find((v) => v.source !== 'unknown')
  if (!content && !record) return ''
  return `<div class="node-preview" tabindex="0" aria-label="${t('wfNodeSummary')}">
    ${content ? '<strong>' + t(label) + '</strong>' + p(content) : ''}
    ${
      record
        ? '<div class="row">' +
          badge(record.source) +
          (record.result !== 'unknown' ? badge(record.result) : '') +
          '</div>'
        : ''
    }
    ${!content && record?.note ? p(record.note) : ''}
    ${!content && record?.script ? p(record.script) : ''}
  </div>`
}

function contextName(n: NodeData) {
  return n.context === 'related' ? t('wfAlsoUpdated') : n.context === 'creator' ? t('wfCreator') : owner(n)
}
const callsFor = (n: NodeData) => (n.contextCall == null ? [] : [graph!.activity!.calls[n.contextCall]])
function callRoute(c: SharedCall) {
  const name = owner(node(graph!.selected))
  return c.incoming ? c.name + ' → ' + name : name + ' → ' + c.name
}
function contextCard(n: NodeData, inputs: string[], outputs: string[]) {
  const g = graph!,
    { related, previous } = g.activity!
  const active = current === n.id
  const creator = n.context === 'creator'
  const calls = callsFor(n)
  const name = creator ? owner(n) : contextName(n)
  const tag = creator
    ? t('wfCreator')
    : n.context === 'related'
      ? ui.t('wfItemsTotal', { count: related.length })
      : callNo(n.contextCall!)
  const line = (value: string) => '<span class="cut" title="' + esc(value) + '">' + esc(value) + '</span>'
  let content = ''
  if (creator) {
    content =
      line(ui.t('wfCreatedItem', { number: String(node(g.selected).number) })) +
      '<small>' +
      stamp(n.start) +
      ' · ' +
      ui.t('wfAlongsideCount', { count: previous?.count ?? g.turns!.length }) +
      '</small>'
  } else if (n.context === 'related') {
    content = line(related.map((item) => '#' + item.number).join('  '))
  } else {
    const [call] = calls
    content =
      line(callRoute(call) + ' · ' + t(edgeLabels[call.kind])) +
      '<small>' +
      roundNumber(call.round) +
      (call.at ? ' · ' + stamp(call.at) : '') +
      '</small>'
  }
  return `<div tabindex="0" role="button" aria-pressed="${active}" data-action="node:${esc(n.id)}"
    class="node context ${creator ? 'chat origin' : 'peer'} ${active ? 'selected' : ''}">
    <div class="node-head"><strong class="cut" title="${esc(name)}">${esc(name)}</strong>
      <span class="tag">${esc(tag)}</span></div>
    <div class="context-body">${inputs.join('')}${content}${outputs.join('')}</div></div>`
}
function card(n: NodeData, inputs: string[], outputs: string[]) {
  if (n.context) return contextCard(n, inputs, outputs)
  const preview = nodePreview(n)
  const open = Boolean(preview) && expanded.has(n.id)
  const name = owner(n)
  const count = (side: 'from' | 'to') =>
    historyMode
      ? 0
      : graph!.edges.filter((e) => e[side] === n.id && e.kind !== 'shared' && e.kind !== 'created').length
  const start =
    !historyMode && graph?.origin === n.id && n.sid && graph.edges.some((e) => e.kind !== 'shared')
  const tag =
    role(n) === 'item'
      ? (start ? t('wfRoleChat') + ' · ' : '') + '#' + n.number
      : t(start && role(n) === 'peer' ? 'wfRoleChat' : tags[role(n)])
  const when =
    role(n) === 'item' && n.start
      ? ui.t('wfCreated', { time: ui.clock(n.start) })
      : n.start && n.end - n.start >= 1000
        ? ui.t('wfElapsed', { time: ui.duration(n.end - n.start) })
        : n.start
          ? ui.t('wfStarted', { time: ui.clock(n.start) })
          : ''
  const received = count('to'),
    sent = count('from')
  const counts =
    received || sent
      ? ui.t('wfCounts', { received, sent })
      : !historyMode && n.id === graph!.selected && graph!.activity && graph!.turns?.length
        ? ui.t('wfAlongsideCount', { count: graph!.turns.length })
        : ''
  const active = n.id === current && selectedTurn < 0
  return `<div tabindex="0" role="button" aria-pressed="${active}" data-action="node:${esc(n.id)}"
    class="node ${role(n)} ${start ? 'origin' : ''} ${active ? 'selected' : ''}">
    <div class="node-head">
      <i class="cat-dot s-${esc(n.status)}"></i><strong class="cut" title="${esc(name)}">${esc(name)}</strong>
      ${name.startsWith(tag + ' · ') || name === tag ? '' : '<span class="tag">' + esc(tag) + '</span>'}${state(n)}
    </div>
    ${
      inputs.length || outputs.length
        ? `<div class="node-ports">
      <div>${inputs.join('')}</div><div>${outputs.join('')}</div>
    </div>`
        : ''
    }
    <div class="node-body">
      <h3 title="${esc(n.title)}">${esc(n.title)}</h3>
      ${
        when || counts || preview
          ? `<div class="node-widget">
        <div class="node-stats">
          ${when ? '<time title="' + esc(windowText(n)) + '">' + when + '</time>' : ''}
          ${counts ? '<span>' + counts + '</span>' : ''}
        </div>
        ${preview ? btn('expand:' + n.id, t(open ? 'wfCollapse' : 'wfExpand'), 'aria-expanded="' + open + '"') : ''}
      </div>`
          : ''
      }
      ${open ? preview : ''}
    </div></div>`
}
function socketOffset(dot: HTMLElement) {
  const card = dot.closest('.node')!.getBoundingClientRect(),
    rect = dot.getBoundingClientRect()
  return { x: rect.left + rect.width / 2 - card.left, y: rect.top + rect.height / 2 - card.top }
}
const turnKey = (i: number) => '@turn-' + i
const turnEvents = {
  made: 'wfTurnCreated',
  edited: 'wfTurnEdit',
  linked: 'wfTurnLink',
  automation: 'wfTurnAutomation',
  commented: 'wfTurnProgress',
  status: 'wfTurnStatus'
} as const
const turnLabel = (turn: ItemTurn) => {
  const action = turn.events.find(
    (e) => e === 'made' || e === 'edited' || e === 'linked' || e === 'automation'
  )
  if (action) return t(turnEvents[action])
  if (turn.events.includes('commented')) return t('wfTurnProgress')
  return t(turn.events.length ? 'wfTurnStatus' : 'wfTurnUpdate')
}
const turnSummary = (turn: ItemTurn) =>
  [turnLabel(turn), turn.status && states[turn.status] ? t(states[turn.status]) : '']
    .filter(Boolean)
    .join(' · ')
const turnCount = () => ui.t('wfActivityCount', { count: graph!.turns!.length })
// Page from the most recent end, so a new tenth round never opens on a page of one.
function pageStart(total: number, index: number) {
  return Math.max(0, total - Math.ceil((total - index) / turnPageSize) * turnPageSize)
}
const pageEnd = (total: number) => (turnPage ? turnPage + turnPageSize : ((total - 1) % turnPageSize) + 1)

function resizeTurns() {
  if (!historyMode || !graph?.turns?.length) return false
  const stacked = view.clientWidth < 625
  const size = Math.max(1, Math.min(9, Math.floor((view.clientHeight - (stacked ? 304 : 115)) / 61)))
  if (stacked === stackedTurns && size === turnPageSize) return false
  const total = graph.turns.length
  const anchor = selectedTurn >= 0 ? selectedTurn : pageEnd(total) - 1
  stackedTurns = stacked
  turnPageSize = size
  turnPage = pageStart(total, anchor)
  renderLegend()
  return true
}

function renderLegend() {
  const g = graph!
  const total = g.turns?.length || 0
  const back = historyMode
    ? btn('backToCanvas', '‹ ' + t('wfBackToCanvas'))
    : returnItem
      ? btn('returnItem', '‹ ' + ui.t('wfBackToItem', { number: returnItem.number }))
      : ''
  const end = pageEnd(total)
  const paging =
    historyMode && total > turnPageSize
      ? `<div class="turn-pages">
        ${btn('earlier', '‹', `aria-label="${t('wfEarlierTurns')}" title="${t('wfEarlierTurns')}" ${disabled(!turnPage)}`)}
        <span>${turnPage + 1 === end ? end : turnPage + 1 + '–' + end} / ${total}</span>
        ${btn('later', '›', `aria-label="${t('wfLaterTurns')}" title="${t('wfLaterTurns')}" ${disabled(end === total)}`)}
      </div>`
      : ''
  const hint = historyMode
    ? 'wfTurnHint'
    : g.edges.some((e) => e.kind === 'shared')
      ? 'wfSharedHintGraph'
      : 'wfMove'
  $('legend').innerHTML = back + paging + '<small>' + t(hint) + '</small>'
}

type TurnLink = { key: string; path: SVGPathElement; hit: SVGPathElement; end: Point }
let turnLinks: TurnLink[] = []
let turnSource: Point
function routeTurns() {
  const root = positions.get(graph!.selected)!
  const x1 = root.x + turnSource.x,
    y1 = root.y + turnSource.y
  for (const { key, path, hit, end } of turnLinks) {
    const p = positions.get(key)!
    const x2 = p.x + end.x,
      y2 = p.y + end.y
    let d: string
    if (stackedTurns) {
      const rail = Math.min(x1, x2) - 20
      left = Math.min(left, rail)
      const r = Math.sign(y2 - y1) * Math.min(12, Math.abs(y2 - y1) / 2)
      d = `M ${x1} ${y1} Q ${rail} ${y1} ${rail} ${y1 + r} V ${y2 - r} Q ${rail} ${y2} ${x2} ${y2}`
    } else {
      const bend = Math.max(24, Math.min(200, (x2 - x1) / 2))
      d = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
    }
    path.setAttribute('d', d)
    // On a stacked layout the left rail is shared. Only the individual branch is clickable.
    hit.setAttribute('d', stackedTurns ? `M ${x2 - 14} ${y2} H ${x2}` : d)
  }
}
function drawTurns(turns: ItemTurn[]) {
  resizeTurns()
  const root = node(graph!.selected)
  const page = turns.slice(turnPage, pageEnd(turns.length))
  const port = `<span class="port turn-port">${turnCount()}<i class="socket blue"></i></span>`
  world.style.transform = 'none'
  world.innerHTML =
    '<svg width="1" height="1" aria-hidden="true">' +
    page
      .map(
        (_, j) =>
          `<path class="turn-link ${selectedTurn === j + turnPage ? 'selected' : ''}"/><path class="cable-hit"/>`
      )
      .join('') +
    '</svg>' +
    (stackedTurns ? card(root, [port], []) : card(root, [], [port])) +
    page
      .map((turn, j) => {
        const i = j + turnPage
        const selected = selectedTurn === i
        const elapsed = turn.start && turn.end - turn.start >= 1000 ? ui.duration(turn.end - turn.start) : ''
        const time = turn.start ? stamp(turn.start) : ''
        const status = turn.state === 'completed' ? '' : state({ status: turn.state })
        return `<div class="node turn ${selected ? 'selected' : ''}" tabindex="0" role="button" aria-pressed="${selected}"
        data-position="${turnKey(i)}" data-action="turn:${i}">
        <i class="socket blue"></i>
        <div class="turn-head"><span>${roundNumber(i + 1)}</span>
          <time>${time}</time><time title="${elapsed ? ui.t('wfElapsed', { time: elapsed }) : ''}">${elapsed}</time></div>
        <div class="turn-body"><span class="cut" title="${esc(turnSummary(turn))}">${esc(turnSummary(turn))}</span>
          ${turn.shared ? pill(t('wfMulti'), 'violet') : ''}${status}</div>
        </div>`
      })
      .join('')
  const [main, ...cards] = Array.from(world.querySelectorAll<HTMLElement>('.node'))
  const paths = world.querySelectorAll<SVGPathElement>('.turn-link')
  function position(id: string, el: HTMLElement, x: number, y: number) {
    const offset = manualOffsets.get(id)
    place(id, {
      el,
      width: el.offsetWidth,
      height: el.offsetHeight,
      x: x + (offset?.dx || 0),
      y: y + (offset?.dy || 0)
    })
  }
  position(root.id, main, 0, stackedTurns ? 0 : -main.offsetHeight / 2)
  turnSource = socketOffset(main.querySelector('.socket')!)
  const gap = 12
  let y = stackedTurns
    ? main.offsetHeight + 20
    : -cards.reduce((h, el) => h + el.offsetHeight + gap, -gap) / 2
  turnLinks = cards.map((el, j) => {
    const key = turnKey(j + turnPage)
    position(key, el, stackedTurns ? 0 : main.offsetWidth + 166, y)
    y += el.offsetHeight + gap
    const path = paths[j]
    const hit = path.nextElementSibling as SVGPathElement
    hit.onclick = () => el.click()
    for (const target of [hit, el]) {
      target.onpointerenter = () => path.classList.add('hover')
      target.onpointerleave = () => path.classList.remove('hover')
    }
    return { key, path, hit, end: socketOffset(el.querySelector('.socket')!) }
  })
  route()
  paint()
}
function inspectTurn(turns: ItemTurn[], close: string) {
  const entry = turns[selectedTurn]
  const root = node(graph!.selected)
  $('tabs').innerHTML = '<strong>' + t('wfActivity') + '</strong>' + close
  const outcome =
    entry.state === 'completed' ? pill(t('wfTurnFinished'), 'green') : state({ status: entry.state })
  inspector.innerHTML = `<div class="row">${pill(task(root))}${outcome}</div>
    <h2>${roundNumber(selectedTurn + 1)} · ${turnLabel(entry)}</h2>
    ${dl([
      ['wfOwner', owner(root)],
      ['wfWhen', windowText(entry)],
      ['wfTurnActions', entry.events.map((e) => t(turnEvents[e])).join(' · ')],
      ['wfTurnEnded', entry.status && states[entry.status] ? t(states[entry.status]) : '']
    ])}
    ${entry.shared ? '<p class="turn-shared">' + t('wfSharedTurn') + '</p>' : ''}
    ${entry.sid ? pill(t('wfCreator'), 'blue') : ''}
    <div class="row">${btn('node:' + root.id, t('wfViewItem'))}${entry.sid ? btn('turnChat', t('wfJump') + ' ↗') : jumpBtn(root)}</div>
    ${entry.shared ? otherItemsInRound(selectedTurn + 1) : ''}
    ${sharedCalls(graph!.activity?.calls.filter((c) => c.round === selectedTurn + 1) || [])}
    <h3>${turnCount()}</h3>
    <div class="round-list turn-list">${turns
      .map(
        (turn, i) =>
          `<button class="round-entry" data-action="turn:${i}" aria-current="${i === selectedTurn}">
        <span class="row"><strong>${roundNumber(i + 1)}</strong><time>${turn.start ? stamp(turn.start) : ''}</time>
        ${turn.shared ? pill(t('wfMulti'), 'violet') : ''}</span>
        <span class="cut">${esc(turnSummary(turn))}</span></button>`
      )
      .join('')}</div>`
  inspector.scrollTop = 0
  scrollToRound()
}
function scrollToRound() {
  const entry = inspector.querySelector<HTMLElement>('.round-entry[aria-current=true]')
  if (entry) entry.parentElement!.scrollTop = entry.offsetTop - entry.parentElement!.clientHeight / 2
}

// Keep the complete session in the document. A large chat scrolls at normal
// type size, instead of scaling hundreds of calls down to a single screen.
const logDefault = { chat: '', from: '', to: '', show: '' }
let logFilter = { ...logDefault },
  logFocus = '',
  logLocate = ''
let times: ReturnType<typeof callTiming> = []
const logOpen = () => !!graph?.log && !historyMode
const logCount = () => {
  const count = Object.values(logFilter).filter(Boolean).length
  return count ? '<b>' + count + '</b>' : ''
}
const logSessionLabel = (s: SessionHistory) =>
  t(s.creator ? 'wfCreator' : s.current ? 'wfChatNow' : 'wfChatElse')
const callFrom = (c: TraceEntry) =>
  c.parentWorker ? t('wfWorker') + ' ' + c.parentWorker : c.from || t('wfUnknown')
const callTo = (c: TraceEntry) => (c.worker ? t('wfWorker') + ' ' + c.worker : c.to || t('wfUnknown'))
const callNo = (i: number) => ui.t('wfCallNo', { number: i + 1 })
const textCut = (value: string) => '<span class="cut" title="' + esc(value) + '">' + esc(value) + '</span>'
const clockAt = (at: number) =>
  '<time title="' + esc(stamp(at)) + '">' + (at ? ui.clock(at) : t('wfUnknown')) + '</time>'
const isRelated = (c: SessionCall) => c.scope === 'item' || c.scope === 'turn' || c.scope === 'shared'
function attribution(c: SessionCall) {
  if (c.scope === 'chat' && !node(graph!.selected).uid) return ''
  if (c.scope === 'item' || (c.scope === 'other' && c.item))
    return pill(ui.t('wfItemCalls', { number: String(c.item!) }), c.scope === 'item' ? 'blue' : 'dim')
  return pill(
    t(
      c.scope === 'shared'
        ? 'wfMulti'
        : c.scope === 'turn'
          ? 'wfSameTurn'
          : c.scope === 'other'
            ? 'wfOtherItem'
            : c.scope === 'chain'
              ? 'wfChainCall'
              : 'wfThisSession'
    ),
    c.scope === 'shared' ? 'amber' : c.scope === 'turn' ? 'blue' : 'dim'
  )
}
function logTiming(i: number) {
  const m = times[i]
  return (
    (m.parallel.length
      ? pill(t('wfConcurrent'), 'green')
      : m.nested.length
        ? pill(t('wfNestedTime'), 'indigo')
        : m.pending.length
          ? pill(t('wfOverlapping'), 'indigo')
          : '') + (m.ties.length ? pill(t('wfSameSecond'), 'amber') : '')
  )
}
function logButtons(i: number) {
  const c = graph!.log!.calls[i]
  return (
    (c.prompt ? btn('logLetter:' + i + ':prompt', t('wfCallPrompt'), 'class="log-prompt"') : '') +
    (c.reply ? btn('logLetter:' + i + ':reply', t('wfCallReply')) : '')
  )
}
function callSession(c: SessionCall) {
  const log = graph!.log!
  if (!c.sessions.length) return ''
  const location = c.sourceTurn || c.targetTurn
  const s = log.sessions[location?.[0] ?? c.sessions[0]]
  return logSessionLabel(s) + (location ? ' · ' + sessionTurnName(location) : '')
}
function sessionTurnName([i, j]: [number, number]) {
  const rounds = graph!.log!.sessions[i].rounds
  return rounds[j].missing
    ? t('wfNoRound')
    : roundNumber(rounds.slice(0, j + 1).filter((r) => !r.missing).length)
}
function turnLinksFor(c: SessionCall) {
  const actions = (
    [
      ['wfSourceTurn', c.sourceTurn],
      ['wfTargetTurn', c.targetTurn]
    ] as const
  )
    .map(([key, loc]) => {
      if (!loc) return ''
      const [i, j] = loc
      const s = graph!.log!.sessions[i],
        turn = s.rounds[j]
      return btn(
        'logEvent:round:' + i + ':' + j,
        [t(key), logSessionLabel(s), sessionTurnName(loc), turn.items.map((n) => '#' + n).join(' ')]
          .filter(Boolean)
          .join(' · '),
        'class="log-turn"'
      )
    })
    .join('')
  return actions ? '<div class="log-turns">' + actions + '</div>' : ''
}
// Only the receiver's processing interval belongs on this scale.
// Request latency can also include a queue, transport and a later reply.
function parallelChart(i: number, group: number[]) {
  const { calls } = graph!.log!
  const order = [i, ...group].sort((a, b) => calls[a].processing![0].start - calls[b].processing![0].start)
  const start = calls[order[0]].processing![0].start
  const end = Math.max(...order.flatMap((j) => calls[j].processing!.map((span) => span.end)))
  const pos = (at: number) => (100 * (at - start)) / (end - start)
  const focus = calls[i].processing!
  return `<div class="parallel-chart" aria-label="${t('wfParallelWindows')}" title="${t('wfTimingHint')}">
    <div class="parallel-caption"><small>${ui.clock(start)}</small><small>${ui.clock(end)}</small></div>
    ${order
      .map((j) => {
        const target = calls[j].processing!
        const overlap = target.reduce(
          (total, span) =>
            total +
            focus.reduce(
              (sum, a) => sum + Math.max(0, Math.min(a.end, span.end) - Math.max(a.start, span.start)),
              0
            ),
          0
        )
        const duration = overlap < 1000 ? t('wfLessSecond') : ui.duration(overlap)
        const title = callNo(j) + ' · ' + callTo(calls[j]) + ' · ' + target.map(windowText).join(' / ')
        return `<button class="parallel-line" data-action="logEvent:call:${j}" aria-current="${j === i}" title="${esc(title)}">
        ${textCut(callNo(j) + ' · ' + callTo(calls[j]))}
        <span class="parallel-track">${target.map((span) => `<i style="left:${pos(span.start)}%;width:${pos(span.end) - pos(span.start)}%"></i>`).join('')}</span>
        <small>${duration}</small></button>`
      })
      .join('')}</div>`
}

function logEventCall(c: SessionCall, i: number, reply = false) {
  const key = (reply ? 'answer:' : 'call:') + i
  const label = reply
    ? ui.t(c.endSource === 'outcome' || c.endSource === 'closed' ? 'wfEventResult' : 'wfResponseTo', {
        number: i + 1
      })
    : callNo(i)
  const tone = reply ? 'amber' : tones[c.kind as Edge['kind']] || 'blue'
  const kind = t(reply ? 'wfReply' : edgeLabels[c.kind as Edge['kind']] || 'wfMessage')
  const from = reply ? callTo(c) : callFrom(c),
    to = reply ? callFrom(c) : callTo(c)
  const at = reply ? c.end! : c.at
  const focus = 'logEvent:' + key
  const related = isRelated(c)
  const metadata = (c.traceIndex != null ? graph!.trace?.entries[c.traceIndex]?.subject : '') || ''
  const context = callSession(c)
  if (reply)
    return `<button class="event-line event-answer" data-key="${key}" data-action="${focus}">
    ${clockAt(at)}<span class="log-marker amber"></span><span class="cut">${label} · ${esc(from)} → ${esc(to)}</span>
    <small>${c.reply ? t('wfLogDetails') + ' ›' : t('wfAnswerMissing')}</small></button>`
  return `<div class="event-line event-call ${related ? 'relevant' : ''}" data-key="${key}" aria-current="${key === logFocus}">
    ${clockAt(at)}<span class="log-marker ${tone}"></span>
    <div class="log-card">
      <button type="button" class="log-route" data-action="${focus}" aria-label="${esc([label, from, kind, to].join(' · '))}">
        <span class="log-index">${label}</span>
        <span class="log-path">${textCut(from)}<span class="log-wire ${tone}"><span>${kind}</span></span>${textCut(to)}</span>
        ${context ? '<small class="log-session">' + esc(context) + '</small>' : ''}
      </button>
      ${metadata ? '<span class="log-subject cut">' + esc(metadata) + '</span>' : ''}
      <div class="log-footer">
        <button class="log-badges" data-action="logEvent:${key}" title="${t('wfLogDetails')}">
          ${attribution(c)}${logTiming(i)}${c.parentCall != null ? '<small>↳ ' + callNo(c.parentCall) + '</small>' : ''}
          ${at && c.end && c.end - at >= 1000 ? '<small>' + ui.t('wfElapsed', { time: ui.duration(c.end - at) }) + '</small>' : ''}
        </button>
        <span class="log-actions">${logButtons(i)}</span>
      </div>
    </div>
  </div>`
}
function logRail() {
  const g = graph!,
    { sessions, origin } = g.log!,
    item = node(g.selected)
  const upstream = origin
    ? `<section class="record-source upstream"><div class="row">${pill(t('wfRoleChat'), 'violet')}</div>
    <strong>${esc(origin.owner)}</strong>${textCut(origin.title || short(origin.sid))}
    ${btn('logJump:upstream', t('wfJump') + ' ↗')}</section>`
    : ''
  const sources = sessions
    .map((s, i) => {
      const count = s.rounds.filter((r) => !r.missing).length
      const calls = g.log!.calls.filter((c) => c.sessions.includes(i)).length
      return `<section class="record-source ${s.creator ? 'creator' : ''}">
      <div class="row">${pill(logSessionLabel(s), s.creator ? 'blue' : 'indigo')}<small>${esc(short(s.sid))}</small></div>
      <strong>${esc(s.owner)}</strong>
      <span class="record-title" title="${esc(s.title)}">${esc(s.title || short(s.sid))}</span>
      <div class="record-meta">${ui.t('wfAlongsideCount', { count })} · ${ui.t('wfRecordCalls', { count: calls })}</div>
      <div class="row">${btn('logJump:' + i, t('wfJump') + ' ↗')}${btn('logLocate:chat:' + i, '↓', 'aria-label="' + t('wfLogJump') + '" title="' + t('wfLogJump') + '"')}</div>
    </section>`
    })
    .join('')
  return `<div class="log-rail">${upstream}${sources}
    ${item.uid && !sessions.some((s) => s.creator) ? '<small>' + t('wfCreatorUnknown') + '</small>' : ''}
    ${item.uid ? '<small>' + t('wfLogNote') + '</small>' : ''}
    ${g.gaps.length ? '<small class="amber">' + t('wfLogGap') + '</small>' : ''}</div>`
}
type LogEvent = { at: number; key: string; render: () => string }
function logEvents() {
  const g = graph!,
    { sessions, calls } = g.log!,
    item = node(g.selected)
  const events: LogEvent[] = []
  const visible = (i: number) => !logFilter.chat || String(i) === logFilter.chat
  const onlyCalls = !!(logFilter.from || logFilter.to || logFilter.show)
  if (!onlyCalls)
    for (const [i, s] of sessions.entries()) {
      if (!visible(i)) continue
      const chat = 'chat:' + i
      events.push({
        at: s.start || s.rounds[0]?.start || 0,
        key: chat,
        render: () =>
          `<button class="event-line event-chat" data-key="${chat}" data-action="logJump:${i}">
        ${clockAt(s.start)}<span class="log-marker indigo"></span>
        ${textCut(logSessionLabel(s) + ' · ' + (s.title || s.owner))}<span>${t('wfJump')} ↗</span></button>`
      })
      if (s.creator && item.uid)
        events.push({
          at: item.start,
          key: 'made',
          render: () => `<button class="event-line event-made" data-key="made" data-action="logEvent:made">
      ${clockAt(item.start)}<span class="log-marker blue"></span>${textCut(ui.t('wfCreatedItem', { number: String(item.number) }) + ' · ' + item.title)}
      <span>${t('wfViewItem')} ›</span></button>`
        })
      let seq = 0
      for (const [r, turn] of s.rounds.entries()) {
        const key = 'round:' + i + ':' + r
        const label = turn.missing ? t('wfOrphanNote') : roundNumber(++seq)
        events.push({
          at: turn.start,
          key,
          render: () => {
            const actions = [
              sessions.length > 1 ? logSessionLabel(s) : '',
              label,
              turn.received ? ui.t('wfRoundInbox', { count: turn.received }) : '',
              turn.items.map((n) => '#' + n).join(' '),
              turn.events.map((k) => t(turnEvents[k])).join(' · ')
            ].filter(Boolean)
            return `<button class="event-line event-round ${turn.items.includes(item.number) ? 'relevant' : ''}" data-key="${key}" aria-current="${key === logFocus}" data-action="logEvent:${key}">
          ${clockAt(turn.start)}<span class="log-marker"></span>${textCut(actions.join(' · '))}
          <small>${turn.end > turn.start && turn.start ? (turn.end - turn.start < 1000 ? t('wfLessSecond') : ui.duration(turn.end - turn.start)) : turn.state !== 'unknown' ? state({ status: turn.state }) : ''}</small></button>`
          }
        })
      }
    }
  for (const [i, c] of calls.entries()) {
    if (logFilter.chat && !c.sessions.includes(Number(logFilter.chat))) continue
    if ((logFilter.from && logFilter.from !== callFrom(c)) || (logFilter.to && logFilter.to !== callTo(c)))
      continue
    if (
      (logFilter.show === 'item' && !isRelated(c)) ||
      (logFilter.show === 'parallel' && !times[i].parallel.length)
    )
      continue
    events.push({ at: c.at, key: 'call:' + i, render: () => logEventCall(c, i) })
    if (c.end && (c.reply || c.outcome === 'answered') && !onlyCalls)
      events.push({ at: c.end, key: 'answer:' + i, render: () => logEventCall(c, i, true) })
  }
  return events.sort((a, b) => (a.at || Infinity) - (b.at || Infinity))
}
function logFind(key: string) {
  return world.querySelector<HTMLElement>('[data-key="' + CSS.escape(key) + '"]')
}
function locateEvent(key: string) {
  const list = $('logEvents')
  if (!list) return
  if (key === 'start' || key === 'end') {
    list.scrollTop = key === 'start' ? 0 : list.scrollHeight
    return
  }
  const row = logFind(key)
  if (row) list.scrollTop = Math.max(0, row.offsetTop - Math.min(120, list.clientHeight * 0.27))
}
function drawLog() {
  const log = graph!.log!,
    item = node(graph!.selected)
  const scroll = $('logEvents')?.scrollTop || 0
  const rail = world.querySelector('.log-rail')?.scrollTop || 0
  const rounds = log.sessions.reduce((n, s) => n + s.rounds.filter((r) => !r.missing).length, 0)
  const choices: [string, Key][] = [
    ['', 'wfRecordAll'],
    ['calls', 'wfCallsOnly']
  ]
  if (item.uid) choices.push(['item', 'wfRelevant'])
  choices.push(['parallel', 'wfConcurrentOnly'])
  const events = logEvents()
  const rows: string[] = []
  let date = ''
  for (const event of events) {
    const day = event.at ? ui.date(event.at) : t('wfTimeMissing')
    if (day !== date) {
      date = day
      rows.push('<div class="log-day">' + esc(day) + '</div>')
    }
    rows.push(event.render())
  }
  world.style.transform = 'none'
  view.style.removeProperty('background-position')
  view.style.removeProperty('--cell')
  const back = returnItem ? btn('returnItem', '‹ ' + ui.t('wfBackToItem', { number: returnItem.number })) : ''
  const related = log.calls.filter(isRelated).length
  const hasMade = log.sessions.some((s) => s.creator)
  world.innerHTML = `<div class="log-top">
    <div class="log-counts">${back}<strong>${t('wfRecord')}</strong>
      <span>${ui.t('wfAlongsideCount', { count: rounds })}</span><span title="${t('wfCallInfo')}">${ui.t('wfRecordCalls', { count: log.calls.length })}</span>
      <small>${t('wfLogZone')}</small></div>
    <div class="log-navigation">
      <select id="logMode" aria-label="${t('wfRecordScope')}">${choices.map(([id, key]) => option(id, t(key) + (id === 'item' ? ' · ' + related : id === 'parallel' ? ' · ' + times.filter((m) => m.parallel.length).length : ''), logFilter.show === id)).join('')}</select>
      ${btn('logLocate:start', t('wfAtStart'))}
      ${hasMade ? btn('logLocate:made', t('wfLocateMade'), 'class="locate-made"') : ''}
      ${btn('logLocate:end', t('wfAtEnd'))}
    </div></div>
    <div class="log-layout">${logRail()}<section id="logEvents" tabindex="0" aria-label="${t('wfRecord')}">
    ${rows.join('') || '<div class="log-no-events">' + p(t('wfNoEvents')) + btn('clearFilters', t('wfClear')) + '</div>'}</section></div>`
  world.querySelector('.log-rail')!.scrollTop = rail
  $('logMode').onchange = (e) => {
    logFilter.show = (e.target as HTMLSelectElement).value
    redrawLog()
    $('logMode').focus({ preventScroll: true })
  }
  if (logLocate) locateEvent(logLocate)
  else $('logEvents').scrollTop = scroll
  logLocate = ''
}
function redrawLog(reset = false) {
  const key = logFocus || $('logEvents')?.querySelector<HTMLElement>('[aria-current=true]')?.dataset.key
  if (reset) logFilter = { ...logDefault }
  logLocate = key || 'start'
  toolbar()
  drawLog()
}
function logCallLink(j: number, extra = '') {
  const other = graph!.log!.calls[j]
  return `<button class="log-link" data-action="logEvent:call:${j}">
    <span>${callNo(j)}</span>${textCut(callFrom(other) + ' → ' + callTo(other))}<small>${extra || stamp(other.at)}</small></button>`
}
function inspectLog(close: string) {
  const [type, index, n] = logFocus.split(':')
  const g = graph!,
    log = g.log!,
    item = node(g.selected),
    i = Number(index)
  if (type === 'round') {
    const s = log.sessions[i],
      r = s.rounds[Number(n)]
    const matches = (location?: [number, number]) => location?.[0] === i && location[1] === Number(n)
    const linked = log.calls.flatMap((c, j) =>
      matches(c.sourceTurn) || matches(c.targetTurn) ? [logCallLink(j)] : []
    )
    $('tabs').innerHTML = '<strong>' + t('wfTurn') + '</strong>' + close
    inspector.innerHTML =
      '<div class="row">' +
      pill(logSessionLabel(s), 'blue') +
      state({ status: r.state }) +
      '</div>' +
      '<h2>' +
      sessionTurnName([i, Number(n)]) +
      ' · ' +
      esc(s.title || s.owner) +
      '</h2>' +
      dl(
        [
          ['wfOwner', s.owner],
          ['wfWhen', windowText(r)],
          ['wfChatId', s.sid]
        ],
        true
      ) +
      '<div class="row">' +
      btn('logJump:' + i, t('wfJump') + ' ↗') +
      btn('logEvent:made', item.uid ? t('wfViewItem') : t('wfDetail')) +
      '</div>' +
      (r.received ? p(ui.t('wfRoundInbox', { count: r.received })) : '') +
      (r.items.length ? p(r.items.map((id) => '#' + id).join(' · ')) : '') +
      (r.events.length
        ? section('wfTurnActions', p(r.events.map((e) => t(turnEvents[e])).join(' · ')))
        : '') +
      (r.shared ? p(t('wfSharedTurn')) : '') +
      (r.missing ? p(t('wfOrphanNote')) : '') +
      (linked.length ? section('wfRoundCalls', linked.join('')) : '')
  } else {
    const c = log.calls[i],
      timing = times[i]
    const trace = c.traceIndex != null ? g.trace?.entries[c.traceIndex] : undefined
    const overlap = (j: number) => {
      const other = log.calls[j]
      const a = { start: c.at, end: c.end! }
      const b = { start: other.at, end: other.end! }
      const time = Math.min(a.end, b.end) - Math.max(a.start, b.start)
      return logCallLink(j, time < 1000 ? t('wfLessSecond') : ui.duration(time))
    }
    const peers = timing.pending.filter((j) => !timing.parallel.includes(j) && !timing.nested.includes(j))
    const kids = log.calls.flatMap((v, j) => (v.parentCall === i ? [logCallLink(j)] : []))
    const endpoint = (side: 'source' | 'target') => {
      const sid = side === 'source' ? c.sourceSid : c.targetSid
      const bot = side === 'source' ? c.sourceBot : c.targetBot
      if (!sid || !bot) return ''
      return btn(
        'logPeer:' + i + ':' + side,
        (side === 'source' ? callFrom(c) : callTo(c)) + ' ↗',
        'title="' + t('wfJump') + '"'
      )
    }
    $('tabs').innerHTML = '<strong>' + t('wfLogDetails') + ' · ' + callNo(i) + '</strong>' + close
    inspector.innerHTML = `<div class="row">${attribution(c)}${logTiming(i)}${state({ status: c.outcome || 'unknown' })}</div>
      <h2>${esc(callFrom(c))} → ${esc(callTo(c))}</h2>
      <div class="row log-details-actions">${logButtons(i)}${btn('logLocate:call:' + i, t('wfLocateCall'))}
      ${c.end && (c.reply || c.outcome === 'answered') ? btn('logLocate:answer:' + i, t('wfLocateReply')) : ''}</div>
      ${trace?.subject ? p(trace.subject) : ''}${turnLinksFor(c)}
      ${dl([
        ['wfType', t(edgeLabels[c.kind as Edge['kind']] || 'wfMessage')],
        ['wfRequestAt', stamp(c.at)],
        ['wfReceivedAt', c.processing ? c.processing.map(windowText).join(' · ') : t('wfUnknownTiming')],
        [
          c.endSource === 'outcome'
            ? 'wfResultAt'
            : c.endSource === 'reply'
              ? 'wfReplyAt'
              : c.endSource === 'delivery'
                ? 'wfArrivalAt'
                : 'wfClosedAt',
          stamp(c.end || 0)
        ]
      ])}
      <div class="row log-endpoints">${endpoint('source')}${endpoint('target')}
        ${btn('logEvent:made', item.uid ? t('wfViewItem') + ' #' + item.number : t('wfDetail'))}</div>
      ${c.scope === 'shared' ? p(t('wfSharedNote')) : c.scope === 'chat' && item.uid ? p(t('wfSessionCallHint')) : ''}
      ${c.batched ? p(t('wfBatchTiming')) : ''}
      ${c.parentCall != null ? section('wfFromCall', logCallLink(c.parentCall)) : ''}
      ${kids.length ? section('wfNextCall', kids.join('')) : ''}
      ${
        timing.parallel.length
          ? section('wfConcurrent', p(t('wfParallelInfo')) + parallelChart(i, timing.parallel))
          : c.processing && !timing.nested.length
            ? p(t('wfNoOverlap'))
            : ''
      }
      ${timing.nested.length ? section('wfNestedTime', p(t('wfNestedHint')) + parallelChart(i, timing.nested)) : ''}
      ${peers.length ? section('wfOverlapping', p(t('wfPendingInfo')) + peers.map(overlap).join('')) : ''}
      ${timing.ties.length ? section('wfSameSecond', p(t('wfTieNote')) + timing.ties.map((j) => logCallLink(j)).join('')) : ''}
      ${trace ? callSteps(trace) : ''}`
  }
  inspector.scrollTop = 0
}

function draw() {
  if (!graph) return
  positions.clear()
  cables = []
  view.classList.toggle('log-open', logOpen())
  world.classList.toggle('log-world', logOpen())
  if (logOpen()) return drawLog()
  if (historyMode) return drawTurns(graph.turns!)
  const nodes = subset(graph),
    ids = new Set(nodes.map((n) => n.id))
  if (!nodes.length) {
    world.innerHTML =
      '<div class="hint no-nodes">' + t('wfNoNodes') + btn('clearFilters', t('wfClear')) + '</div>'
    $('tabs').innerHTML =
      '<strong>' +
      t('wfFilters') +
      '</strong>' +
      btn('inspector', '×', `aria-label="${t('wfHideInspector')}"`)
    inspector.innerHTML = p(t('wfNoNodes')) + btn('clearFilters', t('wfClear'))
    width = 240
    height = 60
    left = top = 0
    return
  }
  const noResults = world.querySelector('.no-nodes')
  // A verified reply belongs on the same connection as its request. Each
  // round remains individually selectable in the inspector.
  const paired = new Set(graph.trace?.entries.filter((e) => e.edge && e.returnEdge).map((e) => e.returnEdge))
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && !paired.has(e.id))
  if (noResults || !ids.has(current) || (selectedEdge && !edges.some((e) => e.id === selectedEdge))) {
    if (!ids.has(current)) current = nodes[0].id
    selectedEdge = ''
    tab = 'detail'
    inspect()
  }
  const level = workflowColumns(ids, edges, graph.origin)
  const layers = new Map<number, NodeData[]>()
  type Sockets = Map<Edge['kind'], { id: number; html: string }>
  const ports = new Map<string, { inputs: Sockets; outputs: Sockets }>()
  for (const n of nodes) {
    const d = level.get(n.id)!
    if (!layers.has(d)) layers.set(d, [])
    layers.get(d)!.push(n)
    ports.set(n.id, { inputs: new Map(), outputs: new Map() })
  }
  const pairs = new Map<string, Edge[]>()
  for (const e of edges) {
    const key = roundGroup(e)
    if (!pairs.has(key)) pairs.set(key, [])
    pairs.get(key)!.push(e)
  }
  const groups = [...pairs.values()].map((group, index) => {
    const edge = group.find((e) => e.id === selectedEdge) || group[0]
    const kind = edge.kind,
      tone = tones[kind]
    function port(input: boolean) {
      const sockets = input ? ports.get(edge.to)!.inputs : ports.get(edge.from)!.outputs
      const existing = sockets.get(kind)
      if (existing) return existing.id
      const label = node(input ? edge.to : edge.from).context ? '' : t(portLabels[kind][input ? 0 : 1])
      const html = `<span class="port">${label}<i class="socket ${tone}" data-${input ? 'in' : 'out'}="${index}"></i></span>`
      sockets.set(kind, { id: index, html })
      return index
    }
    return { edge, tone, inputId: port(true), outputId: port(false), pill: edgePill(group, edge) }
  })
  const portHTML = (sockets: Sockets) => [...sockets.values()].map((s) => s.html)
  world.style.transform = 'none'
  world.innerHTML =
    '<svg width="1" height="1" aria-hidden="true">' +
    groups
      .map(
        ({ edge, inputId, outputId }) =>
          `<path class="cable ${edge.kind === 'shared' ? 'shared' : ''} ${edge.id === selectedEdge ? 'selected' : ''}" data-output="${outputId}" data-input="${inputId}"/><path class="cable-hit"/>`
      )
      .join('') +
    '</svg>' +
    groups.map((g) => g.pill).join('') +
    nodes
      .map((n) => {
        const p = ports.get(n.id)!
        return card(n, portHTML(p.inputs), portHTML(p.outputs))
      })
      .join('')
  const cards = world.querySelectorAll<HTMLElement>('.node')
  const boxes = new Map(
    nodes.map((n, i) => [n.id, { el: cards[i], width: cards[i].offsetWidth, height: cards[i].offsetHeight }])
  )
  const controls = world.querySelectorAll<HTMLElement>('.edge')
  const paths = world.querySelectorAll<SVGPathElement>('path.cable')
  cables = groups.map(({ edge, tone, inputId, outputId }, i) => {
    const control = controls[i],
      path = paths[i],
      hit = path.nextElementSibling as SVGPathElement
    hit.onclick = () => void action('edge:' + edge.id).catch(() => notify())
    const input = world.querySelector<HTMLElement>(`[data-in="${inputId}"]`)!
    const output = world.querySelector<HTMLElement>(`[data-out="${outputId}"]`)!
    const highlight = (on: boolean) => {
      for (const el of [path, input, output, control]) el.classList.toggle('hover', on)
    }
    for (const el of [hit, control]) {
      el.onpointerenter = () => highlight(true)
      el.onpointerleave = () => highlight(false)
    }
    return {
      edge,
      tone,
      path,
      hit,
      control,
      labelWidth: control.offsetWidth,
      labelHeight: control.offsetHeight,
      input: socketOffset(input),
      output: socketOffset(output)
    }
  })
  const columnGap = Math.max(142, ...cables.map((c) => c.labelWidth + 40))
  for (const [d, list] of layers) {
    const gap = list.every((n) => n.context) ? 20 : 48
    let y = -list.reduce((h, n) => h + boxes.get(n.id)!.height + gap, -gap) / 2
    for (const n of list) {
      const box = boxes.get(n.id)!,
        offset = manualOffsets.get(n.id)
      place(n.id, { ...box, x: d * (box.width + columnGap) + (offset?.dx || 0), y: y + (offset?.dy || 0) })
      y += box.height + gap
    }
  }
  route()
  paint()
}
inspector.addEventListener('change', (event) => {
  const select = event.target as HTMLSelectElement
  if (select.hasAttribute('data-round')) void action('edge:' + select.value).catch(() => notify())
})

const jumpBtn = (n: NodeData) => (n?.bot ? btn('jump:' + n.id, t('wfJump') + ' ↗') : '')
function messageType(m: Mail) {
  const link = graph!.edges.find((e) => e.mail === m.id)
  return t(link ? edgeLabels[link.kind] : m.type === 'status' ? 'wfStatusUpdate' : 'wfMessage')
}
function messages(list: Mail[]) {
  return list
    .map(
      (m) => `<button class="message" data-action="prompt:${esc(m.id)}">
    <small>${stamp(m.at)} · ${messageType(m)}</small>
    <strong>${esc(owner(node(m.from)))} → ${esc(owner(node(m.to)))}</strong>
    <span class="cut">${esc(m.subject || t('wfNoSummary'))}</span></button>`
    )
    .join('')
}
function messageActions(e: TraceEntry, index: number) {
  const prompt = e.prompt
    ? btn('letter:' + index + ':prompt', t(e.kind === 'reply' ? 'wfReply' : 'wfCallPrompt'), 'class="accent"')
    : '<small>' + t('wfRequestMissing') + '</small>'
  const reply = e.reply
    ? btn('letter:' + index + ':reply', t('wfCallReply'))
    : e.outcome === 'answered' && e.kind !== 'reply'
      ? '<small>' + t('wfAnswerMissing') + '</small>'
      : ''
  return '<div class="row">' + prompt + reply + '</div>'
}

const stepLabels: Record<TraceStep['kind'], Key> = {
  script: 'wfCodeFile',
  inline: 'wfInlineCode',
  lint: 'wfLint',
  test: 'wfTest',
  check: 'wfCheck',
  lookup: 'wfQuery',
  tool: 'wfTool',
  other: 'wfUnclassified'
}
function callSteps(e: TraceEntry) {
  const hint =
    e.association === 'shared' ? 'wfSharedHint' : e.association === 'chain' ? 'wfAssociationHint' : undefined
  const note = hint ? '<p class="dim">' + t(hint) + '</p>' : ''
  if (!e.steps.length) return note
  const items = e.steps.map((step) => {
    const rules = step.rules?.map((r) => `<div class="row">${esc(r.name)} ${badge(r.result)}</div>`).join('')
    return `<li><div class="row">
      ${pill(t(step.compound ? 'wfCompound' : stepLabels[step.kind]), step.kind === 'lint' ? 'amber' : 'blue')}
      ${step.receipt ? pill(t('wfFlowReceipt')) : ''}${step.at ? '<time>' + ui.clock(step.at) + '</time>' : ''}
      ${badge(step.result)}</div>
      <div class="row">${esc(step.name)}
        ${step.exit != null ? '<small>' + t('wfExit') + ' ' + step.exit + '</small>' : ''}
      </div>${rules || ''}</li>`
  })
  return (
    note +
    `<details class="call-steps">
    <summary>${ui.t('wfCallSteps', { count: items.length })}</summary>
    <p class="dim">${t('wfEvidenceHint')}</p><ol>${items.join('')}</ol></details>`
  )
}
function roundDetails(e: Edge) {
  const group = graph!.edges.filter((link) => roundGroup(link) === roundGroup(e))
  const index = group.indexOf(e)
  const time = roundTime(e)
  const original = linkedMail(e)
  const traceIndex =
    graph!.trace?.entries.findIndex((entry) => entry.edge === e.id || entry.returnEdge === e.id) ?? -1
  const entry = graph!.trace?.entries[traceIndex]
  const summary = roundSummary(e)
  const different = original?.subject && original.subject !== summary && !summary.startsWith(original.subject)
  const multi = group.length > 1
  const options = multi
    ? `<select data-round aria-label="${t('wfRound')}">${group
        .map((link, i) => {
          const at = roundTime(link)
          return option(
            link.id,
            [roundNumber(i + 1), at ? stamp(at) : t(edgeLabels[link.kind])].join(' · '),
            link === e
          )
        })
        .join('')}</select>`
    : ''
  const rows = multi
    ? section(
        'wfRounds',
        `<div class="round-list">${group
          .map((link, i) => {
            const at = roundTime(link)
            return `<button class="round-entry" data-action="edge:${esc(link.id)}" aria-current="${link === e}">
      <span class="row"><strong>${roundNumber(i + 1)}</strong>
      ${at ? '<time>' + stamp(at) + '</time>' : ''}${link.outcome ? state({ status: link.outcome }) : ''}</span>
      <span class="cut">${esc(roundSummary(link) || t('wfNoSummary'))}</span></button>`
          })
          .join('')}</div>`
      )
    : ''
  return `<div class="round-route">${esc(roundRoute(e))}</div>
    ${options}
    <section class="panel round-focus" aria-live="polite" aria-atomic="true">
      <div class="row">${pill(t(edgeLabels[e.kind]), tones[e.kind])}
        ${multi ? '<strong>' + roundNumber(index + 1) + '</strong>' : ''}
        ${e.outcome ? state({ status: e.outcome }) : ''}
        ${time ? '<time>' + stamp(time) + '</time>' : ''}
      </div>
      ${different ? '<strong>' + esc(original.subject) + '</strong>' : ''}
      ${summary ? p(summary) : ''}
      ${
        entry && (entry.prompt || entry.reply)
          ? messageActions(entry, traceIndex)
          : original
            ? btn('prompt:' + original.id, t('wfPrompt'), 'class="accent"')
            : '<small>' + t(summary ? 'wfNoOriginal' : 'wfNoMessage') + '</small>'
      }
      ${entry ? callSteps(entry) : ''}
    </section>${rows}
    <div class="endpoints">${[...new Set([e.from, e.to])]
      .map(
        (id) =>
          `<button class="endpoint" data-action="node:${esc(id)}"><span class="cut">${esc(owner(node(id)))}</span>
        <span>${t('wfViewNode')} ›</span></button>`
      )
      .join('')}</div>`
}
function otherItemsInRound(round: number) {
  const items = graph!.activity?.related.flatMap((item, i) =>
    item.rounds.includes(round)
      ? [btn('relatedItem:' + i, '#' + item.number, 'title="' + esc(item.title) + '"')]
      : []
  )
  return items?.length
    ? '<div class="row activity-items"><small>' + t('wfAlsoUpdated') + '</small>' + items.join('') + '</div>'
    : ''
}
function sharedCalls(calls: SharedCall[]) {
  if (!calls.length) return ''
  return (
    '<p class="dim">' +
    t('wfSharedNote') +
    ' ' +
    t('wfSharedOpen') +
    '</p>' +
    calls
      .map((c) => {
        const others = graph!
          .activity!.related.filter((r) => r.rounds.includes(c.round))
          .map((r) => '#' + r.number)
        return `<button class="message activity-link" data-action="sharedCall:${graph!.activity!.calls.indexOf(c)}">
      <span class="row">${pill(t(edgeLabels[c.kind]), tones[c.kind])}<time>${stamp(c.at)}</time>
      <small>${roundNumber(c.round)}</small></span>
      <span>${esc(callRoute(c))} ›</span>
      ${others.length ? '<small>' + t('wfAlsoUpdated') + ' · ' + esc(others.join(' ')) + '</small>' : ''}</button>`
      })
      .join('')
  )
}
function relatedItems() {
  return (
    '<p class="dim">' +
    t('wfRelatedNote') +
    '</p>' +
    graph!
      .activity!.related.map(
        (item, i) => `<button class="message activity-link" data-action="relatedItem:${i}">
      <span class="row">${pill('#' + item.number, 'blue')}<small>${ui.t('wfAlongsideCount', { count: item.rounds.length })}</small></span>
      <span class="cut">${esc(item.title)}</span></button>`
      )
      .join('')
  )
}
function activityDetails() {
  const g = graph!,
    a = g.activity
  if (logOpen()) {
    const { sessions, calls } = g.log!
    const creator = sessions.findIndex((s) => s.creator)
    const session = creator >= 0 ? sessions[creator] : undefined
    const missing = sessions.reduce((n, s) => n + s.rounds.filter((r) => r.missing).length, 0)
    return (
      '<div class="activity-details">' +
      (session
        ? section(
            'wfCreator',
            p(session.owner + ' · ' + (session.title || short(session.sid))) +
              btn('logJump:' + creator, t('wfOpenCreator') + ' ↗')
          )
        : p(t('wfCreatorUnknown'))) +
      section(
        'wfRecord',
        '<div class="row">' +
          btn('logRelated', t('wfRelevant') + ' · ' + calls.filter(isRelated).length) +
          btn('logAll', t('wfRecordAll')) +
          '</div>'
      ) +
      p(t('wfLogNote')) +
      (missing ? p(ui.t('wfPartialHistory', { count: missing })) : '') +
      (g.gaps.length ? p(t('wfLogGap')) : '') +
      '</div>'
    )
  }
  const noCalls = !g.edges.some((e) => e.kind !== 'shared' && e.kind !== 'created')
  const note = noCalls ? '<p class="dim">' + t('wfNoCollaboration') + '</p>' : ''
  const session = a?.previous
  const history = session
    ? '<div class="row">' +
      pill(ui.t('wfEarlierActivity', { count: session.count }), 'indigo') +
      pill(ui.t('wfCurrentActivity', { count: g.turns!.length - session.count }), 'blue') +
      '</div>' +
      (session.missing
        ? '<p class="dim">' + ui.t('wfPartialHistory', { count: session.missing }) + '</p>'
        : '')
    : ''
  const links = a
    ? (a.calls.length
        ? `<details><summary>${t('wfSharedCalls')} · ${a.calls.length}</summary>${sharedCalls(a.calls)}</details>`
        : '') +
      (a.related.length
        ? `<details><summary>${t('wfAlsoUpdated')} · ${a.related.length}</summary>${relatedItems()}</details>`
        : '')
    : ''
  return note || history || links ? '<div class="activity-details">' + history + note + links + '</div>' : ''
}
function inspectContext(n: NodeData, close: string) {
  const g = graph!,
    item = node(g.selected)
  const title = n.context === 'partner' ? t('wfSharedCalls') : contextName(n)
  $('tabs').innerHTML = '<strong>' + title + '</strong>' + close
  inspector.innerHTML =
    n.context === 'creator'
      ? '<h2>' +
        esc(owner(n)) +
        '</h2>' +
        dl(
          [
            ['wfCreatedAt', stamp(n.start)],
            ['wfChatId', n.sid]
          ],
          true
        ) +
        '<div class="row">' +
        jumpBtn(n) +
        btn('node:' + item.id, t('wfViewItem') + ' #' + item.number) +
        '</div>' +
        activityDetails()
      : n.context === 'related'
        ? relatedItems()
        : '<h2>' + esc(owner(n)) + '</h2>' + sharedCalls(callsFor(n))
  inspector.scrollTop = 0
}
function details(n: NodeData) {
  const all = related(n.id),
    received = all.filter((m) => m.to === n.id),
    sent = all.filter((m) => m.from === n.id)
  const downstream = sent.find(
    (m) => !m.reply && threadFor(graph!, m).some((x) => x.to === n.id && !x.reply && x.at <= m.at)
  )
  const upstream = received.find((m) => !m.reply)
  const request = n.request || upstream?.subject || ''
  const ids: [Key, string][] = [
    ['wfChatId', n.sid],
    ['wfJobId', n.task || ''],
    ['wfRun', n.run === 'run_unbound' ? '' : n.run || ''],
    ['wfDispatchId', n.dispatch || '']
  ]
  const source = n.source?.split(' · ') || []
  const name = owner(n)
  const latest = graph!.selected === n.id ? graph!.turns?.at(-1)?.start : 0
  const times: [Key, string][] =
    role(n) === 'item'
      ? [
          ['wfCreatedAt', stamp(n.start)],
          ['wfLatestTurn', stamp(latest || 0)],
          ['wfClosedAt', stamp(n.end)]
        ]
      : [['wfWhen', windowText(n)]]
  const meta = ids.some(([, v]) => v) || n.source
  return (
    '<div class="node-info">' +
    dl([['wfOwner', name], ...times]) +
    '<div class="row">' +
    (logOpen() &&
    n.id === graph!.selected &&
    graph!.log!.sessions.some((s) => s.current && s.sid === n.sid && !s.creator)
      ? btn('jump:' + n.id, t('wfOpenCurrent') + ' ↗')
      : jumpBtn(n)) +
    (!historyMode && n.id === graph!.selected && graph!.turns?.length
      ? btn('history', ui.t('wfItemLog', { count: graph!.turns.length }))
      : '') +
    (n.uid && graph!.selected !== n.id ? btn('open:' + n.id, t('wfView')) : '') +
    '</div></div>' +
    (n.id === graph!.selected && role(n) === 'item' ? activityDetails() : '') +
    (request && request.trim() !== n.title.trim() ? section('wfRequest', p(request)) : '') +
    (upstream && downstream ? btn('delta:' + downstream.id, t('wfDelta'), 'class="compare"') : '') +
    (n.input && !['[]', '{}'].includes(n.input.trim()) ? section('wfInput', p(n.input)) : '') +
    (n.output && n.output !== request ? section('wfOutput', p(n.output)) : '') +
    (received.length ? section('wfReceived', messages(received)) : '') +
    (sent.length ? section('wfSent', messages(sent)) : '') +
    (meta
      ? `<details class="metadata"><summary>${t('wfMetadata')}</summary>
      ${dl(ids, true)}
      ${n.source ? `<small title="${esc(n.source)}">${t('wfSource')} · ${esc(source.map(short).join(' · '))}</small>` : ''}
    </details>`
      : '')
  )
}
function evidence(n: NodeData) {
  const missing = !n.evidence.some((e) => e.source === 'machine' && e.ref.startsWith('receipt'))
  const records = n.evidence.filter((e) => e.source !== 'unknown')
  return (
    (missing ? '<div class="hint">' + t(records.length ? 'wfGap' : 'wfNoChecks') + '</div>' : '') +
    '<details class="panel"><summary>' +
    t('wfDrop') +
    '</summary>' +
    p(graph!.receiptDir) +
    '<code>' +
    esc(JSON.stringify({ node: n.id, script: '…', revision: '…', args: [], rules: [] })) +
    '</code></details>' +
    records
      .map(
        (e) =>
          '<div class="panel"><div class="row">' +
          badge(e.source) +
          badge(e.result) +
          '</div>' +
          (e.note ? p(e.note) : '') +
          dl([
            ['wfScript', e.script || ''],
            ['wfRevision', e.revision || ''],
            ['wfArgs', e.args || ''],
            ['wfExit', String(e.exit ?? '—')],
            ['wfSource', e.ref]
          ]) +
          (e.rules.length
            ? section(
                'wfChecks',
                '<table>' +
                  e.rules
                    .map((r) => '<tr><td>' + esc(r.name) + '</td><td>' + badge(r.result) + '</td></tr>')
                    .join('') +
                  '</table>'
              )
            : '') +
          '</div>'
      )
      .join('')
  )
}
let scope: 'line' | 'task' = 'task',
  draftTicket = 0
type Edit = { checks: Check[]; undo: Check[][]; versions: Version[]; compare: boolean }
const edits = new Map<string, Edit>()
let edit: Edit | undefined
const scopeId = () => (scope === 'task' ? current : graph!.line)
function inspect() {
  if (!graph) return
  const n = node()
  const selected = edge()
  const close = btn('inspector', '×', `aria-label="${t('wfHideInspector')}"`)
  if (logOpen() && logFocus && tab === 'detail') return inspectLog(close)
  if (selectedTurn >= 0 && historyMode) return inspectTurn(graph.turns!, close)
  if (n.context) return inspectContext(n, close)
  if (selected && tab === 'detail') {
    $('tabs').innerHTML = '<strong>' + t('wfConversation') + '</strong>' + close
    inspector.innerHTML = roundDetails(selected)
    inspector.scrollTop = 0
    scrollToRound()
    return
  }
  const tabs: [string, Key][] = [['detail', 'wfDetail']]
  if (n.uid || n.evidence.some((entry) => entry.source !== 'unknown')) tabs.push(['code', 'wfCode'])
  if (n.uid) tabs.push(['draft', 'wfDraft'])
  $('tabs').innerHTML =
    tabs.map(([name, label]) => btn(name, t(label), 'aria-pressed="' + (tab === name) + '"')).join('') + close
  inspector.innerHTML =
    '<div class="row">' +
    state(n) +
    pill(task(n)) +
    (tab === 'draft' && n.uid ? pill(t('wfUnapplied'), 'amber') : '') +
    '</div><h2>' +
    esc(n.title) +
    '</h2>' +
    (tab === 'detail'
      ? details(n)
      : tab === 'code'
        ? evidence(n)
        : '<div id="draft">' + t('wfLoading') + '</div>')
  inspector.scrollTop = 0
  if (tab === 'draft') void startDraft()
}
async function startDraft() {
  const ticket = ++draftTicket,
    id = scopeId(),
    key = scope + '.' + id
  edit = undefined
  if (!node(id)?.uid) {
    $('draft').textContent = t('wfDraftItem')
    return
  }
  try {
    let value = edits.get(key)
    if (!value) {
      const versions = await orca.plugin.request('attendance.workflowDraft', { scope, id })
      const checks =
        versions.at(-1)?.checks ||
        [...new Set(node(id).evidence.flatMap((e) => e.rules.map((r) => r.name)))]
          .slice(0, 40)
          .filter((name) => name.length <= 80)
          .map((name) => ({ name, mode: 'warn' as const }))
      value = { checks, versions, undo: [], compare: false }
      edits.set(key, value)
    }
    if (ticket !== draftTicket || !$('draft')) return
    edit = value
    drawDraft()
  } catch {
    if ($('draft')) $('draft').textContent = t('wfError')
  }
}
function choices(mode: string, advisory = false) {
  return (
    option('warn', t('wfAdvisory'), mode === 'warn') +
    '<option value="block" ' +
    disabled(advisory) +
    (mode === 'block' ? ' selected' : '') +
    '>' +
    t('wfGate') +
    '</option>'
  )
}
function drawDraft() {
  if (!edit || !$('draft')) return
  const { checks, versions, undo, compare } = edit
  $('draft').innerHTML =
    sel(
      'scope',
      'wfScope',
      option('task', t('wfScopeNode'), scope === 'task') + option('line', t('wfScopeRoot'), scope === 'line')
    ) +
    ' ' +
    pill(task(node(scopeId()))) +
    '<div class="hint">' +
    t('wfHelp') +
    '</div>' +
    checks
      .map(
        (c, i) =>
          '<div class="row rule"><strong>' +
          esc(c.name) +
          '</strong><select data-mode="' +
          i +
          '">' +
          choices(c.mode, subjective(c.name)) +
          '</select>' +
          btn('remove:' + i, '×', 'title="' + t('wfRemove') + '"') +
          '</div>'
      )
      .join('') +
    '<form class="panel" id="new" autocomplete="off"><div class="row"><input required maxlength="80" id="name" placeholder="' +
    t('wfName') +
    '"><select id="mode">' +
    choices('warn') +
    '</select></div>' +
    '<p class="dim" id="guard">' +
    t('wfSubjective') +
    '</p><button>' +
    t('wfAdd') +
    ' ＋</button></form>' +
    '<div class="row">' +
    btn('undo', t('wfUndo'), disabled(!undo.length)) +
    btn('save', t('wfSave'), 'class="accent"') +
    btn('simulate', t('wfSim'), disabled(!checks.length)) +
    '</div>' +
    (compare
      ? '<table id="comparison"><tr><th>' +
        t('wfChecks') +
        '</th><th>' +
        t('wfActual') +
        '</th><th>' +
        t('wfSimulation') +
        '</th></tr>' +
        simulate(checks, node().evidence)
          .map(
            (r) =>
              '<tr><td>' +
              esc(r.name) +
              '</td><td>' +
              badge(r.actual) +
              '</td><td>' +
              badge(r.simulated as keyof typeof codeLabels) +
              '</td></tr>'
          )
          .join('') +
        '</table><small>' +
        t('wfNoRule') +
        ' → ' +
        t('wfUnknown') +
        '</small>'
      : '') +
    section(
      'wfHistory',
      [...versions]
        .reverse()
        .map(
          (v) =>
            '<div class="row rule"><b>v' +
            v.v +
            '</b><small>' +
            stamp(v.at) +
            ' · +' +
            v.added +
            ' −' +
            v.removed +
            ' Δ' +
            v.changed +
            '</small>' +
            btn('restore:' + v.v, t('wfRestore'), 'class="push"') +
            '</div>'
        )
        .join('') || '—'
    )
  const name = $('name') as HTMLInputElement,
    mode = $('mode') as HTMLSelectElement
  name.oninput = () => {
    const guard = subjective(name.value)
    if (guard) mode.value = 'warn'
    mode.options[1].disabled = guard
    $('guard').classList.toggle('amber', guard)
  }
  $('new').onsubmit = (e) => {
    e.preventDefault()
    change([...checks, { name: name.value.trim(), mode: mode.value as Check['mode'] }])
  }
  $('draft').onchange = (e) => {
    const s = e.target as HTMLSelectElement
    if (s.id === 'scope') {
      scope = s.value === 'line' ? 'line' : 'task'
      void startDraft()
    }
    if (s.dataset.mode)
      change(
        checks.map((c, i) => (String(i) === s.dataset.mode ? { ...c, mode: s.value as Check['mode'] } : c))
      )
  }
}
function change(next: Check[]) {
  const invalidStyle = next.some((c) => subjective(c.name) && c.mode === 'block')
  if (!validChecks(next)) {
    notify(invalidStyle ? 'wfSubjective' : 'wfError')
    return
  }
  edit!.undo.push(edit!.checks)
  edit!.checks = next
  drawDraft()
}
async function save() {
  const pending = edit!
  pending.versions = await orca.plugin.request('attendance.workflowDraft', {
    scope,
    id: scopeId(),
    base: pending.versions.at(-1)?.v || 0,
    checks: pending.checks
  })
  if (pending === edit) drawDraft()
}

// Reader state is discarded on close/retarget. Bodies are never copied into a
// graph, preference, version snapshot, HTML template or navigation parameter.
let letter: Letter | undefined,
  active: Mail | undefined,
  readerTicket = 0,
  markIndex = 0
function closeReader() {
  readerTicket++
  letter = undefined
  active = undefined
  reader.hidden = true
  reader.replaceChildren()
}
const chronology = () => threadFor(graph!, active!)
const stateKeys = {
  complete: 'wfComplete',
  partial: 'wfPartial',
  summary: 'wfSummary',
  unavailable: 'wfMissing'
} as const
const origins = {
  delivery: 'wfDeliveredCopy',
  mail: 'wfMailCopy',
  task: 'wfTaskCopy',
  request: 'wfSummaryCopy'
} as const
function readerTools(result: Letter, title: Key) {
  return (
    '<nav><strong>' +
    t(title) +
    '</strong>' +
    pill(t(stateKeys[result.state]), result.state === 'complete' ? 'green' : 'amber') +
    pill(ui.t('wfMasked', { count: result.redacted }), result.redacted ? 'amber' : 'dim') +
    btn('wide', t(reader.classList.contains('wide') ? 'wfNarrow' : 'wfWide'), 'class="push"') +
    btn('close', '×', 'aria-label="' + t('wfClose') + '"') +
    '</nav>'
  )
}
function readerSearch(result: Letter) {
  return (
    '<nav><input id="search" placeholder="' +
    t('wfSearch') +
    '"><output id="count">0 / 0</output>' +
    btn('up', '↑') +
    btn('down', '↓') +
    btn('copy', t('wfCopy'), disabled(!result.body)) +
    '</nav>'
  )
}
// Stay in the user's current filter when stepping through calls. Load only
// the chosen side, and only after a click on a specific numbered button.
function adjacentLetters(index: number, side: 'prompt' | 'reply') {
  const visible = Array.from(world.querySelectorAll<HTMLElement>('.event-call'), (el) =>
    Number(el.dataset.key?.split(':')[1])
  ).filter((i) => graph!.log!.calls[i]?.[side])
  const at = visible.indexOf(index)
  if (at < 0) return ''
  const before = visible[at - 1],
    after = visible[at + 1]
  const choice = (i: number, prev: boolean) =>
    btn(
      'logLetter:' + i + ':' + side,
      prev ? '‹ ' + callNo(i) : callNo(i) + ' ›',
      'title="' + t(side === 'prompt' ? 'wfCallPrompt' : 'wfCallReply') + '"'
    )
  return (before != null ? choice(before, true) : '') + (after != null ? choice(after, false) : '')
}
async function readTrace(index: number, side: 'prompt' | 'reply', session = false) {
  const entries = session ? graph?.log?.calls : graph?.trace?.entries
  const e = entries?.[index]
  const id = e?.[side]
  if (!e || !id || !entries) return
  if (session && logOpen() && logFocus !== 'call:' + index) {
    const key = 'call:' + index
    const selected = logFind(key)
    if (selected) {
      if (!reader.hidden) locateEvent(key)
      world.querySelector('[data-key][aria-current=true]')?.setAttribute('aria-current', 'false')
      selected.setAttribute('aria-current', 'true')
      logFocus = key
      if (tab === 'detail' && inspectorOpen) inspect()
    }
  }
  const ticket = ++readerTicket
  active = undefined
  letter = undefined
  reader.hidden = false
  reader.innerHTML =
    '<nav>' + t('wfLoading') + btn('close', '×', 'class="push" aria-label="' + t('wfClose') + '"') + '</nav>'
  const result = await orca.plugin
    .request('attendance.workflowMessage', { id, ...(session && { scope: 'session' as const }) })
    .catch(() => ({
      state: 'unavailable' as const,
      body: '',
      attachments: [],
      redacted: 0,
      origin: undefined
    }))
  if (ticket !== readerTicket) return
  letter = result
  const prompt = side === 'prompt'
  const title = prompt && e.kind !== 'reply' ? 'wfCallPrompt' : 'wfReply'
  const prior =
    prompt && e.route && e.at
      ? entries
          .slice(0, index)
          .reduce(
            (previous, p, i) =>
              p.route === e.route && p.kind === e.kind && p.prompt && p.at > 0 && p.at < e.at ? i : previous,
            -1
          )
      : -1
  const workerLabel = (n?: number) => t('wfWorker') + (n ? ' ' + n : '')
  const from = e.parentWorker ? workerLabel(e.parentWorker) : e.from || workerLabel()
  const to = e.to || workerLabel(e.worker)
  const titleRoute = prompt ? from + ' → ' + to : to + ' → ' + from
  const prefix = (session ? 'logLetter:' : 'letter:') + index
  const adjacent = session ? adjacentLetters(index, side) : ''
  const nav =
    (e.prompt
      ? btn(
          prefix + ':prompt',
          t(e.kind === 'reply' ? 'wfReply' : 'wfCallPrompt'),
          `aria-pressed="${prompt}"`
        )
      : '') +
    (e.reply ? btn(prefix + ':reply', t('wfReply'), `aria-pressed="${!prompt}"`) : '') +
    (prior >= 0
      ? btn((session ? 'compareLog:' : 'compareTrace:') + prior + ':' + index, t('wfTraceCompare'))
      : '')
  reader.innerHTML =
    readerTools(result, title) +
    ((e.prompt && e.reply) || prior >= 0 || adjacent ? '<nav>' + nav + adjacent + '</nav>' : '') +
    readerSearch(result) +
    '<article><h2>' +
    (session ? callNo(index) + ' · ' : '') +
    esc(titleRoute) +
    '</h2>' +
    dl([
      ['wfType', t(title)],
      ['wfWhen', (prompt ? e.at : e.end) ? stamp((prompt ? e.at : e.end)!) : ''],
      ['wfSource', result.origin ? t(origins[result.origin]) : ''],
      ['wfFiles', result.attachments.join(' · ')]
    ]) +
    '<div id="diff"></div><pre id="body" class="panel"></pre></article>'
  bindReader(result)
}
async function read(id: string) {
  const ticket = ++readerTicket
  active = mail(id)
  letter = undefined
  reader.hidden = false
  reader.textContent = t('wfLoading')
  const m = active,
    list = chronology(),
    index = list.indexOf(m)
  const result = await orca.plugin.request('attendance.workflowMessage', { id }).catch(() => ({
    state: 'unavailable' as const,
    body: '',
    redacted: 0,
    attachments: []
  }))
  if (ticket !== readerTicket) return
  letter = result
  const a = node(m.from),
    b = node(m.to)
  reader.innerHTML =
    readerTools(result, 'wfReader') +
    '<nav>' +
    btn('previous', t('wfPrev'), disabled(index < 1)) +
    (index + 1) +
    ' / ' +
    list.length +
    btn('next', t('wfNext'), disabled(index >= list.length - 1)) +
    btn('compare', t('wfCompare'), disabled(!previousRound(graph!, m))) +
    btn('source', t('wfLocate')) +
    '</nav>' +
    readerSearch(result) +
    '<article><h2>' +
    esc(m.subject || messageType(m)) +
    '</h2>' +
    dl([
      ['wfSender', owner(a)],
      ['wfReceiver', owner(b)],
      ['wfWhen', stamp(m.at)],
      ['wfType', messageType(m)],
      ['wfTask', [...new Set([a.number, b.number].filter(Boolean))].map((n) => '#' + n).join(' · ')],
      ['wfFiles', result.attachments.join(' · ')]
    ]) +
    '<div id="source" class="hint" hidden>' +
    p('orchestration.db / messages.id · ' + m.id + (m.reply ? ' ↩ ' + m.reply : '')) +
    dl([
      ['wfChatId', [a.sid, b.sid].filter(Boolean).join(' → ')],
      ['wfJobId', m.task],
      ['wfDispatchId', m.dispatch],
      ['wfRun', m.run]
    ]) +
    '<div class="row">' +
    jumpBtn(a) +
    esc(owner(a)) +
    '</div><div class="row">' +
    jumpBtn(b) +
    esc(owner(b)) +
    '</div></div>' +
    '<div id="diff"></div>' +
    section('wfRaw', '<pre id="body" class="panel"></pre>') +
    '</article>'
  bindReader(result)
}
function bindReader(result: Letter) {
  markIndex = 0
  $('body').textContent = result.body || t(stateKeys[result.state])
  $('search').oninput = () => {
    markIndex = 0
    search()
  }
  $('search').onkeydown = (e) => {
    if (e.key === 'Enter') {
      markIndex += e.shiftKey ? -1 : 1
      search()
    }
  }
}
function search() {
  const term = ($('search') as HTMLInputElement).value,
    text = letter!.body
  const el = $('body')
  el.replaceChildren()
  let last = 0
  if (term) {
    const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
    for (const m of text.matchAll(re)) {
      const mark = document.createElement('mark')
      mark.textContent = m[0]
      el.append(text.slice(last, m.index), mark)
      last = m.index! + m[0].length
    }
  }
  el.append(text.slice(last))
  const marks = el.querySelectorAll('mark'),
    count = marks.length
  if (count) {
    markIndex = (markIndex + count) % count
    marks[markIndex].className = 'current'
    marks[markIndex].scrollIntoView({ block: 'center' })
  }
  $('count').textContent = (count ? markIndex + 1 : 0) + ' / ' + count
}
async function compare(before: Mail) {
  if (!before || !active) return
  return compareText(before.id, before.id + ' → ' + active.id)
}
async function compareText(id: string, caption: string, session = false) {
  const ticket = readerTicket
  const prev = await orca.plugin.request('attendance.workflowMessage', {
    id,
    ...(session && { scope: 'session' as const })
  })
  if (ticket !== readerTicket) return
  const el = $('diff')
  el.innerHTML =
    section('wfDelta', p(caption)) +
    (prev.state === 'complete' && letter?.state === 'complete'
      ? '<small>' +
        ui.t('wfMasked', { count: prev.redacted + letter.redacted }) +
        '</small><pre class="diff panel">' +
        lineDiff(prev.body, letter.body)
          .map(
            (d) =>
              '<span class="' +
              (d.sign === '+' ? 'green' : d.sign === '-' ? 'red' : '') +
              '">' +
              d.sign +
              ' ' +
              esc(d.text) +
              '</span>'
          )
          .join('') +
        '</pre>'
      : '<p class="amber">' + t('wfDiffGap') + '</p>')
  el.scrollIntoView({ block: 'start' })
}
async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const field = document.createElement('textarea')
    field.value = text
    document.body.append(field)
    field.select()
    const ok = document.execCommand('copy')
    field.remove()
    if (!ok) throw Error('copy')
  }
  notify('wfCopied')
}
async function action(value: string) {
  const [name, ...args] = value.split(':'),
    id = args.join(':')
  if (name === 'catalog') return setCatalogOpen(!catalogOpen)
  if (name === 'catalogRefresh') return readCatalog(true)
  if (name === 'catalogFilter') {
    catalogFilter = id
    catalogLabels()
    return renderCatalog(true)
  }
  if (name === 'bot' || name === 'emptyBots') {
    const expansion = catalogSearch.value.trim() ? searchExpansion : botExpansion
    expansion.set(id, !groupOpen(id))
    return renderCatalog()
  }
  if (name === 'pick') {
    if (catalogOpen && (innerWidth < 860 || (innerWidth < 1100 && inspectorOpen))) setCatalogOpen(false)
    return load(id)
  }
  if (name === 'choose') return id ? load(target.choices[Number(id)].id) : choose()
  if (name === 'logJump' || name === 'logPeer') {
    const log = graph!.log!
    const c = log.calls[Number(args[0])]
    const target =
      name === 'logPeer'
        ? args[1] === 'source'
          ? { sid: c.sourceSid, bot: c.sourceBot }
          : { sid: c.targetSid, bot: c.targetBot }
        : id === 'upstream'
          ? log.origin
          : log.sessions[Number(id)]
    if (target?.bot && target.sid) {
      const response = await orca.plugin.request('attendance.jump', {
        kind: 'chat',
        botId: target.bot,
        chatId: target.sid
      })
      if (!response.ok) notify()
    }
    return
  }
  if (name === 'logAll' || name === 'logRelated') {
    logFilter = { ...logDefault, show: name === 'logRelated' ? 'item' : '' }
    redrawLog()
    if (innerWidth < 1100 && inspectorOpen) await action('inspector')
    return
  }
  if (name === 'logLocate') {
    const isEvent = !['start', 'end'].includes(id)
    if (isEvent && (!logFind(id) || logCount())) redrawLog(true)
    if (innerWidth < 1100 && inspectorOpen) await action('inspector')
    locateEvent(id)
    world.querySelector('.located')?.classList.remove('located')
    if (isEvent) logFind(id)?.classList.add('located')
    return
  }
  if (name === 'logEvent') {
    const fromInspector = inspector.contains(document.activeElement)
    logFocus = id === 'made' ? '' : id
    tab = 'detail'
    selectedEdge = ''
    current = graph!.selected
    if (!inspectorOpen) await action('inspector')
    if (fromInspector && logFocus) {
      if (!logFind(id)) redrawLog(true)
      locateEvent(id)
    }
    world.querySelector('.located')?.classList.remove('located')
    world.querySelector('[data-key][aria-current=true]')?.setAttribute('aria-current', 'false')
    logFind(id)?.setAttribute('aria-current', 'true')
    inspect()
    return
  }
  if (name === 'letter' || name === 'logLetter')
    return readTrace(Number(args[0]), args[1] === 'reply' ? 'reply' : 'prompt', name === 'logLetter')
  if (name === 'compareTrace' || name === 'compareLog') {
    const session = name === 'compareLog'
    const [before, after] = args.map((n) =>
      session ? graph!.log!.calls[Number(n)] : graph!.trace!.entries[Number(n)]
    )
    if (before.prompt && before.route && before.route === after.route)
      return compareText(before.prompt, stamp(before.at) + ' → ' + stamp(after.at), session)
    return
  }
  if (name === 'history' || name === 'backToCanvas' || name === 'earlier' || name === 'later') {
    const g = graph!
    const total = g.turns?.length || 0
    if (name === 'earlier') turnPage = pageStart(total, turnPage - 1)
    if (name === 'later') turnPage = pageEnd(total)
    historyMode = name !== 'backToCanvas' && total > 0
    showFilters(false)
    selectedTurn = -1
    current = g.selected
    selectedEdge = ''
    tab = 'detail'
    toolbar()
    draw()
    inspect()
    fit(true)
    const focus = name === 'history' ? 'backToCanvas' : name === 'backToCanvas' ? 'history' : name
    document.querySelector<HTMLElement>(`[data-action="${focus}"]:enabled`)?.focus({ preventScroll: true })
    return
  }
  if (name === 'filters') {
    showFilters(filtersPanel.hidden)
    if (!filtersPanel.hidden) $(logOpen() ? 'logSession' : 'line').focus()
    return
  }
  if (name === 'inspector') {
    inspectorOpen = !inspectorOpen
    if (catalogOpen && inspectorOpen && innerWidth < 1100) setCatalogOpen(false)
    aside.hidden = !inspectorOpen
    toolbar()
    fit(true)
    $('inspectorToggle').focus()
    return
  }
  if (name === 'clearFilters') {
    if (logOpen()) return redrawLog(true)
    filter = { ...emptyFilters }
    toolbar()
    draw()
    return fit(true)
  }
  if (name === 'relayout') {
    manualOffsets.clear()
    draw()
    return fit()
  }
  if (name === 'reload') return load(graph!.selected, returnItem)
  if (name === 'returnItem' && returnItem) return load(returnItem.id)
  if (name === 'sharedCall' || name === 'relatedItem') {
    const g = graph!
    const parent = {
      id: g.selected,
      number: node(g.selected).number,
      related: node().context === 'related',
      ref: node().contextCall != null ? g.activity?.calls[node().contextCall!]?.ref : undefined
    }
    if (name === 'sharedCall') {
      const call = g.activity!.calls[Number(id)]
      return load(call.workflow, parent, call.ref)
    }
    return load(g.activity!.related[Number(id)].id, parent)
  }
  if (name === 'open') return load(id)
  if (name === 'browser' && orca.shell?.openExternal) {
    const { id, uid, sid } = node(graph!.selected)
    const { url } = await orca.plugin.request('attendance.workflowBrowser', {
      id,
      uid,
      sid,
      theme: document.documentElement.classList.contains('light') ? 'light' : 'dark',
      locale: orca.locale
    })
    const out = await orca.shell.openExternal(url)
    if (!out?.opened && out?.reason !== 'cancelled') notify()
    return
  }
  if (name === 'jump' || name === 'turnChat') {
    const n = node(name === 'turnChat' ? graph!.selected : id)
    const chatId = name === 'turnChat' ? graph!.turns![selectedTurn].sid : n.sid
    const result = await orca.plugin.request('attendance.jump', {
      kind: chatId ? 'chat' : 'bot',
      botId: n.bot,
      chatId: chatId || ''
    })
    if (!result.ok) notify()
  }
  if (name === 'plus') scale(1.22)
  if (name === 'minus') scale(1 / 1.22)
  if (name === 'fit') fit()
  if (name === 'locate') center()
  if (name === 'expand') {
    const prior = positions.get(id)
    const focus = (document.activeElement as HTMLElement)?.dataset.action === value
    if (expanded.has(id)) expanded.delete(id)
    else expanded.add(id)
    draw()
    const next = positions.get(id)
    if (prior && next) {
      x += (prior.x - next.x) * zoom
      y += (prior.y - next.y) * zoom
      if (expanded.has(id)) {
        const area = canvasArea()
        const nextZoom = Math.min(zoom, area.height / next.height, area.width / next.width)
        x += next.x * (zoom - nextZoom)
        y += next.y * (zoom - nextZoom)
        zoom = nextZoom
        x = Math.max(12 - next.x * zoom, Math.min(x, view.clientWidth - 12 - (next.x + next.width) * zoom))
        y = Math.max(
          area.top - next.y * zoom,
          Math.min(y, area.top + area.height - (next.y + next.height) * zoom)
        )
      }
      paint()
      if (focus) next.el.querySelector('button')?.focus({ preventScroll: true })
    }
  }
  if (name === 'node' || name === 'edge' || name === 'turn') {
    const focused = document.activeElement as HTMLElement | null
    const roundSelect = focused?.matches('[data-round]')
    const keyboardEdge = focused?.matches('.edge-pill:focus-visible')
    const fromInspector = inspector.contains(focused)
    const wasClosed = !inspectorOpen
    const before = historyMode
    const previousPage = turnPage
    selectedTurn = name === 'turn' ? Number(id) : -1
    if (name === 'turn') {
      historyMode = true
      turnPage = pageStart(graph!.turns!.length, selectedTurn)
    } else if (name === 'edge' || id !== graph!.selected) historyMode = false
    if (wasClosed) {
      inspectorOpen = true
      if (catalogOpen && innerWidth < 1100) setCatalogOpen(false)
      aside.hidden = false
    }
    const refit = wasClosed || before !== historyMode || previousPage !== turnPage
    if (refit) toolbar()
    selectedEdge = name === 'edge' ? id : ''
    current = historyMode ? graph!.selected : edge()?.kind === 'created' ? edge()!.from : edge()?.to || id
    tab = 'detail'
    const fromWorld = world.contains(focused)
    draw()
    inspect()
    if (refit) fit(true)
    else if (historyMode && fromInspector) {
      const pos = positions.get(selectedTurn >= 0 ? turnKey(selectedTurn) : current)
      const area = canvasArea()
      if (
        pos &&
        (x + pos.x * zoom < 0 ||
          x + (pos.x + pos.width) * zoom > view.clientWidth ||
          y + pos.y * zoom < area.top ||
          y + (pos.y + pos.height) * zoom > area.top + area.height)
      )
        center()
    }
    if (roundSelect || (fromWorld && keyboardEdge))
      inspector
        .querySelector<HTMLElement>('[data-round],.round-focus button,.endpoint')
        ?.focus({ preventScroll: true })
    else if (fromInspector && (name === 'edge' || name === 'turn'))
      inspector.querySelector<HTMLElement>('.round-entry[aria-current=true]')?.focus({ preventScroll: true })
    else if (fromWorld || fromInspector)
      world.querySelector<HTMLElement>(`[data-action="${CSS.escape(value)}"]`)?.focus({ preventScroll: true })
  }
  if (['code', 'detail', 'draft'].includes(name)) {
    tab = name
    inspect()
  }
  if (name === 'remove') change(edit!.checks.filter((_, i) => i !== Number(id)))
  if (name === 'restore') change(edit!.versions.find((v) => v.v === Number(id))!.checks)
  if (name === 'undo') {
    edit!.checks = edit!.undo.pop()!
    drawDraft()
  }
  if (name === 'simulate') {
    edit!.compare = true
    drawDraft()
    $('comparison').scrollIntoView({ block: 'nearest' })
  }
  if (name === 'save') await save()
  if (name === 'prompt') await read(id)
  if (name === 'close') closeReader()
  if (name === 'wide') {
    const wide = reader.classList.toggle('wide')
    reader.querySelector('[data-action=wide]')!.textContent = t(wide ? 'wfNarrow' : 'wfWide')
  }
  if (name === 'copy') await copy(letter!.body)
  if (name === 'copyId') await copy(id)
  if (name === 'source') {
    $('source').hidden = !$('source').hidden
    $('source').scrollIntoView({ block: 'nearest' })
  }
  if (name === 'up' || name === 'down') {
    markIndex += name === 'up' ? -1 : 1
    search()
  }
  if (name === 'delta') {
    const prior = threadFor(graph!, mail(id))
      .filter((m) => m.to === current && !m.reply && m.at <= mail(id).at)
      .at(-1)
    await read(id)
    if (prior && active?.id === id) await compare(prior)
  }
  if (['previous', 'next', 'compare'].includes(name)) {
    const list = chronology(),
      i = list.indexOf(active!)
    if (name === 'compare') await compare(previousRound(graph!, active!)!)
    else await read(list[i + (name === 'previous' ? -1 : 1)].id)
  }
}
document.addEventListener('click', (e) => {
  if ((e.target as Element).closest('.node-preview')) return
  const button = (e.target as Element).closest<HTMLElement>('[data-action]')
  if (button) void action(button.dataset.action!).catch(() => notify())
})
document.addEventListener('keydown', (e) => {
  const el = e.target as HTMLElement
  if (el.matches('.node') && ['Enter', ' '].includes(e.key)) {
    e.preventDefault()
    el.click()
  }
})
orca.plugin.on('attendance.workflowChanged', () => void readTarget().catch(() => notify()))
// The sidebar and the details panel also resize the canvas without a window resize.
new ResizeObserver(() => {
  if (graph && (view.clientWidth !== fittedWidth || view.clientHeight !== fittedHeight)) fit(true)
}).observe(view)
let narrow = innerWidth < 1100
window.addEventListener('resize', () => {
  if (innerWidth < 1100 && !narrow && catalogOpen) setCatalogOpen(false)
  narrow = innerWidth < 1100
  if (!filtersPanel.hidden) showFilters(true)
})
orca.on?.('theme', ({ colorScheme }) => {
  if (orca.shell?.openExternal)
    void orca.plugin
      .request('attendance.workflowAppearance', { theme: colorScheme, locale: orca.locale })
      .catch(() => {})
  if (ui.locale !== createI18n(orca.locale).locale) {
    ui = createI18n(orca.locale)
    document.documentElement.lang = ui.locale
    document.title = $('title').textContent = t('wfTitle')
    catalogLabels()
    renderCatalog()
    if (graph) {
      toolbar()
      draw()
      inspect()
      fit(true)
    } else if (choosing) renderPicker()
  }
})
setCatalogOpen(catalogOpen)
void readTarget().catch(() => notify())

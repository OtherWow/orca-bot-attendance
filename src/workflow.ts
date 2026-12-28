import { createI18n, type Key } from './i18n.ts'
import {
  isWorkflowActive,
  workflowKind,
  subjective,
  simulate,
  validChecks,
  lineDiff,
  threadFor,
  previousRound,
  newerWorkflowTarget,
  type Graph,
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
const windowText = (c: Candidate) =>
  stamp(c.start) +
  ' – ' +
  (c.end ? stamp(c.end) : '…') +
  (c.start && c.end ? ' · ' + ui.duration(Math.max(0, c.end - c.start)) : '')
function dl(pairs: [Key, string][], compact = false) {
  return (
    '<dl>' +
    pairs
      .map(([key, value]) => {
        const identifier = compact && value && ['wfSession', 'wfTask', 'wfRun', 'wfDispatch'].includes(key)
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
  completed: 'wfDone',
  canceled: 'cancellation',
  cancelled: 'cancellation',
  blocked: 'wfBlocked',
  waiting: 'wfWaiting',
  working: 'working',
  'needs-you': 'needs',
  needs_you: 'needs',
  failed: 'wfFailed',
  unknown: 'wfUnknown'
}
function state(n: NodeData) {
  return pill(
    states[n.status] ? t(states[n.status]) : n.status,
    /blocked|waiting|needs/.test(n.status)
      ? 'amber'
      : /done|completed/.test(n.status)
        ? 'green'
        : n.status === 'failed'
          ? 'red'
          : 'blue'
  )
}
const role = (n: Candidate) => n.role || (n.dispatch ? 'worker' : n.uid ? 'item' : 'peer')
const workflowLabel = (n: Candidate) =>
  workflowKind(n) === 'chat' ? t(n.purpose ? edgeLabels[n.purpose] : 'wfChat') : '#' + n.number
const tags = { worker: 'wfWorker', peer: 'wfPeer', chat: 'wfChat', item: 'wfItem' } as const
const task = (n: Candidate) =>
  role(n) === 'item'
    ? '#' + n.number + ' · ' + t('wfItem') + ' v' + n.version
    : n.purpose
      ? workflowLabel(n)
      : t(tags[role(n)])
const short = (value: string) => (value.length > 14 ? value.slice(0, 8) + '…' : value)
const owner = (n: Candidate) =>
  role(n) === 'worker' &&
  (n.owner === n.sid || n.owner === n.dispatch || /^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(n.owner))
    ? t('wfWorker') + ' · ' + (n.owner || n.dispatch || '').slice(0, 8)
    : n.owner
let target: Match & WorkflowRevision = { basis: 'session', choices: [], epoch: '', seq: -1 },
  graph: Graph | undefined
let current = '',
  selectedEdge = '',
  tab = 'detail',
  generation = 0,
  targetRequest = 0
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
let inspectorOpen = true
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
    <small>${t('wfRound')} ${target.choices.length - i} · ${esc(short(c.dispatch || c.sid))} · ${t(basis[target.basis])}</small><time>${windowText(c)}</time></button>`
        )
        .join('')
    : emptyPicker()
}
async function load(id: string) {
  const ticket = ++generation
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
    graph = g
    if (layoutId !== id) {
      manualOffsets.clear()
      expanded.clear()
      layoutId = id
    }
    current = id
    botExpansion.set(node(g.selected).bot, true)
    selectedEdge = ''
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
    if (ticket === generation) $('picker').innerHTML = t('wfError') + btn('choose', t('wfChoose'))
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
        <path d="M1 3h14M3 8h10M6 13h4"/></svg>${t('wfFilters')}${count ? '<b>' + count + '</b>' : ''}</button>` +
    btn('reload', '↻', `title="${t('wfReload')}" aria-label="${t('wfReload')}"`) +
    `<button id="inspectorToggle" data-action="inspector" title="${label}" aria-label="${label}"
      aria-expanded="${inspectorOpen}" aria-controls="drawer"><svg width="18" height="18" viewBox="0 0 20 20"
      fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
      <rect x="1.75" y="2.75" width="16.5" height="14.5" rx="2.5"/><path d="M12.5 3v14"/></svg></button>` +
    (orca.shell?.openExternal ? btn('browser', t('wfOpenBrowser')) : '') +
    (target.choices.length > 1 ? btn('choose', t('wfChoose')) : '')
  const options = (entries: [string, string][], value: string) =>
    option('', t('wfAll')) +
    [...new Map(entries)]
      .filter(([id]) => id)
      .map(([id, title]) => option(id, title, value === id))
      .join('')
  const lineIds = new Set([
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
    sel(
      'task',
      'wfTask',
      options(
        nodes.map((n) => [n.uid, '#' + n.number + ' ' + n.title]),
        filter.task
      )
    ) +
    sel(
      'session',
      'wfSession',
      options(
        nodes.map((n) => [n.sid, owner(n) + ' · ' + short(n.sid)]),
        filter.session
      )
    ) +
    sel(
      'run',
      'wfRun',
      options(
        nodes.map((n) => [n.id, n.dispatch ? short(n.dispatch) : task(n) + ' · ' + owner(n)]),
        filter.run
      )
    ) +
    btn('clearFilters', t('wfClear'), disabled(!count)) +
    pill(t(basis[source]), source === 'time' ? 'amber' : 'blue') +
    pill(t('wfRead')) +
    (g.gaps.length
      ? '<small class="amber">' + t('wfMissing') + ' · ' + esc(g.gaps.join(', ')) + '</small>'
      : '')
  $('tools').innerHTML =
    btn('minus', '−') +
    '<output id="zoom"></output>' +
    btn('plus', '＋') +
    btn('fit', t('wfFit')) +
    btn('locate', t('wfMiddle')) +
    btn('relayout', t('wfLayout'))
  $('legend').innerHTML =
    pill(t('wfHandoff'), 'blue') +
    pill(t('wfDispatch'), 'green') +
    pill(t('wfQuestion') + ' / ' + t('wfRework'), 'violet') +
    pill(t('wfReply'), 'amber') +
    '<small>' +
    t('wfMove') +
    '</small>'
}
$('filters').onchange = (event) => {
  const s = event.target as HTMLSelectElement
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
type Placement = Point & { el: HTMLElement; height: number }
const positions = new Map<string, Placement>()
const expanded = new Set<string>()
const manualOffsets = new Map<string, { dx: number; dy: number }>()
let left = 0,
  top = 0
const paint = () => {
  world.style.transform = `translate(${x}px,${y}px) scale(${zoom})`
  if ($('zoom')) $('zoom').textContent = Math.round(zoom * 100) + '%'
}
const center = () => {
  const pos = positions.get(current)
  if (!pos) return
  x = view.clientWidth / 2 - (pos.x + 134) * zoom
  y = view.clientHeight / 2 - (pos.y + pos.height / 2) * zoom
  paint()
}
function fit(initial = false) {
  zoom = Math.max(0.015, Math.min(1.15, (view.clientWidth - 48) / width, (view.clientHeight - 128) / height))
  if (initial && zoom < 0.45 && positions.has(current)) {
    zoom = 0.8
    center()
    return
  }
  x = (view.clientWidth - width * zoom) / 2 - left * zoom
  y = (view.clientHeight - height * zoom) / 2 - top * zoom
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
    if (!graph) return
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
  if (!graph || !e.isPrimary || e.button !== 0 || el.closest('button,select,#tools,.edge,.cable')) return
  const card = !space && el.closest<HTMLElement>('.node')
  if (card) {
    const id = card.dataset.action!.slice(5)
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
  control: HTMLElement
  tone: string
  dots: HTMLElement[]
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
  left = Math.min(...cards.map((p) => p.x))
  top = Math.min(...cards.map((p) => p.y))
  const ceiling = top
  let right = Math.max(...cards.map((p) => p.x + 268))
  const bottom = Math.max(...cards.map((p) => p.y + p.height))
  let lane = 0
  for (const { edge: e, output, input, path, control, tone, dots } of cables) {
    const a = positions.get(e.from)!,
      b = positions.get(e.to)!
    const x1 = a.x + output.x,
      y1 = a.y + output.y
    const x2 = b.x + input.x,
      y2 = b.y + input.y
    const mx = (x1 + x2) / 2
    let my = (y1 + y2) / 2
    const back = e.kind === 'reply' || a.x >= b.x
    let d = `M ${x1} ${y1} `
    if (back) {
      my = ceiling - 44 - lane++ * 36
      const exit = x1 + 43,
        enter = x2 - 43
      // Leave and enter horizontally, with a separate lane above the cards for each return.
      const outY = (y1 + my) / 2,
        inY = (y2 + my) / 2
      const span = (enter - exit) * 0.22
      d +=
        `C ${exit} ${y1} ${exit} ${outY + 26} ${exit} ${outY} ` +
        `C ${exit} ${my} ${exit + span} ${my} ${mx} ${my} ` +
        `C ${enter - span} ${my} ${enter} ${my} ${enter} ${inY} ` +
        `C ${enter} ${inY + 26} ${enter} ${y2} ${x2} ${y2}`
      left = Math.min(left, enter)
      right = Math.max(right, exit)
      top = Math.min(top, my - 14)
    } else {
      const bend = Math.max(68, Math.min(220, Math.abs(x2 - x1) * 0.48))
      d += `C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
    }
    path.setAttribute('d', d)
    path.classList.toggle('back', back)
    const color = `var(--${back ? 'amber' : tone})`
    path.style.stroke = color
    for (const dot of dots) dot.style.color = color
    control.style.left = mx + 'px'
    control.style.top = my + 'px'
  }
  width = right - left
  height = bottom - top
}

function edgePill(group: Edge[], e: Edge, kind: Edge['kind'], tone: string) {
  const multi = group.length > 1
  const more =
    (e.mail ? btn('prompt:' + e.mail, t('wfPrompt')) : '') +
    (multi
      ? `<select aria-label="${t('wfRound')}" data-round>` +
        group
          .map((link, i) =>
            option(
              link.id,
              t('wfRound') +
                ' ' +
                (i + 1) +
                ' · ' +
                (link.mail ? ui.clock(mail(link.mail).at) : t(edgeLabels[link.kind])),
              link === e
            )
          )
          .join('') +
        '</select>'
      : '')
  return `<div class="edge ${e.id === selectedEdge ? 'is-selected' : ''}">
    ${btn('edge:' + e.id, t(edgeLabels[kind]) + (multi ? ' ×' + group.length : ''), 'class="edge-pill ' + tone + '"')}
    ${more ? '<div class="edge-pop">' + more + '</div>' : ''}</div>`
}
function card(n: NodeData, inputs: string[], outputs: string[]) {
  const open = expanded.has(n.id),
    name = owner(n)
  const count = (side: 'from' | 'to') => graph!.edges.filter((e) => e[side] === n.id).length
  const tag = role(n) === 'item' ? '#' + n.number : t(tags[role(n)])
  const when = n.end && n.start ? ui.duration(Math.max(0, n.end - n.start)) : ui.clock(n.start)
  return `<div tabindex="0" role="button" data-action="node:${esc(n.id)}"
    class="node ${role(n)} ${n.id === current ? 'selected' : ''}">
    <div class="node-head">
      <i class="cat-dot s-${esc(n.status)}"></i><strong class="cut" title="${esc(name)}">${esc(name)}</strong>
      <span class="tag">${esc(tag)}</span>${state(n)}
    </div>
    <div class="node-ports">
      <div>${inputs.join('') || t('wfIn')}</div>
      <div>${outputs.join('') || t('wfOut')}</div>
    </div>
    <div class="node-body">
      <h3 title="${esc(n.title)}">${esc(n.title)}</h3>
      <div class="node-widget">
        <time title="${esc(windowText(n))}">${when}</time>
        <span>${ui.t('wfCounts', { received: count('to'), sent: count('from') })}</span>
        ${btn('expand:' + n.id, open ? '− ' + t('wfCollapse') : '＋ ' + t('wfExpand'), 'aria-expanded="' + open + '"')}
      </div>
      ${
        open
          ? `<div class="node-widget">${esc(windowText(n))}</div>
        <div class="node-widget"><span class="cut">${esc(n.output || n.input || n.request || '—')}</span>
        ${badge(n.evidence[0]?.source || 'unknown')}</div>`
          : ''
      }
    </div></div>`
}
function socketOffset(dot: HTMLElement) {
  const card = dot.closest('.node')!.getBoundingClientRect(),
    rect = dot.getBoundingClientRect()
  return { x: rect.left + rect.width / 2 - card.left, y: rect.top + rect.height / 2 - card.top }
}
function draw() {
  if (!graph) return
  const nodes = subset(graph),
    ids = new Set(nodes.map((n) => n.id))
  positions.clear()
  cables = []
  if (!nodes.length) {
    world.innerHTML = '<div class="hint">' + t('wfCatalogNoResults') + '</div>'
    width = 240
    height = 60
    left = top = 0
    return
  }
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to))
  if (!ids.has(current) || (selectedEdge && !edges.some((e) => e.id === selectedEdge))) {
    if (!ids.has(current)) current = nodes[0].id
    selectedEdge = ''
    inspect()
  }
  const links = edges.filter((e) => e.kind !== 'reply' && e.from !== e.to)
  const level = new Map<string, number>()
  const visit = (id: string, d: number) => {
    if (level.has(id)) return
    level.set(id, d)
    for (const e of links) if (e.from === id) visit(e.to, d + 1)
  }
  for (const n of nodes) if (!links.some((e) => e.to === n.id)) visit(n.id, 0)
  for (const n of nodes) visit(n.id, 0)
  const layers = new Map<number, NodeData[]>()
  const ports = new Map<string, { inputs: string[]; outputs: string[] }>()
  for (const n of nodes) {
    const d = level.get(n.id)!
    if (!layers.has(d)) layers.set(d, [])
    layers.get(d)!.push(n)
    ports.set(n.id, { inputs: [], outputs: [] })
  }
  const pairs = new Map<string, Edge[]>()
  for (const e of edges) {
    const key = JSON.stringify([e.from, e.to, e.kind === 'reply'])
    if (!pairs.has(key)) pairs.set(key, [])
    pairs.get(key)!.push(e)
  }
  const groups = [...pairs.values()].map((group, index) => {
    const e = group.find((e) => e.id === selectedEdge) || group[0]
    const kind = group.some((link) => link.kind === 'rework') ? 'rework' : e.kind
    const tone =
      kind === 'reply' ? 'amber' : kind === 'dispatch' ? 'green' : kind === 'handoff' ? 'blue' : 'violet'
    function port(input: boolean) {
      const label = ui.t(input ? 'wfPortIn' : 'wfPortOut', { kind: t(edgeLabels[kind]) })
      return `<span class="port">${label}<i class="socket ${tone}" data-${input ? 'in' : 'out'}="${index}"></i></span>`
    }
    ports.get(e.from)!.outputs.push(port(false))
    ports.get(e.to)!.inputs.push(port(true))
    return { edge: e, tone, pill: edgePill(group, e, kind, tone) }
  })
  world.style.transform = 'none'
  world.innerHTML =
    '<svg width="1" height="1" aria-hidden="true">' +
    groups.map(({ edge }) => `<path class="cable ${edge.id === selectedEdge ? 'selected' : ''}"/>`).join('') +
    '</svg>' +
    groups.map((g) => g.pill).join('') +
    nodes.map((n) => card(n, ports.get(n.id)!.inputs, ports.get(n.id)!.outputs)).join('')
  const cards = world.querySelectorAll<HTMLElement>('.node')
  const boxes = new Map(nodes.map((n, i) => [n.id, { el: cards[i], height: cards[i].offsetHeight }]))
  const controls = world.querySelectorAll<HTMLElement>('.edge')
  const paths = world.querySelectorAll<SVGPathElement>('path')
  cables = groups.map(({ edge, tone }, i) => {
    const control = controls[i],
      path = paths[i]
    path.onclick = () => void action('edge:' + edge.id).catch(() => notify())
    control.onpointerenter = () => path.classList.add('hover')
    control.onpointerleave = () => path.classList.remove('hover')
    const input = world.querySelector<HTMLElement>(`[data-in="${i}"]`)!
    const output = world.querySelector<HTMLElement>(`[data-out="${i}"]`)!
    return {
      edge,
      tone,
      path,
      control,
      dots: [input, output],
      input: socketOffset(input),
      output: socketOffset(output)
    }
  })
  for (const [d, list] of layers) {
    let y = -list.reduce((h, n) => h + boxes.get(n.id)!.height + 48, -48) / 2
    for (const n of list) {
      const box = boxes.get(n.id)!,
        offset = manualOffsets.get(n.id)
      place(n.id, { ...box, x: d * 414 + (offset?.dx || 0), y: y + (offset?.dy || 0) })
      y += box.height + 48
    }
  }
  route()
  paint()
}
world.addEventListener('change', (event) => {
  const select = event.target as HTMLSelectElement
  if (select.hasAttribute('data-round')) void action('edge:' + select.value).catch(() => notify())
})

const jumpBtn = (n: NodeData) => (n?.bot ? btn('jump:' + n.id, t('wfJump') + ' ↗') : '')
function messages(list: Mail[]) {
  return (
    list
      .map(
        (
          m
        ) => `<button class="message" data-action="prompt:${esc(m.id)}"><small>${stamp(m.at)} · ${esc(m.type)}</small>
    <strong>${esc(owner(node(m.from)))} → ${esc(owner(node(m.to)))}</strong><span class="cut">${esc(m.subject || m.id)}</span></button>`
      )
      .join('') || '—'
  )
}
function details(n: NodeData) {
  const e = edge(),
    all = related(n.id),
    received = all.filter((m) => m.to === n.id),
    sent = all.filter((m) => m.from === n.id)
  const downstream = sent.find(
    (m) => !m.reply && threadFor(graph!, m).some((x) => x.to === n.id && !x.reply && x.at <= m.at)
  )
  const upstream = received.find((m) => !m.reply)
  const request = e?.mail ? mail(e.mail) : upstream
  return (
    (e
      ? '<div class="panel">' +
        pill(t(edgeLabels[e.kind]), 'violet') +
        ' ' +
        esc(owner(node(e.from))) +
        ' → ' +
        esc(owner(node(e.to))) +
        messages(graph!.messages.filter((m) => m.from === e.from && m.to === e.to)) +
        '</div>'
      : '') +
    '<div class="panel">' +
    dl(
      [
        ['wfOwner', owner(n)],
        ['wfWhen', windowText(n)],
        ['wfSession', n.sid],
        ['wfTask', n.task || n.uid],
        ['wfRun', n.run || 'v' + n.version],
        ...(n.dispatch ? [['wfDispatch', n.dispatch] as [Key, string]] : [])
      ],
      true
    ) +
    '<div class="row">' +
    jumpBtn(n) +
    (n.uid && graph!.selected !== n.id ? btn('open:' + n.id, t('wfView')) : '') +
    '</div></div>' +
    section(
      'wfRequest',
      p(n.request || request?.subject || n.title) +
        (request ? btn('prompt:' + request.id, t('wfPrompt'), 'class="accent"') : '')
    ) +
    section(
      'wfDelta',
      upstream && downstream
        ? btn('delta:' + downstream.id, t('wfDelta'))
        : '<small>' + t('wfDiffGap') + '</small>'
    ) +
    section('wfInput', p(n.input)) +
    section('wfOutput', p(n.output)) +
    section(
      'wfSource',
      [n.source, e?.mail ? 'messages · ' + e.mail : '']
        .filter(Boolean)
        .map((value) => {
          const [table, id] = value.split(' · ')
          return `<p title="${esc(value)}">${esc(table)}${id ? ' · ' + esc(short(id)) : ''}</p>`
        })
        .join('')
    ) +
    section('wfReceived', messages(received)) +
    section('wfSent', messages(sent))
  )
}
function evidence(n: NodeData) {
  const missing = !n.evidence.some((e) => e.source === 'machine' && e.ref.startsWith('receipt'))
  return (
    (missing ? '<div class="hint">' + t('wfGap') + '</div>' : '') +
    '<details class="panel"><summary>' +
    t('wfDrop') +
    '</summary>' +
    p(graph!.receiptDir) +
    '<code>' +
    esc(JSON.stringify({ node: n.id, script: '…', revision: '…', args: [], rules: [] })) +
    '</code></details>' +
    n.evidence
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
          section(
            'wfChecks',
            e.rules.length
              ? '<table>' +
                  e.rules
                    .map((r) => '<tr><td>' + esc(r.name) + '</td><td>' + badge(r.result) + '</td></tr>')
                    .join('') +
                  '</table>'
              : badge('unknown')
          ) +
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
  $('tabs').innerHTML =
    [
      ['detail', 'wfDetail'],
      ['code', 'wfCode'],
      ['draft', 'wfDraft']
    ]
      .map(([name, label]) => btn(name, t(label as Key), 'aria-pressed="' + (tab === name) + '"'))
      .join('') + btn('inspector', '×', `aria-label="${t('wfHideInspector')}"`)
  inspector.innerHTML =
    '<div class="row">' +
    state(n) +
    pill(task(n)) +
    (tab === 'draft' ? pill(t('wfUnapplied'), 'amber') : pill(t('wfRead'))) +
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
      option('task', t('wfTask'), scope === 'task') + option('line', t('wfLine'), scope === 'line')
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
    '<nav><strong>' +
    t('wfReader') +
    '</strong>' +
    pill(t(stateKeys[result.state]), result.state === 'complete' ? 'green' : 'amber') +
    pill(ui.t('wfMasked', { count: result.redacted }), result.redacted ? 'amber' : 'dim') +
    btn('wide', t(reader.classList.contains('wide') ? 'wfNarrow' : 'wfWide'), 'class="push"') +
    btn('close', '×', 'aria-label="' + t('wfClose') + '"') +
    '</nav>' +
    '<nav>' +
    btn('previous', t('wfPrev'), disabled(index < 1)) +
    (index + 1) +
    ' / ' +
    list.length +
    btn('next', t('wfNext'), disabled(index >= list.length - 1)) +
    btn('compare', t('wfCompare'), disabled(!previousRound(graph!, m))) +
    btn('source', t('wfLocate')) +
    '</nav>' +
    '<nav><input id="search" placeholder="' +
    t('wfSearch') +
    '"><output id="count">0 / 0</output>' +
    btn('up', '↑') +
    btn('down', '↓') +
    btn('copy', t('wfCopy'), disabled(!result.body)) +
    '</nav>' +
    '<article><h2>' +
    esc(m.subject || m.id) +
    '</h2>' +
    dl([
      ['wfSender', owner(a)],
      ['wfReceiver', owner(b)],
      ['wfWhen', stamp(m.at)],
      ['wfType', m.type],
      ['wfSubject', m.subject],
      ['wfSession', a.sid + ' → ' + b.sid],
      [
        'wfTask',
        [m.task, m.dispatch, m.run, a.number ? '#' + a.number : '', b.number ? '#' + b.number : '']
          .filter(Boolean)
          .join(' · ')
      ],
      ['wfFiles', result.attachments.join(' · ')]
    ]) +
    '<div id="source" class="hint" hidden>' +
    p('orchestration.db / messages.id · ' + m.id + (m.reply ? ' ↩ ' + m.reply : '')) +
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
  const ticket = readerTicket
  if (!before || !active) return
  const prev = await orca.plugin.request('attendance.workflowMessage', { id: before.id })
  if (ticket !== readerTicket) return
  const el = $('diff')
  el.innerHTML =
    section('wfDelta', p(before.id + ' → ' + active.id)) +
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
    if (catalogOpen && innerWidth < 860) setCatalogOpen(false)
    return load(id)
  }
  if (name === 'choose') return id ? load(target.choices[Number(id)].id) : choose()
  if (name === 'filters') {
    showFilters(filtersPanel.hidden)
    if (!filtersPanel.hidden) $('line').focus()
    return
  }
  if (name === 'inspector') {
    inspectorOpen = !inspectorOpen
    aside.hidden = !inspectorOpen
    toolbar()
    fit(true)
    $('inspectorToggle').focus()
    return
  }
  if (name === 'clearFilters') {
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
  if (name === 'reload') return load(graph!.selected)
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
  if (name === 'jump') {
    const n = node(id)
    const result = await orca.plugin.request('attendance.jump', {
      kind: n.sid ? 'chat' : 'bot',
      botId: n.bot,
      chatId: n.sid
    })
    if (!result.ok) notify()
  }
  if (name === 'plus') scale(1.22)
  if (name === 'minus') scale(1 / 1.22)
  if (name === 'fit') fit()
  if (name === 'locate') {
    zoom = 1
    center()
  }
  if (name === 'expand') {
    if (expanded.has(id)) expanded.delete(id)
    else expanded.add(id)
    draw()
    fit(true)
  }
  if (name === 'node' || name === 'edge') {
    selectedEdge = name === 'edge' ? id : ''
    current = edge()?.to || id
    tab = 'detail'
    const focused = world.contains(document.activeElement)
    draw()
    inspect()
    if (focused)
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
window.addEventListener('resize', () => {
  if (graph) fit(true)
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
      paint()
    } else if (choosing) renderPicker()
  }
})
setCatalogOpen(catalogOpen)
void readTarget().catch(() => notify())

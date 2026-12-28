import { createI18n, type Key } from './i18n.ts'
import {
  isWorkflowActive,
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
const dl = (pairs: [Key, string][]) =>
  '<dl>' + pairs.map(([key, v]) => '<dt>' + t(key) + '</dt><dd>' + esc(v || '—') + '</dd>').join('') + '</dl>'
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
const task = (n: Candidate) =>
  n.number ? '#' + n.number + ' · ' + t('wfItem') + ' v' + n.version : t('wfNoMatch')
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
let activeOnly = false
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
      const active = button.dataset.action === 'catalogFilter:active'
      button.textContent = t(active ? 'wfCatalogActive' : 'wfCatalogAll')
      button.setAttribute('aria-pressed', String(active === activeOnly))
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
    <span class="cat-number">#${esc(item.number)}</span><span class="cut">${esc(item.title)}</span>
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
  const groups: string[] = []
  const empty: string[] = []
  for (const [index, bot] of catalog.bots.entries()) {
    const matchesBot = bot.name.toLowerCase().includes(query)
    if (!bot.total) {
      if (!activeOnly && matchesBot)
        empty.push(`<div class="cut" title="${esc(bot.name)}">${esc(bot.name)}</div>`)
      continue
    }
    const rows = bot.items.filter(
      (item) =>
        (!activeOnly || isWorkflowActive(item.status)) &&
        (matchesBot || ('#' + item.number).includes(query) || item.title.toLowerCase().includes(query))
    )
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
      ${open ? rows.map((item) => catalogItem(item, item.id === selected?.id || item.id === selected?.uid)).join('') : ''}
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
  const heading = '<h2>' + t('wfNoMatch') + '</h2>'
  if (!latest) return heading + p(t('wfEmpty'))
  const label = ui.t('wfCatalogOpenLatest', { task: '#' + latest.number + ' ' + latest.title })
  return (
    heading +
    p(t('wfCatalogPickHint')) +
    btn('pick:' + latest.id, label, 'class="accent"') +
    (catalogOpen ? '' : btn('catalog', t('wfCatalogShow')))
  )
}

let filter = { task: '', session: '', run: '', line: '' }
function reset() {
  closeReader()
  choosing = false
  graph = undefined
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
    <small>${t('wfRound')} ${target.choices.length - i} · ${esc(c.dispatch || c.sid)} · ${t(basis[target.basis])}</small><time>${windowText(c)}</time></button>`
        )
        .join('')
    : emptyPicker()
}
async function load(id: string) {
  const ticket = ++generation
  // Removing the filters during loading can temporarily clamp the list's scroll range.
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
    current = id
    botExpansion.set(node(g.selected).bot, true)
    selectedEdge = ''
    tab = 'detail'
    filter = { task: '', session: '', run: '', line: '' }
    $('picker').hidden = true
    aside.hidden = false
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
function syncActions() {
  $('actions').querySelectorAll<HTMLButtonElement>('[aria-pressed]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.action === tab))
  })
}
function toolbar() {
  if (!graph) return
  const g = graph,
    nodes = g.nodes
  const source = target.choices.some((choice) => choice.id === g.selected) ? target.basis : 'item'
  $('title').textContent = t('wfTitle')
  $('subject').textContent = task(node(g.selected)) + '   /   ' + node(g.selected).title
  $('actions').innerHTML =
    (orca.shell?.openExternal ? btn('browser', t('wfOpenBrowser')) : '') +
    (target.choices.length > 1 ? btn('choose', t('wfChoose')) : '') +
    btn('reload', '↻', 'title="' + t('wfReload') + '"') +
    btn('code', t('wfCode'), 'aria-pressed="false"') +
    btn('draft', t('wfDraft'), 'aria-pressed="false"')
  syncActions()
  const options = (entries: [string, string][], value: string) =>
    option('', t('wfAll')) +
    [...new Map(entries)]
      .filter(([id]) => id)
      .map(([id, title]) => option(id, title, value === id))
      .join('')
  const lineIds = new Set([
    g.line,
    ...nodes
      .filter((n) => n.uid && g.edges.some((e) => e.from === n.id && e.kind !== 'reply'))
      .map((n) => n.id)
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
        nodes.map((n) => [n.sid, n.owner + ' · ' + n.sid]),
        filter.session
      )
    ) +
    sel(
      'run',
      'wfRun',
      options(
        nodes.filter((n) => n.uid).map((n) => [n.id, n.dispatch || task(n)]),
        filter.run
      )
    ) +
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
    btn('locate', t('wfMiddle'))
  $('legend').innerHTML =
    pill(t('wfHandoff'), 'blue') +
    pill(t('wfParallel'), 'green') +
    pill(t('wfBlocked'), 'amber') +
    pill(t('wfRework'), 'violet') +
    '<small>' +
    t('wfMove') +
    '</small>'
}
$('filters').onchange = (event) => {
  const s = event.target as HTMLSelectElement
  filter = { task: '', session: '', run: '', line: '', [s.id]: s.value }
  toolbar()
  draw()
  fit(true)
}

let x = 0,
  y = 0,
  zoom = 1,
  width = 0,
  height = 0
const positions = new Map<string, { x: number; y: number }>(),
  expanded = new Set<string>()
const paint = () => {
  world.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + zoom + ')'
  if ($('zoom')) $('zoom').textContent = Math.round(zoom * 100) + '%'
}
const center = () => {
  const pos = positions.get(current)
  if (!pos) return
  x = view.clientWidth / 2 - (pos.x + 115) * zoom
  y = view.clientHeight / 2 - (pos.y + 85) * zoom
  paint()
}
function fit(initial = false) {
  zoom = Math.max(0.015, Math.min(1.15, (view.clientWidth - 40) / width, (view.clientHeight - 128) / height))
  if (initial && zoom < 0.45 && positions.has(current)) {
    zoom = 0.8
    center()
    return
  }
  x = (view.clientWidth - width * zoom) / 2
  y = (view.clientHeight - height * zoom) / 2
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
  else if (e.key === 'Escape' && catalogOpen && innerWidth < 860 && !catalogSearch.value) {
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
window.addEventListener('blur', () => {
  space = false
  drag = undefined
  view.classList.remove('drag')
})
view.onpointerdown = (e) => {
  if (!graph || e.button !== 0 || (!space && (e.target as Element).closest('button,select,.node,#tools')))
    return
  view.setPointerCapture(e.pointerId)
  drag = { x: e.clientX - x, y: e.clientY - y }
  view.classList.add('drag')
}
view.onpointermove = (e) => {
  if (drag) {
    x = e.clientX - drag.x
    y = e.clientY - drag.y
    paint()
  }
}
view.onlostpointercapture = () => {
  drag = undefined
  view.classList.remove('drag')
}

function subset(g: Graph) {
  const matches = g.nodes.filter(
    (n) =>
      (!filter.task || n.uid === filter.task) &&
      (!filter.session || n.sid === filter.session) &&
      (!filter.run || n.id === filter.run) &&
      (!filter.line || n.id === filter.line)
  )
  const ids = new Set(matches.map((n) => n.id))
  if (filter.line) {
    let prev = 0
    while (prev !== ids.size) {
      prev = ids.size
      for (const e of g.edges) if (ids.has(e.from) && e.kind !== 'reply') ids.add(e.to)
    }
  }
  return g.nodes.filter((n) => ids.has(n.id))
}
function draw() {
  if (!graph) return
  const nodes = subset(graph),
    ids = new Set(nodes.map((n) => n.id))
  if (!ids.has(current) && nodes.length) {
    current = nodes[0].id
    selectedEdge = ''
    inspect()
  }
  const edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to))
  const links = edges.filter((e) => e.kind !== 'reply' && e.from !== e.to)
  // Layer the forward graph. Back edges and replies use their own return arc.
  const level = new Map<string, number>()
  const visit = (id: string, d: number) => {
    if (level.has(id)) return
    level.set(id, d)
    for (const e of links) if (e.from === id) visit(e.to, d + 1)
  }
  for (const n of nodes) if (!links.some((e) => e.to === n.id)) visit(n.id, 0)
  for (const n of nodes) visit(n.id, 0)
  const layers = new Map<number, NodeData[]>()
  for (const n of nodes) {
    const d = level.get(n.id)!
    if (!layers.has(d)) layers.set(d, [])
    layers.get(d)!.push(n)
  }
  const size = (n: NodeData) => (expanded.has(n.id) ? 284 : 172)
  const stack = (list: NodeData[]) => list.reduce((h, n) => h + size(n) + 48, 0) - 48
  positions.clear()
  width = 230 + Math.max(0, layers.size - 1) * 390
  height = Math.max(172, ...[...layers.values()].map(stack)) + 104
  for (const [d, list] of layers) {
    let top = (height - stack(list)) / 2
    for (const n of list) {
      positions.set(n.id, { x: d * 390, y: top })
      top += size(n) + 48
    }
  }
  let svg = '',
    controls = ''
  const pairs = new Map<string, Edge[]>()
  for (const e of edges) {
    const key = e.from + '|' + e.to
    if (!pairs.has(key)) pairs.set(key, [])
    pairs.get(key)!.push(e)
  }
  for (const group of pairs.values()) {
    const e = group.find((e) => e.id === selectedEdge) || group[0]
    const hasRework = group.some((link) => link.kind === 'rework')
    const a = positions.get(e.from)!,
      b = positions.get(e.to)!
    const parallel = new Set(links.filter((l) => l.from === e.from).map((l) => l.to)).size > 1
    const back = a.x >= b.x
    const color = hasRework ? 'violet' : back ? 'amber' : parallel ? 'green' : 'blue'
    const x1 = a.x + (back ? 50 : 230),
      y1 = a.y + (back ? 0 : 82)
    const x2 = b.x + (back ? 180 : 0),
      y2 = b.y + (back ? 0 : 82)
    const mx = (x1 + x2) / 2,
      my = back ? Math.min(y1, y2) - 46 : (y1 + y2) / 2
    const path = back
      ? `M${x1} ${y1} C${x1} ${my - 14} ${x2} ${my - 14} ${x2} ${y2}`
      : `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`
    svg += `<path d="${path}" fill="none" stroke="var(--${color})" stroke-width="${selectedEdge === e.id ? 3 : 1.6}" ${back ? 'stroke-dasharray="6 4"' : ''} marker-end="url(#${color})"/>`
    controls +=
      `<div class="edge" style="left:${mx}px;top:${my}px">` +
      btn(
        'edge:' + e.id,
        (parallel && !back ? t('wfParallel') + ' · ' : '') +
          t(hasRework ? 'wfRework' : edgeLabels[e.kind]) +
          (group.length > 1 ? ' ×' + group.length : ''),
        'class="' + color + '"'
      ) +
      (e.mail ? btn('prompt:' + e.mail, t('wfPrompt')) : '') +
      (group.length > 1
        ? '<select aria-label="' +
          t('wfRound') +
          '" data-round>' +
          group
            .map((link, i) =>
              option(
                link.id,
                t('wfRound') +
                  ' ' +
                  (i + 1) +
                  ' · ' +
                  (link.mail ? ui.clock(mail(link.mail).at) : t('wfDispatch')),
                link === e
              )
            )
            .join('') +
          '</select>'
        : '') +
      '</div>'
  }
  const defs = ['amber', 'blue', 'green', 'violet']
    .map(
      (c) =>
        `<marker id="${c}" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path fill="var(--${c})" d="M0 0L6 3L0 6Z"/></marker>`
    )
    .join('')
  world.innerHTML =
    '<svg width="1" height="1"><defs>' +
    defs +
    '</defs>' +
    svg +
    '</svg>' +
    controls +
    nodes
      .map((n) => {
        const pos = positions.get(n.id)!,
          open = expanded.has(n.id)
        return `<div tabindex="0" role="button" data-action="node:${esc(n.id)}" class="node ${n.id === current ? 'selected' : ''}"
      style="left:${pos.x}px;top:${pos.y}px;height:${size(n)}px">
      <div class="row"><small class="cut">${esc(task(n))}</small><span class="push">${state(n)}</span></div>
      <h3 title="${esc(n.title)}">${esc(n.title)}</h3>
      <div class="row"><strong class="cut">${esc(n.owner)}</strong><small>${ui.clock(n.start)}</small></div>
      ${open ? '<div class="dim">' + esc(windowText(n)) + '</div><div class="cut">' + esc(n.output || n.input || n.sid) + '</div><div>' + badge(n.evidence[0].source) + '</div>' : ''}
      <footer><small>${t('wfReceived')} ${related(n.id).filter((m) => m.to === n.id).length} · ${t('wfSent')} ${related(n.id).filter((m) => m.from === n.id).length}</small>
      ${btn('expand:' + n.id, open ? '− ' + t('wfCollapse') : '＋ ' + t('wfExpand'))}</footer></div>`
      })
      .join('')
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
    <strong>${esc(node(m.from).owner)} → ${esc(node(m.to).owner)}</strong><span class="cut">${esc(m.subject || m.id)}</span></button>`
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
        esc(node(e.from).owner) +
        ' → ' +
        esc(node(e.to).owner) +
        messages(graph!.messages.filter((m) => m.from === e.from && m.to === e.to)) +
        '</div>'
      : '') +
    dl([
      ['wfOwner', n.owner],
      ['wfWhen', windowText(n)],
      ['wfSession', n.sid],
      ['wfTask', n.task || n.uid],
      ['wfRun', n.run || n.dispatch || 'v' + n.version]
    ]) +
    '<div class="row">' +
    jumpBtn(n) +
    (n.uid && graph!.selected !== n.id ? btn('open:' + n.id, t('wfView')) : '') +
    '</div>' +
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
    section('wfSource', p(n.source) + (e?.mail ? p('messages · ' + e.mail) : '')) +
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
  syncActions()
  const n = node()
  $('tabs').innerHTML = [
    ['detail', 'wfDetail'],
    ['code', 'wfCode'],
    ['draft', 'wfDraft']
  ]
    .map(([name, label]) => btn(name, t(label as Key), 'aria-pressed="' + (tab === name) + '"'))
    .join('')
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
    $('draft').textContent = t('wfNoMatch')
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
      ['wfSender', a.owner],
      ['wfReceiver', b.owner],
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
    esc(a.owner) +
    '</div><div class="row">' +
    jumpBtn(b) +
    esc(b.owner) +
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
async function copy() {
  const text = letter!.body
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const field = document.createElement('textarea')
    field.value = text
    reader.append(field)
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
    activeOnly = id === 'active'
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
  if (name === 'reload') return load(graph!.selected)
  if (name === 'open') return load(id)
  if (name === 'browser' && orca.shell?.openExternal) {
    const { id, uid, sid } = node(graph!.selected)
    const { url } = await orca.plugin.request('attendance.workflowBrowser', {
      id, uid, sid,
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
    draw()
    inspect()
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
  if (name === 'copy') await copy()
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
})
orca.on?.('theme', ({ colorScheme }) => {
  if (orca.shell?.openExternal)
    void orca.plugin.request('attendance.workflowAppearance', { theme: colorScheme, locale: orca.locale }).catch(() => {})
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

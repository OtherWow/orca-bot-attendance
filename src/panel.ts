import { createI18n, message, newerLocale, resolveLocale, type Key, type LocaleReport, type Message } from './i18n.ts'
import {
  buildBotTopology,
  buildGlobalTopology,
  isLiveBranch,
  layoutGlobalTopology,
  topologyDirection,
  type BotTopology,
  type TopoEdge,
  type TopoNode
} from './topology.ts'
import type { PluginPanelEvents, PluginRequests } from 'orca'
import {
  activeNeeds,
  activity,
  AVATAR_CHUNK,
  botFoldersFor,
  canCloseTab,
  describe,
  empty,
  folderMemberIds,
  hostName,
  ignoredActiveNeeds,
  isCurrentWarning,
  isAvatarEmoji,
  isFolderColor,
  isNeedActive,
  LOCAL_TTL,
  midnightBJ,
  needDuration,
  primaryFolderId,
  scopedNeeds,
  scopedUnreadReplies,
  SNAPSHOT_BYTES,
  total,
  UNREAD_WINDOW,
  WORKFLOW_LABEL_BATCH,
  type Book,
  type Bot,
  type BotFolder,
  type NeedFilter,
  type NeedRecord,
  type Row,
  type Span,
  type UnreadReply
} from './model.ts'

import {
  layout,
  layoutNeeds,
  cap,
  contours,
  fitPiece,
  MERGE_GAP,
  incomplete,
  timeScale,
  description,
  dateBJ,
  rolling,
  timeAt,
  probeTime,
  workflowTipLabels,
  type NeedSegment,
  type Period,
  type RecordPart
} from './timeline.ts'
const icons: Record<string, string> = {
  bot: 'M12 7V3H9M7 7h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3M1 12v3M23 12v3M9 12v3M15 12v3',
  topology: 'M3 9h6v6H3zM15 3h6v6h-6zM15 15h6v6h-6zM9 12h3M15 6h-3v12h3',
  worker: 'M6 7v10M6 15c0-6 12 0 12-8M9 4a3 3 0 1 1-6 0 3 3 0 0 1 6 0M9 20a3 3 0 1 1-6 0 3 3 0 0 1 6 0M21 4a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  terminal: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M6 9l3 3-3 3m6 0h5',
  chat: 'M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3v-4a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3M8 9h8M8 13h5',
  search: 'M17 17l5 5M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  down: 'M7 10l5 5 5-5',
  close: 'M6 6l12 12M18 6L6 18'
}
const icon = (name: string) => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${icons[name]}"/></svg>`
const esc = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const search = $<HTMLInputElement>('search'),
  folder = $<HTMLSelectElement>('folder'),
  group = $<HTMLSelectElement>('group'),
  host = $<HTMLSelectElement>('host'),
  sort = $<HTMLSelectElement>('sort')
const drawer = document.querySelector('dialog')!
const upgrade = $<HTMLDialogElement>('upgrade')
const filterStates = new Set(['all', 'working', 'idle', 'unknown'])
const ungrouped = '__ungrouped__'
// parseBotFolders trims IDs, so a leading space cannot collide with another real folder.
const folderKey = (id: string) => (id === ungrouped ? ' ' + id : id)
const collapsedFolders = new Set<string>()
let ui = createI18n(orca.locale)
const t: typeof ui.t = (key, values) => ui.t(key, values)
const clock = (ms: number) => ui.clock(ms)
const duration = (ms: number) => ui.duration(ms)
const recordsText = (n: number) => ui.count('record', 'records', n)
const botsText = (n: number) => ui.count('bot', 'bots', n)
const segmentsText = (n: number) => ui.count('segment', 'segments', n)
const labels: Record<string, Key> = {
  all: 'all',
  working: 'working',
  waiting: 'waiting',
  idle: 'idle',
  unknown: 'unknown'
}
const results: Record<string, Key> = {
  working: 'working',
  suspended: 'suspended',
  paused: 'pausedResult',
  awaiting: 'awaiting',
  done: 'done',
  success: 'success',
  waiting: 'waitInput',
  blocked: 'waitConfirm',
  lost: 'lost',
  failure: 'failure',
  interruption: 'interruption',
  cancellation: 'cancellation',
  superseded: 'superseded',
  unconfirmed: 'unconfirmed'
}
function labelText(key: unknown) {
  return typeof key === 'string' && Object.hasOwn(labels, key) ? t(labels[key]) : t('unknown')
}
function resultText(key: unknown, fallback: string) {
  return typeof key === 'string' && Object.hasOwn(results, key) ? t(results[key]) : fallback
}
type TimelineRange = 'day' | 'work' | '3' | '6'
let book: Book = empty(),
  range: TimelineRange = 'day',
  zoom = 1,
  limit = 60,
  failed = false
let now = Date.now(),
  revision = 0
const day = (n: number) => ui.date(n, false)
const displayHost = (h: string) => hostName(h, book.hostNames, ui)
const shortHost = (h: string) => hostName(h, book.hostNames, ui, true)
const state = $<HTMLSelectElement>('state')
const chart = $('chart'),
  viewport = $('viewport'),
  topoView = $('topoView')
let visibleRows: Row[] = []
let previousScope = ''
let reviewing = false
let viewingNeeds = false
let partialRecords: { row: Row; part: RecordPart }[] = []
let currentScopeFilter: NeedFilter = {}
let currentScopedNeeds: NeedRecord[] = []
let currentActiveNeeds: NeedRecord[] = []
let currentIgnoredActiveNeeds: NeedRecord[] = []
let currentUnreadReplies: UnreadReply[] = []
let unreadTargets = new Map<string, number>()
let unreadVersion = 0
let byNeedKey = new Map<string, NeedSegment>()
// Keep controls and scroll containers mounted when a clock or translation changes.
// A changed action (including its data attributes) must never inherit a keypress.
function syncChildren(parent: Node, next: Node) {
  const children = Array.from(next.childNodes)
  while (parent.childNodes.length > children.length) parent.lastChild!.remove()
  children.forEach((node, i) => {
    const old = parent.childNodes[i]
    if (!old) parent.appendChild(node)
    else if (!old.isEqualNode(node)) {
      if (old.nodeType === Node.TEXT_NODE && node.nodeType === Node.TEXT_NODE) old.nodeValue = node.nodeValue
      else if (old.cloneNode(false).isEqualNode(node.cloneNode(false))) syncChildren(old, node)
      else old.replaceWith(node)
    }
  })
}
function updateActions(box: HTMLElement, html: string) {
  if (box.innerHTML === html) return
  const next = document.createElement('template')
  next.innerHTML = html
  const active = box.querySelector<HTMLElement>('button:focus, [data-record]:focus')
  const visibleBatch = active?.dataset.dismissAllReplies && centerHit(active)
  syncChildren(box, next.content)
  if (active && !active.isConnected) {
    const attrs = active.cloneNode(false)
    // A changed batch gets a new button, so a held Space cannot activate it.
    // Keep keyboard focus there for the next explicit press.
    const replacement = active.dataset.dismissAllReplies
      ? box.querySelector<HTMLElement>('[data-dismiss-all-replies]')
      : Array.from(box.querySelectorAll<HTMLElement>('button, [data-record]')).find((el) =>
          el.cloneNode(false).isEqualNode(attrs)
        )
    if (replacement) {
      replacement.focus({ preventScroll: true })
      if (visibleBatch) replacement.scrollIntoView({ block: 'nearest' })
    } else if (active.dataset.record) drawer.focus({ preventScroll: true })
  }
}
function review() {
  const entries = partialRecords.slice(0, limit)
  const left = partialRecords.length - entries.length
  const html =
    '<p class="sub">' +
    t('inRange', { records: recordsText(partialRecords.length) }) +
    '</p>' +
    entries
      .map(
        ({ row, part }) =>
          '<h3>' +
          esc(row.bot.name) +
          ' <small>· ' +
          esc(displayHost(row.bot.host)) +
          '</small></h3>' +
          event(part.span)
      )
      .join('') +
    (left > 0 ? '<button id="more">' + t('more', { records: recordsText(left) }) + '</button>' : '')
  updateActions($('detail'), html)
}
function openDrawer(title: string) {
  clearProbe()
  $('toast').hidden = true
  $('drawerStatus').textContent = ''
  $('drawer-title').title = $('drawer-title').textContent = title
  drawer.showModal()
  drawer.scrollTop = 0
}
$('incomplete').onclick = () => {
  dismiss()
  reviewedCluster = undefined
  viewingNeeds = false
  reviewing = true
  limit = 60
  review()
  openDrawer(t('incomplete'))
}
function botLabel(id: string) {
  const bot = book.bots.find((b) => b.id === id)
  return `<span class="pop-bot">${avatar(bot)}<span>${esc(bot?.name || t('unknownBot'))}</span></span>`
}
function waitAge(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60000))
  const hours = Math.floor(minutes / 60)
  if (!minutes) return t('lessMinute')
  if (!hours) return t('minutes', { count: minutes })
  if (hours < 24)
    return t('hours', { count: hours }) + (minutes % 60 ? ' ' + t('minutes', { count: minutes % 60 }) : '')
  return (
    t('days', { count: Math.floor(hours / 24) }) + (hours % 24 ? ' ' + t('hours', { count: hours % 24 }) : '')
  )
}
function jumpAttrsForNeed(n: NeedRecord) {
  const g = n.group && n.group !== '?' ? book.groups.find((x) => x.id === n.group) : undefined
  const id = `data-need="${esc(n.uid)}"`
  if (g?.workspace) return `${id} data-jump-kind="group" data-jump-group="${esc(g.id)}"`
  return `${id} data-jump-kind="chat" data-jump-bot="${esc(n.bot)}" data-jump-chat="${esc(n.chatId)}"`
}
function jumpAttrsForReply(r: UnreadReply) {
  const g = r.group && r.group !== '?' ? book.groups.find((x) => x.id === r.group) : undefined
  const dismissAttrs = `data-dismiss-reply="${esc(r.key)}" data-dismiss-end="${r.end}"`
  if (g?.workspace) return `data-jump-kind="group" data-jump-group="${esc(g.id)}" ${dismissAttrs}`
  return `data-jump-kind="chat" data-jump-bot="${esc(r.bot)}" data-jump-chat="${esc(r.sid)}" ${dismissAttrs}`
}
function needRowMeta(n: NeedRecord, mode: 'active' | 'history' | 'ignored') {
  const waited = mode === 'history' ? duration(Math.max(0, (n.end || now) - n.start)) : waitAge(now - n.start)
  return mode === 'history'
    ? tipClock(n.start) + ' → ' + (n.end ? tipClock(n.end) : t('waiting')) + ' · ' + waited
    : t('waited', { age: waited, time: tipClock(n.start) })
}
function needRowStructHtml(n: NeedRecord, mode: 'active' | 'history' | 'ignored', metaHtml = '') {
  const groupTag = n.group && n.group !== '?' ? tag(n.group) : ''
  const num = n.number > 0 ? `<span class="pop-num mono">#${n.number}</span>` : ''
  const statusChip = mode === 'history' ? `<span class="pop-status done">${t('handled')}</span>` : ''
  const titleHtml = n.title ? `<div class="pop-item-title" title="${esc(n.title)}">${esc(n.title)}</div>` : ''
  const actionBtn =
    mode === 'ignored'
      ? `<button type="button" class="pop-btn restore" data-restore-need="${esc(n.uid)}">${t('restore')}</button>`
      : `<button type="button" class="pop-btn ignore" data-ignore-need="${esc(n.uid)}">${t('ignore')}</button>`
  return `<div class="pop-row${mode === 'history' ? ' is-history' : ''}"><div class="pop-info"><div class="pop-title">${botLabel(n.bot)}${groupTag}${num}${statusChip}</div>${titleHtml}<div class="pop-meta">${metaHtml}</div></div><div class="pop-actions"><button type="button" class="pop-btn jump" ${jumpAttrsForNeed(n)}>${t('jump')}</button>${actionBtn}</div></div>`
}
function needRowHtml(n: NeedRecord, mode: 'active' | 'history' | 'ignored') {
  return needRowStructHtml(n, mode, esc(needRowMeta(n, mode)))
}
function unreadRowMeta(r: UnreadReply) {
  return t('replied', { time: tipClock(r.end), age: waitAge(now - r.end) })
}
function unreadRowStructHtml(r: UnreadReply, metaHtml = '') {
  const groupTag = r.group && r.group !== '?' ? tag(r.group) : ''
  const titleHtml = r.title ? `<div class="pop-item-title" title="${esc(r.title)}">${esc(r.title)}</div>` : ''
  return `<div class="pop-row"><div class="pop-info"><div class="pop-title">${botLabel(r.bot)}${groupTag}</div>${titleHtml}<div class="pop-meta">${metaHtml}</div></div><div class="pop-actions"><button type="button" class="pop-btn jump" ${jumpAttrsForReply(r)}>${t('jump')}</button><button type="button" class="pop-btn ignore" data-dismiss-reply="${esc(r.key)}" data-dismiss-end="${r.end}">${t('read')}</button></div></div>`
}
function unreadRowHtml(r: UnreadReply) {
  return unreadRowStructHtml(r, esc(unreadRowMeta(r)))
}
type OverviewItem = { key: string; structHtml: string; meta: string }
let previousWorkingOrder: string[] = []
function patchOverviewRows(
  id: 'ovWorkingList' | 'ovNeedsList' | 'ovUnreadList',
  items: OverviewItem[],
  emptyText: string
) {
  const list = $(id)
  if (!items.length) {
    const first = list.firstElementChild as HTMLElement | null
    if (list.childElementCount === 1 && first?.classList.contains('ov-empty')) {
      if (first.textContent !== emptyText) first.textContent = emptyText
      return
    }
    const emptyEl = document.createElement('div')
    emptyEl.className = 'ov-empty'
    emptyEl.textContent = emptyText
    list.replaceChildren(emptyEl)
    return
  }
  const existing = new Map<string, HTMLElement>()
  const wanted = new Set(items.map((item) => item.key))
  for (const child of Array.from(list.children) as HTMLElement[]) {
    const key = child.dataset.ovKey
    if (key && wanted.has(key) && !existing.has(key)) existing.set(key, child)
    else child.remove()
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    let node = existing.get(item.key)
    if (node && node.dataset.ovStruct === item.structHtml) {
      const metaEl = node.querySelector<HTMLElement>('.pop-meta')
      if (metaEl && metaEl.textContent !== item.meta) metaEl.textContent = item.meta
    } else {
      const tpl = document.createElement('template')
      tpl.innerHTML = item.structHtml
      const fresh = tpl.content.firstElementChild as HTMLElement
      fresh.dataset.ovKey = item.key
      fresh.dataset.ovStruct = item.structHtml
      const metaEl = fresh.querySelector<HTMLElement>('.pop-meta')
      if (metaEl) metaEl.textContent = item.meta
      if (node) {
        node.className = fresh.className
        node.dataset.ovStruct = item.structHtml
        syncChildren(node, fresh)
      } else {
        node = fresh
      }
    }
    const cur = list.children[i]
    if (cur !== node) list.insertBefore(node, cur ?? null)
  }
}
function renderOverviewBoard(
  items: Row[],
  localScope: boolean,
  summary: ReturnType<typeof activity>
) {
  const boardEl = $('overviewBoard')
  boardEl.classList.toggle('is-collapsed', !showOverviewBoard)
  const barBtn = $<HTMLButtonElement>('toggleOverviewBar')
  barBtn.setAttribute('aria-expanded', String(showOverviewBoard))
  const ovLabel = t(showOverviewBoard ? 'collapseOverview' : 'expandOverview')
  barBtn.title = ovLabel
  barBtn.setAttribute('aria-label', ovLabel)
  const barLabel = barBtn.querySelector<HTMLElement>('.ov-toggle-label')
  if (barLabel) barLabel.textContent = t(showOverviewBoard ? 'collapse' : 'expand')
  $('ovBody').hidden = !showOverviewBoard
  if (!showOverviewBoard) return
  const workingRows = items
    .filter((r) => r.active.length > 0)
    .slice()
    .sort(
      (a, b) =>
        b.active.length - a.active.length ||
        b.elapsed - a.elapsed ||
        a.bot.name.localeCompare(b.bot.name, ui.locale)
    )
  const workingListEl = $('ovWorkingList')
  const holdingWorking =
    workingListEl.matches(':hover') ||
    workingListEl.contains(document.activeElement) ||
    workingListEl.scrollTop > 0
  if (holdingWorking && previousWorkingOrder.length) {
    const prior = new Map(previousWorkingOrder.map((id, i) => [id, i]))
    workingRows.sort((a, b) => (prior.get(a.bot.id) ?? Infinity) - (prior.get(b.bot.id) ?? Infinity))
  }
  previousWorkingOrder = workingRows.map((r) => r.bot.id)
  const workingItems: OverviewItem[] = workingRows.map((r) => {
    const remoteHost =
      r.bot.host !== 'local'
        ? `<span class="ov-host" title="${esc(displayHost(r.bot.host))}">${esc(displayHost(r.bot.host))}</span>`
        : ''
    const concurBadge =
      r.active.length > 1 ? `<span class="ov-concur mono">×${r.active.length}</span>` : ''
    const activeGroups = [...new Set(r.active.map((s) => s.group).filter((g) => g && g !== '?'))]
    const groupBadge = activeGroups.length
      ? tag(activeGroups[0]) +
        (activeGroups.length > 1 ? `<span class="ov-host">+${activeGroups.length - 1}</span>` : '')
      : ''
    const metaParts: string[] = []
    if (r.timed.length) metaParts.push(t('workingElapsed', { time: duration(r.elapsed) }))
    else if (r.unclocked.length) metaParts.push(t('workingUnclocked'))
    if (r.today > 0) metaParts.push(t('today') + ' ' + duration(r.today))
    if (!activeGroups.length && r.active.every((s) => !s.group)) metaParts.push(t('single'))
    const jumpBtn =
      r.bot.host === 'local'
        ? `<button type="button" class="pop-btn jump" data-jump-kind="bot" data-jump-bot="${esc(r.bot.id)}">${t('jump')}</button>`
        : ''
    return {
      key: 'w:' + r.bot.id,
      structHtml: `<div class="pop-row"><div class="pop-info"><div class="pop-title"><span class="pop-bot" title="${esc(r.bot.name)}">${avatar(r.bot)}<span>${esc(r.bot.name)}</span></span>${concurBadge}${remoteHost}${groupBadge}</div><div class="pop-meta"></div></div>${jumpBtn ? '<div class="pop-actions">' + jumpBtn + '</div>' : ''}</div>`,
      meta: metaParts.join(' · ') || t('working')
    }
  })
  const workingEmpty =
    !book.at && !failed
      ? t('loading')
      : summary.uncertain
        ? t('noActiveConfirmed')
        : t('noActiveBots')
  patchOverviewRows('ovWorkingList', workingItems, workingEmpty)

  const activeNeedList = localScope
    ? currentActiveNeeds.slice().sort((a, b) => a.start - b.start || a.number - b.number)
    : []
  const ignoredCount = localScope ? currentIgnoredActiveNeeds.length : 0
  const needsDrawerLink =
    localScope && (activeNeedList.length > 0 || ignoredCount > 0 || currentScopedNeeds.length > 0)
      ? `<button type="button" class="pop-link" data-open-needs-drawer="1">${ignoredCount ? t('manage', { count: ignoredCount }) : t('seeDetails')}</button>`
      : ''
  updateActions($('ovNeedsAction'), needsDrawerLink)
  const needsEmpty = !localScope
    ? t('localNeedsOnly')
    : ignoredCount > 0
      ? t('noPending')
      : t('noNeeds')
  patchOverviewRows(
    'ovNeedsList',
    activeNeedList.map((n) => ({
      key: 'n:' + n.uid,
      structHtml: needRowStructHtml(n, 'active'),
      meta: needRowMeta(n, 'active')
    })),
    needsEmpty
  )

  const unreadList = localScope ? currentUnreadReplies : []
  $('ovWorkingCount').textContent = ui.number(workingRows.length)
  $('ovNeedsCount').textContent = ui.number(activeNeedList.length)
  $('ovUnreadCount').textContent = ui.number(unreadList.length)
  const unreadAllBtn =
    unreadList.length > 1
      ? `<button type="button" class="pop-link" data-dismiss-all-replies="${unreadVersion}">${t('readAll')}</button>`
      : ''
  updateActions($('ovUnreadAction'), unreadAllBtn)
  const unreadEmpty = !localScope ? t('localUnreadOnly') : t('noUnread')
  patchOverviewRows(
    'ovUnreadList',
    unreadList.map((r) => ({
      key: 'u:' + r.key,
      structHtml: unreadRowStructHtml(r),
      meta: unreadRowMeta(r)
    })),
    unreadEmpty
  )
}
function renderNeedsDrawer() {
  const todayStart = midnightBJ(now)
  const todayTotal = needDuration(currentScopedNeeds, todayStart, now, now)
  const active = currentActiveNeeds.slice().sort((a, b) => a.start - b.start || a.number - b.number)
  const ignored = currentIgnoredActiveNeeds.slice().sort((a, b) => a.start - b.start || a.number - b.number)
  const recent = currentScopedNeeds
    .filter((n) => n.end > 0 && n.end >= now - 86400_000)
    .sort((a, b) => b.end - a.end)
    .slice(0, 30)
  const html = `
    <div class="stats">
      <div><small>${t('currentNeeds')}</small><time>${recordsText(active.length)}</time></div>
      <div><small>${t('todayWait')}</small><time>${duration(todayTotal)}</time></div>
    </div>
    <p class="sub">${t('needsNote')}</p>
    <div class="drawer-section-head"><h3>${t('pending')} <small>· ${recordsText(active.length)}</small></h3></div>
    <div class="drawer-list">${active.length ? active.map((n) => needRowHtml(n, 'active')).join('') : `<div class="empty">${t('noNeeds')}</div>`}</div>
    ${
      ignored.length
        ? `<div class="drawer-section-head"><h3>${t('ignored')} <small>· ${recordsText(ignored.length)}</small></h3>${
            ignored.length > 1
              ? `<button type="button" class="pop-link" data-restore-all-needs="1">${t('restoreAll')}</button>`
              : ''
          }</div><div class="drawer-list">${ignored.map((n) => needRowHtml(n, 'ignored')).join('')}</div>`
        : ''
    }
    ${
      recent.length
        ? `<div class="drawer-section-head"><h3>${t('recent')} <small>· ${recordsText(recent.length)}</small></h3></div><div class="drawer-list">${recent
            .map((n) => needRowHtml(n, 'history'))
            .join('')}</div>`
        : ''
    }`
  updateActions($('detail'), html)
}
function openNeedsDrawer() {
  dismiss()
  reviewedCluster = undefined
  reviewing = false
  viewingNeeds = true
  renderNeedsDrawer()
  openDrawer(t('needs'))
}
function source(g: string) {
  if (!g) return t('single')
  return book.groups.find((x) => x.id === g)?.name || t('groupUnknown')
}
function tag(g: string) {
  return `<span class="tag ${g ? '' : 'single'}" title="${esc(source(g))}">${esc(source(g))}</span>`
}
function agentName(agent: string) {
  if (agent === 'dsh') return 'DSH'
  if (agent === 'codebuddy') return 'CodeBuddy'
  return agent === 'antigravity' ? 'AGY' : agent === 'codex' ? 'Codex' : agent === 'claude' ? 'Claude' : agent
}
// Share one small thumbnail across the chart, overview, card and drawer. A CSS
// variable keeps image bytes out of the HTML diff that runs on every clock tick.
type Portrait = { botId: string; ref: string; variable: string; failed?: boolean }
const portraits = new Map<string, Portrait>()
const pendingPortraits: Portrait[] = []
let portraitId = 0
let loadingPortraits = 0

async function loadPortrait(job: Portrait) {
  const { botId, ref, variable } = job
  const mime = ref.startsWith('mascot:') ? 'image/svg+xml' : 'image/png'
  let base64 = ''
  for (let index = 0; index < 4; index++) {
    if (portraits.get(botId) !== job) return
    const part = await orca.plugin.request('attendance.avatar', { botId, avatar: ref, index })
    if (!part || typeof part.data !== 'string' || part.data.length > (AVATAR_CHUNK * 4) / 3)
      throw Error('invalid avatar')
    base64 += part.data
    if (!part.more) break
    if (index === 3) throw Error('oversized avatar')
  }
  const image = new Image()
  image.src = 'data:' + mime + ';base64,' + base64
  await image.decode()
  if (portraits.get(botId) !== job) return
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 80
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, 80, 80)
  document.documentElement.style.setProperty(
    variable,
    `var(--panel) url("${canvas.toDataURL()}") center / cover no-repeat`
  )
}
function pumpPortraits() {
  while (loadingPortraits < 3 && pendingPortraits.length) {
    const job = pendingPortraits.shift()!
    if (portraits.get(job.botId) !== job) continue
    loadingPortraits++
    void loadPortrait(job)
      .catch(() => {
        job.failed = true
      })
      .finally(() => {
        loadingPortraits--
        pumpPortraits()
      })
  }
}
function clearOldPortraits(retry: boolean) {
  const current = new Map(book.bots.map((bot) => [bot.id, bot.avatar]))
  for (const [id, job] of portraits) {
    if (current.get(id) === job.ref) {
      if (retry && job.failed) {
        job.failed = false
        pendingPortraits.push(job)
      }
      continue
    }
    document.documentElement.style.removeProperty(job.variable)
    portraits.delete(id)
  }
  pumpPortraits()
}
function avatar(bot?: Bot) {
  const agent = bot?.agent
  const tint = agent === 'codex' || agent === 'claude' || agent === 'dsh' || agent === 'codebuddy' ? agent : ''
  const ref = bot?.host === 'local' && typeof bot.avatar === 'string' ? bot.avatar : ''
  const emoji = isAvatarEmoji(ref) ? ref : ''
  let photo = 'none'
  if (bot && /^(?:mascot:[A-Z]\d|upload:[\w-]{1,64}(?::\d+)?)$/.test(ref)) {
    let job = portraits.get(bot.id)
    if (!job) {
      job = { botId: bot.id, ref, variable: '--bot-avatar-' + ++portraitId }
      portraits.set(bot.id, job)
      pendingPortraits.push(job)
      pumpPortraits()
    }
    photo = 'var(' + job.variable + ', none)'
  }
  return `<i class="avatar ${tint}" aria-hidden="true" data-emoji="${esc(emoji)}" style="--photo:${photo}">${emoji ? '' : icon('bot')}</i>`
}
function event(s: Span) {
  const when = (ms: number) => (ms ? day(ms) + ' ' + clock(ms) : t('unverified'))
  const end =
    s.result === 'suspended'
      ? t('blocked')
      : s.result === 'working'
        ? t('working')
        : !s.end && ['paused', 'awaiting'].includes(s.result)
          ? t('observed', { time: when(s.until) })
          : when(s.end)
  const partial = !s.start || (!s.end && s.result !== 'working' && s.result !== 'suspended')
  const start = s.start || s.resume || 0
  const len = start ? (partial ? '≥ ' : '') + duration(total([s], 0, s.until)) : '—'
  // A session can have multiple turns. Exclude the live clock (until).
  const record = JSON.stringify([
    s.bot,
    s.sid,
    s.uid,
    start,
    s.end,
    s.result === 'paused' || s.result === 'awaiting'
  ])
  return `<div class="event" tabindex="-1" data-record="${esc(record)}"><div class="event-top">${tag(s.group)}${s.worker ? `<small>${t('subchat')}</small>` : ''}
    <span class="${s.result === 'working' ? 'ok' : partial || ['waiting', 'blocked', 'failure'].includes(s.result) ? 'warn' : 'sub'}">${resultText(s.result, t('done'))}</span><span class="mono">${len}</span></div>
    <time>${when(s.start)} → ${end}</time>${s.resume && !s.start ? '<small>' + t('resumedAt', { time: when(s.resume) }) + '</small>' : ''}
    ${!start && s.end ? `<small>${t('endUntimed')}</small>` : ''}
    ${s.gaps?.length ? '<small class="warn">' + t('incomplete') + ' · ' + ui.count('gap', 'gaps', s.gaps.length) + '</small><small>' + s.gaps.map(([a, z]) => clock(a) + '–' + clock(z)).join(' · ') + '</small>' : ''}
    ${s.retries ? '<small>' + ui.count('retry', 'retries', s.retries) + '</small>' : ''}
    ${s.result === 'lost' ? '<small>' + t('lastAt', { time: when(s.until) }) + '</small>' : ''}</div>`
}
function folderDot(color?: string) {
  return isFolderColor(color)
    ? `<i aria-hidden="true" class="folder-dot" style="--folder-color:${color}"></i>`
    : ''
}
type FilterPreference = { search: string; folder: string; group: string; host: string; state: string; sort: string }
const filterPreference = 'panel.filters'
function defaultFilters(): FilterPreference {
  return { search: '', folder: '', group: '', host: '', state: 'all', sort: 'state' }
}
function normalizeFilters(raw: unknown): FilterPreference {
  const next = defaultFilters()
  if (!raw || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) return next
  const value = raw as Record<string, unknown>
  if (typeof value.search === 'string') next.search = value.search.slice(0, 200)
  if (typeof value.folder === 'string') next.folder = value.folder
  if (typeof value.group === 'string') next.group = value.group
  if (typeof value.host === 'string') next.host = value.host
  if (typeof value.state === 'string' && filterStates.has(value.state)) next.state = value.state
  if (typeof value.sort === 'string' && ['state', 'today', 'start', 'name'].includes(value.sort))
    next.sort = value.sort
  return next
}
function sameFilters(a: FilterPreference, b: FilterPreference) {
  return (
    a.search === b.search &&
    a.folder === b.folder &&
    a.group === b.group &&
    a.host === b.host &&
    a.state === b.state &&
    a.sort === b.sort
  )
}
let filters = defaultFilters()
let composingSearch = false
let filterRevision = 0
let filterWrites = Promise.resolve()
let pendingFilterWrite: FilterPreference | null = null
let writingFilters = false
function applyFilters(next: FilterPreference) {
  filters = next
  if (search.value !== next.search) search.value = next.search
  if (state.value !== next.state) state.value = next.state
  if (sort.value !== next.sort) sort.value = next.sort
  dismiss()
  render()
}
function saveFilters() {
  if (!orca.storage) return
  pendingFilterWrite = filters
  if (writingFilters) return
  writingFilters = true
  filterWrites = filterWrites.then(async () => {
    try {
      while (pendingFilterWrite) {
        const payload = pendingFilterWrite
        pendingFilterWrite = null
        await orca.storage.set(filterPreference, payload)
      }
    } catch {
      // Ignore reads queued by an earlier write so this edit stays visible.
      filterRevision++
      pendingFilterWrite = null
      toast('filtersFailed')
    } finally {
      writingFilters = false
    }
  })
}
function updateFilters(next: FilterPreference) {
  filterRevision++
  applyFilters(normalizeFilters(next))
  saveFilters()
}
function options(el: HTMLSelectElement, list: [string, string][], value = el.value) {
  const items = [['', t('all')], ...list]
  const html = items.map(([v, n]) => `<option value="${esc(v)}">${esc(n)}</option>`).join('')
  if (el.dataset.items !== html) {
    el.innerHTML = html
    el.dataset.items = html
  }
  // A saved choice may be absent until the profile or peer snapshot arrives.
  const next = items.some(([v]) => v === value) ? value : ''
  if (el.value !== next) el.value = next
  el.title = el.selectedOptions[0]?.text || ''
  el.parentElement!.classList.toggle('selected', !!el.value)
}
function folderScope(bots: Bot[]) {
  const folders = book.folders ?? []
  $('folderFilter').hidden = toggleFolders.hidden = !folders.length
  const choices: [string, string][] = []
  let ids: Set<string> | undefined
  let label = ''
  for (const f of folders) {
    const key = folderKey(f.id)
    const members = folderMemberIds({ bots, groups: book.groups }, f)
    choices.push([key, f.name + ' · ' + botsText(members.size)])
    if (filters.folder === key) {
      ids = members
      label = f.name
    }
  }
  if (folders.length) {
    const rest = bots.filter((b) => !primaryFolderId(book, b))
    if (rest.length) {
      choices.push([ungrouped, t('ungrouped') + ' · ' + botsText(rest.length)])
      if (filters.folder === ungrouped) {
        ids = new Set(rest.map((b) => b.id))
        label = t('ungrouped')
      }
    }
  }
  options(folder, choices, filters.folder)
  return { ids, label }
}
function render() {
  const action = visibleAction()
  renderPanel()
  restoreVisibleAction(action)
}
function renderPanel() {
  now = Date.now()
  const hosts = [...new Set([...book.bots, ...book.groups].map((b) => b.host))]
  options(
    host,
    hosts.map((h) => [h, displayHost(h)]),
    filters.host
  )
  options(
    group,
    book.groups
      .filter((g) => !host.value || host.value === g.host)
      .map((g) => [
        g.id,
        g.name +
          ' · ' +
          (g.complete ? botsText(g.members.length) : displayHost(g.host) + ' · ' + t('rosterMissing'))
      ]),
    filters.group
  )
  const scope = book.groups.find((g) => g.id === group.value)
  const hostBots = book.bots.filter((b) => !host.value || b.host === host.value)
  const { ids, label: activeFolderLabel } = folderScope(hostBots)
  const list = hostBots.filter(
    (b) => (!ids || ids.has(b.id)) && (!scope || scope.members.includes(b.id))
  )
  const q = search.value.toLowerCase().trim()
  const items = list
    .filter(
      (b) =>
        !q ||
        [
          b.name,
          b.agent,
          displayHost(b.host),
          ...book.groups.filter((g) => g.members.includes(b.id)).map((g) => g.name),
          ...botFoldersFor(book, b).map((f) => f.name)
        ]
          .join(' ')
          .toLowerCase()
          .includes(q)
    )
    .map((b) => describe(book, b, group.value, now))
  const order = ['working', 'waiting', 'idle', 'unknown']
  const shown = items.filter((r) => state.value === 'all' || r.state === state.value)
  shown.sort((a, b) => {
    if (sort.value === 'name') return a.bot.name.localeCompare(b.bot.name, ui.locale)
    if (sort.value === 'start') return (b.spans[0]?.start || 0) - (a.spans[0]?.start || 0)
    return (
      (sort.value === 'state' ? order.indexOf(a.state) - order.indexOf(b.state) : 0) ||
      b.today - a.today ||
      (b.spans[0]?.until || 0) - (a.spans[0]?.until || 0)
    )
  })
  // Do not move a member under a pointer, pinned tip, keyboard focus, or
  // a manually panned viewport when another Bot changes state mid-refresh.
  const scopeKey = JSON.stringify([
    range, q, folder.value, group.value, host.value, state.value, sort.value, groupByFolder
  ])
  const browsing =
    chart.matches(':hover') ||
    chart.contains(document.activeElement) ||
    pinned ||
    !!interactiveMode ||
    !!hotMember ||
    viewport.scrollTop > 0 ||
    (zoom > 1 && !!centeredView && Math.abs(centeredView.focus - 0.5) > 0.001)
  if (scopeKey === previousScope && browsing) {
    const prior = new Map(visibleRows.map((r, i) => [r.bot.id, i]))
    shown.sort((a, b) => (prior.get(a.bot.id) ?? Infinity) - (prior.get(b.bot.id) ?? Infinity))
  }
  previousScope = scopeKey
  visibleRows = shown
  const origin = scope?.host || host.value
  currentScopeFilter = {
    host: origin || undefined,
    group: group.value || undefined,
    botIds: q || folder.value || state.value !== 'all' ? new Set(shown.map((r) => r.bot.id)) : undefined
  }
  currentScopedNeeds = scopedNeeds(book, ignoredNeeds, now, currentScopeFilter)
  currentActiveNeeds = activeNeeds(book, ignoredNeeds, now, currentScopeFilter)
  currentIgnoredActiveNeeds = ignoredActiveNeeds(book, ignoredNeeds, now, currentScopeFilter)
  currentUnreadReplies = scopedUnreadReplies(book, dismissedReplies, currentScopeFilter)
  // Read all includes replies beyond the preview. Order and age text do not
  // change its targets, but a newer reply in the same conversation does.
  if (
    currentUnreadReplies.length !== unreadTargets.size ||
    currentUnreadReplies.some((r) => unreadTargets.get(r.key) !== r.end)
  ) {
    unreadTargets = new Map(currentUnreadReplies.map((r) => [r.key, r.end]))
    unreadVersion++
  }
  const localScope = !origin || origin === 'local'
  const needsPill = $<HTMLButtonElement>('needsPill')
  const activeCount = localScope ? currentActiveNeeds.length : 0
  const ignoredCount = localScope ? currentIgnoredActiveNeeds.length : 0
  needsPill.hidden = false
  needsPill.tabIndex = showOverviewBoard ? -1 : 0
  if (showOverviewBoard) needsPill.setAttribute('aria-disabled', 'true')
  else needsPill.removeAttribute('aria-disabled')
  needsPill.classList.toggle('muted', activeCount === 0 && ignoredCount > 0)
  needsPill.textContent =
    activeCount > 0
      ? t('needs') + ' ' + ui.number(activeCount)
      : ignoredCount > 0
        ? t('ignoredAll', { count: ignoredCount })
        : t('needs') + ' ' + ui.number(0)
  needsPill.title = localScope
    ? t('currentNeeds') +
      ' ' +
      recordsText(activeCount) +
      (ignoredCount ? ' · ' + t('ignored') + ' ' + recordsText(ignoredCount) : '')
    : t('localNeedsOnly')
  const unreadPill = $<HTMLButtonElement>('unreadPill')
  const unreadCount = localScope ? currentUnreadReplies.length : 0
  unreadPill.hidden = false
  unreadPill.tabIndex = showOverviewBoard ? -1 : 0
  if (showOverviewBoard) unreadPill.setAttribute('aria-disabled', 'true')
  else unreadPill.removeAttribute('aria-disabled')
  unreadPill.textContent = t('unread') + ' ' + ui.number(unreadCount)
  unreadPill.title = localScope ? t('unreadHint') : t('localUnreadOnly')
  const toggleNeedsBtn = $<HTMLButtonElement>('toggleNeeds')
  toggleNeedsBtn.hidden = !localScope || !(book.needsYou?.length ?? 0)
  toggleNeedsBtn.setAttribute('aria-checked', String(showNeedsYou))
  const summary = activity(book, shown, now, {
    ui,
    host: origin,
    pending: book.peerPending,
    failed,
    partial: !!(scope && !scope.complete)
  })
  const selectedFilter = !!(
    q || folder.value || scope || host.value || state.value !== 'all' || sort.value !== 'state'
  )
  $('filter').classList.toggle('selected', selectedFilter)
  $('clearFilters').hidden = !selectedFilter
  const scopeLabel = t('heading', {
    scope: scope?.name || activeFolderLabel || (host.value ? displayHost(host.value) : t('allBots'))
  })
  $('board').setAttribute('aria-label', scopeLabel)
  $('filter').title = [scopeLabel, t('beijing'), ui.date(now)].join(' · ')
  $('active').textContent = summary.label
  $('active').classList.toggle('live', !summary.uncertain || summary.active > 0)
  $('active').classList.toggle('unchecked', summary.uncertain && !summary.active)
  const activeHint = summary.tasks > summary.active ? ' · ' + t('parallelHint', { count: summary.tasks }) : ''
  $('active').title = (summary.uncertain ? t('confirmedHint') : t('countOnce')) + activeHint
  const showPeer = origin
    ? origin !== 'local'
    : book.bots.some((b) => b.host !== 'local') || !!book.remoteWarnings?.length
  const localStamp = book.native ? book.localAt : book.at
  const peerStamp = book.native ? book.remoteAt : book.at
  const peerOld =
    !!showPeer && (!peerStamp || now - peerStamp > 30_000 || now < peerStamp || !!book.remoteWarnings?.length)
  const localOld =
    !!book.at &&
    (!localStamp || now - localStamp > LOCAL_TTL || now < localStamp || !!book.localWarnings?.length)
  $('localSync').hidden = !!origin && origin !== 'local'
  $('peerSync').hidden = !showPeer
  $('updated').textContent = localStamp ? clock(localStamp) : '—'
  $('peerTime').textContent = book.peerPending ? t('syncing') : peerStamp ? clock(peerStamp) : t('unknown')
  $('peerSync').classList.toggle('late', peerOld || failed)
  $('localSync').classList.toggle('late', localOld || failed)
  $('peerSync').title =
    t('peerCheck') + ' · ' + (peerStamp ? day(peerStamp) + ' ' + clock(peerStamp) : t('notYet'))
  $('localSync').title =
    t('localCheck') + ' · ' + (localStamp ? day(localStamp) + ' ' + clock(localStamp) : t('notYet'))
  for (const b of ranges) b.setAttribute('aria-pressed', String(b.dataset.range === range))
  const incomplete = scope && !scope.complete
  $('count').textContent =
    incomplete && !list.length
      ? t('rosterUnverified')
      : (shown.length === list.length ? '' : ui.number(shown.length) + ' / ') + botsText(list.length)
  const mainEl = document.querySelector('main')!
  mainEl.classList.toggle('timeline-hidden', !showTimeline)
  mainEl.classList.toggle('overview-hidden', !showOverviewBoard)
  $('timelineSummary').hidden = showTimeline
  const tlBarBtn = $<HTMLButtonElement>('toggleTimelineBar')
  tlBarBtn.setAttribute('aria-expanded', String(showTimeline))
  const tlLabel = t(showTimeline ? 'collapseTimeline' : 'expandTimeline')
  tlBarBtn.title = tlLabel
  tlBarBtn.setAttribute('aria-label', tlLabel)
  const tlBarLabel = tlBarBtn.querySelector<HTMLElement>('.ov-toggle-label')
  if (tlBarLabel) tlBarLabel.textContent = t(showTimeline ? 'collapse' : 'expand')
  const gantt = showTimeline && viewMode.value === 'gantt'
  const topology = showTimeline && viewMode.value === 'topology'
  viewport.hidden = !gantt
  topoView.hidden = !topology
  for (const el of ganttControls) el.hidden = !gantt
  topoControls.hidden = !topology
  for (const btn of viewButtons)
    btn.setAttribute('aria-pressed', String(btn.dataset.switchView === viewMode.value))
  renderOverviewBoard(shown, localScope, summary)
  $('empty').hidden = !gantt || shown.length > 0
  if (gantt && !shown.length) {
    $('empty').textContent =
      incomplete && !list.length
        ? t('peerNoRoster')
        : !book.at && !failed
          ? t('loading')
          : book.bots.length
            ? t('noMatches')
            : t('noBots')
    if (incomplete && scope)
      $('empty').append(
        makeButton(t('allOnHost'), () => {
          updateFilters({ ...filters, host: scope.host, folder: '', group: '', search: '', state: 'all' })
        })
      )
  }
  if (!topology && topoView.dataset.topoSig) {
    topoView.replaceChildren()
    delete topoView.dataset.topoSig
  }
  if (gantt) draw(shown)
  else {
    clearProbe()
    if (topology) renderTopology(shown)
    if (interactiveMode !== 'needs-pill' && interactiveMode !== 'unread-pill') dismiss()
  }
  if (tipCloseTimer === 0) {
    if (interactiveMode === 'needs-pill') {
      if (!showOverviewBoard) showNeedsPillTip(pinned, !languageChanged)
      else dismiss()
    } else if (interactiveMode === 'unread-pill') {
      if (!showOverviewBoard) showUnreadPillTip(pinned, !languageChanged)
      else dismiss()
    } else if (interactiveMode === 'needs-seg') {
      const btn = gantt
        ? Array.from(chart.querySelectorAll<HTMLButtonElement>('.ny-target')).find(
            (b) => b.dataset.nyKey === activeNeedSegKey
          )
        : undefined
      if (btn) showNeedSegmentTip(btn, pinned, !languageChanged)
      else dismiss()
    }
  }
  if (viewingNeeds && drawer.open) renderNeedsDrawer()
}
function makeButton(text: string, onclick: () => void) {
  const b = document.createElement('button')
  b.textContent = text
  b.onclick = onclick
  return b
}
const ranges = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-range]'))
const rangePreference = 'timeline.range'
let rangeRevision = 0
let rangeWrites = Promise.resolve()
let pendingRangeWrite: TimelineRange | null = null
let writingRange = false
function normalizeRange(raw: unknown): TimelineRange {
  return raw === 'work' || raw === '3' || raw === '6' ? raw : 'day'
}
function applyRange(next: TimelineRange) {
  range = next
  zoomTo(1, undefined, true)
}
function saveRange() {
  if (!orca.storage) return
  pendingRangeWrite = range
  if (writingRange) return
  writingRange = true
  rangeWrites = rangeWrites.then(async () => {
    try {
      while (pendingRangeWrite !== null) {
        const next = pendingRangeWrite
        pendingRangeWrite = null
        await orca.storage.set(rangePreference, next)
      }
    } catch {
      // Discard reads queued by earlier writes so the latest choice stays visible.
      rangeRevision++
      pendingRangeWrite = null
      toast('rangeFailed')
    } finally {
      writingRange = false
    }
  })
}
const merge = $('merge')
const preference = 'timeline.mergeAdjacent'
let mergeAdjacent = true
function applyMerge(value: boolean) {
  mergeAdjacent = value
  merge.setAttribute('aria-checked', String(value))
  dismiss()
  if (showTimeline) draw(visibleRows)
}
let writes = Promise.resolve()
let preferenceRevision = 0
merge.onclick = () => {
  const next = !mergeAdjacent
  preferenceRevision++
  applyMerge(next)
  writes = writes.then(() => orca.storage.set(preference, next)).catch(() => toast('prefsFailed'))
}
const showOverviewPreference = 'panel.showOverviewBoard'
const showTimelinePreference = 'panel.showTimeline'
const showNeedsPreference = 'panel.showNeedsYou'
const showDepthPreference = 'panel.showConcurrencyDepth'
const groupByFolderPreference = 'panel.groupByFolder'
const popoverWidthPreference = 'panel.popoverWidth'
const ignoredNeedsPreference = 'panel.ignoredNeedsYou'
const dismissedRepliesPreference = 'panel.dismissedReplies'
const DEFAULT_POPOVER_WIDTH = 440
const MIN_POPOVER_WIDTH = 300
const MAX_POPOVER_WIDTH = 760
let showOverviewBoard = false
let showTimeline = true

// Serialize writes per control so a late storage read cannot undo a newer click.
function boardPreference<T extends string>(key: string, initial: T, alternate: T) {
  let value = initial
  let revision = 0
  let writes = Promise.resolve()
  function apply(next: T) {
    if (value === next) return
    value = next
    dismiss()
    clearProbe()
    render()
  }
  return {
    key,
    get value() { return value },
    set(next: T) {
      revision++
      apply(next)
      if (orca.storage)
        writes = writes.then(() => orca.storage.set(key, next)).catch(() => toast('prefsFailed'))
    },
    async read() {
      const current = ++revision
      try {
        await writes
        const saved = await orca.storage.get(key)
        if (current === revision) apply(saved === alternate ? alternate : initial)
      } catch { /* retain the current local choice */ }
    }
  }
}
const ganttControls = Array.from(document.querySelectorAll<HTMLElement>('#tools .legend, #tools .range, .history-hint, .explain'))
const topoControls = document.querySelector<HTMLElement>('.topo-key')!
const viewButtons = Array.from($('viewSwitch').querySelectorAll<HTMLButtonElement>('[data-switch-view]'))
const viewMode = boardPreference('panel.viewMode', 'gantt', 'topology')
$('viewSwitch').onclick = (event) => {
  const next = (event.target as Element).closest('button')?.dataset.switchView
  if (next === 'gantt' || next === 'topology') viewMode.set(next)
}
let showNeedsYou = true
let showConcurrencyDepth = true
let groupByFolder = false
let popoverWidth = DEFAULT_POPOVER_WIDTH
let resizingPopover = false
let stopPopoverResize: ((commit: boolean) => void) | null = null
let ignoredNeeds = new Set<string>()
let dismissedReplies: Record<string, number> = {}
let showOverviewRevision = 0,
  showTimelineRevision = 0,
  showNeedsRevision = 0,
  showDepthRevision = 0,
  groupByFolderRevision = 0,
  popoverWidthRevision = 0,
  ignoredRevision = 0,
  dismissedRevision = 0
let showOverviewWrites = Promise.resolve(),
  showTimelineWrites = Promise.resolve(),
  showNeedsWrites = Promise.resolve(),
  showDepthWrites = Promise.resolve(),
  groupByFolderWrites = Promise.resolve(),
  popoverWidthWrites = Promise.resolve(),
  ignoredWrites = Promise.resolve(),
  dismissedWrites = Promise.resolve()
const toggleOverview = $('toggleOverview')
const toggleTimeline = $('toggleTimeline')
const toggleNeeds = $('toggleNeeds')
const toggleDepth = $('toggleDepth')
const toggleFolders = $('groupByFolder')
function normalizePopoverWidth(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_POPOVER_WIDTH
  return Math.round(Math.max(MIN_POPOVER_WIDTH, Math.min(MAX_POPOVER_WIDTH, raw)))
}
function applyPopoverWidth(value: number) {
  popoverWidth = normalizePopoverWidth(value)
  $('tip').style.setProperty('--pop-w', popoverWidth + 'px')
}
function savePopoverWidth(value: number) {
  const next = normalizePopoverWidth(value)
  popoverWidthRevision++
  applyPopoverWidth(next)
  if (!orca.storage) return
  popoverWidthWrites = popoverWidthWrites
    .then(() => orca.storage.set(popoverWidthPreference, next))
    .catch(() => {
      popoverWidthRevision++
      toast('widthFailed')
    })
}
function applyShowOverview(value: boolean, redraw = render) {
  showOverviewBoard = value
  toggleOverview.setAttribute('aria-checked', String(value))
  dismiss()
  redraw()
}
function applyShowTimeline(value: boolean, redraw = render) {
  showTimeline = value
  toggleTimeline.setAttribute('aria-checked', String(value))
  if (!value) clearProbe()
  dismiss()
  redraw()
}
function setShowOverview(next: boolean) {
  showOverviewRevision++
  applyShowOverview(next)
  if (!orca.storage) return
  showOverviewWrites = showOverviewWrites
    .then(() => orca.storage.set(showOverviewPreference, next))
    .catch(() => {
      showOverviewRevision++
      toast('prefsFailed')
    })
}
function setShowTimeline(next: boolean) {
  showTimelineRevision++
  applyShowTimeline(next)
  if (!orca.storage) return
  showTimelineWrites = showTimelineWrites
    .then(() => orca.storage.set(showTimelinePreference, next))
    .catch(() => {
      showTimelineRevision++
      toast('prefsFailed')
    })
}
toggleOverview.onclick = () => setShowOverview(!showOverviewBoard)
toggleTimeline.onclick = () => setShowTimeline(!showTimeline)
const overviewBar = $('toggleOverviewBar')
const timelineBar = $('toggleTimelineBar')
// The frame's resize event can arrive after its new intersections. Observe
// the root during layout too, and use the previous visibility once per size.
const visibleToggles = new Set<Element>()
let lastViewportWidth = innerWidth,
  lastViewportHeight = innerHeight
function checkToggleResize() {
  if (innerWidth === lastViewportWidth && innerHeight === lastViewportHeight) return
  lastViewportWidth = innerWidth
  lastViewportHeight = innerHeight
  const active = document.activeElement
  if (active && visibleToggles.has(active) && active.matches(':focus-visible')) revealKeyboardToggle(active)
}
new ResizeObserver(checkToggleResize).observe(document.documentElement)
const toggleVisibility = new IntersectionObserver((entries) => {
  for (const { target, intersectionRatio } of entries) {
    if (intersectionRatio === 1) visibleToggles.add(target)
    else visibleToggles.delete(target)
  }
}, { threshold: 1 })
toggleVisibility.observe(overviewBar)
toggleVisibility.observe(timelineBar)
function toggleClipped(button: Element) {
  const r = button.getBoundingClientRect()
  const board = button.closest('#overviewBoard, #board')!.getBoundingClientRect()
  return (
    r.top < Math.max(0, board.top) ||
    r.bottom > Math.min(innerHeight, board.bottom) ||
    r.left < Math.max(0, board.left) ||
    r.right > Math.min(innerWidth, board.right)
  )
}
function renderStoredToggle() {
  const button = document.activeElement
  if (button !== overviewBar && button !== timelineBar) return render()
  // Either heading can move. Compare the button itself, since aria-expanded
  // may change, and sample before layout so a manual scroll is respected.
  const visible = button.matches(':focus-visible') && !toggleClipped(button)
  renderPanel()
  if (visible && toggleClipped(button)) revealKeyboardToggle(button)
}
function revealKeyboardToggle(button: Element) {
  requestAnimationFrame(() => {
    if (document.activeElement !== button || !button.matches(':focus-visible')) return
    if (toggleClipped(button)) button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
}
overviewBar.onclick = (e) => {
  setShowOverview(!showOverviewBoard)
  if (e.detail === 0) revealKeyboardToggle(overviewBar)
}
timelineBar.onclick = (e) => {
  setShowTimeline(!showTimeline)
  if (e.detail === 0) revealKeyboardToggle(timelineBar)
}
function applyShowNeeds(value: boolean) {
  showNeedsYou = value
  toggleNeeds.setAttribute('aria-checked', String(value))
  dismiss()
  render()
}
function applyShowDepth(value: boolean) {
  showConcurrencyDepth = value
  toggleDepth.setAttribute('aria-checked', String(value))
  chart.classList.toggle('flat-depth', !value)
}
function applyGroupByFolder(value: boolean) {
  groupByFolder = value
  toggleFolders.setAttribute('aria-checked', String(value))
  dismiss()
  render()
}
toggleFolders.onclick = () => {
  const next = !groupByFolder
  groupByFolderRevision++
  applyGroupByFolder(next)
  if (!orca.storage) return
  groupByFolderWrites = groupByFolderWrites
    .then(() => orca.storage.set(groupByFolderPreference, next))
    .catch(() => {
      groupByFolderRevision++
      toast('prefsFailed')
    })
}
toggleNeeds.onclick = () => {
  const next = !showNeedsYou
  showNeedsRevision++
  applyShowNeeds(next)
  if (!orca.storage) return
  showNeedsWrites = showNeedsWrites
    .then(() => orca.storage.set(showNeedsPreference, next))
    .catch(() => {
      showNeedsRevision++
      toast('prefsFailed')
    })
}
toggleDepth.onclick = () => {
  const next = !showConcurrencyDepth
  showDepthRevision++
  applyShowDepth(next)
  if (!orca.storage) return
  showDepthWrites = showDepthWrites
    .then(() => orca.storage.set(showDepthPreference, next))
    .catch(() => {
      showDepthRevision++
      toast('prefsFailed')
    })
}
function normalizeIgnored(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) return new Set()
  const out = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string' && item && item.length <= 80) out.add(item)
    if (out.size >= 200) break
  }
  return out
}
function normalizeDismissed(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const cutoff = Date.now() - UNREAD_WINDOW
  const out: Record<string, number> = {}
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(
      ([k, v]) =>
        typeof k === 'string' &&
        k.length > 0 &&
        k.length <= 160 &&
        typeof v === 'number' &&
        Number.isSafeInteger(v) &&
        v >= cutoff
    )
    .sort((a, b) => (b[1] as number) - (a[1] as number))
    .slice(0, 100)
  for (const [k, v] of entries) out[k] = v as number
  return out
}
function saveIgnoredNeeds() {
  if (!orca.storage) return
  const payload = [...ignoredNeeds].slice(-200)
  ignoredWrites = ignoredWrites
    .then(() => orca.storage.set(ignoredNeedsPreference, payload))
    .catch(() => {
      ignoredRevision++
      toast('ignoreFailed')
    })
}
function ignoreNeed(uid: string) {
  if (!uid || ignoredNeeds.has(uid)) return
  ignoredRevision++
  ignoredNeeds.add(uid)
  saveIgnoredNeeds()
  render()
  toast('ignoredOne')
}
function restoreNeed(uid: string) {
  if (!ignoredNeeds.delete(uid)) return
  ignoredRevision++
  saveIgnoredNeeds()
  render()
}
function restoreAllNeeds() {
  if (!ignoredNeeds.size) return
  ignoredRevision++
  ignoredNeeds.clear()
  saveIgnoredNeeds()
  render()
  toast('restored')
}
function saveDismissedReplies() {
  dismissedReplies = normalizeDismissed(dismissedReplies)
  if (!orca.storage) return
  const payload = { ...dismissedReplies }
  dismissedWrites = dismissedWrites
    .then(() => orca.storage.set(dismissedRepliesPreference, payload))
    .catch(() => {
      dismissedRevision++
      toast('readFailed')
    })
}
function dismissReply(key: string, end: number) {
  if (!key || !Number.isSafeInteger(end) || end <= 0) return
  if ((dismissedReplies[key] ?? 0) >= end) return
  dismissedRevision++
  dismissedReplies[key] = end
  saveDismissedReplies()
  render()
}
function dismissAllReplies(version: string) {
  if (!unreadTargets.size || version !== String(unreadVersion)) return
  dismissedRevision++
  for (const [key, end] of unreadTargets) dismissedReplies[key] = Math.max(dismissedReplies[key] ?? 0, end)
  saveDismissedReplies()
  dismiss()
  render()
}
let latestJump = 0
type JumpTarget = PluginRequests['attendance.jump']['input']
async function jumpTo(payload: JumpTarget) {
  const request = ++latestJump
  const notify = (key: Key) => toast(key, 'jump')
  try {
    const res = await orca.plugin.request('attendance.jump', payload)
    if (request !== latestJump) return
    if (res?.ok) {
      dismiss()
      if (res.fallback === 'workspace') notify('jumpFallback')
      else if (lastToast?.source === 'jump') clearToast()
      return res.fallback !== 'workspace'
    }
    if (res?.reason === 'superseded') return
    if (res?.reason === 'permission') notify('permission')
    else if (res?.reason === 'cancelled') notify('jumpCancelled')
    else if (res?.reason === 'rate_limited') notify('jumpRateLimited')
    else if (res?.reason === 'remote') notify('remote')
    else if (res?.reason === 'failed') notify('jumpFailed')
    else notify('notFound')
  } catch (err) {
    if (request !== latestJump) return
    const code = (err as { code?: string })?.code
    if (code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted')
      notify('permission')
    else if (code === 'cancelled') notify('jumpCancelled')
    else if (code === 'rate_limited') notify('jumpRateLimited')
    else notify('jumpFailed')
  }
}
const tip = $('tip'),
  allParts = $('allParts'),
  tipResize = $('tipResize')
let choices: string[] = []
let hotMember: HTMLElement | undefined
let hot = '',
  pinned = false
let restoringSegment: HTMLButtonElement | undefined
let interactiveMode: '' | 'needs-pill' | 'unread-pill' | 'needs-seg' | 'member-card' = ''
let activeNeedSegKey = ''
let tipCloseTimer = 0
function cancelDismiss() {
  if (tipCloseTimer) {
    clearTimeout(tipCloseTimer)
    tipCloseTimer = 0
  }
}
function focusedSegmentTip() {
  const focus = document.activeElement
  return !!hot && (tip.contains(focus) || (focus instanceof HTMLButtonElement && focus.dataset.key === hot))
}
function scheduleDismiss() {
  cancelDismiss()
  if (pinned || resizingPopover || focusedSegmentTip() || (!interactiveMode && !hot)) return
  tipCloseTimer = window.setTimeout(() => {
    tipCloseTimer = 0
    if (!pinned && !resizingPopover && !focusedSegmentTip()) dismiss()
  }, 220)
}
tipResize.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !tip.classList.contains('interactive')) return
  e.preventDefault()
  e.stopPropagation()
  stopPopoverResize?.(false)
  cancelDismiss()
  resizingPopover = true
  pinned = true
  tip.classList.add('pinned', 'resizing')
  const pointerId = e.pointerId
  const startX = e.clientX
  const startRect = tip.getBoundingClientRect()
  const startWidth = startRect.width
  const startLeft = startRect.left
  const prevWidth = popoverWidth
  let latest = normalizePopoverWidth(startWidth)
  let moved = false
  try {
    tipResize.setPointerCapture(pointerId)
  } catch {
    /* Synthetic events in tests may not have an active pointer capture target. */
  }
  const onMove = (ev: PointerEvent) => {
    if (!resizingPopover) return
    if (!moved && Math.abs(ev.clientX - startX) < 2) return
    moved = true
    const maxAllowed = Math.max(MIN_POPOVER_WIDTH, Math.min(MAX_POPOVER_WIDTH, innerWidth - 14))
    latest = Math.round(Math.max(MIN_POPOVER_WIDTH, Math.min(maxAllowed, startWidth + (ev.clientX - startX))))
    applyPopoverWidth(latest)
    const width = tip.offsetWidth
    tip.style.left = Math.max(6, Math.min(innerWidth - width - 6, startLeft)) + 'px'
    const anchor = interactiveAnchor()
    if (anchor) placePopover(anchor, true)
    else {
      const height = tip.offsetHeight
      const curTop = parseFloat(tip.style.top) || startRect.top
      tip.style.top = Math.max(6, Math.min(innerHeight - height - 6, curTop)) + 'px'
    }
  }
  const stop = (commit: boolean) => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
    try {
      if (tipResize.hasPointerCapture?.(pointerId)) tipResize.releasePointerCapture(pointerId)
    } catch {
      /* Ignore release errors when capture already ended. */
    }
    if (stopPopoverResize === stop) stopPopoverResize = null
    resizingPopover = false
    tip.classList.remove('resizing')
    if (commit && moved) savePopoverWidth(latest)
    else if (!commit && moved) applyPopoverWidth(prevWidth)
  }
  const onUp = () => stop(true)
  const onCancel = () => stop(false)
  stopPopoverResize = stop
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onCancel)
})
tipResize.addEventListener('dblclick', (e) => {
  if (!tip.classList.contains('interactive')) return
  e.preventDefault()
  e.stopPropagation()
  savePopoverWidth(DEFAULT_POPOVER_WIDTH)
  const anchor = interactiveAnchor()
  if (anchor) placePopover(anchor, true)
  else {
    const rect = tip.getBoundingClientRect()
    tip.style.left = Math.max(6, Math.min(innerWidth - tip.offsetWidth - 6, rect.left)) + 'px'
    tip.style.top = Math.max(6, Math.min(innerHeight - tip.offsetHeight - 6, rect.top)) + 'px'
  }
})
type PieceInfo = { key: string; part: RecordPart; start: number; end: number }
type TargetInfo = { name: string; host: string; piece: PieceInfo; cluster?: PieceInfo[] }
let byKey = new Map<string, TargetInfo>()
let overGap = false
const MAX_TIP_PARTS = 6
function tipClock(ms: number) {
  return (dateBJ(ms) === dateBJ(now) ? '' : day(ms) + ' ') + clock(ms)
}
function ongoing({ span, pause }: RecordPart) {
  return !span.end && (pause || span.result === 'working' || span.result === 'suspended')
}
function tipPieceRange(part: RecordPart, start: number, end: number) {
  const { span, pause } = part
  const from = tipClock(start) + ' – '
  if (ongoing(part) && end === span.until)
    return from + (pause || span.result === 'suspended' ? t('blocked') : t('working'))
  return from + (dateBJ(start) === dateBJ(end) ? clock(end) : tipClock(end))
}
function pieceLabel({ part }: PieceInfo, label = description(part, ui).label) {
  return source(part.span.group) + (part.span.worker ? ' · ' + t('subchat') : '') + ' · ' + label
}
function pieceDuration({ part, start, end }: PieceInfo, elapsed: string) {
  const split = start !== (part.span.start || part.span.resume) || end !== part.span.until
  const title = part.pause ? t('pauseDuration') : split ? t('partDuration') : t('duration')
  return title + ' ' + (split ? duration(end - start) : elapsed) + (part.pause ? ' · ' + t('excluded') : '')
}
function sortedPieces(cluster: PieceInfo[]) {
  return cluster.slice().sort((a, b) => a.start - b.start || b.end - a.end)
}
// These chronological pieces already exclude gaps and waits. Count overlapping work only once.
function effectiveWorkMs(sorted: PieceInfo[]) {
  let total = 0
  let through = 0
  for (const { part, start, end } of sorted) {
    if (part.pause) continue
    total += Math.max(0, end - Math.max(through, start))
    through = Math.max(through, end)
  }
  return total
}
let reviewedCluster: TargetInfo | undefined
function showCluster(target: TargetInfo) {
  dismiss()
  viewingNeeds = false
  reviewing = true
  reviewedCluster = target
  renderCluster(target)
  openDrawer(target.name + ' · ' + t('merged'))
}
function renderCluster({ cluster }: TargetInfo) {
  if (!cluster) return
  const list = sortedPieces(cluster)
  $('detail').innerHTML =
    `<p class="sub">${t('effective')} ${duration(effectiveWorkMs(list))} · ${segmentsText(list.length)} · ${t('excludeGaps')}</p>` +
    list
      .map(({ part, start, end }) => {
        const d = description(part, ui)
        return (
          '<div class="event"><div class="event-top">' +
          tag(part.span.group) +
          (part.span.worker ? `<small>${t('subchat')}</small>` : '') +
          '<span>' +
          d.label +
          '</span></div><time>' +
          tipPieceRange(part, start, end) +
          '</time><small>' +
          (part.pause ? t('blockedUntimed') : t('part') + ' ' + duration(end - start)) +
          (d.note ? ' · ' + d.note : '') +
          '</small></div>'
        )
      })
      .join('')
}
function clearMember() {
  hotMember?.removeAttribute('aria-describedby')
  hotMember = undefined
  tip.classList.remove('member-card')
}
let cardTrigger: HTMLElement | undefined
function enterCard(trigger: HTMLElement) {
  if (tip.hidden) return
  cardTrigger = trigger
  $('tipText').focus({ preventScroll: true })
}
function dismiss() {
  cancelWorkflowLabels()
  const trigger = cardTrigger
  stopPopoverResize?.(false)
  cancelDismiss()
  clearMember()
  interactiveMode = ''
  activeNeedSegKey = ''
  overGap = false
  choices = []
  hot = ''
  pinned = false
  tip.classList.remove('interactive', 'pinned', 'resizing')
  tip.style.removeProperty('--pop-space')
  tip.style.removeProperty('--card-space')
  tip.hidden = true
  chart.querySelector('.picked')?.classList.remove('picked')
  if (trigger) (trigger.hidden || !trigger.isConnected ? $('filter') : trigger).focus({ preventScroll: true })
  cardTrigger = undefined
}
function interactiveAnchor(): DOMRect | undefined {
  if (interactiveMode === 'needs-pill') return needsPillEl.getBoundingClientRect()
  if (interactiveMode === 'unread-pill') return unreadPillEl.getBoundingClientRect()
  if (interactiveMode === 'needs-seg') {
    const btn = Array.from(chart.querySelectorAll<HTMLButtonElement>('.ny-target')).find(
      (b) => b.dataset.nyKey === activeNeedSegKey
    )
    return btn?.getBoundingClientRect()
  }
  return undefined
}
function placePopover(rect: DOMRect, keepLeft = false) {
  const margin = 6
  const gap = 6
  const above = Math.max(0, Math.floor(rect.top - margin - gap))
  const below = Math.max(0, Math.floor(innerHeight - rect.bottom - margin - gap))
  const tipText = $('tipText')
  const popList = tipText.querySelector<HTMLElement>('.pop-list')
  const currentHeight = tip.getBoundingClientRect().height
  const extraText = Math.max(0, tipText.scrollHeight - tipText.clientHeight)
  const extraList = popList ? Math.max(0, popList.scrollHeight - popList.clientHeight) : 0
  const naturalHeight = Math.ceil(currentHeight + extraText + extraList)
  const placeBelow = naturalHeight <= below || (naturalHeight > above && below >= above)
  const space = placeBelow ? below : above
  tip.style.setProperty('--pop-space', space + 'px')
  const width = tip.offsetWidth
  const height = tip.getBoundingClientRect().height
  const currentLeft = parseFloat(tip.style.left)
  const desiredLeft =
    keepLeft && Number.isFinite(currentLeft) ? currentLeft : rect.left + rect.width / 2 - width / 2
  const left = Math.max(margin, Math.min(innerWidth - width - margin, desiredLeft))
  const top = placeBelow
    ? Math.min(innerHeight - height - margin, rect.bottom + gap)
    : Math.max(margin, rect.top - height - gap)
  tip.style.left = left + 'px'
  tip.style.top = top + 'px'
}
function setInteractiveHtml(html: string, fromTick: boolean, anchor?: DOMRect) {
  cancelWorkflowLabels()
  $('tipText').setAttribute('role', 'group')
  $('tipText').setAttribute('aria-label', t(interactiveMode === 'unread-pill' ? 'unread' : 'needs'))
  updateActions($('tipText'), html)
  tip.classList.add('interactive')
  tip.classList.toggle('pinned', pinned)
  tip.hidden = false
  if (!resizingPopover && anchor) placePopover(anchor, fromTick)
}
function showNeedsPillTip(pin = false, fromTick = false) {
  if (drawer.open || upgrade.open) return dismiss()
  if (!fromTick) cancelDismiss()
  clearMember()
  clearProbe()
  chart.querySelector('.picked')?.classList.remove('picked')
  hot = ''
  activeNeedSegKey = ''
  interactiveMode = 'needs-pill'
  pinned = pin
  allParts.hidden = true
  const localScope = !currentScopeFilter.host || currentScopeFilter.host === 'local'
  const active = localScope
    ? currentActiveNeeds.slice().sort((a, b) => a.start - b.start || a.number - b.number)
    : []
  const ignoredCount = localScope ? currentIgnoredActiveNeeds.length : 0
  const rows = active
    .slice(0, 8)
    .map((n) => needRowHtml(n, 'active'))
    .join('')
  const moreNote =
    active.length > 8
      ? `<div class="pop-sub">${t('moreNeeds', { records: recordsText(active.length - 8) })}</div>`
      : ''
  const emptyCopy = !localScope
    ? t('localNeedsOnly')
    : ignoredCount > 0
      ? t('noPending')
      : t('noNeeds')
  const html = `
    <div class="pop-head"><strong>${t('needsNow', { records: recordsText(active.length) })}</strong><span class="pop-num">${ignoredCount ? t('ignored') + ' ' + ui.number(ignoredCount) : ''}</span></div>
    <div class="pop-list">${rows || `<div class="pop-sub">${emptyCopy}</div>`}</div>
    ${moreNote}
    <div class="pop-foot"><span>${t('removeHint')}</span><button type="button" class="pop-link" data-open-needs-drawer="1">${ignoredCount ? t('manage', { count: ignoredCount }) : t('seeDetails')}</button></div>`
  setInteractiveHtml(html, fromTick, $('needsPill').getBoundingClientRect())
}
function showUnreadPillTip(pin = false, fromTick = false) {
  if (drawer.open || upgrade.open) return dismiss()
  if (!fromTick) cancelDismiss()
  clearMember()
  clearProbe()
  chart.querySelector('.picked')?.classList.remove('picked')
  hot = ''
  activeNeedSegKey = ''
  interactiveMode = 'unread-pill'
  pinned = pin
  allParts.hidden = true
  const localScope = !currentScopeFilter.host || currentScopeFilter.host === 'local'
  const list = localScope ? currentUnreadReplies.slice(0, 10) : []
  const totalUnread = localScope ? currentUnreadReplies.length : 0
  const rows = list.map((r) => unreadRowHtml(r)).join('')
  const emptyCopy = localScope ? t('noUnread') : t('localUnreadOnly')
  const html = `
    <div class="pop-head"><strong>${ui.count('reply', 'replies', totalUnread)}</strong></div>
    <div class="pop-sub">${t('repliesHint')}</div>
    <div class="pop-list">${rows || `<div class="pop-sub">${emptyCopy}</div>`}</div>
    ${
      totalUnread > 1
        ? `<div class="pop-foot"><span>${t('clearOnOpen')}</span><button type="button" class="pop-link" data-dismiss-all-replies="${unreadVersion}">${t('readAll')}</button></div>`
        : totalUnread === 1
          ? `<div class="pop-foot"><span>${t('jumpRead')}</span></div>`
          : ''
    }`
  setInteractiveHtml(html, fromTick, $('unreadPill').getBoundingClientRect())
}
function showNeedSegmentTip(button: HTMLButtonElement, pin = false, fromTick = false) {
  const key = button.dataset.nyKey || ''
  const seg = byNeedKey.get(key)
  if (!seg || drawer.open || upgrade.open) return dismiss()
  if (!fromTick) cancelDismiss()
  clearMember()
  chart.querySelector('.picked')?.classList.remove('picked')
  button.classList.add('picked')
  hot = ''
  interactiveMode = 'needs-seg'
  activeNeedSegKey = key
  pinned = pin
  allParts.hidden = true
  const ongoing = seg.records.some((r) => isNeedActive(r, now)) && seg.b >= now - 1500
  const rangeStr =
    tipClock(seg.a) + ' → ' + (ongoing ? t('through', { time: tipClock(seg.b) }) : tipClock(seg.b))
  const durStr = duration(seg.b - seg.a)
  if (fromTick && !tip.hidden) {
    const durEl = tip.querySelector<HTMLElement>('.ny-seg-dur')
    const rangeEl = tip.querySelector<HTMLElement>('.ny-seg-range')
    if (durEl && rangeEl && durEl.dataset.segKey === key) {
      if (durEl.textContent !== durStr) durEl.textContent = durStr
      if (rangeEl.textContent !== rangeStr) rangeEl.textContent = rangeStr
      return
    }
  }
  const rows = seg.records
    .slice(0, 6)
    .map((n) => needRowHtml(n, isNeedActive(n, now) ? 'active' : 'history'))
    .join('')
  const ignoredCount = currentIgnoredActiveNeeds.length
  const html = `
    <div class="pop-head"><strong>${t('needsSegment')} · ${recordsText(seg.records.length)}</strong><span class="pop-num mono ny-seg-dur" data-seg-key="${esc(key)}">${durStr}</span></div>
    <div class="pop-sub mono ny-seg-range">${esc(rangeStr)}</div>
    <div class="pop-list">${rows}</div>
    ${seg.records.length > 6 ? `<div class="pop-sub">${t('moreSeg', { records: recordsText(seg.records.length - 6) })}</div>` : ''}
    <div class="pop-foot"><span>${t('notWork')}</span><button type="button" class="pop-link" data-open-needs-drawer="1">${ignoredCount ? t('manage', { count: ignoredCount }) : t('seeDetails')}</button></div>`
  setInteractiveHtml(html, fromTick, button.getBoundingClientRect())
}
function tipGroup(id: string) {
  if (!id || id === '?') return ''
  const name = book.groups.find((g) => g.id === id)?.name
  return name ? `<span class="tip-badge group" title="${esc(name)}">${esc(name)}</span>` : ''
}
function tipRow({ part, start, end }: PieceInfo, sharedGroup: boolean, current: boolean) {
  const { span, pause } = part
  let tags = sharedGroup ? '' : tipGroup(span.group)
  if (span.worker) tags += `<span class="tip-badge worker">${t('subtask')}</span>`
  if (pause || span.result === 'suspended') tags += `<span class="tip-badge warn">${t('blocked')}</span>`
  else if (span.result === 'working') tags += `<span class="tip-badge live">${t('working')}</span>`
  if (!span.start || (!span.end && !ongoing(part)) || part.kind === 'sample')
    tags += `<span class="tip-badge warn">${t('unknown')}</span>`
  return `<div class="tip-part${current ? ' current' : ''}">
    <time class="tip-time">${tipPieceRange(part, start, end)}</time>
    ${tags ? '<span class="tip-tags">' + tags + '</span>' : ''}
    <span class="tip-len mono${pause ? ' warn' : ''}">${pause ? t('excluded') : duration(end - start)}</span></div>`
}
function tipNotes(list: PieceInfo[]) {
  const notes = new Set<string>()
  for (const part of new Set(list.map((piece) => piece.part))) {
    if (!part.span.start && !part.span.resume) notes.add(t('startUntimed'))
    const note = description(part, ui, true).note
    for (const item of note.split(' · ')) if (item) notes.add(item)
  }
  return notes.size ? `<div class="tip-note">${esc([...notes].join(' · '))}</div>` : ''
}
async function openWorkflow(target = {}) {
  if (orca.shell?.openExternal) {
    try {
      const { url } = await orca.plugin.request('attendance.workflowBrowser', {
        ...target,
        theme: document.documentElement.classList.contains('light') ? 'light' : 'dark',
        locale: orca.locale
      })
      const out = await orca.shell.openExternal(url)
      if (out?.opened === true || out?.reason === 'cancelled') return
    } catch { /* The browser or worker may be unavailable. Try the built-in editor. */ }
  }
  try {
    if (await orca.plugin.request('attendance.workflowOpen', target)) return
  } catch { /* The installed worker may still be restarting. */ }
  toast('openFailed')
}
$('workflowCurrent').onclick = () => void openWorkflow()
// The chart key includes the turn and split interval, but not the advancing end time.
// Resolve times from the latest draw for both lookups and clicks held across a tick.
function workflowTarget(key: string) {
  const { part, start, end } = byKey.get(key)!.piece
  return { sid: part.span.sid, turn: part.span.uid || '', start, end }
}
const workflowLabels = workflowTipLabels()
let labelTimer = 0
function cancelWorkflowLabels() {
  clearTimeout(labelTimer)
  workflowLabels.cancel()
}
function labelWorkflows() {
  const buttons = Array.from(tip.querySelectorAll<HTMLButtonElement>('[data-workflow]'))
  if (!buttons.length) return cancelWorkflowLabels()
  const keys = buttons.map((button) => button.dataset.workflow!)
  const request = workflowLabels.begin(hot, keys, performance.now())
  if (!request) return
  clearTimeout(labelTimer)
  const current = () =>
    request.current() &&
    !tip.hidden &&
    buttons.every((button, i) =>
      button.isConnected && button.dataset.workflow === keys[i] && byKey.has(keys[i])
    )
  labelTimer = window.setTimeout(async () => {
    try {
      if (!current()) return
      // A single pixel can cover more intervals than one worker request permits.
      const targets = keys.map(workflowTarget)
      for (let i = 0; i < targets.length; i += WORKFLOW_LABEL_BATCH) {
        const batch = targets.slice(i, i + WORKFLOW_LABEL_BATCH)
        const result = await orca.plugin.request('attendance.workflowLabels', batch)
        if (!current() || result.length !== batch.length) return
        request.apply(i, result)
        for (let j = i; j < i + result.length; j++) {
          const label = buttons[j].previousElementSibling!
          const text = workflowLabels.text(keys[j], ui)
          if (label.textContent !== text) {
            label.textContent = text
            label.setAttribute('title', text)
          }
        }
      }
    } catch {
      // Keep the last good title and the action usable if the index is unavailable.
    } finally {
      request.finish(performance.now())
    }
  }, 90)
}
function segmentTip(data: TargetInfo) {
  const hits = choices.map((key) => byKey.get(key)?.piece).filter((piece) => piece !== undefined)
  if (!hits.length) hits.push(data.piece)
  const current = new Set(overGap ? [] : hits)
  const list = sortedPieces(data.cluster ?? hits)
  const count = list.length
  const groupId = list[0].part.span.group
  const sharedGroup = count > 1 && list.every(({ part }) => part.span.group === groupId)
  const host = hostName(data.host, book.hostNames, ui, true)
  let html = `<div class="tip-head"><strong>${esc(data.name)}</strong><span class="tip-host">${esc(host)}</span></div>`
  if (count > 1) {
    const work = effectiveWorkMs(list)
    const total = work ? `${t('effective')} <time class="mono">${duration(work)}</time>` : t('allBlocked')
    html += `<div class="tip-summary"><span class="tip-total">${total}</span>`
    if (data.cluster) html += `<span>${segmentsText(count)}</span>`
    if (overGap) html += `<span class="tip-badge gap">${t('gapSkipped')}</span>`
    else if (current.size > 1)
      html += `<span class="tip-badge concurrent">${t('concurrent', { count: current.size })}</span>`
    if (sharedGroup) html += tipGroup(groupId)
    html += '</div>'
  }

  // Reserve space for every hit, even when the cursor is near the end of a long cluster.
  let remaining = MAX_TIP_PARTS - current.size
  const visible = data.cluster ? list.filter((piece) => current.has(piece) || remaining-- > 0) : list
  const rows = visible.map(piece => {
    const row = tipRow(piece, sharedGroup, count > 1 && current.has(piece))
    if (data.host !== 'local' || !piece.part.span.sid) return row
    const label = esc(workflowLabels.text(piece.key, ui))
    return row + `<div class="workflow-tip"><strong title="${label}">${label}</strong>
      <button data-workflow="${esc(piece.key)}">${t('wfView')} ↗</button></div>`
  })
  html += `<div class="tip-parts">${rows.join('')}</div>` + tipNotes(list)
  if (data.cluster && !pinned) {
    const hidden = count - visible.length
    const hint = hidden ? t('moreParts', { count: hidden }) : t('seeMore')
    html += `<div class="tip-foot">${hint}</div>`
  }
  return html
}
function memberActivity(r: Row) {
  if (r.active.length)
    return t('currentWork', { sources: [...new Set(r.active.map((s) => source(s.group)))].join(' / ') })
  const start = midnightBJ(now)
  const today = r.spans.filter((s) => s.until >= start && (s.start || s.resume || s.until) <= now)
  const last = today[0] ?? r.spans[0]
  if (!last) return t('nothingToday')
  if (!today.length) return t('latest') + ' ' + day(last.until) + ' ' + clock(last.until)
  const from = last.start
    ? tipClock(last.start)
    : last.resume
      ? t('resumed', { time: tipClock(last.resume) })
      : t('startUnknown')
  const to = last.end ? tipClock(last.end) : t('lastConfirmed', { time: tipClock(last.until) })
  return t(today.length === 1 ? 'oneActivity' : 'recentActivity', { count: today.length, from, to })
}
const topoStatuses = {
  working: 'topoStatusWorking',
  needs_you: 'topoStatusNeedsYou',
  waiting: 'topoStatusWaiting',
  blocked: 'topoStatusBlocked',
  idle: 'idle',
  unknown: 'unknown',
  unread: 'unread'
} as const
const topoTiers = { bot: 'topoTierBot', tasks: 'topoTierTasks', exec: 'topoTierExec' } as const
function branchTime(since: number) {
  if (!since) return '—'
  const ms = Math.max(0, now - since)
  return ms < 3600_000 ? duration(ms).slice(3) : duration(ms)
}
type Branch = Exclude<TopoNode, { kind: 'bot' }>
function jumpAttrs(jump: Branch['jump']) {
  if (!jump) return ''
  if (jump.kind === 'terminal')
    return `type="button" data-jump-kind="terminal" data-jump-bot="${esc(jump.botId)}" data-jump-pane="${esc(jump.paneKey)}"`
  return jump.kind === 'group'
    ? `type="button" data-jump-kind="group" data-jump-group="${esc(jump.groupId)}"`
    : `type="button" data-jump-kind="chat" data-jump-bot="${esc(jump.botId)}" data-jump-chat="${esc(jump.chatId)}"`
}
function pairedHost(node: Branch) {
  return node.kind !== 'task' && node.host.startsWith('runtime:') ? node.host : ''
}
function branchAction(node: Branch) {
  const host = pairedHost(node)
  return host ? `type="button" data-peer-info="${esc(host)}"` : jumpAttrs(node.jump)
}
function branchTag(node: Branch) {
  if (node.kind === 'task') return '#' + node.number
  if (node.terminal) return t('topoTerminal')
  return t(node.kind === 'worker' ? 'topoWorker' : node.grouped ? 'topoGroupChat' : 'topoChatTag')
}
function branchTimer(node: Branch) {
  return node.kind === 'task' || !isLiveBranch(node)
    ? ''
    : `<time class="topo-elapsed" data-topo-since="${node.since}">${branchTime(node.since)}</time>`
}
function tickBranches(container: HTMLElement) {
  container.querySelectorAll<HTMLElement>('[data-topo-since]').forEach((el) => {
    const value = branchTime(Number(el.dataset.topoSince))
    if (el.textContent !== value) el.textContent = value
  })
}
function renderLiveList(topo: BotTopology, signature: string) {
  // Show a task and its running branches before filling spare rows with pending work.
  const live = topo.execs.filter(isLiveBranch)
  const all = [...topo.tasks.slice(0, 1), ...live, ...topo.tasks.slice(1)]
  const rows = all.slice(0, 3).map((node) => {
    const action = branchAction(node)
    const tag = action ? 'button' : 'div'
    const type = branchTag(node)
    const label = t(topoStatuses[node.status])
    const name = type === node.name ? label : node.name
    const trailing =
      node.kind !== 'task' && node.status === 'working'
        ? branchTimer(node)
        : node.name === type
          ? ''
          : `<span>${label}</span>`
    return `<${tag} class="profile-live-row" ${action} data-status="${node.status}" title="${esc(node.name + ' · ' + label)}">
      <b class="dot"></b><span class="live-tag">${esc(type)}</span><span class="live-name">${esc(name)}</span>${trailing}
    </${tag}>`
  })
  const count = all.length + topo.overflowTasks + topo.overflowExecs - rows.length
  const more = count
    ? `<button type="button" class="live-more" data-switch-view="topology">${t('topoMoreInGraph', { count })}</button>`
    : ''
  return `<div class="profile-live-list" data-topo-sig="${esc(signature)}">${rows.join('')}${more}</div>`
}
type PlacedNode = ReturnType<typeof layoutGlobalTopology>['nodes'][number]
function topoNode(node: PlacedNode, disclosure?: { count: number; open: boolean }) {
  const style = `left:${node.x}px;top:${node.y}px;width:${node.w}px;height:${node.h}px`
  const root = node.kind === 'bot'
  const task = node.kind === 'task'
  const status = root ? node.state : node.status
  const label = root ? labelText(status) : t(topoStatuses[node.status])
  const toggle = root && disclosure?.count
    ? `type="button" data-tabs-for="${esc(node.botId)}" aria-expanded="${disclosure.open}" aria-controls="${node.id}-tabs"`
    : ''
  const compact = disclosure && !disclosure.open ? ' topo-compact' : ''
  const control = disclosure?.count
    ? `<span class="topo-open-count">${esc(t('topoOpenCount', { count: disclosure.count }))}${icon('down')}</span>`
    : ''
  const action = root
    ? toggle
    : !task && node.host === 'local' && node.reply
      ? `type="button" ${jumpAttrsForReply(node.reply)}`
      : branchAction(node)
  const taskKey = task ? ` data-topo-task="${node.number}" data-item-uid="${esc(node.uid)}"` : ''
  const tab = node.kind === 'chat' && node.tab
  const tabLabel = tab ? t(tab === 'current' ? 'topoCurrentTab' : 'topoOpenTab') : ''
  const tabAttrs = tab ? ` data-tab="${tab}"` + (tab === 'current' ? ' aria-current="true"' : '') : ''
  const tabTag = tab ? `<span class="topo-tab">${esc(tabLabel)}</span>` : ''
  const tag = action ? 'button' : 'div'
  // Only lane roots receive keyboard focus. A folded Bot can have its own tab toggle.
  const attrs = action || (!disclosure ? 'tabindex="0"' : '')
  const botKey = root ? ` data-topo-bot="${esc(node.botId)}"` : ''
  const prefix = root
    ? avatar(book.bots.find((b) => b.id === node.botId))
    : task
      ? node.name === '#' + node.number
        ? ''
        : `<span class="topo-number">${esc(branchTag(node))}</span>`
      : icon(node.terminal ? 'terminal' : node.kind)
  const terminal = !root && !task && node.terminal
  const detail = root
    ? label + (node.activeCount > 1 ? ' ×' + ui.number(node.activeCount) : '')
    : terminal
      ? t('topoTerminal') + ' · ' + label
      : task || status !== 'working'
        ? label
        : t(node.kind === 'worker' ? 'topoWorkerLive' : node.grouped ? 'topoGroupLive' : 'topoChatLive')
  const timer = root ? '' : branchTimer(node)
  const pending = !root && !task && node.reply && isLiveBranch(node) ? t('unread') : ''
  const replyTag = pending ? `<span class="topo-reply">${esc(pending)}</span>` : ''
  const host = task ? 'local' : node.host
  const badge =
    host === 'local'
      ? ''
      : `<span class="topo-host" title="${esc(displayHost(host))}">${esc(shortHost(host))}</span>`
  const more =
    root && node.more ? `<span class="topo-more">${t('topoMore', { count: node.more })}</span>` : ''
  const hint = task
    ? t(node.jump ? 'topoItemChat' : 'topoMissingChat')
    : !root && pairedHost(node)
      ? t('pairedLocation', { host: shortHost(node.host) })
      : !root && node.jump && t('topoJumpHint')
  const close = !root && !task && node.closable && node.jump?.kind === 'chat'
    ? `<button type="button" class="topo-close" aria-haspopup="dialog" data-close-bot="${esc(node.jump.botId)}"
        data-close-chat="${esc(node.jump.chatId)}" title="${esc(t('closeChatAction'))}"
        aria-label="${esc(t('closeChatAction') + ' · ' + node.name)}"
        style="left:${node.x + node.w - 28}px;top:${node.y + node.h - 27}px">${icon('close')}</button>`
    : ''
  const title = [node.name, terminal ? detail : label, pending, tabLabel, hint].filter(Boolean).join(' · ')
  return `<${tag} ${attrs} class="topo-node topo-${node.kind}${compact}" data-topo-id="${node.id}"${botKey}${taskKey}${tabAttrs}
    data-status="${esc(status)}" style="${style}" title="${esc(title)}">
    <span class="topo-name">${prefix}<span>${esc(node.name)}</span></span>
    <span class="topo-detail"><b class="dot"></b><span>${esc(detail)}</span>${replyTag}${tabTag}${badge}${more}${timer}${control}</span>
  </${tag}>${close}`
}
function topoEdge(edge: TopoEdge, index: number) {
  const { from, to, d, kind, status, x1, y1 } = edge
  const tone = status === 'idle' || status === 'unknown' ? ' idle'
    : status === 'waiting' || status === 'blocked' ? ' paused' : ''
  const id = 'topo-path-' + from + '-' + to
  const marker = kind === 'owns' ? ' marker-end="url(#topo-arrow)"' : ''
  const pulse =
    status === 'working' && kind !== 'owns'
      ? `<circle class="topo-pulse" r="2"><animateMotion dur="${kind === 'chat' ? 3.6 : 2.4}s" begin="-${index * 0.7}s" repeatCount="indefinite"><mpath href="#${id}"/></animateMotion></circle>`
      : ''
  return `<g class="topo-edge-group topo-${kind}${tone}" data-from="${from}" data-to="${to}">
    <path id="${id}" d="${d}"${marker}/><circle r="2" cx="${x1}" cy="${y1}"/>${pulse}</g>`
}
const expandedTabs = new Set<string>()
function topologySection(
  graph: ReturnType<typeof buildGlobalTopology>,
  direction: 'LR' | 'TB',
  containerWidth: number,
  group?: 'idle' | 'unknown'
) {
  const bots = group ? graph[group] : undefined
  if (!(bots ?? graph.lanes).length) return ''
  const { width, height, headers, nodes, edges, dividers } = layoutGlobalTopology(
    graph, direction, containerWidth, group && { group, expanded: expandedTabs }
  )
  const labels = headers.map(
    ({ tier, x, y, w }) => `<span class="topo-tier" style="left:${x}px;top:${y}px;width:${w}px">${t(topoTiers[tier])}</span>`
  )
  // Each lane starts with its Bot. Keep the disclosure and its associated
  // list adjacent in the keyboard order, including on narrow screens.
  let cursor = 0
  const cards = bots
    ? bots.map((bot) => {
        const root = nodes[cursor++]
        const count = bot.openTabs?.length ?? 0
        const open = !!count && expandedTabs.has(bot.botId)
        const card = topoNode(root, { count, open })
        if (!count) return card
        const chats = open ? nodes.slice(cursor, cursor + count).map((n) => topoNode(n)).join('') : ''
        if (open) cursor += count
        return card +
          `<div id="${root.id}-tabs" class="topo-open-list" role="group" aria-label="${esc(bot.name)}"${open ? '' : ' hidden'}>${chats}</div>`
      }).join('')
    : nodes.map((n) => topoNode(n)).join('')
  const marker = group ? '' : `<defs><marker id="topo-arrow" markerWidth="5" markerHeight="6" refX="5" refY="3" orient="auto" markerUnits="userSpaceOnUse">
    <path d="M0 0 L5 3 L0 6 Z" stroke="none" fill="currentColor"/></marker></defs>`
  const canvas = `<div class="topo-canvas${group ? '' : ' topo-stage'}" data-direction="${direction}" style="width:${width}px;height:${height}px">
    ${labels.join('')}
    ${dividers.map((y) => `<div class="topo-divider" style="top:${y}px"></div>`).join('')}
    <svg class="topo-svg" aria-hidden="true" viewBox="0 0 ${width} ${height}">
      ${marker}
      ${edges.map(topoEdge).join('')}
    </svg>
    ${cards}
  </div>`
  if (!group) return canvas
  const expanded = topoView.querySelector<HTMLDetailsElement>(`details[data-group="${group}"]`)?.open
  const title = t(group === 'idle' ? 'topoIdleBots' : 'topoUnknownBots', { count: graph[group].length })
  return `<details class="topo-roster" data-group="${group}" style="width:${width}px"${expanded ? ' open' : ''}>
    <summary data-roster="${group}">${icon('down')}${esc(title)}</summary>
    ${canvas}
  </details>`
}
function renderTopology(rows: Row[]) {
  const graph = buildGlobalTopology(rows, book, group.value, now, ui, currentUnreadReplies)
  const containerWidth = topoView.clientWidth
  const direction = topologyDirection(graph, containerWidth)
  const signature = JSON.stringify([
    graph,
    [...expandedTabs],
    rows.map((r) => [r.bot.avatar, r.bot.agent]),
    ui.locale,
    book.hostNames,
    direction,
    direction === 'TB' ? containerWidth : 0
  ])
  if (topoView.dataset.topoSig === signature) return tickBranches(topoView)
  topoView.dataset.topoSig = signature
  if (!rows.length) {
    topoView.innerHTML = `<div class="topo-empty">${icon('topology')}<strong>${t('topoEmptyTitle')}</strong>
      <span>${t('topoEmptyHint')}</span><button type="button" data-switch-view="gantt">${t('topoSwitchToGantt')}</button></div>`
    return
  }
  const focusable = 'button, summary, [data-topo-bot][tabindex]'
  const focused = topoView.querySelector<HTMLElement>(`:is(${focusable}):focus`)
  topoView.innerHTML =
    topologySection(graph, direction, containerWidth) +
    topologySection(graph, direction, containerWidth, 'unknown') +
    topologySection(graph, direction, containerWidth, 'idle')
  if (focused) {
    // A chat and several item cards can all open the same window.
    const keys = ['topoBot', 'jumpBot', 'jumpGroup', 'jumpChat', 'jumpPane', 'closeBot', 'closeChat', 'topoTask', 'roster', 'tabsFor']
    const replacement = Array.from(topoView.querySelectorAll<HTMLElement>(focusable)).find((el) =>
      keys.every((key) => el.dataset[key] === focused.dataset[key])
    )
    const next = replacement ?? topoView
    next.focus({ preventScroll: true })
  }
}

function memberCard(r: Row, liveList: string) {
  const { bot } = r
  const model = [bot.model, bot.effort && '(' + bot.effort + ')'].filter(Boolean).join(' ')
  const environment = [displayHost(bot.host), agentName(bot.agent), model].filter(Boolean).join(' · ')
  const groups = book.groups.filter((g) => g.members.includes(bot.id))
  const chips = groups.slice(0, 4).map((g) => '<span class="tag">' + esc(g.name) + '</span>')
  if (groups.length > 4) chips.push('<span class="tag">+' + ui.number(groups.length - 4) + '</span>')
  const notes = [
    memberActivity(r),
    r.elsewhere.length ? t('elsewhere') : '',
    r.unclocked.length ? t('noStart') : ''
  ].filter(Boolean)
  const count = r.active.length > 1 ? ' ×' + ui.number(r.active.length) : ''
  const specialty = typeof bot.specialty === 'string' ? bot.specialty.trim() : ''
  const jumpAction =
    bot.host === 'local'
      ? `<button type="button" class="pop-btn jump" data-jump-kind="bot" data-jump-bot="${esc(bot.id)}">${t('openWindow')} ↗</button>`
      : ''
  return `<div class="profile-head" data-avatar="${esc(bot.avatar ?? '')}">${avatar(bot)}
    <strong>${esc(bot.name)}</strong>
    <div class="profile-badges"><span class="state ${esc(r.state)}"><b class="dot"></b>${esc(labelText(r.state) + count)}</span>
      ${bot.paused ? `<span class="profile-paused">${t('paused')}</span>` : ''}</div></div>
    <p class="profile-env">${esc(environment)}</p>
    ${specialty ? '<p class="profile-role">' + esc(specialty) + '</p>' : ''}
    ${group.value ? '<small>' + esc(t('scopeOnly', { group: source(group.value) })) + '</small>' : ''}
    <div class="stats">
      <div><small>${t('todayTime')}</small><time class="profile-today" data-profile-bot="${esc(bot.id)}">${esc(duration(r.today))}</time></div>
      <div><small>${t('activeTime')}</small><time class="profile-elapsed">${r.timed.length ? esc(duration(r.elapsed)) : '—'}</time></div>
    </div>
    ${liveList}
    <p class="profile-activity">${esc(notes.join(' · '))}</p>
    ${chips.length ? '<div class="profile-groups">' + chips.join('') + '</div>' : ''}
    ${jumpAction ? `<div class="profile-foot">${jumpAction}</div>` : ''}`
}
function placeMemberCard(member: HTMLElement) {
  const rect = member.getBoundingClientRect()
  const right = rect.right + 8
  const width = tip.offsetWidth
  const beside = right + width <= innerWidth - 6
  // Leave a 6px gap both at the trigger and at the viewport edge.
  const above = rect.top - 12
  const below = innerHeight - rect.bottom - 12
  const space = beside ? innerHeight - 12 : Math.max(above, below)
  tip.style.setProperty('--card-space', space + 'px')
  const height = tip.getBoundingClientRect().height
  const top = beside ? rect.top - 6 : below >= above ? rect.bottom + 6 : rect.top - height - 6
  tip.style.left = Math.max(6, Math.min(beside ? right : rect.left, innerWidth - width - 6)) + 'px'
  tip.style.top = Math.max(6, Math.min(top, innerHeight - height - 6)) + 'px'
}
function showMemberCard(member: HTMLElement, fromTick = false) {
  const row = visibleRows.find((r) => r.bot.id === member.dataset.bot)
  if (!row || !chart.contains(member) || drawer.open || upgrade.open) return dismiss()
  if (fromTick && tipCloseTimer !== 0) return placeMemberCard(member)
  if (!fromTick) cancelDismiss()
  const changed = hotMember !== member
  if (changed) {
    dismiss()
    clearProbe()
    hotMember = member
    interactiveMode = 'member-card'
    tip.classList.remove('pinned', 'interactive')
    tip.classList.add('member-card')
    allParts.hidden = true
    member.setAttribute('aria-describedby', 'tipText')
  }
  const topo = buildBotTopology(row, book, group.value, now, ui)
  const nextSig = topo ? JSON.stringify([topo, ui.locale]) : undefined
  if (fromTick && !tip.hidden && hotMember === member) {
    const topoEl = tip.querySelector<HTMLElement>('.profile-live-list')
    const todayEl = tip.querySelector<HTMLElement>('.profile-today')
    const elapsedEl = tip.querySelector<HTMLElement>('.profile-elapsed')
    const stateEl = tip.querySelector<HTMLElement>('.profile-badges .state')
    const nextToday = duration(row.today)
    const nextElapsed = row.timed.length ? duration(row.elapsed) : '—'
    const nextState =
      labelText(row.state) + (row.active.length > 1 ? ' ×' + ui.number(row.active.length) : '')
    if (
      todayEl?.dataset.profileBot === row.bot.id &&
      tip.querySelector<HTMLElement>('.profile-head')?.dataset.avatar === (row.bot.avatar ?? '') &&
      elapsedEl &&
      stateEl?.textContent === nextState &&
      topoEl?.dataset.topoSig === nextSig
    ) {
      if (topoEl) tickBranches(topoEl)
      if (todayEl.textContent !== nextToday) todayEl.textContent = nextToday
      if (elapsedEl.textContent !== nextElapsed) elapsedEl.textContent = nextElapsed
      return placeMemberCard(member)
    }
  }
  $('tipText').setAttribute('role', 'group')
  $('tipText').setAttribute('aria-label', row.bot.name)
  const liveList = topo ? renderLiveList(topo, nextSig!) : ''
  updateActions($('tipText'), memberCard(row, liveList))
  tip.hidden = false
  if (changed) $('tipText').scrollTop = 0
  placeMemberCard(member)
}
function showTip(button: HTMLElement) {
  cancelDismiss()
  clearMember()
  interactiveMode = ''
  activeNeedSegKey = ''
  tip.classList.remove('interactive')
  const key = button.dataset.key || ''
  const data = byKey.get(key)
  if (!data) return dismiss()
  chart.querySelector('.picked')?.classList.remove('picked')
  button.classList.add('picked')
  hot = key
  const { cluster } = data
  allParts.hidden = !pinned || !cluster
  if (pinned && cluster) {
    allParts.textContent = t('viewAll', { count: cluster.length })
    allParts.onclick = () => showCluster(data)
  }
  $('tipText').setAttribute('role', 'tooltip')
  $('tipText').removeAttribute('aria-label')
  updateActions($('tipText'), segmentTip(data))
  labelWorkflows()
  tip.classList.toggle('pinned', pinned)
  tip.hidden = false
  const rect = button.getBoundingClientRect()
  const room = Math.max(rect.top, innerHeight - rect.bottom) - 12
  tip.style.setProperty('--segment-room', Math.max(80, room) + 'px')
  // offsetHeight rounds up fractional room and can flip a tall card onto its trigger.
  const { width, height } = tip.getBoundingClientRect()
  tip.style.left = Math.max(5, Math.min(innerWidth - width - 10, rect.x + rect.width / 2 - width / 2)) + 'px'
  tip.style.top =
    Math.max(5, rect.bottom + height + 12 > innerHeight ? rect.top - height - 6 : rect.bottom + 6) + 'px'
}
// Use the continuous, unrounded scale. Bars have display-only padding and
// merged gaps, so neither their geometry nor the hit target can tell time.
const probe = $('probe')
const readout = probe.querySelector('time')!
let pointer: { x: number; y: number } | undefined
let displayPeriod: Period
function clearProbe() {
  pointer = undefined
  probe.hidden = true
  chart.style.removeProperty('--nudge')
}
function updateProbe() {
  if (!pointer) return
  const scale = chart.querySelector('.scale .rail')?.getBoundingClientRect()
  const last = chart.querySelector('.track:last-child:not(.scale)')?.getBoundingClientRect()
  if (!scale || !last || viewport.hidden || drawer.open || upgrade.open) return clearProbe()
  const { x, y } = pointer
  const bounds = viewport.getBoundingClientRect()
  const left = chart.querySelector('.scale .member')!.getBoundingClientRect().right
  const right = Math.min(scale.right, bounds.left + viewport.clientWidth)
  const bottom = Math.min(last.bottom, bounds.top + viewport.clientHeight)
  if (x < left || x > right || y < scale.top || y >= bottom) return clearProbe()
  // Only share the clock when the pointer lands on a physical pixel
  // painted orange. Even one neighboring pixel uses the continuous axis.
  const needle = chart.querySelector('.scale .needle')?.getBoundingClientRect()
  const dpr = window.devicePixelRatio
  const pixel = Math.floor(x * dpr)
  const onNow = needle && pixel >= Math.round(needle.left * dpr) && pixel < Math.round(needle.right * dpr)
  const at = onNow ? now : timeAt(displayPeriod, (x - scale.left) / scale.width)
  const text = probeTime(at, now, ui)
  if (readout.textContent !== text) readout.textContent = text
  probe.hidden = false
  const width = readout.getBoundingClientRect().width
  const marker = chart.querySelector<HTMLElement>('.marker:not([data-cropped])')?.getBoundingClientRect()
  let start = Math.max(left, Math.min(x - width / 2, right - width))
  let nudge = 0
  if (marker) {
    // Measure the original position, not the last pointer-induced offset.
    // Move only the badge if we can make room on the pointer's side.
    const origin = marker.left - (parseFloat(chart.style.getPropertyValue('--nudge')) || 0)
    const before = origin - 5 - width
    const after = origin + marker.width + 5
    if (start < after && start > before) {
      const roomLeft = before - left
      const roomRight = right - after - width
      const preferRight = x >= origin + marker.width / 2
      const canShift = right - left >= width + marker.width + 5
      const useRight = canShift
        ? (preferRight && roomRight >= -width / 2) || roomLeft < -width / 2
        : roomRight >= 0
      nudge = canShift ? (useRight ? Math.min(0, roomRight) : Math.max(0, -roomLeft)) : 0
      start = (useRight ? after : before) + nudge
    }
  }
  chart.style.setProperty('--nudge', nudge + 'px')
  readout.style.left = Math.max(bounds.left, start) + 'px'
  probe.style.top = scale.top + 5 + 'px'
  probe.style.height = Math.max(0, bottom - scale.top - 5) + 'px'
  probe.style.setProperty('--x', pixel / dpr + 'px')
  probe.toggleAttribute('data-now', !!onNow)
}
viewport.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return clearProbe()
  pointer = { x: e.clientX, y: e.clientY }
  updateProbe()
})
viewport.addEventListener('pointerleave', clearProbe)
viewport.addEventListener('pointercancel', clearProbe)
document.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'mouse') clearProbe()
})
window.addEventListener('blur', clearProbe)
document.addEventListener('visibilitychange', clearProbe)

// When a user pans a zoomed view, keep their chosen point on the scale.
// Only a geometry change should move the scroller; ticks and refreshes
// must not fight manual navigation.
let centeredView:
  | { width: number; visible: number; focus: number; applied: number; client: number }
  | undefined
let layoutScroll: { left: number; top: number } | undefined
// Measure text against the unobstructed viewport, keeping the tick and the
// corresponding grid line in their true positions. Visibility retains size
// for the next scroll event and does not move the ticks underneath.
function clipLabels() {
  if (zoom === 1) {
    chart.querySelectorAll('[data-cropped]').forEach((el) => el.removeAttribute('data-cropped'))
    return
  }
  const left = chart.querySelector('.scale .member')!.getBoundingClientRect().right
  const right = viewport.getBoundingClientRect().left + viewport.clientWidth
  const marker = chart.querySelector<HTMLElement>('.marker')
  const needle = chart.querySelector('.scale .needle')?.getBoundingClientRect()
  if (marker && needle) {
    const x = needle.left + needle.width / 2
    marker.toggleAttribute('data-cropped', x < left || x > right)
    const center = Math.max(left + 21, Math.min(right - 21, x))
    marker.style.left = center - chart.querySelector('.scale .rail')!.getBoundingClientRect().left + 'px'
  }
  const labels = Array.from(chart.querySelectorAll('.ticks time'), (el) => {
    const rect = el.getBoundingClientRect()
    return { el, hide: rect.left < left || rect.right > right }
  })
  for (const { el, hide } of labels) el.toggleAttribute('data-cropped', hide)
}
function placeRolling(width: number, visible: number) {
  if (!rolling(range)) {
    centeredView = undefined
    return
  }
  if (centeredView?.width === width && centeredView.visible === visible) return
  const focus = zoom === 1 ? 0.5 : (centeredView?.focus ?? 0.5)
  viewport.scrollLeft = width * focus - visible / 2
  centeredView = { width, visible, focus, applied: viewport.scrollLeft, client: viewport.clientWidth }
}
viewport.addEventListener('scroll', () => {
  // Scroll events arrive after layout. Only ignore the position actually set by
  // the redraw, so a wheel or scrollbar movement in the same frame still wins.
  const automatic = layoutScroll?.left === viewport.scrollLeft && layoutScroll.top === viewport.scrollTop
  layoutScroll = undefined
  if (!automatic) dismiss()
  if (viewport.hidden) return
  if (zoom > 1) clipLabels()
  updateProbe()
  const view = centeredView
  if (!view || zoom === 1 || viewport.clientWidth !== view.client || viewport.scrollLeft === view.applied)
    return
  view.focus = (viewport.scrollLeft + view.visible / 2) / view.width
  view.applied = viewport.scrollLeft
})
type FolderSection = Pick<BotFolder, 'id' | 'name' | 'color'> & { rows: Row[] }
function timelineTracks(rows: Row[]): (Row | FolderSection)[] {
  if (!groupByFolder || !book.folders?.length || folder.value) return rows
  const sections = new Map<string, FolderSection>()
  for (const { id, name, color } of book.folders)
    sections.set(id, { id: folderKey(id), name, color, rows: [] })
  sections.set('', { id: ungrouped, name: t('ungrouped'), rows: [] })
  for (const row of rows) sections.get(primaryFolderId(book, row.bot))!.rows.push(row)
  const tracks: (Row | FolderSection)[] = []
  for (const section of sections.values()) {
    if (!section.rows.length) continue
    tracks.push(section)
    if (!collapsedFolders.has(section.id)) tracks.push(...section.rows)
  }
  return tracks
}
function folderTrack({ id, name, color, rows }: FolderSection, rail: string) {
  const active = rows.filter((r) => r.active.length).length
  const count = active ? ' · ' + t('activeShort', { count: active }) : ''
  const label = esc(name + ' · ' + botsText(rows.length) + count)
  return (
    '<div class="track folder-track" data-kind="folder"><div class="member folder-member">' +
    `<button type="button" class="folder-row-btn" data-folder-toggle="${esc(id)}" aria-expanded="${!collapsedFolders.has(id)}" aria-label="${label}" title="${label}">` +
    icon('down') +
    folderDot(color) +
    `<span>${esc(name)}</span>` +
    `<b class="folder-count mono${active ? ' active' : ''}">${ui.number(active || rows.length)}</b></button></div>` +
    `<div class="rail">${rail}</div></div>`
  )
}
function draw(rows: Row[]) {
  if (viewport.hidden) return
  const { scrollLeft, scrollTop } = viewport
  const vw = viewport.clientWidth
  // Leave at least 175 px of unobscured rail at the 280 px sidebar minimum.
  const member = vw < 450 ? Math.max(78, Math.min(122, Math.round(vw * 0.36) - 18)) : vw < 850 ? 126 : 168
  const visible = vw - member - (vw < 510 ? 9 : 16)
  const width = Math.max(110, visible * zoom)
  const { period, display, pos, ticks, dataWidth } = timeScale(range, now, width, zoom)
  displayPeriod = display
  const paintLimit = Math.max(0, Math.min(dataWidth, (pos * width) / 100))
  const label = (ms: number) => clock(ms).slice(0, 5)
  $('range').textContent = label(period.from) + ' – ' + (range === 'day' ? '24:00' : label(period.to))
  chart.style.setProperty('--member', member + 'px')
  chart.style.setProperty('--width', width + 'px')
  const grid = ticks
    .map((t) => '<i class="grid' + (t.future ? ' future' : '') + '" style="left:' + t.x + '%"></i>')
    .join('')
  const axis = ticks
    .map(
      (t) =>
        '<time class="' + (t.future ? 'future' : '') + '" style="left:' + t.x + '%">' + t.label + '</time>'
    )
    .join('')
  const line = rolling(range) ? 'calc(50% - 0.5px)' : pos + '%'
  const current = pos < 0 || pos > 100 ? '' : '<i class="needle" style="left:' + line + '"></i>'
  const marker = current
    ? '<time class="marker" style="left:clamp(21px,' + pos + '%,100% - 21px)">' + label(now) + '</time>'
    : ''
  const header =
    '<div class="track scale"><div class="member"><strong>' +
    t('member') +
    '</strong><span>' +
    t('memberZone') +
    '</span></div><div class="rail"><div class="ticks">' +
    axis +
    '</div>' +
    marker +
    current +
    '</div></div>'
  byKey = new Map()
  byNeedKey = new Map()
  if (!reviewing)
    partialRecords = rows
      .flatMap((row) => incomplete(row, period).map((part) => ({ row, part })))
      .sort((x, y) => y.part.b - x.part.b)
  const reviewButton = $<HTMLButtonElement>('incomplete')
  reviewButton.textContent = t('incompleteCount', { count: partialRecords.length })
  reviewButton.setAttribute('aria-label', ui.count('inspectOne', 'inspect', partialRecords.length))
  reviewButton.disabled = !partialRecords.length
  const barHeight = vw < 450 ? 15 : 16
  const localScope = !currentScopeFilter.host || currentScopeFilter.host === 'local'
  const needSegments =
    showNeedsYou && localScope
      ? layoutNeeds(
          currentScopedNeeds,
          period,
          dataWidth,
          now,
          rolling(range) ? window.devicePixelRatio : 0,
          paintLimit
        )
      : []
  const showNeedsTrack =
    showNeedsYou &&
    localScope &&
    (needSegments.length > 0 || currentActiveNeeds.length > 0 || currentIgnoredActiveNeeds.length > 0)
  // A fixed track per member, independent of task count, concurrency and zoom.
  const tracks = timelineTracks(rows)
  const available =
    innerHeight - viewport.getBoundingClientRect().top - document.querySelector('footer')!.offsetHeight - 62
  const height = Math.max(
    25,
    Math.min(
      vw < 450 ? 31 : vw < 850 ? 34 : 36,
      Math.floor(available / Math.max(1, tracks.length + (showNeedsTrack ? 1 : 0)))
    )
  )
  const center = (height - barHeight) / 2
  let needsTrack = ''
  if (showNeedsTrack) {
    const nyPos = (seg: NeedSegment) => {
      const ry = cap(seg.w).y
      const corners = (l: number, r: number) => [l, r, r, l].map((v) => v + 'px').join(' ')
      return (
        'left:' +
        seg.x +
        'px;width:' +
        seg.w +
        'px;top:' +
        center +
        'px;height:' +
        barHeight +
        'px;border-radius:' +
        corners(seg.startRadius, seg.endRadius) +
        ' / ' +
        corners(seg.startRadius ? ry : 0, seg.endRadius ? ry : 0)
      )
    }
    const nyBars = needSegments
      .map((seg) => `<i aria-hidden="true" class="ny-seg lvl-${seg.level}" style="${nyPos(seg)}"></i>`)
      .join('')
    const nyTargets = needSegments
      .map((seg) => {
        byNeedKey.set(seg.key, seg)
        const labelText = `${t('needs')} · ${recordsText(seg.records.length)} · ${tipClock(seg.a)} → ${tipClock(seg.b)}`
        return `<button type="button" class="ny-target" data-ny-key="${esc(seg.key)}" style="${nyPos(seg)}" aria-label="${esc(labelText)}"></button>`
      })
      .join('')
    const activeCount = currentActiveNeeds.length
    const badge = activeCount ? `<em class="ny-badge mono">${ui.number(activeCount)}</em>` : ''
    const rowLabel =
      t('needsNow', { records: recordsText(activeCount) }) +
      (currentIgnoredActiveNeeds.length
        ? ' · ' + t('ignored') + ' ' + recordsText(currentIgnoredActiveNeeds.length)
        : '')
    needsTrack =
      `<div class="track needs-you-track" data-kind="needs-you" style="height:${height}px">` +
      `<div class="member ny-member"><button type="button" id="nyRowBtn" class="ny-row-btn${activeCount ? ' has-active' : ''}" aria-label="${esc(rowLabel)}"><b class="ny-dot"></b><span>${t('needs')}</span>${badge}</button></div>` +
      `<div class="rail">${grid}${nyBars}${nyTargets}${current}</div></div>`
  }
  const body = tracks
    .map((r) => {
      if ('rows' in r) return folderTrack(r, grid + current)
      const { items, targets, depths, gridOrigin } = layout(
        r,
        period,
        dataWidth,
        rolling(range) ? window.devicePixelRatio : 0
      )
      const name = esc(r.bot.name),
        host = displayHost(r.bot.host)
      const outside = r.elsewhere.length ? ' · ' + t('elsewhere') : ''
      const concurMeta = r.active.length > 1 ? ' · ' + t('concurrent', { count: r.active.length }) : ''
      const meta =
        name +
        ' · ' +
        esc(host) +
        ' · ' +
        labelText(r.state) +
        concurMeta +
        (r.unclocked.length ? ' · ' + t('noStart') : '') +
        outside +
        ' · ' +
        t('today') +
        ' ' +
        duration(r.today)
      type Box = Pick<(typeof items)[number], 'x' | 'w' | 'startRadius' | 'endRadius'>
      const position = ({ x, w, startRadius, endRadius }: Box) => {
        const ry = cap(w).y
        const corners = (l: number, r: number) => [l, r, r, l].map((v) => v + 'px').join(' ')
        return (
          'left:' +
          x +
          'px;width:' +
          w +
          'px;top:' +
          center +
          'px;height:' +
          barHeight +
          'px;border-radius:' +
          corners(startRadius, endRadius) +
          ' / ' +
          corners(startRadius ? ry : 0, endRadius ? ry : 0)
        )
      }
      const depthOverlay = (box: { x: number; w: number }, onlyKind?: 'working' | 'finished') =>
        depths
          .filter((d) => (!onlyKind || d.kind === onlyKind) && d.x + d.w > box.x && d.x < box.x + box.w)
          .map((d) => {
            const left = Math.max(0, d.x - box.x)
            const right = Math.min(box.w, d.x + d.w - box.x)
            const width = right - left
            if (width <= 0.1) return ''
            return `<b aria-hidden="true" class="depth ${d.kind} c${d.level}" style="left:${left}px;width:${width}px"></b>`
          })
          .join('')
      const segment = (item: (typeof items)[number], style: string, inner = '') =>
        '<i aria-hidden="true" class="segment ' + item.kind + '" style="' + style + '">' + inner + '</i>'
      const groups = contours(
        items,
        devicePixelRatio,
        mergeAdjacent ? MERGE_GAP : 0,
        rolling(range) ? gridOrigin : 0,
        paintLimit
      )
      const bars = groups
        .map((group) => {
          if (group.parts.length === 1) {
            const p = group.parts[0]
            const inner = p.kind === 'pause' ? '' : depthOverlay(group, p.kind)
            return segment(p, position(group), inner)
          }
          // Paint single-color silhouettes once. Repainting overlapping ends
          // would cancel the antialiasing of the shared rounded contour.
          if (group.parts.every((p) => p.kind === group.parts[0].kind)) {
            const p = group.parts[0]
            const inner = p.kind === 'pause' ? '' : depthOverlay(group, p.kind)
            return segment(p, position(group), inner)
          }
          const layers = group.parts
            .filter((part) => part.kind !== 'finished')
            .map((part) => fitPiece(part, group))
            .map((part) =>
              segment(
                part,
                'left:' + (part.x - group.x) + 'px;width:' + part.w + 'px',
                part.kind === 'working' ? depthOverlay(part, 'working') : ''
              )
            )
            .join('')
          return (
            '<i aria-hidden="true" class="contour" style="' +
            position(group) +
            '">' +
            depthOverlay(group, 'finished') +
            layers +
            '</i>'
          )
        })
        .join('')
      // Map confirmed pieces (including overlapping sessions) to the
      // display-only clusters by time, never by a button's painted width.
      const clusters = groups.map((g) => ({ ...g, entries: g.joined ? ([] as PieceInfo[]) : undefined }))
      function clusterAt(at: number) {
        let lo = 0,
          hi = clusters.length
        while (lo < hi) {
          const mid = (lo + hi) >>> 1
          if (clusters[mid].b <= at) lo = mid + 1
          else hi = mid
        }
        return clusters[lo]
      }
      // Each underlying record remains independently focusable, even when
      // part of a longer union or wholly covered by a concurrent activity.
      const buttons = targets
        .map((target) => {
          const part = target.original
          const s = part.span
          const key = [
            s.bot,
            s.sid,
            s.uid || '',
            s.start || s.resume || s.end,
            part.pause ? 'p' : 'w',
            target.piece
          ].join('|')
          const shape = clusterAt(target.a)
          const cluster = shape.entries
          const piece = { key, part, start: target.start, end: target.end }
          cluster?.push(piece)
          byKey.set(key, { name: r.bot.name, host: r.bot.host, piece, cluster })
          const d = description(part, ui)
          const desc = esc(
            [
              r.bot.name,
              pieceLabel(piece, d.label),
              tipPieceRange(part, piece.start, piece.end),
              pieceDuration(piece, d.elapsed),
              d.note,
              cluster ? t('mergedHint') : ''
            ]
              .filter(Boolean)
              .join(' · ')
          )
          return (
            '<button data-key="' +
            esc(key) +
            '" class="target ' +
            target.kind +
            '" style="' +
            position(fitPiece(target, shape)) +
            '" aria-label="' +
            desc +
            '">' +
            '</button>'
          )
        })
        .join('')
      const multi = r.active.length > 1
      const concurAttr = multi ? ' data-concur="' + (r.active.length > 9 ? '9+' : r.active.length) + '"' : ''
      return (
        '<div class="track" style="height:' +
        height +
        'px"><div role="group" tabindex="0" class="member ' +
        r.state +
        (multi ? ' multi' : '') +
        '"' +
        concurAttr +
        ' aria-label="' +
        meta +
        '" data-bot="' +
        esc(r.bot.id) +
        '">' +
        avatar(r.bot) +
        '<span>' +
        name +
        '</span>' +
        (outside ? `<em>${t('outside')}</em>` : '') +
        '</div><div class="rail">' +
        grid +
        bars +
        buttons +
        current +
        '</div></div>'
      )
    })
    .join('')
  function focusKey({ dataset }: HTMLElement) {
    if (dataset.key) return 'k:' + dataset.key
    if (dataset.bot) return 'b:' + dataset.bot
    if (dataset.nyKey) return 'n:' + dataset.nyKey
    return dataset.folderToggle ? 'f:' + dataset.folderToggle : ''
  }
  const focus = document.activeElement
  const activeKey = focus instanceof HTMLElement && chart.contains(focus) ? focusKey(focus) : ''
  // Preserve hit targets and keyboard focus across second-by-second updates.
  const next = document.createElement('template')
  next.innerHTML = header + needsTrack + body
  function patch(parent: Element, frag: Element | DocumentFragment) {
    const fresh = Array.from(frag.children)
    while (parent.children.length > fresh.length) parent.lastElementChild?.remove()
    fresh.forEach((node, i) => {
      const old = parent.children[i]
      if (!old) parent.append(node)
      else if (
        old.tagName !== node.tagName ||
        old.getAttribute('data-kind') !== node.getAttribute('data-kind') ||
        old.getAttribute('data-key') !== node.getAttribute('data-key') ||
        old.getAttribute('data-ny-key') !== node.getAttribute('data-ny-key') ||
        old.getAttribute('data-folder-toggle') !== node.getAttribute('data-folder-toggle') ||
        old.getAttribute('data-bot') !== node.getAttribute('data-bot')
      )
        old.replaceWith(node)
      else if (!old.isEqualNode(node)) {
        for (const a of Array.from(node.attributes))
          if (old.getAttribute(a.name) !== a.value) old.setAttribute(a.name, a.value)
        if (old.hasAttribute('data-concur') && !node.hasAttribute('data-concur'))
          old.removeAttribute('data-concur')
        if (node.childElementCount) patch(old, node)
        else if (old.childElementCount || old.textContent !== node.textContent)
          old.textContent = node.textContent
      }
    })
  }
  // Removing the focused bar fires focusout synchronously. Treat that and the
  // replacement's focusin as one redraw, preserving open, pinned and dismissed tips.
  restoringSegment = focus instanceof HTMLButtonElement && focus.dataset.key === hot && byKey.has(hot)
    ? focus : undefined
  try {
    patch(chart, next.content)
    placeRolling(width, visible)
    clipLabels()
    updateProbe()
    if (activeKey && !chart.contains(document.activeElement)) {
      const replacement = Array.from(chart.querySelectorAll<HTMLElement>('button, .member[data-bot]')).find(
        (el) => focusKey(el) === activeKey
      )
      if (replacement instanceof HTMLButtonElement && replacement.dataset.key) restoringSegment = replacement
      replacement?.focus({ preventScroll: true })
    }
  } finally {
    restoringSegment = undefined
  }
  if (viewport.scrollLeft !== scrollLeft || viewport.scrollTop !== scrollTop)
    layoutScroll = { left: viewport.scrollLeft, top: viewport.scrollTop }
  if (hotMember) showMemberCard(hotMember, !languageChanged)
  else if (hot) {
    const btn = Array.from(chart.querySelectorAll('button')).find((b) => b.dataset.key === hot)
    if (!btn) dismiss()
    else if (!tipCloseTimer) showTip(btn)
  }
}
function memberLabel(e: Event) {
  return (e.target as Element).closest<HTMLElement>('.member[data-bot]')
}
function needSegment(e: Event) {
  return (e.target as Element).closest<HTMLButtonElement>('.ny-target')
}
function segment(e: Event) {
  return (e.target as Element).closest<HTMLButtonElement>('.target')
}
// Anchor at the nearest bar and show all records sharing the selected pixel.
function hit(e: MouseEvent): HTMLButtonElement | null {
  overGap = false
  choices = []
  const target = e.target as Element
  const direct = segment(e)
  const rail = target.closest<HTMLElement>('.track:not(.scale):not(.needs-you-track) .rail')
  if (!rail || (e.type === 'click' && e.detail === 0)) return direct
  if (rolling(range)) {
    const bounds = rail.getBoundingClientRect()
    if (e.clientX > bounds.x + bounds.width / 2 && !direct) return null
  }
  const radius = e instanceof PointerEvent && e.pointerType === 'touch' ? 10 : 5
  const list = Array.from(rail.querySelectorAll<HTMLButtonElement>('.target'))
    .map((button) => {
      const r = button.getBoundingClientRect()
      const dx = Math.max(r.left - e.clientX, 0, e.clientX - r.right)
      const dy = Math.max(r.top - e.clientY, 0, e.clientY - r.bottom)
      return { button, r, dx, dy, distance: dx * dx + dy * dy * 4 }
    })
    .filter((c) => c.button === direct || (c.dx <= radius && c.dy <= 3))
    .sort((a, b) => a.distance - b.distance)
  const pick = list.find((c) => c.button === direct) ?? list[0]
  if (!pick) return null
  // Use actual screen-space coverage here only. A tiny turn inside a long
  // turn must be reachable from the same pixel, independent of DOM order.
  const px = Math.max(Math.round(pick.r.left), Math.min(Math.round(pick.r.right) - 1, Math.floor(e.clientX)))
  const seen = new Set<Span>()
  const matches = list
    .filter((c) => c === pick || (Math.round(c.r.left) <= px && Math.round(c.r.right) > px))
    .sort((a, b) => a.r.width - b.r.width)
    .filter(({ button }) => {
      const key = button.dataset.key!
      const record = byKey.get(key)?.piece.part.span
      if (!record || seen.has(record)) return false
      seen.add(record)
      choices.push(key)
      return true
    })
  if (byKey.get(pick.button.dataset.key!)?.cluster) {
    const pixel = Math.floor(e.clientX * devicePixelRatio)
    overGap = !list.some(
      ({ r }) =>
        Math.round(r.left * devicePixelRatio) <= pixel && Math.round(r.right * devicePixelRatio) > pixel
    )
  }
  return matches[0]?.button ?? pick.button
}
function hover(e: PointerEvent) {
  if (pinned || resizingPopover || e.pointerType !== 'mouse') return
  if (e.type === 'pointerover' && focusedSegmentTip()) return
  const ny = needSegment(e)
  if (ny) {
    cancelDismiss()
    if (interactiveMode !== 'needs-seg' || activeNeedSegKey !== ny.dataset.nyKey) showNeedSegmentTip(ny)
    return
  }
  const member = memberLabel(e)
  if (member) {
    cancelDismiss()
    if (hotMember !== member) showMemberCard(member)
    else if (e.type === 'pointerover') placeMemberCard(member)
    return
  }
  const old = choices,
    wasGap = overGap
  const b = hit(e)
  if (b) cancelDismiss()
  if (
    b &&
    (b.dataset.key !== hot ||
      wasGap !== overGap ||
      old.length !== choices.length ||
      old.some((k, i) => choices[i] !== k))
  )
    showTip(b)
  else if (!b && (interactiveMode === 'needs-seg' || interactiveMode === 'member-card')) scheduleDismiss()
  else if (!b && hot && !segmentFocused()) {
    if (tip.querySelector('[data-workflow]')) scheduleDismiss()
    else dismiss()
  }
}
const segmentFocused = () => document.activeElement?.matches('.target:focus-visible')
chart.addEventListener('pointerover', hover)
chart.addEventListener('pointermove', hover)
chart.addEventListener('pointerleave', () => {
  if (pinned || resizingPopover) return
  if (interactiveMode === 'needs-seg' || interactiveMode === 'member-card' || tip.querySelector('[data-workflow]')) {
    scheduleDismiss()
    return
  }
  if (hotMember || !segmentFocused()) dismiss()
})
tip.addEventListener('pointerenter', cancelDismiss)
tip.addEventListener('pointerleave', () => {
  if (!pinned && (interactiveMode || hot)) scheduleDismiss()
})
function highlightTopology(node: HTMLElement | null) {
  const stage = node?.classList.contains('topo-compact') ? null : node?.closest<HTMLElement>('.topo-canvas')
  const previous = topoView.querySelector<HTMLElement>('.topo-canvas.has-topo-focus')
  if (previous && previous !== stage) {
    previous.classList.remove('has-topo-focus')
    previous.querySelectorAll('.is-topo-active').forEach((el) => el.classList.remove('is-topo-active'))
  }
  if (!stage || !node) return
  const edges = Array.from(stage.querySelectorAll<SVGGElement>('.topo-edge-group'))
  const id = node.dataset.topoId
  const active = new Set<string>()
  if (id) {
    // Traverse each direction separately so reaching the Bot never activates siblings.
    for (const upstream of [true, false]) {
      const queue = [id]
      for (const current of queue) {
        active.add(current)
        for (const { dataset: e } of edges) {
          if ((upstream ? e.to : e.from) === current) queue.push((upstream ? e.from : e.to)!)
        }
      }
    }
  }
  stage.classList.toggle('has-topo-focus', !!id)
  stage
    .querySelectorAll<HTMLElement>('[data-topo-id]')
    .forEach((el) => el.classList.toggle('is-topo-active', active.has(el.dataset.topoId!)))
  for (const edge of edges)
    edge.classList.toggle('is-topo-active', active.has(edge.dataset.from!) && active.has(edge.dataset.to!))
}
const topologyNode = (target: EventTarget | null) =>
  target instanceof Element
    ? target.closest<HTMLElement>('.topo-node[data-topo-id]') ??
      (target.closest('.topo-close')?.previousElementSibling as HTMLElement | null) ?? null
    : null
function topologyFocus(e: PointerEvent | FocusEvent) {
  const node = topologyNode(e.target)
  const related = topologyNode(e.relatedTarget)
  if (node === related) return
  if (e.type === 'pointerover' || e.type === 'focusin') {
    if (node) highlightTopology(node)
  } else if (!related) {
    const selector = e.type === 'pointerout' ? ':focus-visible' : ':hover'
    highlightTopology(topoView.querySelector<HTMLElement>('.topo-node' + selector))
  }
}
topoView.addEventListener('pointerover', topologyFocus)
topoView.addEventListener('pointerout', topologyFocus)
topoView.addEventListener('focusin', topologyFocus)
topoView.addEventListener('focusout', topologyFocus)
const needsPillEl = $<HTMLButtonElement>('needsPill')
const unreadPillEl = $<HTMLButtonElement>('unreadPill')
needsPillEl.addEventListener('pointerenter', (e) => {
  if (showOverviewBoard || e.pointerType !== 'mouse' || pinned) return
  showNeedsPillTip(false)
})
needsPillEl.addEventListener('pointerleave', () => {
  if (!pinned && interactiveMode === 'needs-pill') scheduleDismiss()
})
needsPillEl.onclick = (e) => {
  if (showOverviewBoard) return
  if (pinned && interactiveMode === 'needs-pill') dismiss()
  else {
    showNeedsPillTip(true)
    if (!e.detail) enterCard(needsPillEl)
  }
}
unreadPillEl.addEventListener('pointerenter', (e) => {
  if (showOverviewBoard || e.pointerType !== 'mouse' || pinned) return
  showUnreadPillTip(false)
})
unreadPillEl.addEventListener('pointerleave', () => {
  if (!pinned && interactiveMode === 'unread-pill') scheduleDismiss()
})
unreadPillEl.onclick = (e) => {
  if (showOverviewBoard) return
  if (pinned && interactiveMode === 'unread-pill') dismiss()
  else {
    showUnreadPillTip(true)
    if (!e.detail) enterCard(unreadPillEl)
  }
}
const closeDialog = $<HTMLDialogElement>('closeChat')
const confirmClose = $<HTMLButtonElement>('confirmChatClose')
const cancelClose = $<HTMLButtonElement>('cancelChatClose')
type ChatClose = PluginRequests['attendance.closeChat']
const closeMessages: Record<ChatClose['output'], Key> = {
  closed: 'closeChatDone', already: 'closeChatAlready', busy: 'closeChatBusy',
  viewed: 'closeChatViewed', items: 'closeChatItems', linked: 'closeChatLinked',
  protected: 'closeChatProtected', changed: 'closeChatChanged', permission: 'permission', failed: 'closeChatFailed'
}
let pendingClose: Pick<ChatClose['input'], 'botId' | 'chatId'> | undefined
function askClose(el: HTMLElement) {
  const { closeBot: botId, closeChat: chatId } = el.dataset
  if (closeDialog.open || !botId || !chatId) return
  const bot = book.bots.find((b) => b.id === botId)
  const tab = book.openChats?.find((c) => c.bot === botId && !c.terminal && c.sid === chatId)
  if (failed || !bot || !tab || !canCloseTab(book, tab, Date.now())) return toast('closeChatChanged')
  pendingClose = { botId, chatId }
  $('closeChatTarget').textContent = bot.name + ' · ' + (tab.title || t('topoChatTag'))
  closeDialog.showModal()
  cancelClose.focus()
}
cancelClose.onclick = () => closeDialog.close()
closeDialog.oncancel = (e) => { if (confirmClose.disabled) e.preventDefault() }
closeDialog.onclose = () => {
  pendingClose = undefined
  $('closeChatTarget').textContent = ''
}
confirmClose.onclick = async () => {
  if (!closeDialog.open || !pendingClose || confirmClose.disabled) return
  const target = pendingClose
  confirmClose.disabled = cancelClose.disabled = true
  confirmClose.textContent = t('closeChatPending')
  let message: Key = 'closeChatFailed'
  try {
    const result = await orca.plugin.request('attendance.closeChat', { ...target, confirmed: true })
    message = closeMessages[result] ?? message
  } catch {
    // A timeout can mean Orca already closed the chat. Never resend.
  } finally {
    closeDialog.close()
    confirmClose.disabled = cancelClose.disabled = false
    confirmClose.textContent = t('closeChatAction')
    toast(message)
    void sync()
  }
}

function actionButton(e: Event) {
  if (!(e.target instanceof Element)) return null
  return e.target.closest<HTMLElement>(
    '[data-jump-kind],[data-peer-info],[data-close-chat],[data-ignore-need],[data-restore-need],[data-restore-all-needs],[data-dismiss-reply],[data-dismiss-all-replies],[data-open-needs-drawer],[data-tabs-for],[data-switch-view],[data-workflow],#workflowCurrent'
  )
}
// Native Space activation spans two events. Neither a replacement button
// nor a button scrolled out of view may consume the pending key release.
let spaceAction: HTMLElement | null = null
document.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' && e.altKey) {
    const trigger = segment(e)
    const key = trigger?.dataset.key
    if (!trigger || !key) return
    const data = byKey.get(key)
    if (data?.host !== 'local' || !data.piece.part.span.sid) return
    e.preventDefault()
    // Hover may have replaced the focused row in a truncated cluster. Reserve
    // that row before choosing an action, even if another tip is showing.
    choices = [key]
    overGap = false
    pinned = true
    showTip(trigger)
    const actions = Array.from(tip.querySelectorAll<HTMLButtonElement>('[data-workflow]'))
    actions.find((button) => button.dataset.workflow === key)?.focus()
    return
  }
  if (e.key !== ' ' && e.key !== 'Enter') return
  if (e.key === ' ' && !e.repeat) spaceAction = null
  const button = actionButton(e)
  if (!button) return
  if (e.repeat || !centerHit(button)) {
    e.preventDefault()
    return
  }
  if (e.key === ' ') spaceAction = button
})
document.addEventListener('keyup', (e) => {
  if (e.key !== ' ') return
  const button = actionButton(e)
  if (button && (button !== spaceAction || !centerHit(button))) e.preventDefault()
  spaceAction = null
})
function handleInteractiveAction(e: MouseEvent) {
  const el = actionButton(e)
  if (!el) return false
  // Recheck at activation, including assistive clicks without key events.
  // A real pointer can also hit a visible edge of a partly clipped button.
  if (!e.detail && !centerHit(el)) return true
  if (el.dataset.peerInfo) {
    toast('pairedLocation', 'jump', { host: shortHost(el.dataset.peerInfo) })
    return true
  }
  if (el.dataset.closeChat && topoView.contains(el)) {
    askClose(el)
    return true
  }
  if (el.dataset.switchView === 'gantt' || el.dataset.switchView === 'topology') {
    viewMode.set(el.dataset.switchView)
    $('viewSwitch').querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus()
    return true
  }
  if (el.dataset.tabsFor) {
    const bot = el.dataset.tabsFor
    const opening = !expandedTabs.delete(bot)
    if (opening) expandedTabs.add(bot)
    const target = el.getAttribute('aria-controls')
    renderTopology(visibleRows)
    // Near the bottom, reveal the first connected chat without scrolling
    // the rest of the panel or moving focus off the disclosure.
    if (opening && target) {
      const chat = document.getElementById(target)?.querySelector('.topo-chat')
      if (chat) {
        const bottom = chat.getBoundingClientRect().bottom - topoView.getBoundingClientRect().bottom
        if (bottom > 0) topoView.scrollTop += bottom + 6
      }
    }
    return true
  }
  if (el.dataset.openNeedsDrawer) {
    openNeedsDrawer()
    return true
  }
  if (el.dataset.restoreAllNeeds) {
    restoreAllNeeds()
    return true
  }
  if (el.dataset.restoreNeed) {
    restoreNeed(el.dataset.restoreNeed)
    return true
  }
  if (el.dataset.ignoreNeed) {
    ignoreNeed(el.dataset.ignoreNeed)
    return true
  }
  if (el.dataset.dismissAllReplies) {
    dismissAllReplies(el.dataset.dismissAllReplies)
    return true
  }
  if (el.dataset.jumpKind) {
    const kind = el.dataset.jumpKind as JumpTarget['kind']
    const fromGraph = topoView.contains(el)
    const req: JumpTarget = { kind }
    if (el.dataset.jumpBot) req.botId = el.dataset.jumpBot
    if (el.dataset.jumpPane) req.paneKey = el.dataset.jumpPane
    if (el.dataset.jumpGroup) req.groupId = el.dataset.jumpGroup
    if (el.dataset.jumpChat) req.chatId = el.dataset.jumpChat
    if (fromGraph && kind === 'chat' && !el.classList.contains('topo-worker')) {
      req.exact = true
      if (el.dataset.itemUid) req.itemUid = el.dataset.itemUid
    }
    const ownerReply = req.itemUid
      ? currentUnreadReplies.find((r) => r.bot === req.botId && r.sid === req.chatId)
      : undefined
    const key = el.dataset.dismissReply ?? ownerReply?.key
    const end = Number(el.dataset.dismissEnd ?? ownerReply?.end)
    if (key && end && !fromGraph) dismissReply(key, end)
    // A failed jump or a workspace fallback does not show the unread chat.
    void jumpTo(req).then((opened) => {
      if (opened && fromGraph && key && end) dismissReply(key, end)
    })
    return true
  }
  if (el.dataset.dismissReply && el.dataset.dismissEnd) {
    dismissReply(el.dataset.dismissReply, Number(el.dataset.dismissEnd))
    return true
  }
  return false
}
tip.onclick = (e) => {
  const key = (e.target as Element).closest<HTMLButtonElement>('[data-workflow]')?.dataset.workflow
  if (key && byKey.has(key)) return void openWorkflow(workflowTarget(key))
  void handleInteractiveAction(e)
  if (cardTrigger && !tip.contains(document.activeElement)) enterCard(cardTrigger)
}
$('overviewBoard').onclick = topoView.onclick = (e) => {
  handleInteractiveAction(e)
}
tip.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !cardTrigger) return
  const buttons = $('tipText').querySelectorAll('button')
  if (
    e.shiftKey
      ? e.target === $('tipText') || e.target === buttons[0]
      : !buttons.length || e.target === buttons[buttons.length - 1]
  ) {
    e.preventDefault()
    dismiss()
  }
})
let pressed = ''
chart.addEventListener('focusin', (e) => {
  if (e.target === cardTrigger || e.target === restoringSegment) return
  const ny = needSegment(e)
  if (!pinned && ny?.matches(':focus-visible')) return showNeedSegmentTip(ny, false)
  const member = memberLabel(e)
  if (!pinned && member?.matches(':focus-visible')) return showMemberCard(member)
  const b = segment(e)
  if (b) {
    pinned = false
    if (b.matches(':focus-visible')) {
      choices = []
      overGap = false
    }
    showTip(b)
  }
})
chart.addEventListener('focusout', (e) => {
  if (e.target === restoringSegment && !e.relatedTarget) return
  if (!pinned && !tip.contains(e.relatedTarget as Node | null)) dismiss()
})
document.addEventListener('pointerdown', (e) => {
  if (resizingPopover) return
  const node = e.target as Node
  if (tip.contains(node) || needsPillEl.contains(node) || unreadPillEl.contains(node)) return
  pressed = pinned ? hot : ''
  if (!hit(e) && !needSegment(e)) dismiss()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !e.shiftKey && hotMember && e.target === hotMember) {
    e.preventDefault()
    pinned = true
    enterCard(hotMember)
    return
  }
  const data = e.key === 'Enter' && segment(e) ? byKey.get(segment(e)!.dataset.key!) : undefined
  if (data?.cluster) {
    e.preventDefault()
    showCluster(data)
  }
  if (e.key === 'Escape' && !upgrade.open && !closeDialog.open) {
    dismiss()
    if (!drawer.open) openFilters(false)
  }
})
document.querySelectorAll<HTMLElement>('[data-i]').forEach((el) => (el.innerHTML = icon(el.dataset.i!)))
chart.onclick = (e) => {
  const id = (e.target as Element).closest<HTMLButtonElement>('[data-folder-toggle]')?.dataset.folderToggle
  if (id) {
    if (!collapsedFolders.delete(id)) collapsedFolders.add(id)
    dismiss()
    draw(visibleRows)
    return
  }
  const ny = needSegment(e)
  if (ny) {
    if (pinned && interactiveMode === 'needs-seg' && activeNeedSegKey === ny.dataset.nyKey) dismiss()
    else {
      showNeedSegmentTip(ny, true)
      if (!e.detail) enterCard(ny)
    }
    return
  }
  if ((e.target as Element).closest('#nyRowBtn')) {
    openNeedsDrawer()
    return
  }
  // Pointer focus can change the highlighted target between pointerdown and click.
  const previous = e.detail === 0 ? (pinned ? hot : '') : pressed
  const btn = hit(e)
  pressed = ''
  if (!btn?.dataset.key) return
  if (previous === btn.dataset.key || choices.includes(previous)) dismiss()
  else {
    pinned = true
    showTip(btn)
  }
}
$('close').onclick = () => drawer.close()
drawer.onclose = () => {
  if (drawer.open) return
  $('drawerStatus').textContent = ''
  reviewedCluster = undefined
  reviewing = false
  viewingNeeds = false
  render()
}
drawer.onclick = (e) => {
  if (e.clientX < drawer.getBoundingClientRect().left && e.target === drawer) drawer.close()
}

const checkRelease = $<HTMLButtonElement>('getRelease')
const applyRelease = $<HTMLButtonElement>('applyRelease')
const updateProgress = $('updateProgress')
const updateBar = $('updateBar')
const updateElapsed = $('updateElapsed')
type ReleaseState = PluginPanelEvents['attendance.release.changed']
const releaseDefaults = {
  checking: { progress: 35, step: message('queryTags') },
  installing: { progress: 25, step: message('waitUpdate') },
  updated: { progress: 100, step: message('finished') }
}
let releasePoll = 0
let releaseTick = 0
let releaseStartedAt = 0
let releaseRevision = 0
let releaseView: ReleaseState | undefined
let elapsedMs = 0

function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60
    ? t('elapsedSec', { seconds })
    : t('elapsedMin', { minutes: Math.floor(seconds / 60), seconds: ui.pair(seconds % 60) })
}

function stopReleaseTimers() {
  clearTimeout(releasePoll)
  clearInterval(releaseTick)
  releasePoll = releaseTick = 0
}

function renderElapsed() {
  elapsedMs = Date.now() - releaseStartedAt
  updateElapsed.textContent = releaseStartedAt > 0 ? formatElapsed(elapsedMs) : ''
}

function hideReleaseProgress() {
  updateProgress.hidden = true
  updateProgress.classList.remove('busy', 'done')
  releaseStartedAt = 0
  updateElapsed.textContent = ''
}

function showReleaseProgress(
  stage: keyof typeof releaseDefaults,
  { progress, step, startedAt }: Pick<ReleaseState, 'progress' | 'step' | 'startedAt'> = {}
) {
  const done = stage === 'updated'
  const value =
    typeof progress === 'number' && Number.isFinite(progress)
      ? Math.max(0, Math.min(100, progress))
      : releaseDefaults[stage].progress
  const label = ui.format(step ?? releaseDefaults[stage].step)
  updateProgress.hidden = false
  updateProgress.classList.toggle('busy', !done)
  updateProgress.classList.toggle('done', done)
  $('updateStep').textContent = label
  updateBar.setAttribute('aria-valuenow', String(value))
  updateBar.setAttribute('aria-valuetext', value + '% · ' + label)
  $('updateFill').style.width = value + '%'

  if (typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0)
    releaseStartedAt = startedAt
  else if (!done && !releaseStartedAt) releaseStartedAt = Date.now()
  renderElapsed()
  if (!done && !releaseTick) releaseTick = window.setInterval(renderElapsed, 1000)
}

function translateRelease(result: ReleaseState) {
  $('version').textContent = 'v' + result.current
  $('currentVersion').textContent = t('currentVersion', { version: result.current })
  $('updateMessage').textContent = ui.format(result.message)
  $('releaseNotes').textContent = ui.format(result.notes)
  applyRelease.hidden = result.stage !== 'available'
  if (!applyRelease.hidden) applyRelease.textContent = t('applyUpdate', { version: result.version })
}
function renderRelease(result: ReleaseState) {
  releaseView = result
  translateRelease(result)
  const { stage } = result
  const busy = stage === 'checking' || stage === 'installing'
  const done = stage === 'updated'
  checkRelease.disabled = applyRelease.disabled = busy
  if (busy) {
    clearTimeout(releasePoll)
    releasePoll = window.setTimeout(() => void releaseAction('status'), 2000)
  } else stopReleaseTimers()
  if (busy || done) showReleaseProgress(stage, result)
  else hideReleaseProgress()
}
orca.plugin.on('attendance.release.changed', (next) => {
  if (!upgrade.open) return
  // A push can arrive before the request that triggered it returns its earlier snapshot.
  releaseRevision++
  renderRelease(next)
})
async function releaseAction(action: 'check' | 'install' | 'status') {
  if (!upgrade.open) return
  const revision = ++releaseRevision
  clearTimeout(releasePoll)
  checkRelease.disabled = applyRelease.disabled = true
  if (action !== 'status') {
    releaseStartedAt = Date.now()
    const stage = action === 'check' ? 'checking' : 'installing'
    releaseView = {
      stage,
      message: message(stage),
      current: $('version').textContent!.slice(1),
      version: '',
      notes: ''
    }
    showReleaseProgress(stage)
    translateRelease(releaseView)
  }
  try {
    const result = await orca.plugin.request('attendance.release', { action })
    if (!upgrade.open || revision !== releaseRevision) return
    renderRelease(result)
  } catch {
    if (!upgrade.open || revision !== releaseRevision) return
    stopReleaseTimers()
    hideReleaseProgress()
    releaseView = {
      stage: 'failed',
      message: message('disconnected'),
      current: $('version').textContent!.slice(1),
      version: '',
      notes: ''
    }
    translateRelease(releaseView)
    checkRelease.disabled = applyRelease.disabled = false
  }
}
$('updates').onclick = () => {
  clearProbe()
  dismiss()
  upgrade.showModal()
  void releaseAction('check')
}
checkRelease.onclick = () => void releaseAction('check')
applyRelease.onclick = () => void releaseAction('install')
$('dismissUpgrade').onclick = () => upgrade.close()
upgrade.onclick = (e) => {
  if (e.target !== upgrade) return
  const r = upgrade.getBoundingClientRect()
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) upgrade.close()
}
upgrade.addEventListener('close', () => {
  if (upgrade.open) return
  releaseRevision++
  stopReleaseTimers()
})

$('detail').onclick = (e) => {
  if (handleInteractiveAction(e)) return
  if (e.target instanceof HTMLButtonElement && e.target.id === 'more') {
    // A new More button is a different action. Resume reading at the first
    // appended record, without skipping the new page or adding a tab stop.
    e.target.blur()
    const first = limit
    limit += 30
    review()
    const record = $('detail').querySelectorAll<HTMLElement>('.event')[first]
    record?.focus({ preventScroll: true })
    record?.scrollIntoView({ block: 'nearest' })
  }
}
function openFilters(open: boolean) {
  $('filters').hidden = !open
  $('filter').setAttribute('aria-expanded', String(open))
}
$('filter').onclick = () => openFilters(Boolean($('filters').hidden))
for (const button of ranges) {
  button.onclick = () => {
    rangeRevision++
    applyRange(normalizeRange(button.dataset.range))
    saveRange()
  }
}
function formatZoom(value: number) {
  const rounded = Math.round(value * 10) / 10
  return ui.number(rounded) + '×'
}
function zoomTo(value: number, anchorClientX?: number, force = false) {
  const nextZoom = Math.max(1, Math.min(8, value <= 1.005 ? 1 : value))
  if (!force && Math.abs(nextZoom - zoom) < 1e-4) return
  const prevScale =
    anchorClientX !== undefined ? chart.querySelector('.scale .rail')?.getBoundingClientRect() : undefined
  const prevMemberRight =
    anchorClientX !== undefined
      ? chart.querySelector('.scale .member')?.getBoundingClientRect().right
      : undefined
  const canAnchor =
    anchorClientX !== undefined &&
    prevScale &&
    prevScale.width > 0 &&
    prevMemberRight !== undefined &&
    anchorClientX >= prevMemberRight
  const relX = canAnchor
    ? Math.max(0, Math.min(1, (anchorClientX - prevScale.left) / prevScale.width))
    : undefined
  const viewOffset = canAnchor ? anchorClientX - prevMemberRight : undefined
  zoom = nextZoom
  $('zoom').textContent = formatZoom(zoom)
  $('zoom').setAttribute('aria-label', zoom >= 4 ? t('zoomOut') : t('zoom'))
  dismiss()
  render()
  if (relX !== undefined && viewOffset !== undefined && zoom > 1) {
    const newRail = chart.querySelector('.scale .rail')?.getBoundingClientRect()
    if (newRail && newRail.width > 0) {
      const targetLeft = Math.max(0, relX * newRail.width - viewOffset)
      viewport.scrollLeft = targetLeft
      if (centeredView) {
        centeredView.focus = (viewport.scrollLeft + centeredView.visible / 2) / centeredView.width
        centeredView.applied = viewport.scrollLeft
      }
      clipLabels()
      updateProbe()
      return
    }
  }
  if (rolling(range)) return
  const pos = chart.querySelector('.needle')?.getBoundingClientRect()
  if (zoom > 1 && pos) viewport.scrollLeft += pos.left - viewport.clientWidth * 0.6
  else viewport.scrollLeft = 0
}
$('zoom').onclick = () => zoomTo(zoom >= 4 ? 1 : zoom < 2 ? 2 : 4)
viewport.addEventListener(
  'wheel',
  (e) => {
    if (drawer.open || upgrade.open) return
    const rawDelta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY
    const onScaleRail =
      !e.shiftKey &&
      !!(e.target as Element)?.closest('.scale .rail') &&
      Math.abs(e.deltaY) >= Math.abs(e.deltaX)
    if (e.ctrlKey || e.metaKey || onScaleRail) {
      if (!rawDelta) return
      e.preventDefault()
      const clamped = Math.max(-120, Math.min(120, rawDelta))
      const sens = (e.ctrlKey || e.metaKey) && e.deltaMode === 0 && Math.abs(rawDelta) < 25 ? 0.01 : 0.0045
      zoomTo(zoom * Math.exp(-clamped * sens), e.clientX)
      return
    }
    if (e.shiftKey && zoom > 1 && Math.abs(rawDelta) > 0 && Math.abs(e.deltaX) === 0) {
      e.preventDefault()
      viewport.scrollLeft += rawDelta
    }
  },
  { passive: false }
)
search.addEventListener('compositionstart', () => (composingSearch = true))
search.addEventListener('compositionend', () => {
  composingSearch = false
  updateFilters({ ...filters, search: search.value })
})
search.oninput = (e) => {
  if (composingSearch || (e as InputEvent).isComposing) {
    filterRevision++
    filters = { ...filters, search: search.value }
    render()
  } else updateFilters({ ...filters, search: search.value })
}
host.onchange = () => {
  const nextHost = host.value
  const keepGroup =
    !filters.group || book.groups.some((g) => g.id === filters.group && (!nextHost || g.host === nextHost))
  updateFilters({ ...filters, host: nextHost, group: keepGroup ? filters.group : '' })
}
folder.onchange = () => updateFilters({ ...filters, folder: folder.value })
group.onchange = () => {
  const nextGroup = group.value
  const scope = book.groups.find((g) => g.id === nextGroup)
  const staleHost = filters.host && scope && scope.host !== filters.host
  updateFilters({ ...filters, group: nextGroup, host: staleHost ? host.value : filters.host })
}
state.onchange = () => updateFilters({ ...filters, state: state.value })
sort.onchange = () => updateFilters({ ...filters, sort: sort.value })
$('reset').onclick = () => updateFilters(defaultFilters())
$('clearFilters').onclick = () => updateFilters(defaultFilters())
let lastToast: (Message & { target: HTMLElement; source?: 'jump'; timer: number }) | undefined
// Sticky content covers part of the scrollport. Reserve its actual translated
// height for keyboard navigation and uncover the action that raised the notice.
const drawerStatus = $('drawerStatus')
function revealAction() {
  const button = $('detail').querySelector('button:focus')
  if (!button || !drawerStatus.textContent) return
  const r = button.getBoundingClientRect()
  const notice = drawerStatus.getBoundingClientRect()
  if (r.top < notice.bottom && r.bottom > notice.top) drawer.scrollTop -= notice.bottom - r.top + 4
}
function syncDrawerStatus(message?: string) {
  // Sample before inserting the notice. A pending jump may have lost focus,
  // or the user may have scrolled its button out of view.
  const button = message ? $('detail').querySelector('button:focus') : null
  const bottom = drawer.getBoundingClientRect().top + drawer.clientTop + drawer.clientHeight
  const visible = button && centerHit(button)
  if (message !== undefined) drawerStatus.textContent = message
  const padding = 45 + drawerStatus.offsetHeight + 'px'
  if (drawer.style.scrollPaddingTop === padding) return
  drawer.style.scrollPaddingTop = padding
  if (message === undefined) return revealAction()
  if (!visible || button !== document.activeElement) return
  const overflow = button.getBoundingClientRect().bottom - bottom
  if (overflow > 0) drawer.scrollTop += Math.ceil(overflow)
  else revealAction()
}
new ResizeObserver(() => syncDrawerStatus()).observe(drawerStatus)
drawer.addEventListener('focusin', revealAction)
function clearToast() {
  if (!lastToast) return
  const { target, timer } = lastToast
  lastToast = undefined
  clearTimeout(timer)
  target.textContent = ''
  if (target === drawerStatus) syncDrawerStatus()
  else target.hidden = true
}
function toast(key: Key, source?: 'jump', values?: Message['values']) {
  const target = drawer.open ? drawerStatus : $('toast')
  clearTimeout(lastToast?.timer)
  const timer = window.setTimeout(() => {
    if (lastToast?.timer === timer) clearToast()
  }, 3000)
  lastToast = { key, target, source, timer, values }
  const text = ui.format(lastToast)
  if (target === drawerStatus) syncDrawerStatus(text)
  else target.textContent = text
  target.hidden = false
}
async function unpack(value: unknown): Promise<Book> {
  if (typeof value !== 'string' || value.length > 3_000_000) throw Error('invalid snapshot')
  const bytes = Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0))
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  while (true) {
    const { done, value: chunk } = await reader.read()
    if (done) break
    size += chunk.byteLength
    if (size > SNAPSHOT_BYTES) {
      await reader.cancel()
      throw Error('snapshot too large')
    }
    text += decoder.decode(chunk, { stream: true })
  }
  const data = JSON.parse(text + decoder.decode())
  if (
    !data ||
    typeof data !== 'object' ||
    data.v !== 1 ||
    (data.folders !== undefined && !Array.isArray(data.folders)) ||
    ![data.bots, data.groups, data.history, data.sessions, data.warnings].every(Array.isArray)
  )
    throw Error('invalid snapshot')
  data.warnings = data.warnings.filter(isCurrentWarning)
  return data
}
async function sync(manual = false, open = false) {
  const n = ++revision
  try {
    const locale = document.hidden ? {} : latestLocale
    const next = await unpack(
      await orca.plugin.request('attendance.snapshot', { refresh: manual, open, ...locale })
    )
    if (n !== revision) return
    book = next
    clearOldPortraits(manual)
    failed = false
  } catch {
    // Do not disguise an offline copy as a live response.
    try {
      const saved = await unpack(await orca.storage.get('attendance.v1'))
      delete saved.activeItems
      delete saved.openChats
      delete saved.terminals
      delete saved.sessionMeta
      delete saved.peerWorkerTitles
      if (n === revision && saved.at >= book.at) {
        for (const bot of saved.bots) delete bot.avatar
        book = saved
        clearOldPortraits(false)
      }
    } catch {
      /* preserve last good view */
    }
    if (n === revision) failed = true
  }
  render()
}
const refresh = $<HTMLButtonElement>('refresh')
refresh.onclick = async () => {
  refresh.disabled = true
  refresh.textContent = t('syncing')
  await sync(true)
  refresh.disabled = false
  refresh.textContent = t('refresh')
}
let frame = 0
function scheduleLayout() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(() => {
    if (showTimeline && viewport.clientWidth) draw(visibleRows)
  })
}
// The dedicated blank editor is only a host for this live view. No document
// content is consumed or modified. Relayout when Orca attaches the editor.
orca.document?.onDidChange(scheduleLayout)
// A resize observer fires before paint. Deferring this particular redraw by
// another frame exposes the previous ruler width in the new viewport.
new ResizeObserver(() => {
  if (showTimeline && viewport.clientWidth) draw(visibleRows)
}).observe(viewport)
new ResizeObserver(() => {
  if (!topoView.hidden) renderTopology(visibleRows)
}).observe(topoView)
window.addEventListener('resize', () => {
  scheduleLayout()
  checkToggleResize()
  if (!tip.hidden && !resizingPopover) {
    const anchor = interactiveAnchor()
    if (anchor) placePopover(anchor)
  }
})
window.addEventListener(
  'scroll',
  () => {
    if (!tip.hidden && !resizingPopover) {
      const anchor = interactiveAnchor()
      if (anchor) placePopover(anchor, true)
      else if (hotMember) placeMemberCard(hotMember)
    }
  },
  { passive: true }
)
async function readPreference() {
  const current = ++preferenceRevision
  try {
    await writes
    const enabled = (await orca.storage.get(preference)) !== false
    if (current === preferenceRevision && mergeAdjacent !== enabled) applyMerge(enabled)
  } catch {
    /* Keep the current session usable without storage. */
  }
}
async function readRange() {
  const current = ++rangeRevision
  try {
    await rangeWrites
    const saved = normalizeRange(await orca.storage.get(rangePreference))
    if (current === rangeRevision && saved !== range) applyRange(saved)
  } catch {
    /* Keep the current range and zoom when storage is unavailable. */
  }
}
async function readFilters() {
  const current = ++filterRevision
  try {
    await filterWrites
    const saved = normalizeFilters(await orca.storage.get(filterPreference))
    if (current === filterRevision && !composingSearch && !sameFilters(filters, saved)) applyFilters(saved)
  } catch {
    /* Keep the current filters if storage is unavailable. */
  }
}
async function readShowOverview() {
  const current = ++showOverviewRevision
  try {
    await showOverviewWrites
    const enabled = (await orca.storage.get(showOverviewPreference)) === true
    if (current === showOverviewRevision && showOverviewBoard !== enabled)
      applyShowOverview(enabled, renderStoredToggle)
  } catch {
    /* Keep current overview visibility if storage is unavailable. */
  }
}
async function readShowTimeline() {
  const current = ++showTimelineRevision
  try {
    await showTimelineWrites
    const enabled = (await orca.storage.get(showTimelinePreference)) !== false
    if (current === showTimelineRevision && showTimeline !== enabled)
      applyShowTimeline(enabled, renderStoredToggle)
  } catch {
    /* Keep current timeline visibility if storage is unavailable. */
  }
}
async function readShowNeeds() {
  const current = ++showNeedsRevision
  try {
    await showNeedsWrites
    const enabled = (await orca.storage.get(showNeedsPreference)) !== false
    if (current === showNeedsRevision && showNeedsYou !== enabled) applyShowNeeds(enabled)
  } catch {
    /* Keep current visibility if storage is unavailable. */
  }
}
async function readPopoverWidth() {
  const current = ++popoverWidthRevision
  try {
    await popoverWidthWrites
    const saved = normalizePopoverWidth(await orca.storage.get(popoverWidthPreference))
    if (current === popoverWidthRevision && !resizingPopover && popoverWidth !== saved) {
      applyPopoverWidth(saved)
      if (!tip.hidden && tip.classList.contains('interactive')) {
        const rect = tip.getBoundingClientRect()
        tip.style.left = Math.max(6, Math.min(innerWidth - tip.offsetWidth - 6, rect.left)) + 'px'
        tip.style.top = Math.max(6, Math.min(innerHeight - tip.offsetHeight - 6, rect.top)) + 'px'
      }
    }
  } catch {
    /* Keep current width if storage is unavailable. */
  }
}
async function readShowDepth() {
  const current = ++showDepthRevision
  try {
    await showDepthWrites
    const enabled = (await orca.storage.get(showDepthPreference)) !== false
    if (current === showDepthRevision && showConcurrencyDepth !== enabled) applyShowDepth(enabled)
  } catch {
    /* Keep current depth preference if storage is unavailable. */
  }
}
async function readGroupByFolder() {
  const current = ++groupByFolderRevision
  try {
    await groupByFolderWrites
    const enabled = (await orca.storage.get(groupByFolderPreference)) === true
    if (current === groupByFolderRevision && groupByFolder !== enabled) applyGroupByFolder(enabled)
  } catch {
    /* Keep the current grouping if storage is unavailable. */
  }
}
async function readIgnoredNeeds() {
  const current = ++ignoredRevision
  try {
    await ignoredWrites
    const saved = normalizeIgnored(await orca.storage.get(ignoredNeedsPreference))
    if (current === ignoredRevision) {
      const same = saved.size === ignoredNeeds.size && [...saved].every((id) => ignoredNeeds.has(id))
      if (!same) {
        ignoredNeeds = saved
        render()
      }
    }
  } catch {
    /* Keep current ignored set if storage is unavailable. */
  }
}
async function readDismissedReplies() {
  const current = ++dismissedRevision
  try {
    await dismissedWrites
    const saved = normalizeDismissed(await orca.storage.get(dismissedRepliesPreference))
    if (current === dismissedRevision) {
      if (JSON.stringify(saved) !== JSON.stringify(dismissedReplies)) {
        dismissedReplies = saved
        render()
      }
    }
  } catch {
    /* Keep current dismissed replies if storage is unavailable. */
  }
}
function translateFrame() {
  document.documentElement.lang = ui.locale
  for (const attr of ['t', 'title', 'aria-label', 'placeholder']) {
    document.querySelectorAll('[data-' + attr + ']').forEach((node) => {
      const value = t(node.getAttribute('data-' + attr) as Key)
      if (attr === 't') node.textContent = value
      else node.setAttribute(attr, value)
    })
  }
  refresh.textContent = t(refresh.disabled ? 'syncing' : 'refresh')
  $('zoom').setAttribute('aria-label', t(zoom >= 4 ? 'zoomOut' : 'zoom'))
  $('zoom').textContent = formatZoom(zoom)
  if (lastToast && !lastToast.target.hidden && lastToast.target.textContent)
    lastToast.target.textContent = ui.format(lastToast)
  if (drawer.open) {
    $('drawer-title').title = $('drawer-title').textContent = reviewedCluster
      ? reviewedCluster.name + ' · ' + t('merged')
      : t(viewingNeeds ? 'needs' : 'incomplete')
    if (reviewedCluster) renderCluster(reviewedCluster)
    else if (reviewing) review()
  }
  if (upgrade.open && releaseView) {
    translateRelease(releaseView)
    const { stage, step } = releaseView
    if (stage === 'checking' || stage === 'installing' || stage === 'updated') {
      const label = ui.format(step ?? releaseDefaults[stage].step)
      $('updateStep').textContent = label
      updateBar.setAttribute('aria-valuetext', updateBar.getAttribute('aria-valuenow') + '% · ' + label)
      updateElapsed.textContent = formatElapsed(elapsedMs)
    }
  }
}

// Orca 1.4.320 sends the frame locale in its hello, not as a separate event.
// Recheck on the existing paint tick as well as hello/theme and visibility changes.
let languageChanged = false
// The initial handshake belongs to this navigation, even if its reply is late.
// performance.timeOrigin + now() compares across frames without using ledger time.
const frameTime = performance.timeOrigin > 0 ? performance.timeOrigin : Date.now()
let bridgeReady = false
let observed: LocaleReport['locale'] | undefined
let latestLocale: LocaleReport | undefined
function rememberLocale(report: LocaleReport) {
  // Shared state is only for the worker. Each frame renders its own Orca locale.
  if (newerLocale(report, latestLocale)) latestLocale = report
}
function centerHit(el: Element, r = el.getBoundingClientRect()) {
  return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
}
function visibleAction() {
  const active = document.activeElement
  if (!active?.matches('#detail button, #detail .event, #tipText button, #overviewBoard button')) return
  const rect = active.getBoundingClientRect()
  if (centerHit(active, rect)) return { attrs: active.cloneNode(false), rect }
}
function restoreVisibleAction(action: ReturnType<typeof visibleAction>) {
  // Match the action and record attributes, never a row index or translated
  // label. A user who scrolled away before the update keeps that position.
  const active = document.activeElement
  if (!action || !active || !action.attrs.isEqualNode(active.cloneNode(false))) return
  const rect = active.getBoundingClientRect()
  if (rect.top !== action.rect.top || rect.bottom !== action.rect.bottom || !centerHit(active, rect))
    active.scrollIntoView({ block: 'nearest' })
}
function refreshLanguage(theme?: 'light' | 'dark') {
  const raw = orca.locale
  const locale = resolveLocale(raw)
  const changed = bridgeReady && typeof raw === 'string' && !!raw.trim() && observed !== locale
  if (orca.shell?.openExternal && (theme || changed))
    void orca.plugin.request('attendance.workflowAppearance', { theme, locale: raw }).catch(() => {})
  if (changed) {
    const localeAt = observed
      ? Math.max(Math.round((frameTime + performance.now()) * 1000), (latestLocale?.localeAt ?? 0) + 1)
      : Math.round(frameTime * 1000)
    observed = locale
    rememberLocale({ locale, localeAt })
  }
  if (ui.locale === locale) return changed
  // :lang() can reflow the rows before we even update their text.
  const action = visibleAction()
  const atEnd = [
    drawer,
    ...Array.from(tip.querySelectorAll('.pop-list')),
    ...Array.from(document.querySelectorAll('#overviewBoard .ov-list'))
  ].filter(
    (el) => el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop <= 1
  )
  ui = createI18n(locale)
  languageChanged = true
  translateFrame()
  renderPanel()
  for (const el of atEnd) el.scrollTop = el.scrollHeight
  restoreVisibleAction(action)
  languageChanged = false
  return true
}
applyPopoverWidth(DEFAULT_POPOVER_WIDTH)
translateFrame()
render()
orca.on?.('theme', (event) => {
  if (refreshLanguage(event?.colorScheme)) void sync()
})
if (orca.storage) {
  void viewMode.read()
  void readRange()
  void readFilters()
  void readShowOverview()
  void readShowTimeline()
  void readShowNeeds()
  void readShowDepth()
  void readGroupByFolder()
  void readPopoverWidth()
  void readIgnoredNeeds()
  void readDismissedReplies()
  orca.storage.onDidChange?.(({ key }) => {
    if (key === preference) void readPreference()
    if (key === viewMode.key) void viewMode.read()
    if (key === rangePreference) void readRange()
    if (key === filterPreference) void readFilters()
    if (key === showOverviewPreference) void readShowOverview()
    if (key === showTimelinePreference) void readShowTimeline()
    if (key === showNeedsPreference) void readShowNeeds()
    if (key === showDepthPreference) void readShowDepth()
    if (key === groupByFolderPreference) void readGroupByFolder()
    if (key === popoverWidthPreference) void readPopoverWidth()
    if (key === ignoredNeedsPreference) void readIgnoredNeeds()
    if (key === dismissedRepliesPreference) void readDismissedReplies()
  })
}
orca.plugin.on('attendance.locale', rememberLocale)
orca.plugin.on('attendance.update', () => void sync())
// The locale getter can be provisional before hello. Reuse the initial bridge
// round trip, then sample again instead of reporting a browser default.
void readPreference().then(() => {
  bridgeReady = true
  refreshLanguage()
  void sync(false, true)
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return
  refreshLanguage()
  void sync(false, true)
  if (orca.storage) {
    void readPreference()
    void viewMode.read()
    void readRange()
    void readFilters()
    void readShowOverview()
    void readShowTimeline()
    void readShowNeeds()
    void readShowDepth()
    void readGroupByFolder()
    void readPopoverWidth()
    void readIgnoredNeeds()
    void readDismissedReplies()
  }
})
setInterval(() => {
  if (document.hidden) return
  if (refreshLanguage() || failed || !book.at || Date.now() - book.at > LOCAL_TTL) void sync()
  else render()
}, 1000)

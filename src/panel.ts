import type { PluginPanelEvents } from 'orca'
import {
  activeNeeds,
  activity,
  describe,
  empty,
  hostName,
  ignoredActiveNeeds,
  isNeedActive,
  LOCAL_TTL,
  midnightBJ,
  needDuration,
  scopedNeeds,
  scopedUnreadReplies,
  total,
  UNREAD_WINDOW,
  type Book,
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
  clock,
  duration,
  rolling,
  timeAt,
  probeTime,
  type NeedSegment,
  type Period,
  type RecordPart
} from './timeline.ts'
const icons: Record<string, string> = {
  bot: 'M12 7V3H9M7 7h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3M1 12v3M23 12v3M9 12v3M15 12v3',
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
  group = $<HTMLSelectElement>('group'),
  host = $<HTMLSelectElement>('host'),
  sort = $<HTMLSelectElement>('sort')
const drawer = document.querySelector('dialog')!
const upgrade = $<HTMLDialogElement>('upgrade')
const filterStates = new Set(['all', 'working', 'idle', 'unknown'])
const labels: Record<string, string> = {
  all: '全部',
  working: '进行中',
  waiting: '等待中',
  idle: '空闲',
  unknown: '待核实'
}
const results: Record<string, string> = {
  working: '进行中',
  suspended: '受阻 · 已暂停计时',
  paused: '受阻 · 不计时',
  awaiting: '等待 · 不计时',
  done: '已结束',
  success: '已完成',
  waiting: '等待输入',
  blocked: '等待确认',
  lost: '结束未确认',
  failure: '失败',
  interruption: '已中断',
  cancellation: '已取消',
  superseded: '已替换',
  unconfirmed: '结果待核实'
}
function labelText(key: unknown) {
  return typeof key === 'string' && Object.hasOwn(labels, key) ? labels[key] : '待核实'
}
function resultText(key: unknown, fallback: string) {
  return typeof key === 'string' && Object.hasOwn(results, key) ? results[key] : fallback
}
type TimelineRange = 'day' | 'work' | '3' | '6'
let book: Book = empty(),
  range: TimelineRange = 'day',
  zoom = 1,
  selected = '',
  limit = 30,
  failed = false
let now = Date.now(),
  revision = 0
const day = (n: number) => dateBJ(n).slice(5).replace('-', '/')
const displayHost = (h: string) => hostName(h, book.hostNames)
const state = $<HTMLSelectElement>('state')
const chart = $('chart'),
  viewport = $('viewport')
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
let byNeedKey = new Map<string, NeedSegment>()
function review() {
  const entries = partialRecords.slice(0, limit)
  const left = partialRecords.length - entries.length
  const html =
    '<p class="sub">当前范围 ' +
    partialRecords.length +
    ' 条 · 仅确认结束的记录不计时</p>' +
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
    (left > 0 ? '<button id="more">查看更多 · 还有 ' + left + ' 条</button>' : '')
  if ($('detail').innerHTML !== html) $('detail').innerHTML = html
}
function openDrawer(title: string) {
  clearProbe()
  $('drawer-title').textContent = title
  drawer.setAttribute('aria-label', title)
  drawer.showModal()
  drawer.scrollTop = 0
}
$('incomplete').onclick = () => {
  dismiss()
  viewingNeeds = false
  reviewing = true
  limit = 60
  review()
  openDrawer('记录不完整')
}
function botName(id: string) {
  return book.bots.find((b) => b.id === id)?.name || '未知 Bot'
}
function waitAge(ms: number) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return '<1m'
  const min = Math.floor(sec / 60)
  if (min < 60) return min + 'm'
  const h = Math.floor(min / 60)
  const remM = min % 60
  if (h < 24) return remM ? h + 'h ' + remM + 'm' : h + 'h'
  const d = Math.floor(h / 24)
  const remH = h % 24
  return remH ? d + 'd ' + remH + 'h' : d + 'd'
}
function jumpAttrsForNeed(n: NeedRecord) {
  const g = n.group && n.group !== '?' ? book.groups.find((x) => x.id === n.group) : undefined
  if (g?.workspace) return `data-jump-kind="group" data-jump-group="${esc(g.id)}"`
  return `data-jump-kind="chat" data-jump-bot="${esc(n.bot)}" data-jump-chat="${esc(n.chatId)}"`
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
    ? tipClock(n.start) + ' → ' + (n.end ? tipClock(n.end) : '等待中') + ' · ' + waited
    : '已等 ' + waited + ' · 始于 ' + tipClock(n.start)
}
function needRowStructHtml(n: NeedRecord, mode: 'active' | 'history' | 'ignored', metaHtml = '') {
  const groupTag = n.group && n.group !== '?' ? tag(n.group) : ''
  const num = n.number > 0 ? `<span class="pop-num mono">#${n.number}</span>` : ''
  const statusChip = mode === 'history' ? '<span class="pop-status done">已处理</span>' : ''
  const titleHtml = n.title ? `<div class="pop-item-title" title="${esc(n.title)}">${esc(n.title)}</div>` : ''
  const actionBtn =
    mode === 'ignored'
      ? `<button type="button" class="pop-btn restore" data-restore-need="${esc(n.uid)}">恢复</button>`
      : `<button type="button" class="pop-btn ignore" data-ignore-need="${esc(n.uid)}">忽略</button>`
  return `<div class="pop-row${mode === 'history' ? ' is-history' : ''}"><div class="pop-info"><div class="pop-title"><span>${esc(botName(n.bot))}</span>${groupTag}${num}${statusChip}</div>${titleHtml}<div class="pop-meta">${metaHtml}</div></div><div class="pop-actions"><button type="button" class="pop-btn jump" ${jumpAttrsForNeed(n)}>跳转</button>${actionBtn}</div></div>`
}
function needRowHtml(n: NeedRecord, mode: 'active' | 'history' | 'ignored') {
  return needRowStructHtml(n, mode, esc(needRowMeta(n, mode)))
}
function unreadRowMeta(r: UnreadReply) {
  return '完成于 ' + tipClock(r.end) + ' · 待看 ' + waitAge(now - r.end)
}
function unreadRowStructHtml(r: UnreadReply, metaHtml = '') {
  const groupTag = r.group && r.group !== '?' ? tag(r.group) : ''
  const titleHtml = r.title ? `<div class="pop-item-title" title="${esc(r.title)}">${esc(r.title)}</div>` : ''
  return `<div class="pop-row"><div class="pop-info"><div class="pop-title"><span>${esc(botName(r.bot))}</span>${groupTag}</div>${titleHtml}<div class="pop-meta">${metaHtml}</div></div><div class="pop-actions"><button type="button" class="pop-btn jump" ${jumpAttrsForReply(r)}>跳转</button><button type="button" class="pop-btn ignore" data-dismiss-reply="${esc(r.key)}" data-dismiss-end="${r.end}">已读</button></div></div>`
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
      if (node) node.replaceWith(fresh)
      node = fresh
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
  barBtn.title = showOverviewBoard ? '收起三栏总览' : '展开三栏总览'
  const barLabel = barBtn.querySelector<HTMLElement>('.ov-toggle-label')
  if (barLabel) barLabel.textContent = showOverviewBoard ? '收起' : '展开'
  if (!showOverviewBoard) return
  const workingRows = items
    .filter((r) => r.active.length > 0)
    .slice()
    .sort(
      (a, b) =>
        b.active.length - a.active.length ||
        b.elapsed - a.elapsed ||
        a.bot.name.localeCompare(b.bot.name, 'zh-CN')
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
    if (r.timed.length) metaParts.push('已进行 ' + duration(r.elapsed))
    else if (r.unclocked.length) metaParts.push('进行中 · 起点待核实')
    if (r.today > 0) metaParts.push('今日 ' + duration(r.today))
    if (!activeGroups.length && r.active.every((s) => !s.group)) metaParts.push('单独会话')
    const jumpBtn =
      r.bot.host === 'local'
        ? `<button type="button" class="pop-btn jump" data-jump-kind="bot" data-jump-bot="${esc(r.bot.id)}">跳转</button>`
        : ''
    return {
      key: 'w:' + r.bot.id,
      structHtml: `<div class="pop-row"><div class="pop-info"><div class="pop-title"><button type="button" class="ov-bot-link" data-open-bot="${esc(r.bot.id)}" title="${esc(r.bot.name)}">${esc(r.bot.name)}</button>${concurBadge}${remoteHost}${groupBadge}</div><div class="pop-meta"></div></div>${jumpBtn ? '<div class="pop-actions">' + jumpBtn + '</div>' : ''}</div>`,
      meta: metaParts.join(' · ') || '进行中'
    }
  })
  const workingEmpty =
    !book.at && !failed
      ? '正在同步 Bot 状态…'
      : summary.uncertain
        ? '暂未确认进行中的 Bot'
        : '当前没有进行中的 Bot'
  patchOverviewRows('ovWorkingList', workingItems, workingEmpty)

  const activeNeedList = localScope
    ? currentActiveNeeds.slice().sort((a, b) => a.start - b.start || a.number - b.number)
    : []
  const ignoredCount = localScope ? currentIgnoredActiveNeeds.length : 0
  const needsDrawerLink =
    localScope && (activeNeedList.length > 0 || ignoredCount > 0 || currentScopedNeeds.length > 0)
      ? `<button type="button" class="pop-link" data-open-needs-drawer="1">${ignoredCount ? '管理已忽略 (' + ignoredCount + ') ›' : '详情 ›'}</button>`
      : ''
  const needsActionEl = $('ovNeedsAction')
  if (needsActionEl.innerHTML !== needsDrawerLink) needsActionEl.innerHTML = needsDrawerLink
  const needsEmpty = !localScope
    ? '仅统计本机确认事项'
    : ignoredCount > 0
      ? '当前无未忽略的等待事项'
      : '当前没有待你确认的事项'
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
  const unreadAllBtn =
    unreadList.length > 1
      ? '<button type="button" class="pop-link" data-dismiss-all-replies="1">全部标为已读</button>'
      : ''
  const unreadActionEl = $('ovUnreadAction')
  if (unreadActionEl.innerHTML !== unreadAllBtn) unreadActionEl.innerHTML = unreadAllBtn
  const unreadEmpty = !localScope ? '仅展示本机未读答复' : '暂无已答复待看会话'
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
  const active = currentActiveNeeds
    .slice()
    .sort((a, b) => a.start - b.start || a.number - b.number)
  const ignored = currentIgnoredActiveNeeds
    .slice()
    .sort((a, b) => a.start - b.start || a.number - b.number)
  const recent = currentScopedNeeds
    .filter((n) => n.end > 0 && n.end >= now - 86400_000)
    .sort((a, b) => b.end - a.end)
    .slice(0, 30)
  const html = `
    <div class="stats">
      <div><small>当前等我确认</small><time>${active.length} 条</time></div>
      <div><small>今日等待总计</small><time>${duration(todayTotal)}</time></div>
    </div>
    <p class="sub">仅统计本机确认事项（去重并发、不计入 Bot 工时）；事项标题仅在本机内存态展示、不写入插件存储。</p>
    <div class="drawer-section-head"><h3>当前等待中 <small>· ${active.length} 条</small></h3></div>
    <div class="drawer-list">${active.length ? active.map((n) => needRowHtml(n, 'active')).join('') : '<div class="empty">当前没有待你确认的事项</div>'}</div>
    ${
      ignored.length
        ? `<div class="drawer-section-head"><h3>已忽略 <small>· ${ignored.length} 条</small></h3>${
            ignored.length > 1
              ? '<button type="button" class="pop-link" data-restore-all-needs="1">全部恢复</button>'
              : ''
          }</div><div class="drawer-list">${ignored.map((n) => needRowHtml(n, 'ignored')).join('')}</div>`
        : ''
    }
    ${
      recent.length
        ? `<div class="drawer-section-head"><h3>近 24h 已处理 <small>· ${recent.length} 条</small></h3></div><div class="drawer-list">${recent
            .map((n) => needRowHtml(n, 'history'))
            .join('')}</div>`
        : ''
    }`
  if ($('detail').innerHTML !== html) $('detail').innerHTML = html
}
function openNeedsDrawer() {
  dismiss()
  reviewing = false
  selected = ''
  viewingNeeds = true
  renderNeedsDrawer()
  openDrawer('等我确认')
}
function source(g: string) {
  if (!g) return '单独会话'
  return book.groups.find((x) => x.id === g)?.name || '群组待核实'
}
function tag(g: string) {
  return `<span class="tag ${g ? '' : 'single'}" title="${esc(source(g))}">${esc(source(g))}</span>`
}
function agentName(agent: string) {
  return agent === 'antigravity' ? 'AGY' : agent === 'codex' ? 'Codex' : agent === 'claude' ? 'Claude' : agent
}
function avatar(agent: string) {
  const tint = agent === 'codex' || agent === 'claude' ? agent : ''
  return `<i class="avatar ${tint}" aria-hidden="true">${icon('bot')}</i>`
}
function identity(r: Row) {
  const { name, host, agent } = r.bot
  const sub = [displayHost(host), agentName(agent)].filter(Boolean).join(' · ')
  return `<div class="identity">${avatar(agent)}<div><span class="name" title="${esc(name)}">${esc(name)}</span><span class="sub" title="${esc(sub)}">${esc(sub)}</span></div></div>`
}
function status(r: Row) {
  const label =
    r.state === 'waiting' && r.waiting.some((s) => s.state === 'blocked') ? '等待确认' : labelText(r.state)
  return `<span class="state ${r.state}"><b class="dot"></b>${label}${r.active.length > 1 ? ' ×' + r.active.length : ''}</span>`
}
function event(s: Span) {
  const when = (t: number) => (t ? day(t) + ' ' + clock(t) : '未确认')
  const end =
    s.result === 'suspended'
      ? '受阻'
      : s.result === 'working'
        ? '进行中'
        : !s.end && ['paused', 'awaiting'].includes(s.result)
          ? '观测至 ' + when(s.until)
          : when(s.end)
  const partial = !s.start || (!s.end && s.result !== 'working' && s.result !== 'suspended')
  const start = s.start || s.resume || 0
  const len = start ? (partial ? '≥ ' : '') + duration(total([s], 0, s.until)) : '—'
  return `<div class="event"><div class="event-top">${tag(s.group)}${s.worker ? '<small>子会话</small>' : ''}
    <span class="${s.result === 'working' ? 'ok' : partial || ['waiting', 'blocked', 'failure'].includes(s.result) ? 'warn' : 'sub'}">${resultText(s.result, '已结束')}</span><span class="mono">${len}</span></div>
    <time>${when(s.start)} → ${end}</time>${s.resume && !s.start ? '<small>恢复观测于 ' + when(s.resume) + '</small>' : ''}
    ${!start && s.end ? '<small>仅确认结束 · 未计时</small>' : ''}
    ${s.gaps?.length ? '<small class="warn">记录不完整 · ' + s.gaps.length + ' 个缺口未计时</small><small>' + s.gaps.map(([a, z]) => clock(a) + '–' + clock(z)).join(' · ') + '</small>' : ''}
    ${s.retries ? '<small>模型重试 ' + s.retries + ' 次</small>' : ''}
    ${s.result === 'lost' ? '<small>最后确认于 ' + when(s.until) + '</small>' : ''}</div>`
}
function detail(r: Row) {
  const g = group.value
  const memberships = book.groups.filter((x) => x.members.includes(r.bot.id))
  const focus = g ? '仅统计「' + esc(source(g)) + '」内的工作' : '全部来源'
  const notes = r.waiting
    .map(
      (s) =>
        '<p class="warn">' +
        esc(source(s.group)) +
        ' · ' +
        resultText(s.state, '待核实') +
        '，自 ' +
        clock(s.at) +
        ' 起暂停计时</p>'
    )
    .join('')
  const outside = r.elsewhere.map((s) => '<p>其他来源进行中 · ' + esc(source(s.group)) + '</p>').join('')
  const records = [
    ...r.spans,
    ...r.pauses.map((p) => ({ ...p, result: p.result === 'blocked' ? 'paused' : 'awaiting' }))
  ].sort((a, b) => b.until - a.until)
  const remaining = records.length - limit
  const jumpBtn =
    r.bot.host === 'local'
      ? `<button type="button" class="jump-bot-btn" data-jump-kind="bot" data-jump-bot="${esc(r.bot.id)}">打开窗口 ↗</button>`
      : ''
  $('detail').innerHTML = `
    <div class="summary">${identity(r)}${status(r)}${jumpBtn}</div>
    <div class="caps"><small>所属群组</small>${memberships.map((g) => tag(g.id)).join('') || '<small>' + (r.bot.host === 'local' ? '无已知群组' : '成员名册未同步') + '</small>'}</div>
    <div class="stats"><div><small>今日时长</small><time>${duration(r.today)}</time></div><div><small>进行中</small><time>${r.timed.length ? duration(r.elapsed) : '—'}</time></div></div>
    <p class="sub">${focus} · 并发不重复计时</p>${notes}${outside}
    ${r.unclocked.length ? '<p class="warn">已确认进行中，开始时间待核实，暂未计时。</p>' : ''}
    ${r.unknown ? '<p class="warn">部分状态待核实，未确认的时段不累计。</p>' : ''}
    <h3>工作记录 <small>· 近 30 天</small></h3>
    ${records.slice(0, limit).map(event).join('') || '<div class="empty">暂无工作记录</div>'}
    ${remaining > 0 ? '<button id="more">查看更多 · 还有 ' + remaining + ' 条</button>' : ''}`
}
type FilterPreference = { search: string; group: string; host: string; state: string; sort: string }
const filterPreference = 'panel.filters'
function defaultFilters(): FilterPreference {
  return { search: '', group: '', host: '', state: 'all', sort: 'state' }
}
function normalizeFilters(raw: unknown): FilterPreference {
  const next = defaultFilters()
  if (!raw || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) return next
  const value = raw as Record<string, unknown>
  if (typeof value.search === 'string') next.search = value.search.slice(0, 200)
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
      toast('本次已切换，筛选未能保存')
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
  const items = [['', '全部'], ...list]
  const html = items.map(([v, n]) => `<option value="${esc(v)}">${esc(n)}</option>`).join('')
  if (el.dataset.items !== html) {
    el.innerHTML = html
    el.dataset.items = html
  }
  // A saved host or group may be absent until the peer snapshot arrives.
  const next = items.some(([v]) => v === value) ? value : ''
  if (el.value !== next) el.value = next
  el.title = el.selectedOptions[0]?.text || ''
  el.parentElement!.classList.toggle('selected', !!el.value)
}
function render() {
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
        g.name + ' · ' + (g.complete ? g.members.length + ' 个 Bot' : displayHost(g.host) + ' · 名册未同步')
      ]),
    filters.group
  )
  const scope = book.groups.find((g) => g.id === group.value)
  const list = book.bots.filter(
    (b) => (!host.value || b.host === host.value) && (!scope || scope.members.includes(b.id))
  )
  const q = search.value.toLowerCase().trim()
  const items = list
    .filter((b) =>
      [
        b.name,
        b.agent,
        displayHost(b.host),
        ...book.groups.filter((g) => g.members.includes(b.id)).map((g) => g.name)
      ]
        .join(' ')
        .toLowerCase()
        .includes(q)
    )
    .map((b) => describe(book, b, group.value, now))
  const order = ['working', 'waiting', 'idle', 'unknown']
  const shown = items.filter((r) => state.value === 'all' || r.state === state.value)
  shown.sort((a, b) => {
    if (sort.value === 'name') return a.bot.name.localeCompare(b.bot.name, 'zh-CN')
    if (sort.value === 'start') return (b.spans[0]?.start || 0) - (a.spans[0]?.start || 0)
    return (
      (sort.value === 'state' ? order.indexOf(a.state) - order.indexOf(b.state) : 0) ||
      b.today - a.today ||
      (b.spans[0]?.until || 0) - (a.spans[0]?.until || 0)
    )
  })
  // Do not move a member under a pointer, pinned tip, keyboard focus, or
  // a manually panned viewport when another Bot changes state mid-refresh.
  const scopeKey = JSON.stringify([range, q, group.value, host.value, state.value, sort.value])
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
    botIds: q ? new Set(items.map((r) => r.bot.id)) : undefined
  }
  currentScopedNeeds = scopedNeeds(book, ignoredNeeds, now, currentScopeFilter)
  currentActiveNeeds = activeNeeds(book, ignoredNeeds, now, currentScopeFilter)
  currentIgnoredActiveNeeds = ignoredActiveNeeds(book, ignoredNeeds, now, currentScopeFilter)
  currentUnreadReplies = scopedUnreadReplies(book, dismissedReplies, currentScopeFilter)
  const localScope = !origin || origin === 'local'
  const needsPill = $<HTMLButtonElement>('needsPill')
  const activeCount = localScope ? currentActiveNeeds.length : 0
  const ignoredCount = localScope ? currentIgnoredActiveNeeds.length : 0
  needsPill.hidden = false
  needsPill.classList.toggle('muted', activeCount === 0 && ignoredCount > 0)
  needsPill.textContent =
    activeCount > 0
      ? '等我确认 ' + activeCount
      : ignoredCount > 0
        ? '等我确认 0（忽略 ' + ignoredCount + '）'
        : '等我确认 0'
  needsPill.title = localScope
    ? '当前等我确认 ' + activeCount + ' 条' + (ignoredCount ? ' · 已忽略 ' + ignoredCount + ' 条' : '')
    : '仅统计本机确认事项'
  const unreadPill = $<HTMLButtonElement>('unreadPill')
  const unreadCount = localScope ? currentUnreadReplies.length : 0
  unreadPill.hidden = false
  unreadPill.textContent = '已答复待看 ' + unreadCount
  unreadPill.title = localScope ? '你发消息后 Bot 已完成回复且尚未查阅的会话' : '仅展示本机未读答复'
  const toggleNeedsBtn = $<HTMLButtonElement>('toggleNeeds')
  toggleNeedsBtn.hidden = !localScope || !(book.needsYou?.length ?? 0)
  toggleNeedsBtn.setAttribute('aria-checked', String(showNeedsYou))
  const summary = activity(book, items, now, {
    host: origin,
    pending: book.peerPending,
    failed,
    partial: !!(scope && !scope.complete)
  })
  const selectedFilter = !!(q || scope || host.value || state.value !== 'all' || sort.value !== 'state')
  $('filter').classList.toggle('selected', selectedFilter)
  $('clearFilters').hidden = !selectedFilter
  $('heading').textContent =
    (scope?.name || (host.value ? displayHost(host.value) : '全部 Bot')) + ' · 今日工作时段'
  $('heading').title = $('heading').textContent || ''
  $('day').textContent = dateBJ(now)
  $('active').textContent = summary.label
  $('active').classList.toggle('live', !summary.uncertain || summary.active > 0)
  $('active').classList.toggle('unchecked', summary.uncertain && !summary.active)
  const activeHint = summary.tasks > summary.active ? ' · 共 ' + summary.tasks + ' 个并行会话/子任务' : ''
  $('active').title =
    (summary.uncertain ? '仅统计已确认进行中的 Bot。尚有来源待核实。' : '按 Bot 去重') + activeHint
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
  $('peerTime').textContent = book.peerPending ? '同步中' : peerStamp ? clock(peerStamp) : '待核实'
  $('peerSync').classList.toggle('late', peerOld || failed)
  $('localSync').classList.toggle('late', localOld || failed)
  $('peerSync').title =
    '上次完整核对配对端状态' + (peerStamp ? ' · ' + day(peerStamp) + ' ' + clock(peerStamp) : '尚未完成')
  $('localSync').title =
    '上次核对本机轮次' + (localStamp ? ' · ' + day(localStamp) + ' ' + clock(localStamp) : '尚未完成')
  for (const b of ranges) b.setAttribute('aria-pressed', String(b.dataset.range === range))
  const incomplete = scope && !scope.complete
  const scopedWarnings = origin === 'local' ? book.localWarnings : book.remoteWarnings
  const otherWarnings = origin === 'local' ? book.remoteWarnings : book.localWarnings
  const info = book.warnings.filter(
    (w) => !book.native || !origin || !otherWarnings?.includes(w) || scopedWarnings?.includes(w)
  )
  if (book.dispatchIssue && (!origin || origin === 'local')) info.push('本机子会话归属待核实')
  if (failed) info.push('同步中断，显示上次记录')
  else if (showPeer && peerOld && !book.peerPending && !book.remoteWarnings?.length)
    info.push('配对端状态待核实')
  if (!summary.active && summary.uncertain && summary.unverified && !info.length && !book.peerPending)
    info.push(summary.unverified + ' 个 Bot 状态待核实')
  if (incomplete) info.push(scope.name + ' · 群成员名册未同步，无法核实该群的全部成员与工作来源')
  $('notice').textContent = info.join(' · ')
  $('count').textContent =
    incomplete && !list.length
      ? '名册待核实'
      : (shown.length === list.length ? shown.length : shown.length + ' / ' + list.length) + ' 个 Bot'
  const mainEl = document.querySelector('main')!
  mainEl.classList.toggle('timeline-hidden', !showTimeline)
  mainEl.classList.toggle('overview-hidden', !showOverviewBoard)
  $('timelineSummary').hidden = showTimeline
  const tlBarBtn = $<HTMLButtonElement>('toggleTimelineBar')
  tlBarBtn.setAttribute('aria-expanded', String(showTimeline))
  tlBarBtn.title = showTimeline ? '收起工作时间轴' : '展开工作时间轴'
  const tlBarLabel = tlBarBtn.querySelector<HTMLElement>('.ov-toggle-label')
  if (tlBarLabel) tlBarLabel.textContent = showTimeline ? '收起' : '展开'
  viewport.hidden = !showTimeline
  renderOverviewBoard(items, localScope, summary)
  $('empty').hidden = !showTimeline || shown.length > 0
  if (showTimeline && !shown.length) {
    $('empty').textContent =
      incomplete && !list.length
        ? '配对主机没有返回群成员名册。'
        : !book.at && !failed
          ? '正在同步 Bot 状态…'
          : book.bots.length
            ? '没有符合筛选条件的 Bot'
            : '暂无可用的 Bot 状态'
    if (incomplete && scope)
      $('empty').append(
        makeButton('查看该主机全部 Bot', () => {
          updateFilters({ ...filters, host: scope.host, group: '', search: '', state: 'all' })
        })
      )
  }
  if (showTimeline) draw(shown)
  else {
    clearProbe()
    if (interactiveMode !== 'needs-pill' && interactiveMode !== 'unread-pill') dismiss()
  }
  if (tipCloseTimer === 0) {
    if (interactiveMode === 'needs-pill') {
      if (!showOverviewBoard) showNeedsPillTip(pinned, true)
      else dismiss()
    } else if (interactiveMode === 'unread-pill') {
      if (!showOverviewBoard) showUnreadPillTip(pinned, true)
      else dismiss()
    } else if (interactiveMode === 'needs-seg') {
      const btn = showTimeline
        ? Array.from(chart.querySelectorAll<HTMLButtonElement>('.ny-target')).find(
            (b) => b.dataset.nyKey === activeNeedSegKey
          )
        : undefined
      if (btn) showNeedSegmentTip(btn, pinned, true)
      else dismiss()
    }
  }
  if (viewingNeeds) {
    if (drawer.open) renderNeedsDrawer()
    return
  }
  if (reviewing) return
  const current = book.bots.find((b) => b.id === selected)
  if (current) detail(describe(book, current, group.value, now))
  else if (drawer.open) drawer.close()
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
      toast('本次已切换，时间范围未能保存')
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
  writes = writes
    .then(() => orca.storage.set(preference, next))
    .catch(() => toast('本次已切换，偏好未能保存'))
}
const showOverviewPreference = 'panel.showOverviewBoard'
const showTimelinePreference = 'panel.showTimeline'
const showNeedsPreference = 'panel.showNeedsYou'
const showDepthPreference = 'panel.showConcurrencyDepth'
const popoverWidthPreference = 'panel.popoverWidth'
const ignoredNeedsPreference = 'panel.ignoredNeedsYou'
const dismissedRepliesPreference = 'panel.dismissedReplies'
const DEFAULT_POPOVER_WIDTH = 440
const MIN_POPOVER_WIDTH = 300
const MAX_POPOVER_WIDTH = 760
let showOverviewBoard = false
let showTimeline = true
let showNeedsYou = true
let showConcurrencyDepth = true
let popoverWidth = DEFAULT_POPOVER_WIDTH
let resizingPopover = false
let stopPopoverResize: ((commit: boolean) => void) | null = null
let ignoredNeeds = new Set<string>()
let dismissedReplies: Record<string, number> = {}
let showOverviewRevision = 0,
  showTimelineRevision = 0,
  showNeedsRevision = 0,
  showDepthRevision = 0,
  popoverWidthRevision = 0,
  ignoredRevision = 0,
  dismissedRevision = 0
let showOverviewWrites = Promise.resolve(),
  showTimelineWrites = Promise.resolve(),
  showNeedsWrites = Promise.resolve(),
  showDepthWrites = Promise.resolve(),
  popoverWidthWrites = Promise.resolve(),
  ignoredWrites = Promise.resolve(),
  dismissedWrites = Promise.resolve()
const toggleOverview = $('toggleOverview')
const toggleTimeline = $('toggleTimeline')
const toggleNeeds = $('toggleNeeds')
const toggleDepth = $('toggleDepth')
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
      toast('卡片宽度未能保存')
    })
}
function applyShowOverview(value: boolean) {
  showOverviewBoard = value
  toggleOverview.setAttribute('aria-checked', String(value))
  dismiss()
  render()
}
function applyShowTimeline(value: boolean) {
  showTimeline = value
  toggleTimeline.setAttribute('aria-checked', String(value))
  if (!value) clearProbe()
  dismiss()
  render()
}
function setShowOverview(next: boolean) {
  showOverviewRevision++
  applyShowOverview(next)
  if (!orca.storage) return
  showOverviewWrites = showOverviewWrites
    .then(() => orca.storage.set(showOverviewPreference, next))
    .catch(() => {
      showOverviewRevision++
      toast('本次已切换，偏好未能保存')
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
      toast('本次已切换，偏好未能保存')
    })
}
toggleOverview.onclick = () => setShowOverview(!showOverviewBoard)
toggleTimeline.onclick = () => setShowTimeline(!showTimeline)
$('toggleOverviewBar').onclick = () => setShowOverview(!showOverviewBoard)
$('toggleTimelineBar').onclick = () => setShowTimeline(!showTimeline)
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
toggleNeeds.onclick = () => {
  const next = !showNeedsYou
  showNeedsRevision++
  applyShowNeeds(next)
  if (!orca.storage) return
  showNeedsWrites = showNeedsWrites
    .then(() => orca.storage.set(showNeedsPreference, next))
    .catch(() => {
      showNeedsRevision++
      toast('本次已切换，偏好未能保存')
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
      toast('本次已切换，偏好未能保存')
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
      toast('忽略设置未能保存')
    })
}
function ignoreNeed(uid: string) {
  if (!uid || ignoredNeeds.has(uid)) return
  ignoredRevision++
  ignoredNeeds.add(uid)
  saveIgnoredNeeds()
  render()
  toast('已忽略该条，可在「等我确认」抽屉随时恢复')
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
  toast('已恢复全部忽略事项')
}
function saveDismissedReplies() {
  dismissedReplies = normalizeDismissed(dismissedReplies)
  if (!orca.storage) return
  const payload = { ...dismissedReplies }
  dismissedWrites = dismissedWrites
    .then(() => orca.storage.set(dismissedRepliesPreference, payload))
    .catch(() => {
      dismissedRevision++
      toast('已读状态未能保存')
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
function dismissAllReplies() {
  if (!currentUnreadReplies.length) return
  dismissedRevision++
  for (const r of currentUnreadReplies) dismissedReplies[r.key] = Math.max(dismissedReplies[r.key] ?? 0, r.end)
  saveDismissedReplies()
  dismiss()
  render()
}
async function jumpTo(req: {
  kind: 'bot' | 'group' | 'chat'
  botId?: string
  groupId?: string
  chatId?: string
}) {
  const payload: { kind: 'bot' | 'group' | 'chat'; botId?: string; groupId?: string; chatId?: string } = {
    kind: req.kind
  }
  if (req.botId) payload.botId = req.botId
  if (req.groupId) payload.groupId = req.groupId
  if (req.chatId) payload.chatId = req.chatId
  try {
    const res = await orca.plugin.request('attendance.jump', payload)
    if (res?.ok) {
      dismiss()
      return
    }
    if (res?.reason === 'permission') toast('未获得窗口跳转权限，请在 Orca 插件页重新授权')
    else if (res?.reason === 'remote') toast('暂仅支持跳转本机窗口')
    else if (res?.reason === 'failed') toast('窗口跳转失败，请稍后重试')
    else toast('未找到可打开的对应窗口')
  } catch (err) {
    const code = (err as { code?: string })?.code
    if (code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted')
      toast('未获得窗口跳转权限，请在 Orca 插件页重新授权')
    else toast('窗口跳转失败，请稍后重试')
  }
}
const tip = $('tip'),
  allParts = $('allParts'),
  tipResize = $('tipResize')
let choices: string[] = []
let hotMember: HTMLButtonElement | undefined
let hot = '',
  pinned = false
let interactiveMode: '' | 'needs-pill' | 'unread-pill' | 'needs-seg' | 'member-card' = ''
let activeNeedSegKey = ''
let tipCloseTimer = 0
function cancelDismiss() {
  if (tipCloseTimer) {
    clearTimeout(tipCloseTimer)
    tipCloseTimer = 0
  }
}
function scheduleDismiss() {
  cancelDismiss()
  if (pinned || resizingPopover || !interactiveMode) return
  tipCloseTimer = window.setTimeout(() => {
    tipCloseTimer = 0
    if (!pinned && !resizingPopover) dismiss()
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
    const height = tip.offsetHeight
    tip.style.left = Math.max(6, Math.min(innerWidth - width - 6, startLeft)) + 'px'
    const curTop = parseFloat(tip.style.top) || startRect.top
    tip.style.top = Math.max(6, Math.min(innerHeight - height - 6, curTop)) + 'px'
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
  const rect = tip.getBoundingClientRect()
  tip.style.left = Math.max(6, Math.min(innerWidth - tip.offsetWidth - 6, rect.left)) + 'px'
  tip.style.top = Math.max(6, Math.min(innerHeight - tip.offsetHeight - 6, rect.top)) + 'px'
})
type PieceInfo = { part: RecordPart; start: number; end: number }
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
    return from + (pause || span.result === 'suspended' ? '受阻' : '进行中')
  return from + (dateBJ(start) === dateBJ(end) ? clock(end) : tipClock(end))
}
function pieceLabel({ part }: PieceInfo, label = description(part).label) {
  return source(part.span.group) + (part.span.worker ? ' · 子会话' : '') + ' · ' + label
}
function pieceDuration({ part, start, end }: PieceInfo, elapsed: string) {
  const split = start !== (part.span.start || part.span.resume) || end !== part.span.until
  const title = part.pause ? '暂停时长 ' : split ? '本段时长 ' : '时长 '
  return title + (split ? duration(end - start) : elapsed) + (part.pause ? ' · 不计时' : '')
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
function showCluster({ name, cluster }: TargetInfo) {
  if (!cluster) return
  dismiss()
  reviewing = true
  const list = sortedPieces(cluster)
  $('detail').innerHTML =
    `<p class="sub">有效 ${duration(effectiveWorkMs(list))} · 共 ${list.length} 段 · 间隔与并发均不重复计时</p>` +
    list
      .map(({ part, start, end }) => {
        const d = description(part)
        return (
          '<div class="event"><div class="event-top">' +
          tag(part.span.group) +
          (part.span.worker ? '<small>子会话</small>' : '') +
          '<span>' +
          d.label +
          '</span></div><time>' +
          tipPieceRange(part, start, end) +
          '</time><small>' +
          (part.pause ? '受阻，不计时' : '本段 ' + duration(end - start)) +
          (d.note ? ' · ' + d.note : '') +
          '</small></div>'
        )
      })
      .join('')
  openDrawer(name + ' · 合并时段')
}
function clearMember() {
  hotMember?.removeAttribute('aria-describedby')
  hotMember = undefined
  tip.classList.remove('member-card')
}
function dismiss() {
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
  tip.hidden = true
  chart.querySelector('.picked')?.classList.remove('picked')
}
function placePopover(rect: DOMRect) {
  tip.style.left = '0px'
  tip.style.top = '0px'
  const width = tip.offsetWidth,
    height = tip.offsetHeight
  const left = Math.max(6, Math.min(innerWidth - width - 6, rect.left + rect.width / 2 - width / 2))
  const fitsBelow = rect.bottom + height + 10 <= innerHeight
  const top = fitsBelow ? rect.bottom + 6 : Math.max(6, rect.top - height - 6)
  tip.style.left = left + 'px'
  tip.style.top = Math.max(6, Math.min(innerHeight - height - 6, top)) + 'px'
}
function setInteractiveHtml(html: string, fromTick: boolean, anchor?: DOMRect) {
  const box = $('tipText')
  if (box.innerHTML !== html) {
    const prevScroll = box.querySelector('.pop-list')?.scrollTop ?? 0
    box.innerHTML = html
    const nextList = box.querySelector('.pop-list')
    if (nextList && prevScroll > 0) nextList.scrollTop = prevScroll
  }
  tip.classList.add('interactive')
  tip.classList.toggle('pinned', pinned)
  tip.hidden = false
  if (!fromTick && anchor) placePopover(anchor)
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
  const rows = active.slice(0, 8).map((n) => needRowHtml(n, 'active')).join('')
  const moreNote = active.length > 8 ? `<div class="pop-sub">其余 ${active.length - 8} 条请打开完整抽屉查看</div>` : ''
  const emptyCopy = !localScope
    ? '仅统计本机确认事项'
    : ignoredCount > 0
      ? '当前无未忽略的等待事项'
      : '当前没有待你确认的事项'
  const html = `
    <div class="pop-head"><strong>等我确认 · 当前 ${active.length} 条</strong><span class="pop-num">${ignoredCount ? '已忽略 ' + ignoredCount : ''}</span></div>
    <div class="pop-list">${rows || '<div class="pop-sub">' + emptyCopy + '</div>'}</div>
    ${moreNote}
    <div class="pop-foot"><span>忽略后立即从时间轨移除</span><button type="button" class="pop-link" data-open-needs-drawer="1">${ignoredCount ? '管理已忽略 (' + ignoredCount + ') ›' : '查看详情 ›'}</button></div>`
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
  const rows = list.map((r) => unreadRowHtml(r)).join('')
  const emptyCopy = localScope ? '暂无已答复待看会话' : '仅展示本机未读答复'
  const html = `
    <div class="pop-head"><strong>已答复待看 · ${localScope ? currentUnreadReplies.length : 0} 条</strong></div>
    <div class="pop-sub">仅展示你发消息后 Bot 已回复且尚未查阅的会话</div>
    <div class="pop-list">${rows || '<div class="pop-sub">' + emptyCopy + '</div>'}</div>
    ${
      list.length > 1
        ? '<div class="pop-foot"><span>切入对应窗口后自动清除</span><button type="button" class="pop-link" data-dismiss-all-replies="1">全部标为已读</button></div>'
        : list.length === 1
          ? '<div class="pop-foot"><span>点击跳转直达对应窗口并标为已读</span></div>'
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
  const rangeStr = tipClock(seg.a) + ' → ' + (ongoing ? '截至 ' : '') + tipClock(seg.b)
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
    <div class="pop-head"><strong>等我确认时段 · ${seg.records.length} 条</strong><span class="pop-num mono ny-seg-dur" data-seg-key="${esc(key)}">${durStr}</span></div>
    <div class="pop-sub mono ny-seg-range">${esc(rangeStr)}</div>
    <div class="pop-list">${rows}</div>
    ${seg.records.length > 6 ? `<div class="pop-sub">其余 ${seg.records.length - 6} 条请打开详情抽屉查看</div>` : ''}
    <div class="pop-foot"><span>不计入 Bot 工作时长</span><button type="button" class="pop-link" data-open-needs-drawer="1">${ignoredCount ? '管理已忽略 (' + ignoredCount + ') ›' : '查看详情 ›'}</button></div>`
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
  if (span.worker) tags += '<span class="tip-badge worker">子任务</span>'
  if (pause || span.result === 'suspended') tags += '<span class="tip-badge warn">受阻</span>'
  else if (span.result === 'working') tags += '<span class="tip-badge live">进行中</span>'
  if (!span.start || (!span.end && !ongoing(part)) || part.kind === 'sample')
    tags += '<span class="tip-badge warn">待核实</span>'
  return `<div class="tip-part${current ? ' current' : ''}">
    <time class="tip-time">${tipPieceRange(part, start, end)}</time>
    ${tags ? '<span class="tip-tags">' + tags + '</span>' : ''}
    <span class="tip-len mono${pause ? ' warn' : ''}">${pause ? '不计时' : duration(end - start)}</span></div>`
}
function tipNotes(list: PieceInfo[]) {
  const notes = new Set<string>()
  for (const part of new Set(list.map((piece) => piece.part))) {
    if (!part.span.start && !part.span.resume) notes.add('起点待核实 · 暂未计时')
    const note = description(part).note.replace(/^记录不完整 · /, '')
    for (const item of note.split(' · ')) if (item) notes.add(item)
  }
  return notes.size ? `<div class="tip-note">${esc([...notes].join(' · '))}</div>` : ''
}
function segmentTip(data: TargetInfo) {
  const hits = choices.map((key) => byKey.get(key)?.piece).filter((piece) => piece !== undefined)
  if (!hits.length) hits.push(data.piece)
  const current = new Set(overGap ? [] : hits)
  const list = sortedPieces(data.cluster ?? hits)
  const count = list.length
  const groupId = list[0].part.span.group
  const sharedGroup = count > 1 && list.every(({ part }) => part.span.group === groupId)
  const host = data.host.replace(/^配对 · /, '')
  let html = `<div class="tip-head"><strong>${esc(data.name)}</strong><span class="tip-host">${esc(host)}</span></div>`
  if (count > 1) {
    const work = effectiveWorkMs(list)
    const total = work ? `有效 <time class="mono">${duration(work)}</time>` : '全部受阻 · 不计时'
    html += `<div class="tip-summary"><span class="tip-total">${total}</span>`
    if (data.cluster) html += `<span>共 ${count} 段</span>`
    if (overGap) html += '<span class="tip-badge gap">空档未计时</span>'
    else if (current.size > 1) html += `<span class="tip-badge concurrent">并发 ${current.size} 路</span>`
    if (sharedGroup) html += tipGroup(groupId)
    html += '</div>'
  }

  // Reserve space for every hit, even when the cursor is near the end of a long cluster.
  let remaining = MAX_TIP_PARTS - current.size
  const visible = data.cluster ? list.filter((piece) => current.has(piece) || remaining-- > 0) : list
  const rows = visible.map((piece) => tipRow(piece, sharedGroup, count > 1 && current.has(piece)))
  html += `<div class="tip-parts">${rows.join('')}</div>` + tipNotes(list)
  if (data.cluster && !pinned) {
    const hidden = count - visible.length
    const hint = hidden ? `还有 ${hidden} 段 · 点击查看全部` : '点击查看明细'
    html += `<div class="tip-foot">${hint}</div>`
  }
  return html
}
function memberActivity(r: Row) {
  if (r.active.length) return '当前：' + [...new Set(r.active.map((s) => source(s.group)))].join(' / ')
  const start = midnightBJ(now)
  const today = r.spans.filter((s) => s.until >= start && (s.start || s.resume || s.until) <= now)
  const last = today[0] ?? r.spans[0]
  if (!last) return '今日暂无工作记录'
  if (!today.length) return '最近记录 ' + day(last.until) + ' ' + clock(last.until)
  const from = last.start
    ? tipClock(last.start)
    : last.resume
      ? '恢复观测 ' + tipClock(last.resume)
      : '起点待核实'
  const to = last.end ? tipClock(last.end) : '最后确认 ' + tipClock(last.until)
  return '今日 ' + today.length + ' 段 · 最近 ' + from + ' → ' + to
}
function memberCard(r: Row) {
  const { bot } = r
  const model = [bot.model, bot.effort && '(' + bot.effort + ')'].filter(Boolean).join(' ')
  const environment = [displayHost(bot.host), agentName(bot.agent), model].filter(Boolean).join(' · ')
  const groups = book.groups.filter((g) => g.members.includes(bot.id))
  const chips = groups.slice(0, 4).map((g) => '<span class="tag">' + esc(g.name) + '</span>')
  if (groups.length > 4) chips.push('<span class="tag">+' + (groups.length - 4) + '</span>')
  const notes = [
    memberActivity(r),
    r.elsewhere.length ? '其他来源进行中' : '',
    r.unclocked.length ? '起点待核实，暂未计时' : ''
  ].filter(Boolean)
  const count = r.active.length > 1 ? ' ×' + r.active.length : ''
  const specialty = typeof bot.specialty === 'string' ? bot.specialty.trim() : ''
  const jumpAction =
    bot.host === 'local'
      ? `<button type="button" class="pop-btn jump" data-jump-kind="bot" data-jump-bot="${esc(bot.id)}">打开窗口 ↗</button>`
      : ''
  return `<div class="profile-head">${avatar(bot.agent)}
    <strong>${esc(bot.name)}</strong>
    <div class="profile-badges"><span class="state ${esc(r.state)}"><b class="dot"></b>${esc(labelText(r.state) + count)}</span>
      ${bot.paused ? '<span class="profile-paused">已暂停</span>' : ''}</div></div>
    <p class="profile-env">${esc(environment)}</p>
    ${specialty ? '<p class="profile-role">' + esc(specialty) + '</p>' : ''}
    ${group.value ? '<small>仅统计「' + esc(source(group.value)) + '」</small>' : ''}
    <div class="stats">
      <div><small>今日时长</small><time class="profile-today" data-profile-bot="${esc(bot.id)}">${esc(duration(r.today))}</time></div>
      <div><small>当前进行中</small><time class="profile-elapsed">${r.timed.length ? esc(duration(r.elapsed)) : '—'}</time></div>
    </div>
    <p class="profile-activity">${esc(notes.join(' · '))}</p>
    ${chips.length ? '<div class="profile-groups">' + chips.join('') + '</div>' : ''}
    <div class="profile-foot"><small class="profile-hint">点击查看近 30 天工作记录</small>${jumpAction}</div>`
}
function showMemberCard(button: HTMLButtonElement, fromTick = false) {
  const row = visibleRows.find((r) => r.bot.id === button.dataset.bot)
  if (!row || !chart.contains(button) || drawer.open || upgrade.open) return dismiss()
  if (fromTick && tipCloseTimer !== 0) return
  if (!fromTick) cancelDismiss()
  if (hotMember !== button) {
    dismiss()
    clearProbe()
    hotMember = button
    interactiveMode = 'member-card'
    tip.classList.remove('pinned', 'interactive')
    tip.classList.add('member-card')
    allParts.hidden = true
    button.setAttribute('aria-describedby', 'tipText')
  }
  if (fromTick && !tip.hidden && hotMember === button) {
    const todayEl = tip.querySelector<HTMLElement>('.profile-today')
    const elapsedEl = tip.querySelector<HTMLElement>('.profile-elapsed')
    const stateEl = tip.querySelector<HTMLElement>('.profile-badges .state')
    const nextToday = duration(row.today)
    const nextElapsed = row.timed.length ? duration(row.elapsed) : '—'
    const nextState = labelText(row.state) + (row.active.length > 1 ? ' ×' + row.active.length : '')
    if (
      todayEl?.dataset.profileBot === row.bot.id &&
      elapsedEl &&
      stateEl?.textContent === nextState
    ) {
      if (todayEl.textContent !== nextToday) todayEl.textContent = nextToday
      if (elapsedEl.textContent !== nextElapsed) elapsedEl.textContent = nextElapsed
      return
    }
  }
  const html = memberCard(row)
  if ($('tipText').innerHTML !== html) $('tipText').innerHTML = html
  tip.hidden = false
  if (fromTick) return
  const rect = button.getBoundingClientRect()
  const { width, height } = tip.getBoundingClientRect()
  const right = rect.right + 8
  const beside = right + width <= innerWidth - 6
  const below = rect.bottom + 6
  const useBelow = below + height <= innerHeight - 6 || innerHeight - rect.bottom >= rect.top
  const top = beside ? rect.top - 6 : useBelow ? below : rect.top - height - 6
  tip.style.left = Math.max(6, Math.min(beside ? right : rect.left, innerWidth - width - 6)) + 'px'
  tip.style.top = Math.max(6, Math.min(top, innerHeight - height - 6)) + 'px'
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
    allParts.textContent = '查看全部 ' + cluster.length + ' 段 ›'
    allParts.onclick = () => showCluster(data)
  }
  $('tipText').innerHTML = segmentTip(data)
  tip.classList.toggle('pinned', pinned)
  tip.hidden = false
  tip.style.left = '0px'
  tip.style.top = '0px'
  const rect = button.getBoundingClientRect()
  const width = tip.offsetWidth,
    height = tip.offsetHeight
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
  const text = probeTime(at, now)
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
  if (viewport.hidden) return
  if (zoom > 1) clipLabels()
  updateProbe()
  const view = centeredView
  if (!view || zoom === 1 || viewport.clientWidth !== view.client || viewport.scrollLeft === view.applied)
    return
  view.focus = (viewport.scrollLeft + view.visible / 2) / view.width
  view.applied = viewport.scrollLeft
})
function draw(rows: Row[]) {
  const vw = viewport.clientWidth
  const member = vw < 450 ? Math.max(78, Math.min(108, Math.round(vw * 0.29))) : vw < 850 ? 126 : 155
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
    '<div class="track scale"><div class="member">成员<span>（北京时间）</span></div><div class="rail"><div class="ticks">' +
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
  reviewButton.textContent = '不完整 ' + partialRecords.length
  reviewButton.setAttribute('aria-label', '查看 ' + partialRecords.length + ' 条不完整记录')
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
  const available =
    innerHeight - viewport.getBoundingClientRect().top - document.querySelector('footer')!.offsetHeight - 62
  const height = Math.max(
    25,
    Math.min(
      vw < 450 ? 31 : vw < 850 ? 34 : 36,
      Math.floor(available / Math.max(1, rows.length + (showNeedsTrack ? 1 : 0)))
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
        const labelText = `等我确认 · ${seg.records.length} 条 · ${tipClock(seg.a)} → ${tipClock(seg.b)}`
        return `<button type="button" class="ny-target" data-ny-key="${esc(seg.key)}" style="${nyPos(seg)}" aria-label="${esc(labelText)}"></button>`
      })
      .join('')
    const activeCount = currentActiveNeeds.length
    const badge = activeCount ? `<em class="ny-badge mono">${activeCount}</em>` : ''
    const rowLabel =
      '等我确认 · 当前 ' +
      activeCount +
      ' 条' +
      (currentIgnoredActiveNeeds.length ? ' · 已忽略 ' + currentIgnoredActiveNeeds.length + ' 条' : '')
    needsTrack =
      `<div class="track needs-you-track" data-kind="needs-you" style="height:${height}px">` +
      `<div class="member ny-member"><button type="button" id="nyRowBtn" class="ny-row-btn${activeCount ? ' has-active' : ''}" aria-label="${esc(rowLabel)}"><b class="ny-dot"></b><span>等我确认</span>${badge}</button></div>` +
      `<div class="rail">${grid}${nyBars}${nyTargets}${current}</div></div>`
  }
  const body = rows
    .map((r) => {
      const { items, targets, depths, gridOrigin } = layout(
        r,
        period,
        dataWidth,
        rolling(range) ? window.devicePixelRatio : 0
      )
      const name = esc(r.bot.name),
        host = displayHost(r.bot.host)
      const outside = r.elsewhere.length ? ' · 其他来源进行中' : ''
      const concurMeta = r.active.length > 1 ? ' · 并发 ' + r.active.length + ' 路' : ''
      const meta =
        name +
        ' · ' +
        esc(host) +
        ' · ' +
        labelText(r.state) +
        concurMeta +
        (r.unclocked.length ? ' · 起点待核实，未计时' : '') +
        outside +
        ' · 今日 ' +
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
          const piece = { part, start: target.start, end: target.end }
          cluster?.push(piece)
          byKey.set(key, { name: r.bot.name, host, piece, cluster })
          const d = description(part)
          const desc = esc(
            [
              r.bot.name,
              pieceLabel(piece, d.label),
              tipPieceRange(part, piece.start, piece.end),
              pieceDuration(piece, d.elapsed),
              d.note,
              cluster ? '已合并显示，间隔不计时，按回车查看全部时段' : ''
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
      const concurAttr = multi
        ? ' data-concur="' + (r.active.length > 9 ? '9+' : r.active.length) + '"'
        : ''
      return (
        '<div class="track" style="height:' +
        height +
        'px"><button class="member ' +
        r.state +
        (multi ? ' multi' : '') +
        '"' +
        concurAttr +
        ' aria-label="' +
        meta +
        '" data-bot="' +
        esc(r.bot.id) +
        '"><span>' +
        name +
        '</span>' +
        (outside ? '<em>群外</em>' : '') +
        '</button><div class="rail">' +
        grid +
        bars +
        buttons +
        current +
        '</div></div>'
      )
    })
    .join('')
  const focus = document.activeElement as HTMLElement | null
  const activeKey = chart.contains(focus)
    ? focus?.dataset.key || focus?.dataset.bot || focus?.dataset.nyKey
    : ''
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
  patch(chart, next.content)
  placeRolling(width, visible)
  clipLabels()
  updateProbe()
  if (activeKey && !chart.contains(document.activeElement))
    Array.from(chart.querySelectorAll('button'))
      .find((b) => (b.dataset.key || b.dataset.bot || b.dataset.nyKey) === activeKey)
      ?.focus({ preventScroll: true })
  if (hotMember) showMemberCard(hotMember, true)
  else if (hot) {
    const btn = Array.from(chart.querySelectorAll('button')).find((b) => b.dataset.key === hot)
    if (btn) showTip(btn)
    else dismiss()
  }
}
function memberButton(e: Event) {
  return (e.target as Element).closest<HTMLButtonElement>('button.member')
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
  const ny = needSegment(e)
  if (ny) {
    cancelDismiss()
    if (interactiveMode !== 'needs-seg' || activeNeedSegKey !== ny.dataset.nyKey) showNeedSegmentTip(ny)
    return
  }
  const member = memberButton(e)
  if (member) {
    cancelDismiss()
    if (hotMember !== member) showMemberCard(member)
    return
  }
  const old = choices,
    wasGap = overGap
  const b = hit(e)
  if (
    b &&
    (b.dataset.key !== hot ||
      wasGap !== overGap ||
      old.length !== choices.length ||
      old.some((k, i) => choices[i] !== k))
  )
    showTip(b)
  else if (!b && (interactiveMode === 'needs-seg' || interactiveMode === 'member-card')) scheduleDismiss()
  else if (!b && hot && !segmentFocused()) dismiss()
}
const segmentFocused = () => document.activeElement?.matches('.target:focus-visible')
chart.addEventListener('pointerover', hover)
chart.addEventListener('pointermove', hover)
chart.addEventListener('pointerleave', () => {
  if (pinned || resizingPopover) return
  if (interactiveMode === 'needs-seg' || interactiveMode === 'member-card') {
    scheduleDismiss()
    return
  }
  if (hotMember || !segmentFocused()) dismiss()
})
tip.addEventListener('pointerenter', cancelDismiss)
tip.addEventListener('pointerleave', () => {
  if (!pinned && interactiveMode) scheduleDismiss()
})
const needsPillEl = $<HTMLButtonElement>('needsPill')
const unreadPillEl = $<HTMLButtonElement>('unreadPill')
needsPillEl.addEventListener('pointerenter', (e) => {
  if (showOverviewBoard || e.pointerType !== 'mouse' || pinned) return
  showNeedsPillTip(false)
})
needsPillEl.addEventListener('pointerleave', () => {
  if (!pinned && interactiveMode === 'needs-pill') scheduleDismiss()
})
needsPillEl.onclick = () => {
  if (showOverviewBoard) return
  if (pinned && interactiveMode === 'needs-pill') dismiss()
  else showNeedsPillTip(true)
}
unreadPillEl.addEventListener('pointerenter', (e) => {
  if (showOverviewBoard || e.pointerType !== 'mouse' || pinned) return
  showUnreadPillTip(false)
})
unreadPillEl.addEventListener('pointerleave', () => {
  if (!pinned && interactiveMode === 'unread-pill') scheduleDismiss()
})
unreadPillEl.onclick = () => {
  if (showOverviewBoard) return
  if (pinned && interactiveMode === 'unread-pill') dismiss()
  else showUnreadPillTip(true)
}
function handleInteractiveAction(e: Event) {
  const el = (e.target as Element).closest<HTMLElement>(
    '[data-jump-kind],[data-ignore-need],[data-restore-need],[data-restore-all-needs],[data-dismiss-reply],[data-dismiss-all-replies],[data-open-needs-drawer]'
  )
  if (!el) return false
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
    dismissAllReplies()
    return true
  }
  if (el.dataset.jumpKind) {
    const kind = el.dataset.jumpKind as 'bot' | 'group' | 'chat'
    if (el.dataset.dismissReply && el.dataset.dismissEnd) {
      dismissReply(el.dataset.dismissReply, Number(el.dataset.dismissEnd))
    }
    const req: { kind: 'bot' | 'group' | 'chat'; botId?: string; groupId?: string; chatId?: string } = { kind }
    if (el.dataset.jumpBot) req.botId = el.dataset.jumpBot
    if (el.dataset.jumpGroup) req.groupId = el.dataset.jumpGroup
    if (el.dataset.jumpChat) req.chatId = el.dataset.jumpChat
    void jumpTo(req)
    return true
  }
  if (el.dataset.dismissReply && el.dataset.dismissEnd) {
    dismissReply(el.dataset.dismissReply, Number(el.dataset.dismissEnd))
    return true
  }
  return false
}
tip.onclick = (e) => {
  void handleInteractiveAction(e)
}
$('overviewBoard').onclick = (e) => {
  if (handleInteractiveAction(e)) return
  const botBtn = (e.target as Element).closest<HTMLButtonElement>('[data-open-bot]')
  if (botBtn?.dataset.openBot) {
    dismiss()
    viewingNeeds = false
    reviewing = false
    selected = botBtn.dataset.openBot
    limit = 30
    render()
    openDrawer('Bot 详情')
  }
}
let pressed = ''
chart.addEventListener('focusin', (e) => {
  const ny = needSegment(e)
  if (!pinned && ny?.matches(':focus-visible')) return showNeedSegmentTip(ny, false)
  const member = memberButton(e)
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
  const data = e.key === 'Enter' && segment(e) ? byKey.get(segment(e)!.dataset.key!) : undefined
  if (data?.cluster) {
    e.preventDefault()
    showCluster(data)
  }
  if (e.key === 'Escape' && !upgrade.open) {
    dismiss()
    if (!drawer.open) openFilters(false)
  }
})
viewport.addEventListener('scroll', dismiss)
document.querySelectorAll<HTMLElement>('[data-i]').forEach((el) => (el.innerHTML = icon(el.dataset.i!)))
function showMember(e: MouseEvent) {
  const ny = needSegment(e)
  if (ny) {
    if (pinned && interactiveMode === 'needs-seg' && activeNeedSegKey === ny.dataset.nyKey) dismiss()
    else showNeedSegmentTip(ny, true)
    return
  }
  if ((e.target as Element).closest('#nyRowBtn')) {
    openNeedsDrawer()
    return
  }
  // Pointer focus can change the highlighted target between pointerdown and click.
  const previous = e.detail === 0 ? (pinned ? hot : '') : pressed
  const btn = hit(e) ?? (e.target as Element).closest('button')
  pressed = ''
  if (!btn) return
  if (btn.dataset.key) {
    if (previous === btn.dataset.key || choices.includes(previous)) dismiss()
    else {
      pinned = true
      showTip(btn)
    }
  } else if (btn.dataset.bot) {
    dismiss()
    viewingNeeds = false
    selected = btn.dataset.bot
    limit = 30
    render()
    openDrawer('Bot 详情')
  }
}
chart.onclick = showMember
$('close').onclick = () => drawer.close()
drawer.onclose = () => {
  const refreshReview = reviewing || viewingNeeds
  reviewing = false
  viewingNeeds = false
  selected = ''
  if (refreshReview) render()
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
  checking: { progress: 35, step: '正在查询 GitHub 版本标签' },
  installing: { progress: 25, step: '正在等待 Orca 完成更新' },
  updated: { progress: 100, step: '更新已完成，等待 Orca 重载面板' }
}
let releasePoll = 0
let releaseTick = 0
let releaseStartedAt = 0
let releaseRevision = 0

function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return '已用 ' + seconds + 's'
  return '已用 ' + Math.floor(seconds / 60) + 'm ' + String(seconds % 60).padStart(2, '0') + 's'
}

function stopReleaseTimers() {
  clearTimeout(releasePoll)
  clearInterval(releaseTick)
  releasePoll = releaseTick = 0
}

function renderElapsed() {
  updateElapsed.textContent = releaseStartedAt > 0 ? formatElapsed(Date.now() - releaseStartedAt) : ''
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
  const label = step ?? releaseDefaults[stage].step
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

function renderRelease(result: ReleaseState) {
  const { stage } = result
  $('version').textContent = 'v' + result.current
  $('currentVersion').textContent = '当前版本 v' + result.current
  $('updateMessage').textContent = result.message
  $('releaseNotes').textContent = result.notes
  applyRelease.hidden = stage !== 'available'
  if (!applyRelease.hidden) applyRelease.textContent = '更新至 v' + result.version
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
    showReleaseProgress(action === 'check' ? 'checking' : 'installing')
    applyRelease.hidden = true
    $('updateMessage').textContent = action === 'check' ? '正在检查更新…' : '正在通过 Orca 安装更新…'
    $('releaseNotes').textContent = ''
  }
  try {
    const result = await orca.plugin.request('attendance.release', { action })
    if (!upgrade.open || revision !== releaseRevision) return
    renderRelease(result)
  } catch {
    if (!upgrade.open || revision !== releaseRevision) return
    stopReleaseTimers()
    hideReleaseProgress()
    $('updateMessage').textContent = '未连接到工作面板，请稍后重试'
    $('releaseNotes').textContent = ''
    applyRelease.hidden = true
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
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
    upgrade.close()
}
upgrade.addEventListener('close', () => {
  if (upgrade.open) return
  releaseRevision++
  stopReleaseTimers()
})

$('detail').onclick = (e) => {
  if (handleInteractiveAction(e)) return
  if ((e.target as HTMLElement).id === 'more') {
    limit += 30
    if (reviewing) review()
    else render()
  }
}
function openFilters(open: boolean) {
  $('filters').hidden = !open
  $('filter').setAttribute('aria-expanded', String(open))
}
$('filter').onclick = () => openFilters($('filters').hidden)
for (const button of ranges) {
  button.onclick = () => {
    rangeRevision++
    applyRange(normalizeRange(button.dataset.range))
    saveRange()
  }
}
function formatZoom(value: number) {
  const rounded = Math.round(value * 10) / 10
  return (Number.isInteger(rounded) ? rounded : rounded.toFixed(1)) + '×'
}
function zoomTo(value: number, anchorClientX?: number, force = false) {
  const nextZoom = Math.max(1, Math.min(8, value <= 1.005 ? 1 : value))
  if (!force && Math.abs(nextZoom - zoom) < 1e-4) return
  const prevScale =
    anchorClientX !== undefined ? chart.querySelector('.scale .rail')?.getBoundingClientRect() : undefined
  const prevMemberRight =
    anchorClientX !== undefined ? chart.querySelector('.scale .member')?.getBoundingClientRect().right : undefined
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
  $('zoom').setAttribute('aria-label', zoom >= 4 ? '还原时间轴' : '放大时间轴')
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
    const rawDelta =
      e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY
    const onScaleRail =
      !e.shiftKey &&
      !!(e.target as Element)?.closest('.scale .rail') &&
      Math.abs(e.deltaY) >= Math.abs(e.deltaX)
    if (e.ctrlKey || e.metaKey || onScaleRail) {
      if (!rawDelta) return
      e.preventDefault()
      const clamped = Math.max(-120, Math.min(120, rawDelta))
      const sens =
        (e.ctrlKey || e.metaKey) && e.deltaMode === 0 && Math.abs(rawDelta) < 25 ? 0.01 : 0.0045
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
let hide: number
function toast(s: string) {
  $('toast').textContent = s
  $('toast').hidden = false
  clearTimeout(hide)
  hide = window.setTimeout(() => ($('toast').hidden = true), 3000)
}
const MAX_SNAPSHOT_BYTES = 2_000_000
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
    if (size > MAX_SNAPSHOT_BYTES) {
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
    ![data.bots, data.groups, data.history, data.sessions, data.warnings].every(Array.isArray)
  )
    throw Error('invalid snapshot')
  return data
}
async function sync(manual = false, open = false) {
  const n = ++revision
  try {
    const next = await unpack(await orca.plugin.request('attendance.snapshot', { refresh: manual, open }))
    if (n !== revision) return
    book = next
    failed = false
  } catch {
    // Do not disguise an offline copy as a live response.
    try {
      const saved = await unpack(await orca.storage.get('attendance.v1'))
      if (n === revision && saved.at >= book.at) book = saved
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
  refresh.textContent = '同步中'
  await sync(true)
  refresh.disabled = false
  refresh.textContent = '刷新'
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
window.addEventListener('resize', () => {
  scheduleLayout()
  if (!tip.hidden && !resizingPopover) {
    if (interactiveMode === 'needs-pill') placePopover(needsPillEl.getBoundingClientRect())
    else if (interactiveMode === 'unread-pill') placePopover(unreadPillEl.getBoundingClientRect())
  }
})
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
    if (current === showOverviewRevision && showOverviewBoard !== enabled) applyShowOverview(enabled)
  } catch {
    /* Keep current overview visibility if storage is unavailable. */
  }
}
async function readShowTimeline() {
  const current = ++showTimelineRevision
  try {
    await showTimelineWrites
    const enabled = (await orca.storage.get(showTimelinePreference)) !== false
    if (current === showTimelineRevision && showTimeline !== enabled) applyShowTimeline(enabled)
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
applyPopoverWidth(DEFAULT_POPOVER_WIDTH)
render()
if (orca.storage) {
  void readPreference()
  void readRange()
  void readFilters()
  void readShowOverview()
  void readShowTimeline()
  void readShowNeeds()
  void readShowDepth()
  void readPopoverWidth()
  void readIgnoredNeeds()
  void readDismissedReplies()
  orca.storage.onDidChange?.(({ key }) => {
    if (key === preference) void readPreference()
    if (key === rangePreference) void readRange()
    if (key === filterPreference) void readFilters()
    if (key === showOverviewPreference) void readShowOverview()
    if (key === showTimelinePreference) void readShowTimeline()
    if (key === showNeedsPreference) void readShowNeeds()
    if (key === showDepthPreference) void readShowDepth()
    if (key === popoverWidthPreference) void readPopoverWidth()
    if (key === ignoredNeedsPreference) void readIgnoredNeeds()
    if (key === dismissedRepliesPreference) void readDismissedReplies()
  })
}
orca.plugin.on('attendance.update', () => void sync())
void sync(false, true)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return
  void sync(false, true)
  if (orca.storage) {
    void readPreference()
    void readRange()
    void readFilters()
    void readShowOverview()
    void readShowTimeline()
    void readShowNeeds()
    void readShowDepth()
    void readPopoverWidth()
    void readIgnoredNeeds()
    void readDismissedReplies()
  }
})
setInterval(() => {
  if (document.hidden) return
  if (failed || !book.at || Date.now() - book.at > LOCAL_TTL) void sync()
  else render()
}, 1000)

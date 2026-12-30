import { english } from './i18n.ts'
import {
  canCloseTab,
  peerWorkerKey,
  type Book,
  type BotTask,
  type Identity,
  type OpenChat,
  type Row,
  type Session,
  type UnreadReply
} from './model.ts'

type Jump =
  | { kind: 'group'; groupId: string }
  | { kind: 'chat'; botId: string; chatId: string }
  | { kind: 'terminal'; botId: string; paneKey: string }
type Root = {
  id: string
  botId: string
  host: string
  kind: 'bot'
  name: string
  state: Row['state']
  activeCount: number
  more?: number
  waitingCount: number
}
type Task = {
  id: string
  kind: 'task'
  uid: string
  name: string
  number: number
  status: BotTask['status']
  jump?: Jump
}
type Exec = {
  id: string
  kind: 'worker' | 'chat'
  taskIds: string[]
  reply?: UnreadReply
  tab?: 'open' | 'current'
  terminal?: boolean
  closable?: boolean
  name: string
  status: 'working' | 'waiting' | 'blocked' | 'idle' | 'unread' | 'unknown'
  host: string
  grouped: boolean
  since: number
  jump?: Jump
}
export type TopoNode = Root | Task | Exec
export type FoldedBot = Root & { openTabs?: Exec[] }
export type BotTopology = {
  bot: Root
  tasks: Task[]
  execs: Exec[]
  overflowTasks: number
  overflowExecs: number
}

export function isLiveBranch(node: Exec) {
  return node.status === 'working' || node.status === 'waiting' || node.status === 'blocked'
}

const taskLimit = 6
const execLimit = 8
const priority = { working: 0, needs_you: 1, waiting: 2 }
const displayName = (name?: string) =>
  name
    ?.replace(/(?:bot-group-member-)?[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)

export function buildBotTopology(
  row: Row,
  book: Book,
  groupFilter: string,
  now: number,
  ui = english,
  replies: readonly UnreadReply[] = [],
  tabs: readonly OpenChat[] = []
): BotTopology | null {
  const local = row.bot.host === 'local'
  const paired = row.bot.host.startsWith('runtime:')
  const items = local
    ? (book.activeItems ?? [])
        .filter((i) => i.bot === row.bot.id && (!groupFilter || i.group === groupFilter))
        .sort((a, b) => priority[a.status] - priority[b.status] || b.number - a.number)
    : []
  const unread = local
    ? replies.filter((r) => r.bot === row.bot.id && r.sid && (!groupFilter || r.group === groupFilter))
    : []
  const opened = !groupFilter ? tabs.filter((c) => c.bot === row.bot.id && c.sid) : []
  const terminals = row.terminals
  if (!items.length && !row.active.length && !row.waiting.length && !unread.length && !opened.length && !terminals.length)
    return null

  const jump = (group: string, chatId: string): Jump =>
    group && group !== '?' && book.groups.some((g) => g.id === group && g.workspace)
      ? { kind: 'group', groupId: group }
      : { kind: 'chat', botId: row.bot.id, chatId }
  const visible = items.slice(0, taskLimit)
  const tasks: Task[] = visible.map((item, i) => ({
    id: 'task-' + i,
    kind: 'task',
    uid: item.uid,
    name: displayName(item.title) || '#' + item.number,
    number: item.number,
    status: item.status,
    ...(item.chatId ? { jump: jump(item.group, item.chatId) } : {})
  }))

  // Ownership is stable across turns. A gray item arrow describes the chat
  // that owns the item, even when the current turn is doing something else.
  const sessions = new Map<string, Exec>()
  const byChat = new Map(visible.map((item) => [item.chatId, item]))
  const byReply = new Map(unread.map((r) => [r.sid, r]))
  const byTab = new Map(opened.filter((c) => !c.terminal).map((c) => [c.sid, c]))
  const terminalTabs = new Map(opened.filter((c) => c.terminal).map((c) => [c.sid, c]))
  const byPane = new Map(terminals.map((s) => [s.sid, s]))
  const resolved = new Set<string>()
  function addTerminal(pane: string, status: Exec['status']) {
    const key = 'terminal/' + pane
    if (sessions.has(key)) return
    const terminal = byPane.get(pane)
    const tabId = pane.split(':')[0]
    const tab = terminalTabs.get(tabId)
    const first = !resolved.has(tabId)
    resolved.add(tabId)
    const agent = terminal?.agent
    const name = displayName(tab?.title) || displayName(terminal?.title) ||
      (agent ? agent[0].toUpperCase() + agent.slice(1) : ui.t('topoTerminal'))
    sessions.set(key, {
      id: 'exec-' + sessions.size, kind: 'chat', terminal: true, taskIds: [], name,
      host: row.bot.host, grouped: false, status,
      since: terminal?.at && terminal.at <= now ? terminal.at : 0,
      tab: tab?.current && first ? 'current' : 'open',
      ...(local || (paired && terminal)
        ? { jump: { kind: 'terminal' as const, botId: row.bot.id, paneKey: pane } } : {})
    })
  }
  function add(s: Identity & Partial<Pick<Session, 'since' | 'at'>>, status: Exec['status']) {
    if (byPane.has(s.sid)) return addTerminal(s.sid, status)
    if (sessions.has(s.sid)) return
    const meta = local && status !== 'idle' && status !== 'unread' ? book.sessionMeta?.[s.sid] : undefined
    const owner = byChat.get(s.sid)
    const reply = !s.worker ? byReply.get(s.sid) : undefined
    const tab = !s.worker && !s.group ? byTab.get(s.sid) : undefined
    const taskIds: string[] = []
    if (s.worker && meta) {
      const { itemUid, dispatch } = meta
      let index = visible.findIndex((item) => item.uid === itemUid)
      if (index < 0 && dispatch) {
        const matches = items.filter((item) => item.dispatches?.includes(dispatch))
        if (matches.length === 1) index = visible.indexOf(matches[0])
      }
      if (index >= 0) taskIds.push(tasks[index].id)
    } else if (!s.worker && local && s.sid) {
      for (const [i, item] of visible.entries()) {
        if (item.chatId === s.sid) taskIds.push(tasks[i].id)
      }
    }
    const grouped = !!s.group || s.sid.startsWith('bot-group-member-')
    const name = s.worker
      ? displayName(local ? meta?.title : book.peerWorkerTitles?.[peerWorkerKey(s)]) || ui.t('topoWorker')
      : grouped
        ? displayName(book.groups.find((g) => g.id === s.group)?.name) || ui.t('topoGroupChat')
        : displayName(tab?.title) ||
          (tab?.homeChat ? ui.t('topoDirectChat') : '') ||
          displayName(meta?.title) ||
          displayName(owner?.chatTitle) ||
          displayName(reply?.title) ||
          ui.t((tab?.homeChat ?? owner?.homeChat) === false ? 'topoChatTag' : 'topoDirectChat')
    const since = s.since || s.at || 0
    sessions.set(s.sid, {
      id: 'exec-' + sessions.size,
      kind: s.worker ? 'worker' : 'chat',
      taskIds,
      name,
      host: row.bot.host,
      grouped,
      status,
      since: since > 0 && since <= now ? since : 0,
      ...(reply ? { reply } : {}),
      ...(tab && status === 'idle' && canCloseTab(book, tab, now) ? { closable: true } : {}),
      ...(tab ? { tab: tab.current ? 'current' : 'open' } : {}),
      ...(local || (paired && !grouped && (tab || s.worker))
        ? { jump: jump(s.group, s.sid) } : {})
    })
  }
  for (const s of row.active) add(s, 'working')
  for (const s of row.waiting) add(s, s.state === 'blocked' ? 'blocked' : 'waiting')
  const working = new Set(tasks.filter((t) => t.status === 'working').map((t) => t.id))
  const linkedWork = (s: Exec) => s.taskIds.some((id) => working.has(id))
  const live = [...sessions.values()].sort(
    (a, b) =>
      Number(b.status === 'working') - Number(a.status === 'working') ||
      Number(linkedWork(b)) - Number(linkedWork(a)) ||
      (a.since || now) - (b.since || now)
  )
  // Do not let the live-card cap turn a real chat into an idle one or
  // detach a visible item. Unread replies use the same scope as the badge.
  const execs = live.filter(
    (s, i) => i < execLimit || (s.kind === 'chat' && (s.taskIds.length || s.reply || s.tab))
  )
  const overflowExecs = live.length - execs.length
  for (const reply of unread) add(reply, 'unread')
  for (const { bot, sid, terminal } of opened) {
    if (!terminal) add({ bot, sid, group: '' }, 'idle')
    else {
      for (const p of terminals) {
        if (p.sid.startsWith(sid + ':')) addTerminal(p.sid, p.state === 'done' ? 'idle' : 'unknown')
      }
      if (!resolved.has(sid)) addTerminal(sid, 'unknown')
    }
  }
  for (const p of terminals) addTerminal(p.sid, p.state === 'done' ? 'idle' : 'unknown')
  for (const { bot, chatId: sid, group } of visible) {
    if (sid) add({ bot, sid, group }, 'idle')
  }
  execs.push(...Array.from(sessions.values()).slice(live.length))
  // A missing ID must not silently imply another chat or open a different
  // window. Keep each unresolved owner separate and explicitly unverified.
  for (const task of tasks) {
    if (execs.some((e) => e.kind === 'chat' && e.taskIds.includes(task.id))) continue
    execs.push({
      id: 'unknown-' + task.id,
      kind: 'chat',
      taskIds: [task.id],
      name: ui.t('topoChatTag'),
      host: row.bot.host,
      grouped: false,
      status: 'unknown',
      since: 0
    })
  }
  return {
    bot: botNode(row),
    tasks,
    execs,
    overflowTasks: items.length - tasks.length,
    overflowExecs
  }
}

function botNode(row: Row): Root {
  return {
    id: 'bot',
    kind: 'bot',
    botId: row.bot.id,
    host: row.bot.host,
    name: row.bot.name,
    state: row.state,
    activeCount: row.active.length,
    waitingCount: row.waiting.length
  }
}

type Tier = 'bot' | 'exec' | 'tasks'
type Placed = TopoNode & { x: number; y: number; w: number; h: number }
type Header = { tier: Tier; x: number; y: number; w: number }
export type TopoEdge = {
  from: string
  to: string
  kind: 'owns' | 'executes' | 'chat'
  status: Task['status'] | Exec['status']
  x1: number
  y1: number
  d: string
}

export function buildGlobalTopology(
  rows: Row[],
  book: Book,
  groupFilter: string,
  now: number,
  ui = english,
  replies: readonly UnreadReply[] = book.unreadReplies ?? []
) {
  const live = []
  const idle: FoldedBot[] = []
  const unknown: FoldedBot[] = []
  const foreground = new Set(
    book.openChats?.filter((tab) => tab.activeWorkspace || tab.current).map((tab) => tab.bot)
  )
  let tasks = 0
  let execs = 0
  for (const row of rows) {
    const lane = buildBotTopology(row, book, groupFilter, now, ui, replies, book.openChats)
    // Open tabs alone do not promote a background Bot to a working lane.
    const tabsOnly =
      lane &&
      !foreground.has(row.bot.id) &&
      !lane.tasks.length &&
      lane.execs.every((e) => e.tab === 'open' && (e.status === 'idle' || (e.terminal && e.status === 'unknown')))
    if (!lane || tabsOnly) {
      const list = row.state === 'unknown' ? unknown : idle
      list.push(lane ? { ...lane.bot, openTabs: lane.execs } : botNode(row))
      continue
    }
    const running = lane.bot.activeCount > 0 || lane.tasks.some((t) => t.status === 'working')
    const prominent =
      row.bot.host === 'local' &&
      (lane.tasks.length > 0 || lane.execs.some((e) => e.kind === 'worker') || lane.bot.activeCount > 1)
    live.push({ lane, rank: running ? (prominent ? 0 : 1) : 2, elapsed: row.elapsed })
    tasks += lane.tasks.length + lane.overflowTasks
    execs += lane.execs.filter(isLiveBranch).length + lane.overflowExecs
  }
  // Elapsed time affects ordering only. Leave it out of the live structure signature.
  live.sort(
    (a, b) =>
      a.rank - b.rank ||
      b.lane.bot.activeCount - a.lane.bot.activeCount ||
      b.elapsed - a.elapsed ||
      a.lane.bot.name.localeCompare(b.lane.bot.name, ui.locale)
  )
  const lanes = live.map((entry) => entry.lane)
  return { lanes, tasks, execs, idle, unknown }
}

type GlobalTopology = ReturnType<typeof buildGlobalTopology>

function topologyColumns(graph: GlobalTopology) {
  const three = graph.tasks > 0
  const widths = three ? [164, 232, 224] : [172, 276]
  const gap = three ? 44 : 52
  const pad = three ? 14 : 12
  const width = widths.reduce((a, b) => a + b, 2 * pad + gap * (widths.length - 1))
  return { widths, gap, pad, width }
}

// Use the actual card widths, so a two-column graph can stay horizontal in a smaller panel.
export function topologyDirection(graph: GlobalTopology, containerWidth: number) {
  return containerWidth >= topologyColumns(graph).width ? 'LR' : 'TB'
}

export function layoutGlobalTopology(
  graph: GlobalTopology,
  direction: 'LR' | 'TB',
  containerWidth: number,
  roster?: { group: 'idle' | 'unknown'; expanded: ReadonlySet<string> }
) {
  // Folded sections use the same columns as the live lanes. Expanding a Bot
  // changes only its visible branches, never the counts or live ordering.
  const lanes: BotTopology[] = roster
    ? graph[roster.group].map(({ openTabs, ...bot }) => ({
        bot,
        tasks: [],
        execs: roster.expanded.has(bot.botId) ? openTabs ?? [] : [],
        overflowTasks: 0,
        overflowExecs: 0
      }))
    : graph.lanes
  const vertical = direction === 'TB'
  const { widths, gap, pad, width: horizontalWidth } = topologyColumns(graph)
  const width = vertical ? Math.max(244, Math.min(520, containerWidth - 24)) : horizontalWidth
  const columns = [pad, pad + widths[0] + gap, pad + widths[0] + widths[1] + gap * 2]
  const headers: Header[] = []
  const nodes: Placed[] = []
  const edges: TopoEdge[] = []
  const dividers: number[] = []
  const h = 58
  const pitch = h + 10
  const tiers: Tier[] = ['bot', 'exec']
  if (graph.tasks) tiers.push('tasks')
  let height = 0
  if (!roster && !vertical && lanes.length) {
    tiers.forEach((tier, i) => headers.push({ tier, x: columns[i], y: 12, w: widths[i] }))
    height = 36
  }
  let previousCompact = false
  lanes.forEach(({ bot, tasks, execs, overflowTasks, overflowExecs }, index) => {
    const prefix = (roster?.group ?? 'lane') + '-' + index + '-'
    const compact = !!roster && !execs.length
    if (index) {
      const spacing = compact && previousCompact ? 4 : 18
      dividers.push(height + spacing / 2)
      height += spacing
    }
    previousCompact = compact
    if (compact) {
      const x = vertical ? 0 : pad
      const rowHeight = 36
      nodes.push({ ...bot, id: prefix + bot.id, x, y: height, w: width - 2 * x, h: rowHeight })
      height += rowHeight
      return
    }
    // A chat fans out to its items. Each worker converges on at most one
    // of them. Reserve the taller column once, then center the shorter one.
    const blocks = new Map<string, { runs: Exec[]; items: Task[] }>()
    for (const task of tasks) {
      const sources = execs.filter((e) => e.taskIds.includes(task.id))
      const key = sources.find((e) => e.kind === 'chat')!.id
      const block = blocks.get(key) ?? { runs: [], items: [] }
      for (const source of sources) if (!block.runs.includes(source)) block.runs.push(source)
      block.items.push(task)
      blocks.set(key, block)
    }
    const unlinked = execs.filter((e) => !e.taskIds.length)
    const branches = [...blocks.values()].map(({ runs, items }) => {
      // A shared chat spans its items. Order the workers around it by
      // their own item's position to avoid crossing the chat's arrows.
      const order = (run: Exec) =>
        run.kind === 'chat' ? (items.length - 1) / 2 : items.findIndex((t) => t.id === run.taskIds[0])
      runs.sort((a, b) => order(a) - order(b))
      return { runs, items, size: Math.max(runs.length, items.length) }
    })
    const rows = branches.reduce((n, group) => n + group.size, unlinked.length)
    const railGap = 6
    const gutter = tasks.length ? (tasks.length + 1) * railGap : 0
    const place = (node: TopoNode, row: number) => {
      const tier = node.kind === 'bot' ? 'bot' : node.kind === 'task' ? 'tasks' : 'exec'
      const col = tiers.indexOf(tier)
      const x = vertical ? (tier === 'bot' ? 0 : 24) : columns[col]
      const w = vertical ? (tier === 'bot' ? width : width - x - gutter) : widths[col]
      if (!roster && vertical && headers.at(-1)?.tier !== tier) {
        headers.push({ tier, x, w, y: height + 6 })
        height += 28
      }
      const y = vertical ? height : height + row * pitch
      const link = node.kind === 'bot' ? { more: overflowTasks + overflowExecs } : {}
      const placed = { ...node, ...link, id: prefix + node.id, x, y, w, h }
      nodes.push(placed)
      if (vertical) height += pitch
      return placed
    }
    const connect = (from: Placed, to: Placed, track = 0) => {
      if (to.kind === 'bot') return
      const kind = to.kind === 'task' ? 'owns' : to.kind === 'chat' ? 'chat' : 'executes'
      const down = vertical && from.kind === 'bot'
      const x1 = from.x + (down ? 11 : from.w)
      const y1 = from.y + (down ? h : h / 2)
      const x2 = to.x
      const y2 = to.y + h / 2
      const start = `M ${x1} ${y1}`
      const dx = Math.round(gap * 0.52)
      let d: string
      if (down) {
        d = `${start} L ${x1} ${y2 - 7} Q ${x1} ${y2} ${x1 + 7} ${y2} L ${x2} ${y2}`
      } else if (roster && rows > 4 && y2 > y1) {
        // A single rail stays legible even with dozens of open tabs.
        const rail = x1 + Math.round(gap / 2)
        d = `${start} L ${rail - 7} ${y1} Q ${rail} ${y1} ${rail} ${y1 + 7}` +
          ` L ${rail} ${y2 - 7} Q ${rail} ${y2} ${rail + 7} ${y2} L ${x2} ${y2}`
      } else if (vertical) {
        const rail = x1 + 9 + track * railGap
        d =
          `${start} L ${rail - 6} ${y1} Q ${rail} ${y1} ${rail} ${y1 + 6}` +
          ` L ${rail} ${y2 - 6} Q ${rail} ${y2} ${rail - 6} ${y2} L ${x2 + to.w} ${y2}`
      } else {
        d = `${start} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      }
      edges.push({ from: from.id, to: to.id, kind, status: to.status, x1, y1, d })
    }
    // Keep the disclosure in place when a long list opens.
    const root = place(bot, roster ? 0 : (rows - 1) / 2)
    const placeRun = (run: Exec, row: number) => {
      const node = place(run, row)
      connect(root, node)
      return node
    }
    // Place the middle column before the items for keyboard and stacked layouts.
    let row = 0
    const targets = branches.flatMap(({ runs, items, size }) => {
      const start = row
      row += size
      const sources = runs.map((run, i) => placeRun(run, start + (size - runs.length) / 2 + i))
      return items.map((task, i) => ({
        task,
        at: start + (size - items.length) / 2 + i,
        sources: sources.filter((_, index) => runs[index].taskIds.includes(task.id))
      }))
    })
    for (const run of unlinked) placeRun(run, row++)
    targets.forEach(({ task, at, sources }, i) => {
      const item = place(task, at)
      for (const source of sources) connect(source, item, i)
    })
    if (!vertical) height += rows * pitch
    height -= pitch - h // No trailing gap inside a lane.
  })
  if (height) height += 12
  return { width, height, headers, nodes, edges, dividers }
}

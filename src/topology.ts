import { english } from './i18n.ts'
import { peerWorkerKey, type Book, type BotTask, type Identity, type Row, type Session } from './model.ts'

type Jump = { kind: 'group'; groupId: string } | { kind: 'chat'; botId: string; chatId: string }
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
  parentId: string
  name: string
  number: number
  status: BotTask['status']
  jump: Jump
}
type Exec = {
  id: string
  kind: 'worker' | 'chat'
  parentId: string
  name: string
  status: 'working' | 'waiting' | 'blocked'
  host: string
  grouped: boolean
  since: number
  jump?: Jump
}
export type TopoNode = Root | Task | Exec
export type BotTopology = {
  bot: Root
  tasks: Task[]
  execs: Exec[]
  overflowTasks: number
  overflowExecs: number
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
  ui = english
): BotTopology | null {
  const local = row.bot.host === 'local'
  const items = local
    ? (book.activeItems ?? [])
        .filter((i) => i.bot === row.bot.id && (!groupFilter || i.group === groupFilter))
        .sort((a, b) => priority[a.status] - priority[b.status] || b.number - a.number)
    : []
  if (!items.length && !row.active.length && !row.waiting.length) return null

  const jump = (group: string, chatId: string): Jump =>
    group && group !== '?' && book.groups.some((g) => g.id === group && g.workspace)
      ? { kind: 'group', groupId: group }
      : { kind: 'chat', botId: row.bot.id, chatId }
  const visible = items.slice(0, taskLimit)
  const tasks: Task[] = visible.map((item, i) => ({
    id: 'task-' + i,
    kind: 'task',
    parentId: 'bot',
    name: displayName(item.title) || '#' + item.number,
    number: item.number,
    status: item.status,
    jump: jump(item.group, item.chatId)
  }))

  const seen = new Set<string>()
  const execs: Exec[] = []
  function add(s: Identity & Partial<Session>, active: boolean) {
    if (seen.has(s.sid)) return
    seen.add(s.sid)
    // Session ids can collide across hosts. Only local rows own this metadata.
    const meta = local ? book.sessionMeta?.[s.sid] : undefined
    let parent = -1
    if (s.worker && meta) {
      const { itemUid, dispatch } = meta
      parent = visible.findIndex((item) => item.uid === itemUid)
      if (parent < 0 && dispatch) {
        const matches = items.filter((item) => item.dispatches?.includes(dispatch))
        if (matches.length === 1) parent = visible.indexOf(matches[0])
      }
    } else if (local && !s.worker && s.sid) {
      // A new turn in a shared chat need not belong to its pending items.
      // A hidden item still makes the match ambiguous.
      const chatMatches = items.filter((item) => item.chatId === s.sid)
      const chatWorking = chatMatches.filter((item) => item.status === 'working')
      if (chatWorking.length === 1) parent = visible.indexOf(chatWorking[0])
      else if (!active && chatMatches.length === 1) parent = visible.indexOf(chatMatches[0])
    }
    const group = s.group && s.group !== '?'
    const name = s.worker
      ? displayName(local ? meta?.title : book.peerWorkerTitles?.[peerWorkerKey(s)]) || ui.t('topoWorker')
      : group
        ? displayName(book.groups.find((g) => g.id === s.group)?.name) || ui.t('topoGroupChat')
        : displayName(meta?.title) || ui.t('topoDirectChat')
    const since = s.since || s.at || 0
    execs.push({
      id: 'exec-' + execs.length,
      kind: s.worker ? 'worker' : 'chat',
      parentId: tasks[parent]?.id ?? 'bot',
      name,
      host: row.bot.host,
      grouped: !!group,
      status: active ? 'working' : s.state === 'blocked' ? 'blocked' : 'waiting',
      // A live-only signal carries no start time.
      since: since > 0 && since <= now ? since : 0,
      ...(local ? { jump: jump(s.group, s.sid) } : {})
    })
  }
  for (const s of row.active) add(s, true)
  for (const s of row.waiting) add(s, false)
  execs.sort(
    (a, b) =>
      Number(b.status === 'working') - Number(a.status === 'working') ||
      Number(a.parentId === 'bot') - Number(b.parentId === 'bot') ||
      (a.since || now) - (b.since || now)
  )
  return {
    bot: {
      id: 'bot',
      kind: 'bot',
      botId: row.bot.id,
      host: row.bot.host,
      name: row.bot.name,
      state: row.state,
      activeCount: row.active.length,
      waitingCount: row.waiting.length
    },
    tasks,
    execs: execs.slice(0, execLimit),
    overflowTasks: items.length - tasks.length,
    overflowExecs: Math.max(0, execs.length - execLimit)
  }
}

type Tier = 'bot' | 'exec' | 'tasks'
type Placed = TopoNode & { x: number; y: number; w: number; h: number }
type Header = { tier: Tier; x: number; y: number; w: number }
export type TopoEdge = {
  from: string
  to: string
  kind: 'owns' | 'executes' | 'chat'
  working: boolean
  x1: number
  y1: number
  d: string
}

export function buildGlobalTopology(rows: Row[], book: Book, groupFilter: string, now: number, ui = english) {
  const live = []
  let tasks = 0
  let execs = 0
  for (const row of rows) {
    const lane = buildBotTopology(row, book, groupFilter, now, ui)
    if (!lane) continue
    const running = lane.bot.activeCount > 0 || lane.tasks.some((t) => t.status === 'working')
    const prominent =
      row.bot.host === 'local' &&
      (lane.tasks.length > 0 || lane.execs.some((e) => e.kind === 'worker') || lane.bot.activeCount > 1)
    live.push({ lane, rank: running ? (prominent ? 0 : 1) : 2, elapsed: row.elapsed })
    tasks += lane.tasks.length + lane.overflowTasks
    execs += lane.execs.length + lane.overflowExecs
  }
  // Elapsed time affects ordering only. Leave it out of the live structure signature.
  live.sort(
    (a, b) =>
      a.rank - b.rank ||
      b.lane.bot.activeCount - a.lane.bot.activeCount ||
      b.elapsed - a.elapsed ||
      a.lane.bot.name.localeCompare(b.lane.bot.name, ui.locale)
  )
  return { lanes: live.map((entry) => entry.lane), tasks, execs }
}

type GlobalTopology = ReturnType<typeof buildGlobalTopology>

function topologyColumns(graph: GlobalTopology) {
  const three = graph.tasks > 0 && graph.execs > 0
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
  containerWidth: number
) {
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
  const tiers: Tier[] = ['bot']
  if (graph.execs) tiers.push('exec')
  if (graph.tasks) tiers.push('tasks')
  let height = 0
  if (!vertical && graph.lanes.length) {
    tiers.forEach((tier, i) => headers.push({ tier, x: columns[i], y: 12, w: widths[i] }))
    height = 36
  }
  graph.lanes.forEach(({ bot, tasks, execs, overflowTasks, overflowExecs }, index) => {
    if (index) {
      dividers.push(height + 9)
      height += 18
    }
    // Keep executions for the same item together. Multiple executions share one item card.
    const groups = tasks.map((task) => ({ task, runs: execs.filter((e) => e.parentId === task.id) }))
    const linked = groups.filter((group) => group.runs.length)
    const independent = groups.filter((group) => !group.runs.length)
    const rows = execs.length + independent.length
    // In vertical mode reserve the right gutter for links between the two stacked sections.
    const railGap = 6
    const gutter = linked.length ? (linked.length + 1) * railGap : 0
    const prefix = 'lane-' + index + '-'
    const place = (node: TopoNode, row: number) => {
      const tier = node.kind === 'bot' ? 'bot' : node.kind === 'task' ? 'tasks' : 'exec'
      const col = tiers.indexOf(tier)
      const x = vertical ? (tier === 'bot' ? 0 : 24) : columns[col]
      const w = vertical ? (tier === 'bot' ? width : width - x - gutter) : widths[col]
      if (vertical && headers.at(-1)?.tier !== tier) {
        headers.push({ tier, x, w, y: height + 6 })
        height += 28
      }
      const y = vertical ? height : height + row * pitch
      const link =
        node.kind === 'bot' ? { more: overflowTasks + overflowExecs } : { parentId: prefix + node.parentId }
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
      } else if (vertical) {
        const rail = x1 + 9 + track * railGap
        d =
          `${start} L ${rail - 6} ${y1} Q ${rail} ${y1} ${rail} ${y1 + 6}` +
          ` L ${rail} ${y2 - 6} Q ${rail} ${y2} ${rail - 6} ${y2} L ${x2 + to.w} ${y2}`
      } else if (from.kind === 'bot' && to.kind === 'task' && execs.length) {
        // Pass below the live cards, then fan out from a single rail beside the items.
        const freeY = height + execs.length * pitch + h / 2
        const rail = x2 - dx
        d = `${start} C ${x1 + dx} ${y1}, ${x1 + dx} ${freeY}, ${columns[1] - 4} ${freeY}`
        if (y2 > freeY) {
          d +=
            ` L ${rail - 7} ${freeY} Q ${rail} ${freeY} ${rail} ${freeY + 7}` +
            ` L ${rail} ${y2 - 7} Q ${rail} ${y2} ${rail + 7} ${y2}`
        }
        d += ` L ${x2} ${y2}`
      } else {
        d = `${start} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      }
      edges.push({ from: from.id, to: to.id, kind, working: to.status === 'working', x1, y1, d })
    }
    // Keep the Bot centered on live activity even when there is a long queue of pending items.
    const root = place(bot, ((execs.length || rows) - 1) / 2)
    let row = 0
    const placeRun = (run: Exec) => {
      const node = place(run, row++)
      connect(root, node)
      return node
    }
    const branches = linked.map(({ task, runs }) => {
      const first = row
      const sources = runs.map(placeRun)
      return { task, sources, center: first + (sources.length - 1) / 2 }
    })
    for (const run of execs) if (run.parentId === bot.id) placeRun(run)
    branches.forEach(({ task, center, sources }, i) => {
      const item = place(task, center)
      for (const source of sources) connect(source, item, i)
    })
    for (const { task } of independent) connect(root, place(task, row++))
    if (!vertical) height += rows * pitch
    height -= pitch - h // No trailing gap inside a lane.
  })
  if (height) height += 12
  return { width, height, headers, nodes, edges, dividers }
}

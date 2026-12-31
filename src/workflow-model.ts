// Shared wire types. Full communication text lives only in the reader response.
export type Target = {
  id?: string
  sid?: string
  chatId?: string
  turn?: string
  dispatch?: string
  task?: string
  uid?: string
  number?: number
  run?: string
  start?: number
  end?: number
}
export type Candidate = {
  sessionKind?: 'home' | 'chat'
  kind?: 'item' | 'chat'
  purpose?: 'handoff' | 'question' | 'dispatch'
  role?: 'item' | 'chat' | 'worker' | 'peer'
  rootKey?: string
  id: string
  uid: string
  number: number
  title: string
  owner: string
  bot: string
  sid: string
  start: number
  end: number
  status: string
  version: number
  task?: string
  dispatch?: string
  run?: string
  parent?: string
  retry?: string
}
export type WorkflowWindow = {
  workflowId?: string
  sid: string
  title?: string
  homeChat: boolean
  current?: boolean
  terminal?: boolean
}
export type WorkflowCatalogBot = {
  id: string
  avatar?: string
  windows?: WorkflowWindow[]
  name: string
  active: number
  total: number
  latest: number
  items: Candidate[]
}
export type WorkflowCatalog = { bots: WorkflowCatalogBot[] }

const activeOrder = ['working', 'needs_you', 'waiting']
export const workflowKind = (item: Candidate) => (item.number > 0 || item.kind !== 'chat' ? 'item' : 'chat')
export const isWorkflowActive = (status: string) => activeOrder.includes(status)
function priority(item: Candidate) {
  const rank = activeOrder.indexOf(item.status)
  return rank < 0 ? activeOrder.length : rank
}

export function buildWorkflowCatalog(
  bots: readonly { id: string; name: string; host: string }[],
  items: readonly Candidate[]
): WorkflowCatalog {
  const groups = new Map<string, WorkflowCatalogBot>()
  for (const bot of bots) {
    if (bot.host !== 'local') continue
    const id = 'local/' + bot.id
    groups.set(id, { id, name: bot.name, active: 0, total: 0, latest: 0, items: [] })
  }
  for (const item of items) {
    const group = groups.get(item.bot)
    if (!group || item.dispatch) continue
    if (isWorkflowActive(item.status)) group.active++
    group.total++
    group.latest = Math.max(group.latest, item.start)
    group.items.push(item)
  }
  for (const group of groups.values()) {
    group.items.sort((a, b) => priority(a) - priority(b) || b.start - a.start)
  }
  return {
    bots: [...groups.values()].sort(
      (a, b) =>
        Number(b.total > 0) - Number(a.total > 0) ||
        Number(b.active > 0) - Number(a.active > 0) ||
        b.latest - a.latest ||
        a.name.localeCompare(b.name)
    )
  }
}

export type Match = { basis: 'session' | 'dispatch' | 'item' | 'run' | 'time' | 'turn'; choices: Candidate[] }
export type WorkflowRevision = { epoch: string; seq: number }
// An editor can outlive its worker. Sequence numbers only order opens within one boot.
export const newerWorkflowTarget = (next: WorkflowRevision, previous: WorkflowRevision) =>
  next.epoch !== previous.epoch || next.seq > previous.seq
export type Period = { id: string; start: number; end: number; turn?: string }
export const sessionId = (s = '') => s.replace(/^orca_session_id:/, '')

// Scope session IDs to one Bot. A terminal tab ID is not a chat ID, and a
// missing owner must never turn into a link to the first or focused chat.
export function workflowSessions(bot: WorkflowCatalogBot) {
  const groups: { tab: WorkflowWindow; items: Candidate[] }[] = []
  const chats = new Map<string, Candidate[]>()
  const seen = new Set<string>()
  for (const tab of bot.windows ?? []) {
    const sid = sessionId(tab.sid)
    const key = (tab.terminal ? 'terminal:' : 'chat:') + sid
    if (!sid || seen.has(key)) continue
    seen.add(key)
    const items: Candidate[] = []
    groups.push({ tab, items })
    if (!tab.terminal) chats.set(sid, items)
  }
  const other: Candidate[] = []
  for (const item of bot.items) {
    if (item.bot !== bot.id || item.dispatch) continue
    const list = chats.get(sessionId(item.sid)) ?? other
    list.push(item)
  }
  return { groups, other }
}

export function associate(all: Candidate[], t: Target, periods: Period[] = []): Match {
  const sid = sessionId(t.sid || t.chatId)
  const empty: Match = { basis: 'session', choices: [] }
  if (sid && t.chatId && sid !== sessionId(t.chatId)) return empty
  let choices = all
  let basis: Match['basis'] | undefined
  // Narrow by each supplied identifier. A conflict must never broaden a search.
  if (sid) {
    choices = choices.filter((c) => c.sid === sid)
    basis = 'session'
  }
  if (t.dispatch || t.task) {
    choices = choices.filter(
      (c) => (!t.dispatch || c.dispatch === t.dispatch) && (!t.task || c.task === t.task)
    )
    basis = 'dispatch'
  }
  if (t.id || t.uid || t.number) {
    choices = choices.filter(
      (c) => (!t.id || c.id === t.id) && (!t.uid || c.uid === t.uid) && (!t.number || c.number === t.number)
    )
    basis = 'item'
  }
  if (t.run && t.run !== 'run_unbound') {
    choices = choices.filter((c) => c.run === t.run)
    basis = 'run'
  }
  if (sid && t.turn) {
    const links = periods.filter((p) => p.turn === t.turn)
    const linked = choices.filter(
      (c) => links.some((p) => p.id === c.id) || (c.rootKey && sessionId(c.rootKey) === sid + ':' + t.turn)
    )
    if (linked.length) return { basis: 'turn', choices: linked }
  }
  if (t.start && t.end && t.start <= t.end && !t.dispatch && !t.task && !t.id && !t.uid && !t.number) {
    const overlaps = (c: Omit<Period, 'id'>) => c.start <= t.end! && (!c.end || c.end >= t.start!)
    const during = periods.filter(overlaps)
    const matches = choices.filter((c) => during.some((p) => p.id === c.id) || overlaps(c))
    return { basis: 'time', choices: matches }
  }
  return basis ? { basis, choices } : empty
}

export type Result = 'passed' | 'failed' | 'unknown' | 'notRun'
export type Evidence = {
  source: 'machine' | 'reported' | 'unknown'
  ref: string
  script?: string
  revision?: string
  args?: string
  exit?: number
  result: Result
  rules: { name: string; result: Result }[]
  note?: string
}
export type NodeData = Candidate & {
  context?: 'creator' | 'partner' | 'related'
  contextCall?: number
  request: string
  input: string
  output: string
  evidence: Evidence[]
  source: string
}
export type Mail = {
  id: string
  from: string
  to: string
  type: string
  subject: string
  reply: string
  at: number
  task: string
  dispatch: string
  run: string
  root: string
}
export type Edge = {
  id: string
  from: string
  to: string
  kind: 'handoff' | 'question' | 'rework' | 'dispatch' | 'reply' | 'created' | 'shared'
  ref?: string
  mail?: string
  at?: number
  summary?: string
  outcome?: 'answered' | 'unanswered' | 'posted' | 'dropped'
}
// A recorded processing turn belongs to its item, never to the message or draft scopes.
export type ItemTurn = {
  start: number
  end: number
  state: 'completed' | 'running' | 'interrupted' | 'failed' | 'unknown'
  shared: boolean
  events: ('made' | 'commented' | 'edited' | 'linked' | 'automation' | 'status')[]
  status?: string
  sid?: string
}
// These links are for navigation. A shared turn grants no access to another
// workflow's messages, scripts or drafts.
export type SharedCall = {
  workflow: string
  ref: string
  peer: string
  name: string
  incoming: boolean
  kind: 'question' | 'handoff'
  at: number
  round: number
}
export type ItemActivity = {
  previous?: { sid: string; count: number; missing: number }
  related: { id: string; number: number; title: string; rounds: number[] }[]
  calls: SharedCall[]
}
export type TraceStep = {
  kind: 'lint' | 'test' | 'check' | 'lookup' | 'script' | 'inline' | 'tool' | 'other'
  name: string
  at: number
  result: Result
  exit?: number
  receipt?: boolean
  compound?: boolean
  rules?: Evidence['rules']
}
export type TraceEntry = {
  kind: Edge['kind'] | 'local' | 'automation' | 'feedback' | 'receipt'
  from: string
  to: string
  at: number
  end?: number
  group?: number
  edge?: string
  returnEdge?: string
  route?: number
  worker?: number
  parentWorker?: number
  depth?: number
  association?: 'chain' | 'shared' | 'direct'
  round?: number
  subject?: string
  prompt?: string
  reply?: string
  outcome?: string
  steps: TraceStep[]
  incomplete?: boolean
}
export type ExecutionTrace = {
  entries: TraceEntry[]
  gaps: boolean
  reported: number
}
// Session history is independent of item membership. Keep each request and
// its receiving turn intact, including repeated calls to the same Bot.
export type ContextWrite = {
  kind: 'memory' | 'context' | 'item' | 'file' | 'automation'
  target: string
  detail?: string
}
export type SessionResources = {
  skills?: string[]
  writes?: ContextWrite[]
  steps?: TraceStep[]
}
export type SessionRound = ItemTurn & SessionResources & {
  wake?: 'user' | 'bot' | 'item' | 'automation'
  contextPct?: number
  contextCleared?: boolean
  items: number[]
  received: number
  missing?: boolean
}
export type SessionHistory = {
  sid: string
  bot: string
  owner: string
  title: string
  start: number
  creator: boolean
  current: boolean
  rounds: SessionRound[]
}
export type SessionCall = TraceEntry & SessionResources & {
  replyTurn?: [number, number]
  scope: 'item' | 'turn' | 'shared' | 'chat' | 'other' | 'chain'
  item?: number
  sessions: number[]
  parentCall?: number
  processing?: { start: number; end: number }[]
  endSource?: 'reply' | 'delivery' | 'outcome' | 'closed'
  batched?: boolean
  sourceSid?: string
  targetSid?: string
  sourceBot?: string
  targetBot?: string
  sourceTurn?: [number, number]
  targetTurn?: [number, number]
  // A direct trace has its own scoped prompt and step list.
  traceIndex?: number
}
export type SessionLog = {
  sessions: SessionHistory[]
  calls: SessionCall[]
  origin?: { sid: string; bot: string; owner: string; title: string }
}
// Endpoints are half-open. A tie or one missing endpoint is not evidence
// that two Bots ran concurrently. Compare pairs, never transitive groups.
export function callTiming(calls: SessionCall[]) {
  const times = calls.map(() => ({
    parallel: [] as number[],
    nested: [] as number[],
    pending: [] as number[],
    ties: [] as number[]
  }))
  const ancestors = calls.map((call) => {
    const seen = new Set<number>()
    for (let id = call.parentCall; id != null && !seen.has(id); id = calls[id]?.parentCall) seen.add(id)
    return seen
  })
  const scan = (kind: 'parallel' | 'pending', windows: { i: number; start: number; end: number }[]) => {
    const active = new Map<number, number>()
    const order = windows.sort((a, b) => a.start - b.start)
    for (const { i, start, end } of order) {
      if (!(start > 0 && end > start)) continue
      for (const [j, until] of active) {
        if (until <= start) active.delete(j)
        else if (i !== j) {
          const a = calls[i],
            b = calls[j]
          const nested =
            kind === 'parallel' &&
            (ancestors[i].has(j) || ancestors[j].has(i) || (!!a.targetSid && a.targetSid === b.targetSid))
          const bucket = nested ? 'nested' : kind
          if (times[i][bucket].includes(j)) continue
          times[i][bucket].push(j)
          times[j][bucket].push(i)
        }
      }
      active.set(i, Math.max(active.get(i) || 0, end))
    }
  }
  const simultaneous = new Map<number, number[]>()
  for (const [i, call] of calls.entries()) {
    if (!call.at) continue
    const at = call.at
    const earlier = simultaneous.get(at) || []
    for (const j of earlier) {
      times[j].ties.push(i)
      times[i].ties.push(j)
    }
    earlier.push(i)
    simultaneous.set(at, earlier)
  }
  scan(
    'parallel',
    calls.flatMap((c, i) => (c.processing || []).map((span) => ({ i, ...span })))
  )
  scan(
    'pending',
    calls.map((c, i) => ({ i, start: c.at, end: c.end || 0 }))
  )
  return times
}

// A session is a graph of individual occurrences. Never turn a shared Bot
// name, a neighbouring timestamp or two simultaneous requests into an edge.
export type SessionEdge = {
  id: string
  from: string
  to: string
  fromPort: 'ctx-out' | 'call-out' | 'reply-out' | 'skill-out' | 'write-out'
  toPort: 'ctx-in' | 'wake-in' | 'call-in' | 'skill-in' | 'write-in'
  relation: 'context' | 'created' | 'request' | 'reply' | 'received' | 'turn' | 'skill' | 'write'
  callIndex?: number
  pairedReply?: boolean
  wake?: SessionRound['wake']
  contextCleared?: boolean
}
export type SessionVertex = {
  id: string
  kind: 'origin' | 'chat' | 'item' | 'round' | 'call' | 'skills' | 'writes'
  side?: 'above' | 'below'
  index: number
  session?: number
  sequence?: number
  at: number
  parent?: string
  relation: SessionEdge['relation']
  relevant: boolean
}
export function sessionDiagram(
  log: SessionLog,
  item: Pick<Candidate, 'uid' | 'number' | 'start'>,
  visible: Set<number>,
  showTurns: boolean,
  onlyChat?: number,
  showModules = false
) {
  const { sessions, calls } = log
  const vertices = new Map<string, SessionVertex>()
  const add = (v: SessionVertex) => vertices.set(v.id, v)
  const creator = sessions.findIndex((s) => s.creator)
  const first =
    creator >= 0
      ? creator
      : Math.max(
          0,
          sessions.findIndex((s) => s.current)
        )
  const primary = 'chat:' + first
  const selected = item.uid ? 'made' : primary
  const roundId = ([s, r]: [number, number]) => 'round:' + s + ':' + r
  const related = (c: SessionCall) => c.scope === 'item' || c.scope === 'turn' || c.scope === 'shared'
  const incoming = new Map<string, number[]>()
  for (const [i, c] of calls.entries()) {
    if (!c.targetTurn) continue
    const key = roundId(c.targetTurn)
    if (!incoming.has(key)) incoming.set(key, [])
    incoming.get(key)!.push(i)
  }
  // Follow a delivery into the creation turn, not a later handoff to
  // the same chat. A batch does not identify one initiating sender.
  const entryPath: number[] = []
  if (creator >= 0 && item.uid) {
    const entries = calls.flatMap((c, i) => {
      const loc = c.targetTurn
      if (!loc || loc[0] !== creator || c.targetSid !== sessions[creator].sid) return []
      const r = sessions[creator].rounds[loc[1]]
      return r?.events.includes('made') &&
        r.items.includes(item.number) &&
        r.received <= 1 &&
        incoming.get(roundId(loc))?.length === 1
        ? [i]
        : []
    })
    if (entries.length === 1) {
      const seen = new Set<number>()
      for (let i: number | undefined = entries[0]; i != null && calls[i]; i = calls[i].parentCall) {
        if (seen.has(i)) {
          entryPath.length = 0
          break
        }
        seen.add(i)
        entryPath.push(i)
      }
      entryPath.reverse()
    }
  }
  const initial = calls[entryPath[0]]
  const initiator = initial?.sourceSid
  const local = initiator ? sessions.findIndex((s) => s.sid === initiator) : -1
  const upstream =
    local < 0 && initiator && initial.sourceBot && initiator !== log.origin?.sid
      ? { sid: initiator, bot: initial.sourceBot, owner: initial.from, title: '' }
      : log.origin
  const startsOutside = !!upstream && (item.uid ? initiator === upstream.sid : true)
  const root = startsOutside ? 'origin' : local >= 0 ? 'chat:' + local : primary
  if (root === primary || !entryPath.every((i) => visible.has(i))) entryPath.length = 0
  if (upstream)
    add({
      id: 'origin',
      kind: 'origin',
      index: -1,
      at: 0,
      relation: 'context',
      parent: startsOutside ? undefined : primary,
      relevant: startsOutside
    })
  for (const [i, s] of sessions.entries()) {
    const id = 'chat:' + i
    const receives = i === first && entryPath.length > 0
    add({
      id,
      kind: 'chat',
      index: i,
      at: s.start,
      parent: id === root ? undefined : receives ? 'call:' + entryPath.at(-1) : i === first ? root : selected,
      relation: receives ? 'received' : 'context',
      relevant: true
    })
    if (!showTurns || (onlyChat != null && i !== onlyChat)) continue
    let sequence = 0
    for (const [j, r] of s.rounds.entries()) {
      const relevant = !!item.uid && r.items.includes(item.number)
      add({
        id: roundId([i, j]),
        kind: 'round',
        session: i,
        index: j,
        sequence: r.missing ? undefined : ++sequence,
        at: r.start,
        parent: j ? roundId([i, j - 1]) : id,
        relation: 'turn',
        relevant
      })
    }
  }
  if (item.uid)
    add({
      id: 'made',
      kind: 'item',
      index: 0,
      at: item.start,
      parent: primary,
      relation: creator >= 0 ? 'created' : 'context',
      relevant: true
    })
  for (const [i, c] of calls.entries()) {
    if (!visible.has(i)) continue
    const id = 'call:' + i,
      entry = entryPath.indexOf(i)
    const parentIndex = c.parentCall
    const source = c.sourceTurn && roundId(c.sourceTurn)
    const session = c.sessions.find((n) => sessions[n]?.sid === c.sourceSid) ?? c.sessions[0]
    const relevant = related(c)
    let parent: string
    if (entry >= 0) parent = entry === 0 ? root : 'call:' + entryPath[entry - 1]
    else if (source && vertices.has(source)) parent = source
    else if (parentIndex != null && visible.has(parentIndex) && parentIndex !== i)
      parent = 'call:' + parentIndex
    else if (upstream && c.sourceSid === upstream.sid) parent = 'origin'
    else parent = relevant && item.uid ? 'made' : session != null ? 'chat:' + session : primary
    add({ id, kind: 'call', index: i, at: c.at, parent, relation: 'request', relevant })
  }
  // Imported or partial records can contain a cycle. Keep every occurrence
  // and attach the broken branch to the root to avoid a parent loop.
  const checked = new Set([root])
  for (const vertex of vertices.values()) {
    const path = new Set<string>()
    let v = vertex
    while (!checked.has(v.id)) {
      path.add(v.id)
      const next = v.parent && vertices.get(v.parent)
      if (!next || path.has(next.id)) {
        v.parent = root
        if (v.kind !== 'call') v.relation = 'context'
        break
      }
      v = next
    }
    for (const id of path) checked.add(id)
  }
  // Keep the primary tree for navigation. Deliveries and wakeups add
  // dependencies to the spine, never replacing its previous-turn edge.
  const edges: SessionEdge[] = []
  const successors = new Map<string, string[]>()
  function connect(
    from: string,
    to: string,
    relation: SessionEdge['relation'],
    fromPort: SessionEdge['fromPort'],
    toPort: SessionEdge['toPort']
  ) {
    const edge: SessionEdge = { id: relation + ':' + from + '>' + to, from, to, relation, fromPort, toPort }
    edges.push(edge)
    if (!successors.has(from)) successors.set(from, [])
    successors.get(from)!.push(to)
    return edge
  }
  const requests = new Map<number, SessionEdge>()
  for (const v of vertices.values()) {
    if (!v.parent) continue
    if (v.kind === 'call') {
      const e = connect(v.parent, v.id, 'request', 'call-out', 'call-in')
      e.callIndex = v.index
      requests.set(v.index, e)
    } else {
      const e = connect(v.parent, v.id, v.relation, 'ctx-out', 'ctx-in')
      if (v.kind === 'round') {
        const r = sessions[v.session!].rounds[v.index]
        e.wake = r.wake
        e.contextCleared = r.contextCleared
      }
    }
  }
  function forward(from: string, to: string) {
    if (!vertices.has(to)) return false
    const seen = new Set([to])
    for (const id of seen) {
      if (id === from) return false
      for (const next of successors.get(id) || []) seen.add(next)
    }
    return true
  }
  for (const [i, request] of requests) {
    const c = calls[i],
      id = request.to
    const target = c.targetTurn && roundId(c.targetTurn)
    if (target && incoming.get(target)?.length === 1 && !c.batched && forward(id, target))
      connect(id, target, 'received', 'ctx-out', 'ctx-in')
    const wake = c.replyTurn && roundId(c.replyTurn)
    const answered = Boolean(c.reply || c.outcome === 'answered')
    request.pairedReply = answered
    if (answered && wake && forward(id, wake)) {
      connect(id, wake, 'reply', 'reply-out', 'wake-in').callIndex = i
      request.pairedReply = false
    }
  }
  if (showModules) {
    for (const v of vertices.values()) {
      if (v.kind !== 'call' && v.kind !== 'round') continue
      const owner = v.kind === 'call' ? calls[v.index] : sessions[v.session!].rounds[v.index]
      if (owner.skills?.length) {
        const id = 'skills:' + v.id
        add({ ...v, id, kind: 'skills', side: 'above', parent: v.id, relation: 'skill' })
        connect(id, v.id, 'skill', 'skill-out', 'skill-in')
      }
      if (owner.writes?.length) {
        const id = 'writes:' + v.id
        add({ ...v, id, kind: 'writes', side: 'below', parent: v.id, relation: 'write' })
        connect(v.id, id, 'write', 'write-out', 'write-in')
      }
    }
  }
  return { vertices, edges, root, selected, upstream, primary, showTurns }
}

// Longest path in topological order. Vertical resources form one measured
// block with their owner and therefore never advance the horizontal rank.
export function sessionLayout(
  diagram: ReturnType<typeof sessionDiagram>,
  heights: Map<string, number>,
  _anchor: string
) {
  const { vertices, edges, primary, root } = diagram
  const result = new Map<string, { column: number; y: number }>()
  const indegree = new Map<string, number>()
  const next = new Map<string, string[]>()
  for (const v of vertices.values()) {
    if (v.side) continue
    result.set(v.id, { column: v.id === root ? 0 : 1, y: 0 })
    indegree.set(v.id, 0)
    next.set(v.id, [])
  }
  for (const e of edges) {
    if (e.relation === 'skill' || e.relation === 'write') continue
    next.get(e.from)!.push(e.to)
    indegree.set(e.to, indegree.get(e.to)! + 1)
  }
  const queue = [...indegree.keys()].filter((key) => !indegree.get(key))
  for (const id of queue) {
    for (const child of next.get(id)!) {
      const point = result.get(child)!
      point.column = Math.max(point.column, result.get(id)!.column + 1)
      indegree.set(child, indegree.get(child)! - 1)
      if (!indegree.get(child)) queue.push(child)
    }
  }

  const h = (id: string) => heights.get(id) || 120
  const extra = (id: string) => (vertices.has(id) ? h(id) + 22 : 0)
  const above = (id: string) => h(id) / 2 + extra('skills:' + id)
  const below = (id: string) => h(id) / 2 + extra('writes:' + id)
  const baseline = new Set<string>([root, primary])
  for (let v = vertices.get(primary); v; v = v.parent ? vertices.get(v.parent) : undefined) baseline.add(v.id)
  const lanes = new Map<string, string[]>([[primary, []]])
  const stacks = new Map<number, SessionVertex[]>()
  const column = (id: string) => result.get(id)!.column
  for (const v of vertices.values()) {
    if (v.side) continue
    if (baseline.has(v.id) || v.kind === 'round' || v.kind === 'chat') {
      const lane = baseline.has(v.id) ? primary : v.kind === 'chat' ? v.id : 'chat:' + v.session
      if (!lanes.has(lane)) lanes.set(lane, [])
      lanes.get(lane)!.push(v.id)
    } else if (v.kind !== 'item') {
      const col = column(v.id)
      if (!stacks.has(col)) stacks.set(col, [])
      stacks.get(col)!.push(v)
    }
  }
  let bottom = 0
  const occupied = new Map<number, number>()
  for (const [lane, ids] of lanes) {
    const y = lane === primary ? 0 : bottom + 36 + Math.max(...ids.map(above))
    for (const id of ids) {
      result.get(id)!.y = y
      bottom = Math.max(bottom, y + below(id))
      occupied.set(column(id), y + below(id))
    }
  }
  if (result.has('made')) {
    const at = result.get('made')!
    if (occupied.has(at.column)) at.y = -Math.max(...lanes.get(primary)!.map(above)) - 36 - below('made')
    else {
      occupied.set(at.column, below('made'))
      bottom = Math.max(bottom, below('made'))
    }
  }
  for (const [col, stack] of stacks) {
    stack.sort((a, b) => a.at - b.at || a.index - b.index)
    let y = bottom + 36
    if (!diagram.showTurns) {
      const total = stack.reduce((sum, v) => sum + above(v.id) + below(v.id) + 28, -28)
      y = occupied.has(col) ? occupied.get(col)! + 36 : -total / 2
    }
    for (const { id } of stack) {
      result.get(id)!.y = y + above(id)
      y += above(id) + below(id) + 28
    }
  }
  for (const { id, side, parent } of vertices.values()) {
    if (!side) continue
    const owner = result.get(parent!)!
    const offset = (h(parent!) + h(id)) / 2 + 22
    result.set(id, { column: owner.column, y: owner.y + (side === 'above' ? -offset : offset) })
  }
  return result
}

export type Graph = {
  selected: string
  // A chat can precede the first item. Keep the item-based draft scope (line) separate.
  origin?: string
  nodes: NodeData[]
  turns?: ItemTurn[]
  activity?: ItemActivity
  trace?: ExecutionTrace
  log?: SessionLog
  edges: Edge[]
  messages: Mail[]
  line: string
  gaps: string[]
  receiptDir: string
}

// Follow requests into the selection, ignoring replies and unrelated branches.
// An explicit first request disambiguates a conversation that returns to its sender.
export function workflowOrigin(g: Graph, starters: string[] = []) {
  const parents = new Map<string, string[]>()
  const calls = g.edges
    .filter((e) => e.kind !== 'reply' && e.from !== e.to)
    .sort((a, b) => (a.at || Infinity) - (b.at || Infinity))
  for (const e of calls) {
    if (!parents.has(e.to)) parents.set(e.to, [])
    parents.get(e.to)!.push(e.from)
  }
  const upstream = new Set([g.selected])
  for (const id of upstream) for (const parent of parents.get(id) || []) upstream.add(parent)
  // A later follow-up to the initiating session gives it an incoming edge.
  // Keep it eligible alongside callers that have no recorded parent.
  const recorded = new Set(starters)
  const source = calls.find((e) => upstream.has(e.from) && (recorded.has(e.from) || !parents.has(e.from)))
  return (
    source?.from ||
    starters.find((id) => upstream.has(id)) ||
    calls.find((e) => upstream.has(e.from))?.from ||
    g.selected
  )
}

// Assign a column only after all callers have been placed. A shortcut to a
// later node must not pull that node in front of its other callers.
export function workflowColumns(ids: Set<string>, edges: Edge[], origin?: string) {
  const next = new Map<string, Set<string>>()
  const pending = new Map(Array.from(ids, (id) => [id, 0]))
  const columns = new Map<string, number>()
  // Only reserve the leftmost column when its owner survives the current filters.
  const reserveOrigin = origin !== undefined && ids.has(origin)
  const reaches = (start: string, target: string) => {
    if (!next.has(start)) return false
    const seen = new Set([start])
    for (const id of seen) {
      for (const child of next.get(id) || []) {
        if (child === target) return true
        seen.add(child)
      }
    }
    return false
  }
  const calls = edges
    .filter((e) => e.kind !== 'reply' && e.from !== e.to && ids.has(e.from) && ids.has(e.to))
    .sort((a, b) => (a.at || Infinity) - (b.at || Infinity))
  for (const { from, to } of calls) {
    // Keep the first direction of a conversation. Calls back to an earlier
    // session still render, but must not move the caller behind its children.
    if (to === origin || next.get(from)?.has(to) || reaches(to, from)) continue
    if (!next.has(from)) next.set(from, new Set())
    next.get(from)!.add(to)
    pending.set(to, pending.get(to)! + 1)
  }
  const queue = [...ids].filter((id) => pending.get(id) === 0)
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]
    const depth = columns.get(id) ?? (reserveOrigin && id !== origin ? 1 : 0)
    columns.set(id, depth)
    for (const to of next.get(id) || []) {
      columns.set(to, Math.max(columns.get(to) || 0, depth + 1))
      const left = pending.get(to)! - 1
      pending.set(to, left)
      if (!left) queue.push(to)
    }
  }
  return columns
}

export type Letter = {
  origin?: 'delivery' | 'mail' | 'request' | 'task'
  body: string
  attachments: string[]
  redacted: number
  state: 'complete' | 'summary' | 'partial' | 'unavailable'
}

// An orchestration root can fan out to several tasks. Never let a shared
// session or run select an adjacent round from a different item.
export function threadFor(g: Graph, active: Mail) {
  const tasks = new Map(g.nodes.map((n) => [n.id, n]))
  const conflict = (m: Mail) =>
    [m.from, m.to].some((id) => {
      const n = tasks.get(id)
      return (
        n?.uid &&
        n.sid &&
        [active.from, active.to].some((other) => {
          const peer = tasks.get(other)
          return peer?.uid && peer.sid === n.sid && peer.id !== n.id
        })
      )
    })
  const thread = new Set([active.id])
  const all = g.messages.filter((m) => m.id === active.id || !conflict(m))
  let size = 0
  while (size !== thread.size) {
    size = thread.size
    for (const m of all) {
      if (thread.has(m.id) && m.reply) thread.add(m.reply)
      if (
        thread.has(m.reply) ||
        (active.root && active.root === m.root) ||
        (active.dispatch && active.dispatch === m.dispatch && active.task === m.task) ||
        (m.from === active.from &&
          m.to === active.to &&
          tasks.get(m.to)?.uid &&
          tasks.get(m.from)?.uid &&
          !m.reply &&
          !active.reply)
      )
        thread.add(m.id)
    }
  }
  return all.filter((m) => thread.has(m.id)).sort((a, b) => a.at - b.at)
}
export function previousRound(g: Graph, active: Mail) {
  const list = threadFor(g, active)
  const prior = list.slice(0, list.indexOf(active)).reverse()
  const same = (a: string, b: string) =>
    a === b || g.nodes.some((n) => n.id === a && n.sid && g.nodes.some((p) => p.id === b && p.sid === n.sid))
  return prior.find((m) => same(m.from, active.from) && same(m.to, active.to) && !!m.reply === !!active.reply)
}
export type Check = { name: string; mode: 'warn' | 'block' }
export type Version = {
  v: number
  at: number
  checks: Check[]
  added: number
  removed: number
  changed: number
}
export const subjective = (name: string) =>
  /审美|審美|风格|風格|主观|主觀|美感|观感|觀感|好看|美观|美觀|视觉|視覺|品味|美学|美學|配色|氛围|氛圍|好听|好聽|质感|質感|aesthetic|style|stylistic|subjective|beauty|beautiful|attractiv|artistic|visual|lookandfeel|taste|appeal|prettiness|elegance|mood/i.test(
    name.normalize('NFKC').replace(/[\s_.\u200b-\u200f\ufeff-]/g, '')
  )
export function validChecks(value: unknown): value is Check[] {
  return (
    Array.isArray(value) &&
    value.length <= 40 &&
    new Set(value.map((c) => c?.name)).size === value.length &&
    value.every(
      (c) =>
        c &&
        typeof c.name === 'string' &&
        c.name.trim() === c.name &&
        c.name.length &&
        c.name.length <= 80 &&
        !/[\r\n\0]/.test(c.name) &&
        (c.mode === 'warn' || (c.mode === 'block' && !subjective(c.name)))
    )
  )
}
export function snapshot(history: Version[], checks: Check[], at: number): Version {
  if (!validChecks(checks)) throw Error('Invalid checks')
  const prior = history.at(-1)
  const before = new Map(prior?.checks.map((c) => [c.name, c.mode]))
  const added = checks.filter((c) => !before.has(c.name)).length
  return {
    v: (prior?.v || 0) + 1,
    at,
    checks: checks.map(({ name, mode }) => ({ name, mode })),
    added,
    removed: before.size - checks.length + added,
    changed: checks.filter((c) => before.has(c.name) && before.get(c.name) !== c.mode).length
  }
}
export function simulate(checks: Check[], evidence: Evidence[]) {
  if (!validChecks(checks)) throw Error('Invalid checks')
  return checks.map((check) => {
    const observations = evidence
      .filter((e) => e.source === 'machine')
      .flatMap((e) => e.rules.filter((r) => r.name === check.name).map((r) => r.result))
    const actual: Result = observations.includes('failed')
      ? 'failed'
      : observations.length && observations.every((r) => r === observations[0])
        ? observations[0]
        : 'unknown'
    return {
      ...check,
      actual,
      simulated:
        actual === 'passed'
          ? 'passed'
          : check.mode === 'warn'
            ? 'warn'
            : actual === 'failed'
              ? 'block'
              : 'unknown'
    }
  })
}

// Full, line-preserving comparison. Bound the LCS table for very long mails.
export function lineDiff(before: string, after: string) {
  const a = before.split('\n'),
    b = after.split('\n')
  if (a.length * b.length > 500000 || a.length + b.length > 12000)
    return [
      { sign: '-', text: before },
      { sign: '+', text: after }
    ]
  const d = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      d[i][j] = a[i] === b[j] ? d[i + 1][j + 1] + 1 : Math.max(d[i + 1][j], d[i][j + 1])
  const out: { sign: string; text: string }[] = []
  let i = 0,
    j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ sign: ' ', text: a[i++] })
      j++
    } else if (j === b.length || (i < a.length && d[i + 1][j] >= d[i][j + 1]))
      out.push({ sign: '-', text: a[i++] })
    else out.push({ sign: '+', text: b[j++] })
  }
  return out
}

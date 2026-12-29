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
export type WorkflowCatalogBot = {
  id: string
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
    group.items = group.items.slice(0, 60)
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
export type SessionRound = ItemTurn & {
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
export type SessionCall = TraceEntry & {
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

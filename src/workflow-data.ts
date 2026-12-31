import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { stat } from 'node:fs/promises'
import { profileStateFile, querySqlite as readSqlite } from './source.ts'
import { orcaDataDir } from './entry.ts'
import { clean, commandEvidence, letter, receipts, reported } from './workflow-evidence.ts'
import { attachExecution, attachSessionCalls, effectiveTurn, type TurnBinding } from './workflow-trace.ts'
import {
  associate,
  buildWorkflowCatalog,
  sessionId,
  type Candidate,
  type Edge,
  type Evidence,
  type Graph,
  type ItemActivity,
  type ItemTurn,
  type Mail,
  type NodeData,
  type Period,
  type SessionHistory,
  type SessionRound,
  type Target,
  type WorkflowCatalog,
  type WorkflowWindow
} from './workflow-model.ts'

type Context = { workspaceId?: string; hostId?: string; executionHostId?: string } | null
type Tab = { id: string; entityId: string; executionHostId?: string; contentType?: string }
type Workspace = {
  activeWorkspaceKey?: string
  activeWorktreeId?: string
  activeWorkspaceExecutionHostId?: string
  activeTabIdByWorktree?: Record<string, string>
  activeTabTypeByWorktree?: Record<string, string>
  unifiedTabs?: Record<string, Tab[]>
}
type Bot = { id: string; name: string; workspace: string; host: string }
const remote = (host?: string) => Boolean(host && host !== 'local')
export async function focusedChat(
  w: Workspace,
  context: Context,
  bots: Bot[],
  agents: (id: string) => Promise<string[]>
) {
  const workspace = context?.workspaceId || w.activeWorkspaceKey || w.activeWorktreeId
  if (
    !workspace ||
    remote(context?.hostId) ||
    remote(context?.executionHostId) ||
    remote(w.activeWorkspaceExecutionHostId) ||
    /^(?:ssh|runtime|paired|remote):/.test(workspace) ||
    !bots.some((b) => b.workspace === workspace && b.host === 'local')
  )
    return ''
  const tabs = w.unifiedTabs?.[workspace] || []
  const active = w.activeTabIdByWorktree?.[workspace]
  const tab = tabs.find((t) => t.id === active)
  if (remote(tab?.executionHostId)) return ''
  const chat = (t: Tab) => !remote(t.executionHostId) && (!t.contentType || t.contentType === 'agent-session')
  if (tab && chat(tab) && tab.entityId) return sessionId(tab.entityId)
  const exact = active?.match(/^structured-agent-session-(.+)$/)?.[1]
  if (!tab && exact) return exact
  if (tab?.contentType === 'room') return ''
  // An editor can have focus. Fall back only when the workspace has ONE
  // possible local conversation. Never choose the first of several running tabs.
  const ids = new Set(
    [...tabs.filter(chat).map((t) => t.entityId), ...(await agents(workspace))].filter(Boolean).map(sessionId)
  )
  return ids.size === 1 ? [...ids][0] : ''
}

type TurnRow = {
  windowTokens?: number
  usedTokens?: number
  cleared?: number
  sid: string
  input?: string
  epoch?: string | number
  ordinal?: number
  state?: string
  turn: string
  kind: string
  id: string
  value: string
  at: number
  end: number
  code: number | null
}
type Journal = {
  timeline: TimelineTurn[]
  periods: Period[]
  history: ItemTurn[]
  bindings: (TurnBinding & { turn: ItemTurn; others: string[] })[]
  foreignTurns: Set<string>
  received: Map<string, string>
  sent: Map<string, string>
  commands: Map<string, Evidence[]>
}
type TimelineTurn = {
  epoch: string | number
  tid: string
  wake?: SessionRound['wake']
  contextPct?: number
  cleared?: boolean
  input: string
  key: string
  received: string[]
  items: string[]
  round: ItemTurn
  missing: boolean
}
const unique = (a: string[]) => [...new Set(a.filter(Boolean))]
const one = (a: string[]) => (unique(a).length === 1 ? a.find(Boolean) : undefined)
const placeholders = (ids: string[]) => ids.map(() => '?').join(',')

type ItemNote = { uid: string; event?: string; to?: string }
function itemTurn(turn: TurnRow, notes: ItemNote[], shared: boolean): ItemTurn {
  const start = turn.at || 0
  const end = turn.end >= start ? turn.end : 0
  const state = turn.state
  const entry: ItemTurn = {
    start,
    end,
    state:
      state === 'interrupted' || state === 'failed' || state === 'completed' || state === 'running'
        ? state
        : end
          ? 'completed'
          : 'unknown',
    shared,
    events: []
  }
  for (const { event, to } of notes) {
    if (
      event === 'made' ||
      event === 'commented' ||
      event === 'linked' ||
      event === 'automation' ||
      event === 'edited' ||
      event === 'status'
    ) {
      if (!entry.events.includes(event)) entry.events.push(event)
      if (
        event === 'status' &&
        to &&
        ['working', 'needs_you', 'waiting', 'done', 'cancelled', 'canceled'].includes(to)
      )
        entry.status = to
    }
  }
  return entry
}
// Join by session, journal epoch and turn ID. Project only structured actions
// in the selected item or session, never the text of a conversation or note.
export function indexTurns(
  rows: TurnRow[],
  items: Candidate[],
  selected?: string,
  requests: Pick<RequestRow, 'id' | 'sender' | 'root' | 'item'>[] = []
): Journal {
  const timeline: TimelineTurn[] = [],
    periods: Period[] = [],
    bindings: Journal['bindings'] = [],
    received = new Map<string, string>(),
    sent = new Map<string, string>(),
    commands = new Map<string, Evidence[]>()
  const turns = new Map<string, TurnRow[]>()
  const known = new Map(items.map((i) => [i.id, i]))
  const target = selected && known.get(selected)
  const whole = target && target.sessionKind ? target.sid : ''
  const foreignTurns = new Set<string>()
  const outgoing = new Map<string, typeof requests>()
  for (const r of requests) if (r.root) append(outgoing, sessionId(r.root), r)
  for (const r of rows) {
    const key = JSON.stringify([r.sid, r.epoch, r.turn])
    if (!r.turn || (whole && r.sid !== whole)) continue
    if (!turns.has(key)) turns.set(key, [])
    turns.get(key)!.push(r)
  }
  const link = (map: Map<string, string>, msg: string, id: string) => {
    if (!/^msg_[\w-]+$/.test(msg)) return
    map.set(msg, map.has(msg) && map.get(msg) !== id ? '' : id)
  }
  for (const group of turns.values()) {
    const turn = group.find((r) => r.kind === 'turn')
    const notes = group
      .filter((r) => r.kind === 'bot-item-note')
      .sort((a, b) => (a.ordinal || 0) - (b.ordinal || 0))
      .flatMap((r): ItemNote[] => JSON.parse(r.value || '[]'))
    const ids = unique(notes.map((note) => note.uid))
    const inbox = turn ? JSON.parse(turn.value || '[]') : []
    if (selected && (turn || (whole ? ids.length : ids.includes(selected)))) {
      const row = turn || group.find((r) => r.kind === 'bot-item-note')!
      const window = turn?.windowTokens || 0,
        used = turn?.usedTokens || 0
      timeline.push({
        epoch: row.epoch ?? '',
        tid: turn?.turn || '',
        wake: !turn
          ? undefined
          : inbox.some((m: { ownerSourced?: boolean }) => m?.ownerSourced)
            ? 'item'
            : inbox.length
              ? 'bot'
              : turn.input
                ? 'user'
                : undefined,
        contextPct:
          window > 0 && used > 0 ? Math.min(100, Math.max(1, Math.round((100 * used) / window))) : undefined,
        cleared: !!turn?.cleared,
        input: turn?.input || '',
        key: turn?.id || '',
        received: unique(
          inbox
            .filter((m: { ownerSourced?: boolean }) => !m?.ownerSourced)
            .map((m: { messageId?: string }) => m?.messageId || '')
        ),
        items: ids,
        round: itemTurn(row, whole ? notes : notes.filter((n) => n.uid === selected), ids.length > 1),
        missing: !turn
      })
    }
    if (!turn || whole) continue
    if (selected && ids.length && !ids.includes(selected))
      foreignTurns.add(JSON.stringify([turn.sid, String(turn.epoch ?? ''), turn.turn]))
    // A turn can update several items. Its time and per-item actions are
    // attributable to each, but its mail and commands are not.
    if (selected && known.get(selected)?.sid === turn.sid && ids.includes(selected)) {
      const summary = itemTurn(
        turn,
        notes.filter((n) => n.uid === selected),
        ids.length > 1
      )
      bindings.push({
        turn: summary,
        sid: turn.sid,
        epoch: turn.epoch ?? '',
        tid: turn.turn,
        input: turn.input || '',
        others: ids.filter((uid) => uid !== selected),
        received: inbox.length === 1 && !inbox[0]?.ownerSourced ? inbox[0]?.messageId : undefined,
        at: summary.start,
        end: summary.end,
        shared: summary.shared
      })
    }
    const id = ids.length === 1 ? ids[0] : undefined
    if (!id || known.get(id)?.sid !== turn.sid) continue
    periods.push({ id, turn: turn.id, start: turn.at, end: turn.end || 0 })
    const sender = known.get(id)!.bot.replace(/^local\//, '')
    for (const input of unique([turn.input || '', turn.id])) {
      for (const r of outgoing.get(turn.sid + ':' + input) || [])
        if (r.sender === sender && (!r.item || r.item === id)) link(sent, r.id, id)
    }
    for (const r of group) {
      if (r.kind === 'turn') {
        for (const m of JSON.parse(r.value || '[]'))
          if (m?.messageId && !m.ownerSourced) link(received, m.messageId, id)
      }
      if (r.kind !== 'tool-call' || !r.value) continue
      const e = commandEvidence(r.value, r.code, 'journal_items · ' + r.at)
      if (e) {
        if (!commands.has(id)) commands.set(id, [])
        commands.get(id)!.push(e)
      }
    }
  }
  bindings.sort((a, b) => a.at - b.at || a.end - b.end)
  const history = bindings.map((b) => b.turn)
  return { periods, history, bindings, foreignTurns, received, sent, commands, timeline }
}
type MailRow = Mail & { item: string; sender: string; receiver: string }
type Details = { id: string; request: string; input: string; output: string }
type EventRow = { id: string; event: number; text: string; kind: string }

type DispatchRow = {
  id: string
  task_id: string
  run_id: string
  origin_ref: string
  creator_dispatch_id: string
  creator_orca_session_id: string
  assignee_orca_session_id: string
  retry_of_dispatch_id: string
  follow_up_of_dispatch_id: string
  for_message_id: string
  status: string
  title: string
  start: number
  end: number
}
type RequestRow = {
  id: string
  parentRequest?: string
  depth?: number
  root: string
  sender: string
  receiver: string
  purpose: 'question' | 'handoff'
  awaiting: number
  at: number
  item: string
  req: string
  srcSid: string
  dstSid: string
  fromName: string
  toName: string
  subject: string
  outcome: string
  endedAt: number
  recordedAt?: number
}
const hash20 = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 20)

// Open chats have their own read-only graph. Keep them out of item counts and draft scopes.
export function windowWorkflow(bot: { id: string; name: string }, tab: WorkflowWindow): Candidate | undefined {
  const sid = sessionId(tab.sid)
  if (!bot.id.startsWith('local/') || !sid || tab.terminal) return
  return {
    id: 'session:' + hash20(JSON.stringify([bot.id, sid])),
    sessionKind: tab.homeChat ? 'home' : 'chat',
    kind: 'chat',
    role: 'chat',
    bot: bot.id,
    owner: bot.name,
    sid,
    title: tab.title || '',
    uid: '',
    number: 0,
    start: 0,
    end: 0,
    status: 'unknown',
    version: 0
  }
}

// A handoff between chats of the same Bot changes items.chat_id. Only the
// original, explicitly recorded creation session can supply older history.
type EarlierSession = { sid: string; missing: number; journal: Journal }
function itemActivity(
  graph: Graph,
  item: Candidate,
  items: Candidate[],
  directory: Map<string, Bot>,
  requests: RequestRow[],
  current: Journal,
  previous?: EarlierSession
) {
  const activity: ItemActivity = { related: [], calls: [] }
  const rounds = previous
    ? current.bindings.concat(previous.journal.bindings).sort((a, b) => a.at - b.at || a.end - b.end)
    : current.bindings
  if (previous) {
    const { sid, missing } = previous
    activity.previous = { sid, missing, count: previous.journal.history.length }
    // Execution references were resolved against the current session alone.
    const numbers = new Map(rounds.map(({ turn }, i) => [turn, i + 1]))
    for (const entry of graph.trace?.entries || [])
      if (entry.round) entry.round = numbers.get(current.history[entry.round - 1])
    graph.turns = rounds.map((b) => (b.sid === sid ? { ...b.turn, sid } : b.turn))
  }

  const shared = new Map<string, number[]>()
  const inputs = new Map<string, number>()
  const receipts = new Map<string, number>()
  const bind = (map: Map<string, number>, key: string, round: number) =>
    map.set(key, map.has(key) && map.get(key) !== round ? 0 : round)
  for (const [i, b] of rounds.entries()) {
    for (const id of b.others) append(shared, id, i + 1)
    // Invalidate a key reused across epochs, even if one turn is exclusive.
    if (b.input) bind(inputs, b.sid + ':' + b.input, b.shared ? i + 1 : 0)
    if (b.received) bind(receipts, b.received, b.shared ? i + 1 : 0)
  }
  const chains = new Map<string, string>()
  for (const c of items) {
    if (c.rootKey && c.role === 'chat') chains.set(c.rootKey, c.id)
    const common = shared.get(c.id)
    if (common && c.role === 'item' && c.bot === item.bot)
      activity.related.push({ id: c.id, number: c.number, title: c.title, rounds: common })
  }
  activity.related.sort((a, b) => b.rounds.length - a.rounds.length || a.number - b.number)
  // A shared turn is not evidence that the request belonged to this item.
  // Offer only a link to its independent chat workflow. No captions, raw
  // message IDs, prompts, results or scopes pass from that chat to this item.
  const owner = item.bot.replace(/^local\//, '')
  for (const r of requests) {
    const workflow = chains.get(r.root)
    if (!workflow || r.item || r.sender === r.receiver || !/^msg_[\w-]{1,100}$/.test(r.id)) continue
    const incoming = r.receiver === owner
    if (!incoming && (r.sender !== owner || r.parentRequest || (r.depth || 0) > 1)) continue
    const round = incoming ? receipts.get(r.id) : inputs.get(sessionId(r.root))
    const peer = directory.get(incoming ? r.sender : r.receiver)
    const sid = incoming ? r.dstSid : r.srcSid
    if (!round || !peer || (sid && sid !== rounds[round - 1].sid)) continue
    activity.calls.push({
      workflow,
      ref: hash20(r.id),
      peer: peer.id,
      name: peer.name,
      incoming,
      kind: r.purpose,
      at: r.at,
      round
    })
  }
  if (
    previous ||
    activity.related.length ||
    activity.calls.length ||
    current.history.some((t) => t.events.includes('made'))
  )
    graph.activity = activity
}
const rework = (text: string) => /返修|退修|返工|重做|修訂|rework|revision|reject/i.test(text)
const firstRequest = (rows: RequestRow[]) =>
  rows.find((r) => !r.parentRequest && (r.depth ?? 0) <= 1) || rows[0]
function requestWindow(rows: RequestRow[], now: number) {
  const latest = (r: RequestRow) => Math.max(r.at || 0, r.endedAt || 0)
  // Age each open request independently. A new reply to another request must
  // not make an old unanswered question active again.
  const recent = (r: RequestRow) => latest(r) > 0 && now - latest(r) < 24 * 3600_000
  const status = rows.some((r) => r.awaiting === 1 || (!r.outcome && recent(r)))
    ? 'working'
    : rows.some((r) => r.outcome === 'unanswered' && recent(r))
      ? 'waiting'
      : rows.some((r) => r.outcome === 'unanswered')
        ? 'unanswered'
        : rows.some((r) => !r.outcome)
          ? 'inactive'
          : 'done'
  return {
    status,
    start: rows[0].at,
    end:
      status === 'working' || status === 'waiting' ? 0 : rows.reduce((end, r) => Math.max(end, latest(r)), 0)
  }
}
function requestTitle(r: RequestRow, fallback: string, parentTitle?: string) {
  const lines = r.req
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  const subject = r.subject.trim() || lines[0]
  const specific =
    parentTitle && subject?.slice(0, 120) === parentTitle
      ? lines.find((line) => line.slice(0, 120) !== parentTitle && line !== '[REDACTED]')
      : ''
  return clean(specific || subject || r.toName || fallback, 120)
}
function append<T>(map: Map<string, T[]>, key: string, row: T) {
  if (!key) return
  if (!map.has(key)) map.set(key, [])
  map.get(key)!.push(row)
}

// SQLite commits can be visible in the WAL long before a checkpoint touches the database.
async function databaseVersion(file: string) {
  const versions = await Promise.all(
    [file, file + '-wal'].map((path) =>
      stat(path, { bigint: true }).then(
        (s) => [s.ino, s.size, s.mtimeNs].join('/'),
        () => ''
      )
    )
  )
  return versions.join(':')
}

export function workflowData(root = orcaDataDir(), querySqlite = readSqlite, clock = Date.now) {
  const file = (name: string) => join(root, name)
  const bot = file('bot-items.sqlite'),
    orch = file('orchestration.db'),
    agent = file('agent-session-domain.db')
  const receiptDir = file('bot-attendance-receipts')
  async function profile(profileFile?: string) {
    const db = profileFile ?? (await profileStateFile(root))
    if (!db) throw Error('profile')
    const rows = await querySqlite<{ domain: string; payload: string }>(
      db,
      "SELECT domain,payload FROM profile_state_documents WHERE domain IN ('bots','botsNewerAgents','workspaceSession') ORDER BY domain"
    )
    const bots = new Map<string, Bot>()
    let workspace: Workspace = {}
    for (const r of rows) {
      const data = JSON.parse(r.payload)
      if (r.domain === 'workspaceSession') workspace = data || {}
      else if (Array.isArray(data))
        for (const b of data)
          if (b?.id)
            bots.set(b.id, {
              id: b.id,
              name: clean(b.name),
              workspace: b.folderWorkspaceId ? 'folder:' + b.folderWorkspaceId : '',
              host: b.hostId
            })
    }
    return { workspace, bots: [...bots.values()] }
  }
  async function focus(ctx: Context, agents: (id: string) => Promise<string[]>) {
    const { workspace, bots } = await profile()
    const id = await focusedChat(workspace, ctx, bots, agents)
    if (!id) {
      // The standalone dashboard is itself an editor. Offer open local chats
      // for explicit selection when no chat owns focus. Never jump implicitly.
      const key = ctx?.workspaceId || workspace.activeWorkspaceKey || workspace.activeWorktreeId
      const active =
        key && workspace.unifiedTabs?.[key]?.find((t) => t.id === workspace.activeTabIdByWorktree?.[key])
      if (
        remote(ctx?.hostId) ||
        remote(ctx?.executionHostId) ||
        remote(workspace.activeWorkspaceExecutionHostId) ||
        (key && /^(?:ssh|runtime|paired|remote):/.test(key)) ||
        (active && remote(active.executionHostId)) ||
        bots.some((b) => b.workspace === key && remote(b.host))
      )
        return ''
      const local = bots.filter((b) => b.host === 'local' && b.workspace)
      const scope = local.some((b) => b.workspace === key) ? local.filter((b) => b.workspace === key) : local
      return unique(
        scope.flatMap((b) =>
          (workspace.unifiedTabs?.[b.workspace] || [])
            .filter((t) => t.contentType === 'agent-session' && !remote(t.executionHostId))
            .map((t) => sessionId(t.entityId))
        )
      )
    }
    const [record] = await querySqlite<{ workspace: string; host: string }>(
      agent,
      `
     SELECT j.workspace_id workspace, coalesce(r.record_json->>'$.location.executionHostId',r.record_json->>'$.hostId') host
     FROM journal_chat_state j JOIN agent_session_records r USING(session_id) WHERE j.session_id=?`,
      [id]
    ).catch(() => [])
    return record &&
      !remote(record.host) &&
      record.workspace === (ctx?.workspaceId || workspace.activeWorkspaceKey || workspace.activeWorktreeId)
      ? id
      : ''
  }
  async function orchestration(gaps: string[]) {
    // Keep the schema probe in the dispatch read, including when the table is empty.
    // Older databases lack creator_orca_session_id and for_message_id.
    const schema = `SELECT group_concat(name) tables FROM sqlite_schema WHERE type='table'
      AND name IN ('messages','bot_requests','bot_request_outcomes','peer_mail_messages','runs',
        'message_dispatch_provenance')`
    const rows = await querySqlite<DispatchRow & { tables: string }>(
      orch,
      `
      SELECT s.tables,d.*,t.task_title title,unixepoch(d.dispatched_at)*1000 start,
        coalesce(unixepoch(d.completed_at)*1000,0) end
      FROM (${schema}) s LEFT JOIN dispatch_contexts d
        ON d.host_scope IS NULL OR d.host_scope->>'$.kind'='local'
      LEFT JOIN tasks t ON t.id=d.task_id ORDER BY d.dispatched_at,d.id`
    ).catch(async () => {
      gaps.push('dispatch_contexts')
      return querySqlite<DispatchRow & { tables: string }>(orch, schema).catch(() => [])
    })
    const tables = new Set(rows[0]?.tables?.split(','))
    const dispatches = rows.filter((d) => d.id)
    for (const d of dispatches) {
      d.title = clean(d.title)
      d.creator_orca_session_id = sessionId(d.creator_orca_session_id || '')
      d.assignee_orca_session_id = sessionId(d.assignee_orca_session_id || '')
    }
    const hasMail = tables.has('messages'),
      outcomes = tables.has('bot_request_outcomes')
    const localMail = (id: string) =>
      tables.has('peer_mail_messages')
        ? `NOT EXISTS(SELECT 1 FROM peer_mail_messages pm WHERE pm.message_id=${id})`
        : '1'
    const requests = tables.has('bot_requests')
      ? await querySqlite<RequestRow>(
          orch,
          `
      SELECT b.message_id id,b.root_key root,b.from_bot_id sender,b.to_bot_id receiver,
        b.purpose,b.awaiting,b.depth,unixepoch(b.created_at)*1000 at,b.record->>'$.item' item,
        b.record->>'$.answersRequest' parentRequest,
        b.record->>'$.request' req,b.record->>'$.group.sourceSessionId' srcSid,
        b.record->>'$.group.targetSessionId' dstSid,b.record->>'$.fromBotName' fromName,
        b.record->>'$.toBotName' toName,${hasMail ? 'm.subject' : 'NULL'} subject,
        ${outcomes ? 'o.outcome,unixepoch(o.ended_at)*1000' : 'NULL outcome,NULL'} endedAt
      FROM bot_requests b
      ${hasMail ? 'LEFT JOIN messages m ON m.id=b.message_id' : ''}
      ${outcomes ? 'LEFT JOIN bot_request_outcomes o ON o.message_id=b.message_id' : ''}
      WHERE b.purpose IN ('handoff','question') AND ${localMail('b.message_id')}
      ORDER BY b.created_at,b.depth,b.message_id`
        ).catch(() => [])
      : []
    const groups = new Map<string, RequestRow[]>()
    if (outcomes && requests.length) {
      // ended_at can mark the end of a handoff long after its answer.
      // Older Orca versions only recorded that later time.
      const outcomesAt = await querySqlite<{ id: string; at: number }>(
        orch,
        'SELECT message_id id,unixepoch(recorded_at)*1000 at FROM bot_request_outcomes'
      ).catch(() => [])
      const recorded = new Map(outcomesAt.map((r) => [r.id, r.at]))
      for (const r of requests) r.recordedAt = recorded.get(r.id)
    }
    for (const r of requests) {
      r.req = clean(r.req, 400)
      r.subject = clean(r.subject, 512)
      r.fromName = clean(r.fromName)
      r.toName = clean(r.toName)
      r.srcSid = sessionId(r.srcSid || '')
      r.dstSid = sessionId(r.dstSid || '')
      append(groups, r.root, r)
    }
    return { tables, dispatches, groups, requests, localMail }
  }

  async function catalog(profileFile?: string) {
    const gaps: string[] = []
    const now = clock()
    const [{ bots }, raw, history] = await Promise.all([
      profile(profileFile),
      querySqlite<Candidate>(
        bot,
        `SELECT uid id,uid,number,title,owner_bot_id bot,chat_id sid,
        created_at start,coalesce(closed_at,0) end,status,version FROM items ORDER BY created_at DESC`
      ).catch(() => {
        gaps.push('items')
        return []
      }),
      orchestration(gaps)
    ])
    const { dispatches, groups, tables } = history
    const local = bots.filter((b) => b.host === 'local')
    const owners = new Map(local.map((b) => [b.id, b.name]))
    const sessions = new Map<string, string[]>()
    const items: Candidate[] = []
    for (const r of raw) {
      if (!owners.has(r.bot)) continue
      const sid = sessionId(r.sid || '')
      append(sessions, sid, r.bot)
      items.push({
        ...r,
        kind: 'item',
        role: 'item',
        title: clean(r.title),
        sid,
        owner: owners.get(r.bot)!,
        bot: 'local/' + r.bot
      })
    }
    const byId = new Map(items.map((i) => [i.id, i]))
    const itemFor = (d: DispatchRow) =>
      d.origin_ref?.startsWith('bot-item:') ? byId.get(d.origin_ref.slice(9)) : undefined
    const itemMail = new Map<string, Candidate>()
    for (const d of dispatches) {
      const item = itemFor(d)
      if (item && d.for_message_id) itemMail.set(d.for_message_id, item)
    }
    const chainMail = new Map<string, Candidate>()
    const participants = new Map<string, Candidate[]>()
    for (const [rootKey, rows] of groups) {
      const first = firstRequest(rows)
      const linked = rows.map((r) => byId.get(r.item) || itemMail.get(r.id)).find(Boolean)
      if (linked) {
        for (const r of rows) chainMail.set(r.id, linked)
        continue
      }
      const owner = owners.has(first.sender) ? first.sender : first.receiver
      if (!owners.has(owner)) continue
      const chain: Candidate = {
        id: 'chain_' + hash20(rootKey),
        uid: '',
        number: 0,
        version: 1,
        kind: 'chat',
        role: 'chat',
        rootKey,
        purpose: rows.some((r) => r.purpose === 'handoff') ? 'handoff' : 'question',
        bot: 'local/' + owner,
        owner: owners.get(owner)!,
        title: requestTitle(first, owners.get(first.receiver) || owners.get(owner)!),
        sid: first.srcSid || sessionId(rootKey).split(':')[0],
        ...requestWindow(rows, now)
      }
      items.push(chain)
      for (const r of rows) chainMail.set(r.id, chain)
      for (const sid of unique([chain.sid, ...rows.flatMap((r) => [r.srcSid, r.dstSid])]))
        append(participants, sid, chain)
    }

    const contexts = new Map(dispatches.map((d) => [d.id, d]))
    const roots = dispatches.filter(
      (d) => !itemFor(d) && !contexts.has(d.creator_dispatch_id) && !chainMail.has(d.for_message_id)
    )
    const runs = new Map<string, string>()
    if (roots.length && tables.has('runs')) {
      const coordinators = await querySqlite<{ id: string; sid: string }>(
        orch,
        `SELECT id,coordinator_orca_session_id sid FROM runs WHERE id IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(unique(roots.map((d) => d.run_id)))]
      ).catch(() => [])
      for (const r of coordinators) if (r.sid) runs.set(r.id, sessionId(r.sid))
    }
    const unknown = unique(
      roots.flatMap((d) => [d.creator_orca_session_id, runs.get(d.run_id) || ''])
    ).filter((sid) => !sessions.has(sid))
    if (unknown.length) {
      const records = await querySqlite<{ sid: string; workspace: string }>(
        agent,
        `
        SELECT session_id sid,record_json->>'$.location.workspaceId' workspace FROM agent_session_records
        WHERE session_id IN (SELECT value FROM json_each(?))
          AND coalesce(record_json->>'$.location.executionHostId',record_json->>'$.hostId','local')='local'`,
        [JSON.stringify(unknown)]
      ).catch(() => [])
      for (const r of records)
        for (const b of local) if (r.workspace && b.workspace === r.workspace) append(sessions, r.sid, b.id)
    }
    const wrappers = new Map<string, Candidate>()
    const workerRoots = new Map<string, Candidate>()
    const resolving = new Set<string>()
    function rootFor(d: DispatchRow): Candidate | undefined {
      if (workerRoots.has(d.id)) return workerRoots.get(d.id)
      if (resolving.has(d.id)) return
      resolving.add(d.id)
      const parent = contexts.get(d.creator_dispatch_id)
      const coordinator = runs.get(d.run_id) || ''
      const sid = d.creator_orca_session_id || coordinator
      let base = itemFor(d) || (parent && rootFor(parent)) || chainMail.get(d.for_message_id)
      if (!base && !parent && sid) {
        // An explicit message or parent wins. Never guess between overlapping chains.
        const windows = (participants.get(sid) || []).filter(
          (c) => c.start <= d.start && (!c.end || c.end >= d.start)
        )
        if (!d.for_message_id && windows.length === 1) base = windows[0]
        const owner = one(sessions.get(sid) || []) || one(sessions.get(coordinator) || [])
        if (!base && owner) {
          const key = sid + '|' + (d.run_id || d.id)
          base = wrappers.get(key)
          if (!base) {
            base = {
              id: 'chat_' + hash20(key),
              uid: '',
              number: 0,
              version: 1,
              kind: 'chat',
              role: 'chat',
              purpose: 'dispatch',
              sid,
              bot: 'local/' + owner,
              owner: owners.get(owner)!,
              title: clean(d.title, 120),
              start: d.start,
              end: 0,
              status: 'done',
              run: d.run_id
            }
            wrappers.set(key, base)
            items.push(base)
          }
        }
      }
      if (base) workerRoots.set(d.id, base)
      return base
    }
    for (const d of dispatches) rootFor(d)
    for (const d of dispatches) {
      const base = workerRoots.get(d.id)
      if (!base) continue
      if (base.purpose === 'dispatch') {
        base.start = Math.min(base.start, d.start)
        if (!d.end && !/done|failed|completed|cancel/.test(d.status))
          base.status = d.status === 'waiting' && base.status !== 'working' ? 'waiting' : 'working'
        base.end = base.status === 'done' ? Math.max(base.end, d.end || d.start) : 0
      }
      const sid = d.assignee_orca_session_id
      items.push({
        id: d.id,
        dispatch: d.id,
        role: 'worker',
        kind: base.kind,
        uid: base.uid,
        number: base.number,
        version: base.version,
        bot: base.bot,
        owner: sid || d.id,
        sid,
        task: d.task_id,
        run: d.run_id,
        retry: d.retry_of_dispatch_id || d.follow_up_of_dispatch_id,
        status: d.status,
        title: d.title || base.title,
        start: d.start,
        end: d.end,
        parent: workerRoots.get(d.creator_dispatch_id) === base ? d.creator_dispatch_id : base.id
      })
    }
    return { items, bots, gaps, history, participants, workerRoots, contexts, now }
  }
  async function journal(
    sids: string[],
    items: Candidate[],
    tools: boolean,
    gaps: string[],
    selected?: string,
    requests: RequestRow[] = []
  ) {
    if (!sids.length) return indexTurns([], [])
    const list = placeholders(sids)
    const hasClear =
      selected &&
      (
        await querySqlite(
          agent,
          "SELECT 1 FROM pragma_table_info('journal_items') WHERE name='context_clear'"
        ).catch(() => [])
      ).length
    const counts = ['inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens'].map(
      (field) => {
        const value = `j.payload_json->>'$.body.contextUsage.used.usage.${field}'`
        return `CASE WHEN typeof(${value})='integer' AND (${value})>=0 THEN ${value} WHEN (${value}) IS NULL THEN 0 END`
      }
    )
    const usage = selected
      ? `CASE WHEN typeof(j.payload_json->>'$.body.contextUsage.window.tokens')='integer'
            THEN j.payload_json->>'$.body.contextUsage.window.tokens' END windowTokens,
            ${counts.join(' + ')} usedTokens,
            (${hasClear ? 'coalesce(j.context_clear,0) OR ' : ''}coalesce(j.payload_json->>'$.body.contextClear',0)) cleared`
      : 'NULL windowTokens,NULL usedTokens,NULL cleared'
    const rows = await querySqlite<TurnRow>(
      agent,
      `
     SELECT j.session_id sid, j.item_id turn, j.kind, j.epoch||'/'||j.ordinal id,
        j.epoch, j.ordinal, j.payload_json->>'$.body.state' state, j.payload_json->>'$.body.userItemId' input,
        (SELECT json_group_array(json_object('messageId',inbox.value->>'$.messageId',
          'ownerSourced',inbox.value->>'$.ownerSourced'))
          FROM json_each(u.payload_json,'$.body.from.orchestration.messages') inbox) value,
        coalesce(j.payload_json->>'$.body.startedAt',j.payload_json->>'$.observedAt') at,
        j.payload_json->>'$.body.completedAt' end,null code, ${usage}
     FROM journal_items j LEFT JOIN journal_items u ON j.session_id=u.session_id AND j.epoch=u.epoch
        AND u.item_id=j.payload_json->>'$.body.userItemId' AND u.hidden=0
     WHERE j.session_id IN (${list}) AND j.kind='turn' AND j.hidden=0
     UNION ALL SELECT session_id,${selected ? effectiveTurn : 'turn_item_id'},kind,item_id,epoch,ordinal,NULL,NULL,
        CASE WHEN kind='bot-item-note' THEN
          (SELECT json_group_array(json_object('uid',note.value->>'$.uid',
            'event',CASE WHEN note.value->>'$.event'='linked' AND EXISTS(
              SELECT 1 FROM json_each(note.value,'$.refs') ref WHERE ref.value LIKE 'automation:%'
            ) THEN 'automation' ELSE note.value->>'$.event' END,
            'to',note.value->>'$.to')) FROM json_each(payload_json,'$.body.entries') note)
          ELSE substr(payload_json->>'$.body.input.command',1,4096) END,
        payload_json->>'$.observedAt',null,payload_json->>'$.body.exitCode',null,null,null
     FROM journal_items n WHERE session_id IN (${list}) AND hidden=0 AND kind IN ('bot-item-note'${tools ? ",'tool-call'" : ''})
       AND NOT EXISTS (SELECT 1 FROM journal_items h WHERE h.session_id=n.session_id AND h.epoch=n.epoch
         AND h.item_id=n.turn_item_id AND h.kind='turn' AND h.hidden<>0)`,
      [...sids, ...sids]
    ).catch(() => {
      gaps.push('journal_items')
      return []
    })
    return indexTurns(rows, items, selected, requests)
  }
  async function creationSession(
    item: Candidate,
    workspace: string,
    gaps: string[]
  ): Promise<EarlierSession | undefined> {
    if (!workspace || !item.sid) return
    const rows = await querySqlite<{ sid: string; missing: number }>(
      agent,
      `SELECT n.session_id sid,
        count(DISTINCT CASE WHEN t.item_id IS NULL THEN n.epoch||'/'||n.turn_item_id END) missing
      FROM agent_session_records a JOIN journal_items n ON n.session_id=a.session_id
        JOIN json_each(n.payload_json,'$.body.entries') note
        LEFT JOIN journal_items t ON t.session_id=n.session_id AND t.epoch=n.epoch AND t.item_id=n.turn_item_id
      WHERE a.record_json->>'$.location.workspaceId'=?
        AND coalesce(a.record_json->>'$.location.executionHostId',a.record_json->>'$.hostId','local')='local'
        AND n.kind='bot-item-note' AND n.hidden=0 AND n.turn_item_id<>''
        AND note.value->>'$.uid'=? AND (t.item_id IS NULL OR (t.kind='turn' AND t.hidden=0))
      GROUP BY n.session_id HAVING max(note.value->>'$.event'='made')=1`,
      [workspace, item.uid]
    ).catch(() => {
      gaps.push('journal_items')
      return []
    })
    if (rows.length !== 1 || !rows[0].sid || rows[0].sid === item.sid) return
    const { sid, missing } = rows[0]
    // Keep the historical session out of message, tool and draft resolution.
    const history = await journal([sid], [{ ...item, sid }], false, gaps, item.uid)
    return { sid, missing, journal: history }
  }
  // Keep just one short-lived catalog and journal across adjacent label batches.
  // New turns invalidate their journal without forcing another directory scan.
  let recent:
    | {
        at: number
        stamp: string
        catalog: ReturnType<typeof catalog>
        journal?: { key: string; value: ReturnType<typeof journal> }
      }
    | undefined
  async function cachedCatalog() {
    const db = await profileStateFile(root)
    if (!db) throw Error('profile')
    const [owners, tasks, dispatches] = await Promise.all([db, bot, orch].map(databaseVersion))
    const stamp = [db, owners, tasks, dispatches].join('|')
    const at = clock()
    if (!recent || recent.stamp !== stamp || at < recent.at || at - recent.at >= 2000)
      recent = { at, stamp, catalog: catalog(db) }
    const index = recent
    try {
      const data = await index.catalog
      if (data.gaps.length && recent === index) recent = undefined
      return { index, ...data }
    } catch (error) {
      if (recent === index) recent = undefined
      throw error
    }
  }
  async function list(): Promise<WorkflowCatalog> {
    const { bots, items } = await cachedCatalog()
    return buildWorkflowCatalog(bots, items)
  }
  async function match(targets: Target[]) {
    const [{ index, items, participants, gaps }, turns] = await Promise.all([
      cachedCatalog(),
      databaseVersion(agent)
    ])
    try {
      const sids = unique(
        targets.filter((t) => t.start || t.turn).map((t) => sessionId(t.sid || t.chatId))
      ).sort()
      const key = JSON.stringify([turns, sids])
      if (index.journal?.key !== key) index.journal = { key, value: journal(sids, items, false, gaps) }
      const { periods } = await index.journal.value
      if (gaps.length && recent === index) recent = undefined
      return targets.map((t) => {
        const sid = sessionId(t.sid || t.chatId)
        const peers = participants.get(sid)?.filter((c) => c.sid !== sid) || []
        if (!peers.length) return associate(items, t, periods)
        const aliases = peers.map((c) => ({ ...c, sid }))
        const match = associate([...items, ...aliases], t, periods)
        return { ...match, choices: match.choices.map((c) => peers.find((p) => p.id === c.id) || c) }
      })
    } catch (error) {
      if (recent === index) recent = undefined
      throw error
    }
  }
  async function message(id: string) {
    if (!/^msg_[\w-]{1,100}$/.test(id)) return letter()
    try {
      const [row] = await querySqlite<{ body: string; payload: string; delivered: string }>(
        orch,
        'SELECT body,payload,delivered_at delivered FROM messages WHERE id=?',
        [id]
      )
      return letter(row)
    } catch {
      return letter()
    }
  }

  async function taskDetails(tasks: string[]) {
    if (!tasks.length) return []
    return querySqlite<Details>(
      orch,
      `SELECT id,spec request,deps input,result output
      FROM tasks WHERE id IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(tasks)]
    ).catch(() => [])
  }
  type Catalog = Awaited<ReturnType<typeof catalog>>
  // The chat that made the item and the chat that owns it now can differ.
  // Resolve them by actor/session IDs and local workspace, never by title.
  async function sessionLog(
    g: Graph,
    data: Catalog,
    base: Candidate,
    main?: Journal,
    earlier?: EarlierSession
  ) {
    const local = new Map(data.bots.filter((b) => b.host === 'local' && b.workspace).map((b) => [b.id, b]))
    const owner = base.bot.replace(/^local\//, '')
    const events =
      base.uid && !base.dispatch
        ? await querySqlite<{ bot: string; sid: string; made: number }>(
            bot,
            `SELECT actor->>'$.botId' bot,actor->>'$.chatId' sid,max(kind='made') made
           FROM item_events WHERE item_uid=? AND actor->>'$.kind'='bot'
             AND actor->>'$.chatId' IS NOT NULL GROUP BY 1,2 ORDER BY min(id)`,
            [base.uid]
          ).catch(() => [])
        : []
    const maker = events.filter((e) => e.made)
    const creator =
      maker.length === 1
        ? sessionId(maker[0].sid)
        : earlier?.sid || (main?.timeline.some((t) => t.round.events.includes('made')) ? base.sid : '')
    const actors = new Map<string, string>()
    if (creator) actors.set(creator, maker[0]?.bot || owner)
    for (const e of events) if (e.bot === owner && e.sid) actors.set(sessionId(e.sid), e.bot)
    if (base.sid) actors.set(base.sid, owner)
    const origin = g.nodes.find((n) => n.id === g.origin)
    const wanted = unique([...actors.keys(), origin?.sid || ''])
    if (!wanted.length || !local.size) return
    const records = await querySqlite<{ sid: string; workspace: string; title: string; start: number }>(
      agent,
      `SELECT session_id sid, record_json->>'$.location.workspaceId' workspace,
         record_json->>'$.conversationName' title, record_json->>'$.createdAt' start
       FROM agent_session_records WHERE session_id IN (SELECT value FROM json_each(?))
         AND coalesce(record_json->>'$.location.executionHostId',record_json->>'$.hostId','local')='local'`,
      [JSON.stringify(wanted)]
    )
    const sessions: SessionHistory[] = []
    const timelines: TimelineTurn[][] = []
    const numbers = new Map(data.items.filter((c) => c.role === 'item').map((c) => [c.uid, c.number]))
    for (const [sid, id] of actors) {
      const bot = local.get(id)
      const info = records.find((r) => r.sid === sid && r.workspace === bot?.workspace)
      if (!bot || !info) continue
      const log =
        (base.sid === sid ? main : earlier?.sid === sid ? earlier.journal : undefined) ||
        (await journal([sid], [{ ...base, sid }], false, g.gaps, base.uid || base.id))
      const timeline = log.timeline.sort((a, b) => (a.round.start || Infinity) - (b.round.start || Infinity))
      let previousEpoch: string | number | undefined
      const rounds: SessionRound[] = timeline.map((t) => {
        const reset = !t.missing && previousEpoch != null && previousEpoch !== t.epoch
        if (!t.missing) previousEpoch = t.epoch
        return {
          ...t.round,
          wake: t.wake,
          contextPct: t.contextPct,
          contextCleared: t.cleared || reset || undefined,
          items: t.items.flatMap((i) => numbers.get(i) || []),
          received: t.received.length,
          ...(t.missing && { missing: true })
        }
      })
      sessions.push({
        sid,
        bot: 'local/' + id,
        owner: bot.name,
        title: clean(info.title),
        start: info.start || 0,
        creator: !!creator && creator === sid,
        current: sid === base.sid,
        rounds
      })
      timelines.push(timeline)
    }
    if (!sessions.length) return
    const originOwner = origin?.bot && local.get(origin.bot.replace(/^local\//, ''))
    const upstream =
      originOwner && records.find((r) => r.sid === origin?.sid && r.workspace === originOwner.workspace)
    g.log = { sessions, calls: [] }
    if (origin && upstream && !sessions.some((s) => s.sid === origin.sid))
      g.log.origin = { sid: origin.sid, bot: origin.bot, owner: origin.owner, title: clean(upstream.title) }
    await attachSessionCalls(g, {
      query: querySqlite,
      agent,
      orch,
      local,
      timelines,
      requests: data.history.requests,
      dispatches: data.history.dispatches,
      items: data.items,
      base,
      message,
      hasMail: data.history.tables.has('messages'),
      provenance: data.history.tables.has('message_dispatch_provenance'),
      localMail: data.history.localMail
    })
  }
  async function chatGraph(data: Catalog, selected: string, root: Candidate): Promise<Graph> {
    const { history, items, bots, gaps, workerRoots, contexts } = data
    const { groups, tables, localMail } = history
    const rows = groups.get(root.rootKey || '') || []
    const workers = items.filter((w) => workerRoots.get(w.id) === root)
    const workerIds = workers.map((w) => w.id)
    const dispatchMail = new Map<string, string>()
    for (const w of workers) {
      const message = contexts.get(w.id)?.for_message_id
      if (message) dispatchMail.set(message, w.id)
    }
    const ids = unique([...rows.map((r) => r.id), ...dispatchMail.keys()])
    const provenance = tables.has('message_dispatch_provenance')
    const dispatch = provenance
      ? "coalesce(p.dispatch_id,m.payload->>'$.dispatchId')"
      : "m.payload->>'$.dispatchId'"
    const [mail, tasks, files] = await Promise.all([
      tables.has('messages')
        ? querySqlite<Mail>(
            orch,
            `
        SELECT m.id,m.type,m.subject,coalesce(m.reply_to,'') reply,unixepoch(m.created_at)*1000 at,
          m.run_id run,${dispatch} dispatch,coalesce(${provenance ? 'p.task_id,' : ''}m.payload->>'$.taskId','') task
        FROM messages m
        ${provenance ? 'LEFT JOIN message_dispatch_provenance p ON p.message_id=m.id' : ''}
        WHERE ${localMail('m.id')} AND (m.id IN (SELECT value FROM json_each(?))
          OR m.reply_to IN (SELECT value FROM json_each(?))
          OR ${dispatch} IN (SELECT value FROM json_each(?)))
        ORDER BY m.created_at,m.sequence`,
            [JSON.stringify(ids), JSON.stringify(ids), JSON.stringify(workerIds)]
          ).catch(() => {
            gaps.push('messages')
            return []
          })
        : [],
      taskDetails(unique(workers.map((n) => n.task || ''))),
      receipts(receiptDir)
    ])
    if (files.rejected) gaps.push('JSON × ' + files.rejected)
    const nodes: NodeData[] = [],
      edges: Edge[] = [],
      messages: Mail[] = []
    function add(n: Candidate, source: string, request = '', detail?: Details) {
      const evidence = files.records.filter((r) => r.id === n.id).map((r) => r.evidence)
      if (!evidence.length) evidence.push({ source: 'unknown', ref: '—', result: 'unknown', rules: [] })
      nodes.push({
        ...n,
        source,
        evidence,
        request: clean(detail?.request || request, 1600),
        input: clean(detail?.input, 750),
        output: clean(detail?.output, 750)
      })
    }
    const first = firstRequest(rows)
    add(root, rows.length ? 'bot_requests' : 'dispatch_contexts', first?.req)
    const sender = first?.sender
    const botNode = (id: string) => (id === sender || !id ? root.id : root.id + '_b_' + id)
    const directory = new Map(bots.filter((b) => b.host === 'local').map((b) => [b.id, b.name]))
    const participants = unique(rows.flatMap((r) => [r.sender, r.receiver]))
    for (const id of participants) {
      if (id === sender) continue
      const incoming = rows.filter((r) => r.receiver === id)
      const first = incoming[0] || rows.find((r) => r.sender === id)!
      const outgoing = rows.find((r) => r.sender === id)
      add(
        {
          id: botNode(id),
          uid: '',
          number: 0,
          version: 1,
          kind: 'chat',
          role: 'peer',
          bot: directory.has(id) ? 'local/' + id : '',
          owner: directory.get(id) || incoming[0]?.toName || outgoing?.fromName || clean(id),
          sid: incoming.find((r) => r.dstSid)?.dstSid || outgoing?.srcSid || '',
          title: requestTitle(first, directory.get(id) || root.title, root.title),
          ...requestWindow(incoming.length ? incoming : [first], data.now)
        },
        'bot_requests · ' + first.id,
        incoming[0]?.req
      )
    }
    const hops = new Map<string, Edge>()
    const index = new Map(mail.map((m) => [m.id, m]))
    for (const r of rows) {
      const hop: Edge = {
        id: r.id,
        ref: hash20(r.id),
        from: botNode(r.sender),
        to: botNode(r.receiver),
        kind: rework(r.subject + ' ' + r.req) ? 'rework' : r.purpose,
        at: r.at || index.get(r.id)?.at || 0,
        summary: clean(r.req.trim() || r.subject, 400),
        ...((r.outcome === 'answered' ||
          r.outcome === 'unanswered' ||
          r.outcome === 'posted' ||
          r.outcome === 'dropped') && { outcome: r.outcome }),
        ...(index.has(r.id) && { mail: r.id })
      }
      hops.set(r.id, hop)
      edges.push(hop)
    }
    const byWorker = new Map<string, Candidate>()
    for (const w of workers) {
      const d = contexts.get(w.id)!
      const hop = hops.get(d.for_message_id)
      if (w.parent === root.id) {
        const creator = d.creator_orca_session_id
        w.parent =
          (creator && nodes.find((n) => n.role !== 'worker' && n.sid === creator)?.id) || hop?.to || root.id
      }
      add(
        w,
        'dispatch_contexts · ' + w.id,
        '',
        tasks.find((t) => t.id === w.task)
      )
      byWorker.set(w.id, w)
      const retry = w.retry && workerIds.includes(w.retry)
      edges.push({
        id: w.id,
        from: retry ? w.retry! : w.parent!,
        to: w.id,
        at: w.start,
        kind: retry ? 'rework' : 'dispatch'
      })
    }
    for (const m of mail) {
      const reply = hops.get(m.reply)
      const context = m.dispatch || dispatchMail.get(m.id) || dispatchMail.get(m.reply)
      const worker = context && byWorker.get(context)
      let edge = hops.get(m.id)
      if (!edge && reply && m.type !== 'worker_done') {
        edge = { id: m.id, from: reply.to, to: reply.from, kind: 'reply', mail: m.id, at: m.at }
        edges.push(edge)
      } else if (!edge && worker && (!m.task || worker.task === m.task) && (!m.run || worker.run === m.run)) {
        const done = m.type === 'worker_done'
        edge = {
          id: m.id,
          from: done ? worker.id : worker.parent!,
          to: done ? worker.parent! : worker.id,
          kind: done ? 'reply' : 'dispatch',
          at: m.at,
          mail: m.id
        }
        if (done) edges.push(edge)
        else {
          const link = edges.find((e) => e.id === worker.id)
          if (link && !link.mail) {
            link.mail = m.id
            link.at = m.at || link.at
          } else edges.push(edge)
        }
      }
      if (edge)
        messages.push({
          ...m,
          from: edge.from,
          to: edge.to,
          subject: clean(m.subject, 512),
          root: root.id,
          dispatch: m.dispatch || '',
          task: m.task || '',
          run: m.run || ''
        })
    }
    return { selected, nodes, edges, messages, line: root.id, gaps, receiptDir }
  }

  async function graph(selected: string, session?: Candidate): Promise<Graph> {
    const data = session ? await cachedCatalog() : await catalog()
    const { items, bots, gaps, history, workerRoots } = data
    if (session) {
      const owner = bots.find((b) => b.host === 'local' && b.workspace && 'local/' + b.id === session.bot)
      if (!owner || !session.sessionKind || session.id !== selected || !session.sid || session.uid)
        throw Error('Unavailable')
      const root: NodeData = {
        ...session,
        owner: owner.name,
        request: '',
        input: '',
        output: '',
        source: 'agent_session_records',
        evidence: []
      }
      const g: Graph = {
        selected,
        line: selected,
        origin: selected,
        nodes: [root],
        edges: [],
        messages: [],
        gaps: [...gaps],
        receiptDir: ''
      }
      await sessionLog(g, data, root)
      const chat = g.log?.sessions[0]
      if (!chat || chat.bot !== root.bot || chat.sid !== root.sid) throw Error('Unavailable')
      root.start = chat.start
      if (!root.title && root.sessionKind !== 'home') root.title = chat.title
      chat.title = root.title
      return g
    }
    const byId = new Map<string, Candidate & { source?: string }>(items.map((i) => [i.id, i]))
    const current = byId.get(selected)
    if (!current) throw Error('Unavailable')
    const withTrace = async (g: Graph, root: Candidate, journal?: Journal) => {
      try {
        return await attachExecution(g, {
          query: querySqlite,
          agent,
          bot,
          orch,
          bots,
          requests: history.requests,
          bindings: journal?.bindings || [],
          foreignTurns: journal?.foreignTurns,
          workers: items.filter((i) => i.dispatch),
          workerMail: new Map(history.dispatches.map((d) => [d.id, d.for_message_id])),
          message,
          root
        })
      } catch {
        g.gaps.push('execution')
        g.trace = { entries: [], gaps: true, reported: 0 }
        return g
      }
    }
    if (current.kind === 'chat') {
      const root = workerRoots.get(selected) || current
      const g = await withTrace(await chatGraph(data, selected, root), root)
      await sessionLog(g, data, root).catch(() => g.gaps.push('session'))
      return g
    }
    const { tables, requests, localMail } = history
    const purposes = new Map(requests.map((r) => [r.id, r.purpose]))
    const provenance = tables.has('message_dispatch_provenance')
    const hasRuns = tables.has('runs')
    const hasHandle = history.dispatches.some((d) => Object.hasOwn(d, 'assignee_handle'))
    const dispatch = provenance
      ? "coalesce(p.dispatch_id,m.payload->>'$.dispatchId')"
      : "m.payload->>'$.dispatchId'"
    const handle = (side: 'from' | 'to') => {
      const field = 'm.' + side + '_handle'
      const session = hasHandle
        ? `CASE WHEN ${field}=d.assignee_handle THEN d.assignee_orca_session_id END,`
        : ''
      const coordinator = hasRuns ? (side === 'from' ? 'fr' : 'tr') + '.coordinator_orca_session_id,' : ''
      return `coalesce(${session}${coordinator}${field},'')`
    }
    const directory = new Map(bots.filter((b) => b.host === 'local').map((b) => [b.id, b]))
    const ownerId = current.bot.replace(/^local\//, '')
    const [mail, events, files] = await Promise.all([
      querySqlite<MailRow>(
        orch,
        `SELECT m.id, m.type, m.subject, coalesce(m.reply_to,'') reply, unixepoch(m.created_at)*1000 at,
       ${handle('from')} "from",${handle('to')} "to",
       m.run_id run,coalesce(${dispatch},'') dispatch,
       coalesce(${provenance ? 'p.task_id,' : ''}m.payload->>'$.taskId','') task,
       ${
         tables.has('bot_requests')
           ? `coalesce(b.root_key,'') root,b.from_bot_id sender,b.to_bot_id receiver,
         b.record->>'$.item' item`
           : "'' root,NULL sender,NULL receiver,NULL item"
       }
       FROM messages m
       ${tables.has('bot_requests') ? 'LEFT JOIN bot_requests b ON b.message_id=m.id' : ''}
       ${provenance ? 'LEFT JOIN message_dispatch_provenance p ON p.message_id=m.id' : ''}
       ${hasHandle ? `LEFT JOIN dispatch_contexts d ON d.id=${dispatch}` : ''}
       ${
         hasRuns
           ? `LEFT JOIN runs fr ON m.from_handle='run:'||fr.id
         LEFT JOIN runs tr ON m.to_handle='run:'||tr.id`
           : ''
       }
       WHERE ${localMail('m.id')}
       ORDER BY m.created_at,m.sequence`
      ).catch(() => {
        gaps.push('messages')
        return []
      }),
      querySqlite<EventRow>(
        bot,
        `SELECT item_uid id,id event,kind,coalesce(data->>'$.text',data->>'$.note') text
       FROM item_events WHERE (kind IN ('commented','status') AND text IS NOT NULL)
         OR (kind='reassigned' AND item_uid=? AND data->>'$.from.botId'=? AND data->>'$.to.botId'=?)
       ORDER BY id`,
        [selected, ownerId, ownerId]
      ).catch(() => {
        gaps.push('item_events')
        return []
      }),
      receipts(receiptDir)
    ])
    if (files.rejected) gaps.push('JSON × ' + files.rejected)
    const eventsById = new Map<string, EventRow[]>(),
      mentions = new Map<string, string[]>()
    for (const event of events) {
      if (event.kind === 'reassigned') continue
      if (!eventsById.has(event.id)) eventsById.set(event.id, [])
      eventsById.get(event.id)!.push(event)
      for (const id of event.text?.match(/\bmsg_[\w-]+/g) || []) {
        if (!mentions.has(id)) mentions.set(id, [])
        mentions.get(id)!.push(event.id)
      }
    }
    const main = await journal(
      unique([current.sid]),
      items,
      true,
      gaps,
      current.role === 'item' ? selected : undefined,
      requests
    )
    // Item notifications are part of the item's history. Their system
    // mailbox is never a Bot session or an upstream handoff.
    const raw: MailRow[] = []
    for (const m of mail) {
      if ((m.sender && !directory.has(m.sender)) || (m.receiver && !directory.has(m.receiver))) continue
      m.from = sessionId(m.from || '')
      m.to = sessionId(m.to || '')
      if (m.from !== 'orca:items' && m.to !== 'orca:items') raw.push(m)
    }
    const index = new Map(raw.map((m) => [m.id, m]))
    const journals = [main]
    const endpoint = (m: MailRow, from: boolean) => {
      const sid = from ? m.from : m.to
      const ctx = byId.get(m.dispatch)
      if (ctx?.uid && (!m.task || ctx.task === m.task) && ctx.run === m.run) {
        if (ctx.sid && ctx.sid === sid) return ctx.id
        if (ctx.parent && byId.get(ctx.parent)?.sid === sid) return ctx.parent
      }
      const uid = !from && m.item && byId.get(m.item)?.sid === sid ? m.item : ''
      const recorded = one(
        journals
          .map((j) => (from ? j.sent : j.received).get(m.id) || '')
          .filter((id) => byId.get(id)?.sid === sid)
      )
      if (uid && recorded && recorded !== uid) return ''
      if (uid || recorded) return uid || recorded!
      return one((mentions.get(m.id) || []).filter((id) => byId.get(id)?.sid === sid)) || ''
    }
    // Bound expansion to exact roots involving this task. A shared mailbox,
    // chat title or run_unbound is never a thread key.
    const direct = raw.filter((m) => endpoint(m, true) === selected || endpoint(m, false) === selected)
    const roots = new Set(direct.map((m) => m.root).filter(Boolean))
    const included = new Set(direct.map((m) => m.id))
    for (const m of raw) if (m.root && roots.has(m.root)) included.add(m.id)
    const addReplies = () => {
      let changed = true
      while (changed) {
        changed = false
        for (const m of raw) {
          if (!m.reply || !index.has(m.reply)) continue
          if (included.has(m.id) === included.has(m.reply)) continue
          included.add(m.id)
          included.add(m.reply)
          changed = true
        }
      }
    }
    addReplies()
    const pool = raw.filter((m) => included.has(m.id))
    const other = unique(pool.flatMap((m) => [m.to, m.from])).filter(
      (s) => s !== current.sid && items.some((i) => i.sid === s)
    )
    // Load selected and nearby turns only. Larger histories stay navigable by
    // their recorded endpoints, without scanning every session on the machine.
    if (other.length)
      journals.push(await journal(other, items, other.length <= 24, gaps, undefined, requests))
    if (other.length > 24) gaps.push('journal_items · tool-call / ' + current.owner)
    const endpoints = new Map<string, [string, string]>()
    for (const m of pool) endpoints.set(m.id, [endpoint(m, true), endpoint(m, false)])
    // Some replies arrive from a coordinator mailbox. Propagate only across
    // an exact reply ID, checking the reversed conversation endpoints.
    for (const m of pool) {
      const parent = index.get(m.reply)
      const pair = endpoints.get(m.reply)
      if (!parent || !pair || m.from !== parent.to || m.to !== parent.from) continue
      const child = endpoints.get(m.id)!
      for (const side of [0, 1]) {
        if (child[side] && pair[1 - side] && child[side] !== pair[1 - side]) continue
        child[side] ||= pair[1 - side]
        pair[1 - side] ||= child[side]
      }
    }
    const ids = new Set([selected])
    const edges: Edge[] = [],
      messages: Mail[] = []
    const linked = new Set<string>()
    // Traverse outward along actual item endpoints. Ancestors do not pull
    // unrelated siblings into the selected task's history.
    const walk = (forward: boolean) => {
      const seen = new Set([selected])
      let change = true
      while (change) {
        change = false
        for (const m of pool) {
          if (m.reply) continue
          const [a, b] = endpoints.get(m.id)!
          const source = forward ? a : b,
            target = forward ? b : a
          if (!source || !seen.has(source)) continue
          linked.add(m.id)
          if (target && !seen.has(target)) {
            seen.add(target)
            change = true
          }
        }
      }
    }
    walk(true)
    walk(false)
    for (const m of direct) linked.add(m.id)
    for (const m of pool) if (m.reply && linked.has(m.reply)) linked.add(m.id)
    const contact = (m: MailRow, from: boolean) => {
      const sid = from ? m.from : m.to
      const parent = index.get(m.reply)
      const bot = directory.get(
        (from ? m.sender : m.receiver) || (from ? parent?.receiver : parent?.sender) || ''
      )
      const messageId = m.reply || m.id
      const key = 'mail-' + messageId + '-' + sid
      if (!byId.has(key))
        byId.set(key, {
          id: key,
          source: 'messages · ' + messageId,
          uid: '',
          number: 0,
          title: clean(m.subject),
          owner: bot?.name || sid,
          bot: bot ? 'local/' + bot.id : '',
          sid,
          status: 'unknown',
          version: 0,
          start: m.at,
          end: 0
        })
      return key
    }
    for (const m of pool) {
      if (!linked.has(m.id)) continue
      const pair = endpoints.get(m.id)!
      const from = pair[0] || contact(m, true),
        to = pair[1] || contact(m, false)
      ids.add(from)
      ids.add(to)
      const { sender, receiver, item, ...meta } = m
      messages.push({ ...meta, from, to, root: m.root && hash20(m.root), subject: clean(m.subject, 512) })
      edges.push({
        id: m.id,
        from,
        to,
        mail: m.id,
        at: m.at,
        kind:
          m.reply || m.type === 'worker_done'
            ? 'reply'
            : rework(m.subject + ' ' + byId.get(to)?.title)
              ? 'rework'
              : purposes.get(m.id) || (m.type === 'question' ? 'question' : 'handoff')
      })
    }
    // Worker dispatches have immutable task specs and may lack a mail body.
    const children = items.filter((i) => i.dispatch)
    for (let n = current; n.parent && byId.has(n.parent) && !ids.has(n.parent); ) {
      ids.add(n.parent)
      n = byId.get(n.parent)!
    }
    const down = new Set([selected])
    for (let i = 0; i < children.length; i++) {
      const count = down.size
      for (const c of children)
        if (c.parent && down.has(c.parent)) {
          down.add(c.id)
          ids.add(c.id)
        }
      if (count === down.size) break
    }
    for (const c of children)
      if (ids.has(c.id) && c.parent && ids.has(c.parent)) {
        const retry = c.retry && ids.has(c.retry)
        edges.push({
          id: c.id,
          from: retry ? c.retry! : c.parent,
          to: c.id,
          at: c.start,
          kind: retry ? 'rework' : 'dispatch'
        })
      }
    const itemIds = unique([...ids].map((id) => byId.get(id)!.uid))
    const details = await querySqlite<Details>(
      bot,
      `SELECT uid id,description request,done_means input,close_note output FROM items
     WHERE uid IN (${placeholders(itemIds)})`,
      itemIds
    )
    const tasks = unique([...ids].map((id) => byId.get(id)!.task || ''))
    details.push(...(await taskDetails(tasks)))
    const nodes = [...ids].map((id): NodeData => {
      const base = byId.get(id)!
      const detail = details.find((d) => d.id === (base.task || id))
      const notes = eventsById.get(id) || []
      const evidence = [
        ...files.records.filter((r) => r.id === id).map((r) => r.evidence),
        ...journals.flatMap((j) => j.commands.get(id) || []),
        ...notes
          .filter((n) =>
            /lint|pass|fail|校验|校驗|测试|測試|验收|驗收|脚本|腳本|审查|審查|执行|執行|验证|驗證|阻塞|未运行|受阻/i.test(
              n.text
            )
          )
          .map((n) => reported(n.text, 'item_events #' + n.event))
      ]
      if (!evidence.length) evidence.push({ source: 'unknown', ref: '—', result: 'unknown', rules: [] })
      return {
        ...base,
        role: base.dispatch ? 'worker' : base.uid ? 'item' : 'peer',
        request: clean(detail?.request, 1600),
        input: clean(detail?.input, 750),
        output: clean(detail?.output || notes.at(-1)?.text, 750),
        evidence,
        source: base.source ?? (base.dispatch ? 'dispatch_contexts · ' + base.dispatch : 'items · ' + id)
      }
    })
    const ancestors = new Set([selected])
    let line = selected
    for (;;) {
      const next = one(
        edges
          .filter(
            (e) =>
              e.to === line &&
              e.kind !== 'reply' &&
              byId.get(e.from)?.uid &&
              byId.get(e.from)!.start <= byId.get(line)!.start &&
              !ancestors.has(e.from)
          )
          .map((e) => e.from)
      )
      if (!next) break
      ancestors.add(next)
      line = next
    }
    const result = await withTrace(
      { selected, nodes, edges, messages, line, gaps, receiptDir, turns: main.history },
      workerRoots.get(selected) || current,
      main
    )
    if (current.role === 'item') {
      const previous = events.some((e) => e.kind === 'reassigned')
        ? await creationSession(current, directory.get(ownerId)?.workspace || '', gaps)
        : undefined
      itemActivity(result, current, items, directory, requests, main, previous)
      await sessionLog(result, data, current, main, previous).catch(() => gaps.push('session'))
    }
    return result
  }
  return { focus, match, graph, message, list }
}

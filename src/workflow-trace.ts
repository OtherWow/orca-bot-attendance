import { randomUUID } from 'node:crypto'
import type { querySqlite } from './source.ts'
import { clean, extractFileWrite, extractSkill, letter, traceReceipt, traceStep } from './workflow-evidence.ts'
import {
  sessionId,
  workflowOrigin,
  type Candidate,
  type Graph,
  type Letter,
  type SessionCall,
  type ContextWrite,
  type SessionResources,
  type TraceEntry,
  type TraceStep
} from './workflow-model.ts'

type SessionTurn = { sid: string; epoch: string | number; tid: string }
export type TurnBinding = SessionTurn & {
  input: string
  received?: string
  at: number
  end: number
  shared: boolean
}
type Delivery = SessionTurn & {
  mid: string
  sender: string
  req: string
  item: string
  at: number
  end: number
  size: number
  isRequest: number
  subject?: string
}
type Request = {
  id: string
  parentRequest?: string
  root: string
  sender: string
  receiver: string
  purpose: 'handoff' | 'question'
  item: string
  srcSid: string
  dstSid: string
  subject: string
  req: string
  at: number
  endedAt: number
  recordedAt?: number
  outcome: string
  depth?: number
}
type Bot = { id: string; name: string; workspace: string; host: string }
type Env = {
  query: typeof querySqlite
  agent: string
  bot: string
  orch: string
  bots: Bot[]
  requests: Request[]
  bindings: TurnBinding[]
  foreignTurns?: Set<string>
  workers: Candidate[]
  workerMail: Map<string, string>
  message: (id: string) => Promise<Letter>
  root: Candidate
}
type Reader = () => Promise<Letter>
const readers = new WeakMap<Graph, Map<string, Reader>>()
export const traceReaders = (g: Graph) => readers.get(g)
const key = (r: SessionTurn) => JSON.stringify([r.sid, String(r.epoch), r.tid])
const distinct = (items: string[]) => [...new Set(items.filter(Boolean))]
const mid = (id: string) => /^msg_[\w-]{1,100}$/.test(id)
const only = <T>(rows: T[]) => (rows.length === 1 ? rows[0] : undefined)

// A delivery is an explicit Orca envelope on the exact input of a visible turn.
// Project its routing fields, not the input text. Content offsets delimit the
// individual message inside a batch. Reject ambiguous or stale ranges.
function deliverySql(read: boolean, withSubjects = false) {
  const span = (part: string, i: number) => `m.value->>'$.content.${part}[${i}]'`
  const slice = (part: string) =>
    `substr(u.payload_json->>'$.body.blocks[0].text',1+(${span(part, 0)}),(${span(part, 1)})-(${span(part, 0)}))`
  return `WITH envelope AS (
    SELECT t.session_id sid,t.epoch,t.item_id tid,
      coalesce(t.payload_json->>'$.body.startedAt',t.payload_json->>'$.observedAt') at,
      t.payload_json->>'$.body.completedAt' finished,
      m.value->>'$.messageId' mid,m.value->>'$.from' sender,
      coalesce(m.value->>'$.ownerSourced',0) own,
      json_array_length(u.payload_json,'$.body.from.orchestration.messages') size,
      ${slice('payload')} meta
      ${
        withSubjects
          ? `, CASE WHEN m.value->>'$.messageId' IN (SELECT value FROM json_each(?))
        AND coalesce(m.value->>'$.ownerSourced',0)=0
        AND typeof(${span('subject', 0)})='integer' AND typeof(${span('subject', 1)})='integer'
        AND (${span('subject', 0)})>=0 AND (${span('subject', 1)})<=(${span('body', 0)})
        AND (${span('subject', 1)})-(${span('subject', 0)}) BETWEEN 1 AND 512
        THEN ${slice('subject')} END subject`
          : ''
      }
      ${read ? ', ' + slice('body') + ' content' : ''}
    FROM journal_items t JOIN journal_items u
      ON u.session_id=t.session_id AND u.epoch=t.epoch AND u.item_id=t.payload_json->>'$.body.userItemId'
      JOIN json_each(u.payload_json,'$.body.from.orchestration.messages') m
    WHERE t.session_id IN (SELECT value FROM json_each(?))
      AND t.kind='turn' AND u.kind='message' AND u.hidden=0 AND t.hidden=0
      ${read ? `AND t.epoch=? AND t.item_id=? AND m.value->>'$.messageId'=? AND m.value->>'$.from'=? AND coalesce(m.value->>'$.ownerSourced',0)=0` : ''}
      AND json_array_length(u.payload_json,'$.body.blocks')=1
      AND typeof(${span('body', 0)})='integer' AND typeof(${span('body', 1)})='integer'
      AND typeof(${span('payload', 0)})='integer' AND typeof(${span('payload', 1)})='integer'
      AND (${span('body', 0)})>=0 AND (${span('body', 1)})>(${span('body', 0)})
      AND (${span('payload', 0)})>=(${span('body', 1)})
      AND (${span('payload', 1)})-(${span('payload', 0)}) BETWEEN 2 AND 65536
      AND (${span('payload', 1)})<=length(u.payload_json->>'$.body.blocks[0].text')
      AND (coalesce(m.value->>'$.ownerSourced',0)=1 OR EXISTS (
        SELECT 1 FROM json_each(u.payload_json,'$.body.from.senders') s
        WHERE s.value->>'$.bot'=1 AND 'orca_session_id:'||(s.value->>'$.party.orcaSessionId')=m.value->>'$.from'
      ))
    ), valid AS (SELECT *,CASE WHEN json_valid(meta) THEN meta END AS payload FROM envelope)
    SELECT sid,epoch,tid,at,finished as end,mid,sender,size,
      CASE WHEN own=0 AND json_type(payload,'$.botAnswer')='object' THEN
        coalesce(payload->>'$.requestId',payload->>'$.botAnswer.requestId') END req,
      CASE WHEN own=1 AND json_array_length(payload,'$.botItems')=1 THEN payload->>'$.botItems[0].uid' END item,
      CASE WHEN own=0 AND json_type(payload,'$.botRequest')='object' THEN 1 ELSE 0 END isRequest
      ${withSubjects ? ",CASE WHEN json_type(payload,'$.botRequest')='object' THEN subject END subject" : ''}
      ${read ? ', content' : ''}
    FROM valid WHERE payload IS NOT NULL`
}
async function readDeliveries(query: Env['query'], agent: string, sids: string[], subjects?: Set<string>) {
  const args = subjects ? [JSON.stringify([...subjects]), JSON.stringify(sids)] : [JSON.stringify(sids)]
  return sids.length ? query<Delivery>(agent, deliverySql(false, !!subjects), args) : []
}
async function delivered(env: Pick<Env, 'query' | 'agent'>, d: Delivery): Promise<Letter> {
  const rows = await env.query<Delivery & { content: string }>(env.agent, deliverySql(true), [
    JSON.stringify([d.sid]),
    d.epoch,
    d.tid,
    d.mid,
    d.sender
  ])
  const r = only(rows)
  if (!r || r.item || (d.isRequest ? !r.isRequest : !d.req || d.req !== r.req)) return letter()
  return { ...letter({ body: r.content, delivered: 'yes' }), origin: 'delivery' }
}

type ToolRow = SessionTurn & { at: number; command: string; tool: string; code: number | null }
async function toolsFor(env: Env, turns: SessionTurn[], workerSids: string[]) {
  const byTurn = new Map<string, TraceStep[]>()
  const byWorker = new Map<string, TraceStep[]>()
  if (!turns.length && !workerSids.length) return { byTurn, byWorker }
  const wanted = new Set(turns.map(key))
  const workers = new Map(env.workers.filter((w) => workerSids.includes(w.sid)).map((w) => [w.sid, w]))
  const sessions = distinct([...turns.map((t) => t.sid), ...workerSids])
  const rows = await env.query<ToolRow>(
    env.agent,
    `
    SELECT session_id sid, epoch, turn_item_id tid, payload_json->>'$.observedAt' at,
      payload_json->>'$.body.name' tool,substr(payload_json->>'$.body.input.command',1,4096) command,
      payload_json->>'$.body.exitCode' code
    FROM journal_items
    WHERE session_id IN (SELECT value FROM json_each(?)) AND kind='tool-call' AND hidden=0
      AND (turn_item_id IN (SELECT value FROM json_each(?)) OR session_id IN (SELECT value FROM json_each(?)))
    ORDER BY session_id,epoch,ordinal`,
    [JSON.stringify(sessions), JSON.stringify(distinct(turns.map((t) => t.tid))), JSON.stringify(workerSids)]
  )
  for (const r of rows) {
    const k = key(r)
    const worker = workers.get(r.sid)
    // Dispatch timestamps have whole-second precision. Exclude other work
    // in a reused session, including after a completed worker was reopened.
    if (worker && (!r.at || r.at < worker.start || (worker.end && r.at >= worker.end + 1000))) continue
    if (!worker && !wanted.has(k)) continue
    const step = traceStep(
      typeof r.command === 'string' ? r.command : '',
      typeof r.tool === 'string' ? r.tool : '',
      r.code,
      r.at
    )
    if (!step) continue
    const map = worker ? byWorker : byTurn
    const group = worker ? r.sid : k
    if (!map.has(group)) map.set(group, [])
    map.get(group)!.push(step)
  }
  return { byTurn, byWorker }
}

// An item can live in a Bot's home chat while the Bot handles a handoff in
// a group chat. Require both a unique item note and one incoming request in
// the same visible turn. No message text, tool input or note text is needed.
async function groupReceipts(env: Env, workspace: string, sids: string[]) {
  if (!sids.length || !workspace || !env.root.uid) return []
  return env.query<{ sid: string; mid: string }>(
    env.agent,
    `WITH assigned AS (
      SELECT n.session_id sid,n.epoch,n.turn_item_id tid
      FROM journal_items n JOIN agent_session_records a ON a.session_id=n.session_id
        JOIN json_each(n.payload_json,'$.body.entries') note
      WHERE n.session_id IN (SELECT value FROM json_each(?))
        AND a.record_json->>'$.location.workspaceId'=?
        AND coalesce(a.record_json->>'$.location.executionHostId',a.record_json->>'$.hostId','local')='local'
        AND n.kind='bot-item-note' AND n.hidden=0
      GROUP BY n.session_id,n.epoch,n.turn_item_id
      HAVING min(note.value->>'$.uid')=? AND max(note.value->>'$.uid')=?
    )
    SELECT a.sid,u.payload_json->>'$.body.from.orchestration.messages[0].messageId' mid
    FROM assigned a JOIN journal_items t ON t.session_id=a.sid AND t.epoch=a.epoch AND t.item_id=a.tid
      JOIN journal_items u ON u.session_id=a.sid AND u.epoch=a.epoch AND u.item_id=t.payload_json->>'$.body.userItemId'
    WHERE t.kind='turn' AND t.hidden=0 AND u.kind='message' AND u.hidden=0
      AND json_array_length(u.payload_json,'$.body.from.orchestration.messages')=1
      AND coalesce(u.payload_json->>'$.body.from.orchestration.messages[0].ownerSourced',0)=0`,
    [JSON.stringify(sids), workspace, env.root.uid, env.root.uid]
  )
}

async function resolveCalls(
  g: Graph,
  env: Env,
  local: Map<string, Bot>,
  entries: TraceEntry[],
  missing: () => never[]
) {
  const { root, query, agent, bindings } = env
  const botId = root.bot.replace(/^local\//, '')
  const main = await readDeliveries(query, agent, distinct([root.sid])).catch(missing)
  const bound = new Map(bindings.map((t, i) => [key(t), { t, round: i + 1 }]))
  const byInput = new Set(bindings.filter((t) => !t.shared && t.input).map((t) => t.sid + ':' + t.input))
  // A retained request ID can identify the chat even when the delivered
  // message no longer has readable content offsets. Exclude batched turns.
  const byReceipt = new Map(bindings.filter((t) => !t.shared && t.received).map((t) => [t.received, t.sid]))
  const requests = env.requests.filter((r) => local.has(r.sender) && local.has(r.receiver) && mid(r.id))
  const known = new Map(requests.map((r) => [r.id, r]))
  const groupSids = distinct(
    requests.filter((r) => r.receiver === botId && r.dstSid !== root.sid).map((r) => r.dstSid)
  )
  const group = await groupReceipts(env, local.get(botId)?.workspace || '', groupSids).catch(missing)
  for (const { sid, mid } of group) {
    const r = known.get(mid)
    if (r?.receiver === botId && r.dstSid === sid) byReceipt.set(mid, sid)
  }
  const linked = new Map<string, { round: number; shared: boolean }>()
  const foreign = new Set<string>()
  // The reply and the request have different message IDs. Use requestId in
  // the structured Bot answer, never the subject, neighboring time or version.
  for (const d of main) {
    if (env.foreignTurns?.has(key(d))) {
      const id = d.isRequest ? d.mid : d.req
      if (id) foreign.add(id)
      continue
    }
    const link = bound.get(key(d))
    if (!link) continue
    if (d.item === root.uid && d.item) {
      entries.push({ kind: 'feedback', from: '', to: root.owner, at: d.at, round: link.round, steps: [] })
      continue
    }
    const r = known.get(d.isRequest ? d.mid : d.req)
    if (!r || (d.isRequest ? r.receiver : r.sender) !== botId) continue
    linked.set(r.id, { round: link.round, shared: link.t.shared || d.size !== 1 })
  }
  const originalEdges = g.edges.slice()
  const existing = new Set(originalEdges.map((e) => e.mail || e.id))
  const direct = new Set<string>()
  const roots = new Set<string>()
  const received = new Set<string>()
  const dispatchedFor = new Set(g.nodes.filter((n) => n.dispatch).map((n) => env.workerMail.get(n.id)))
  for (const r of requests) {
    const link = linked.get(r.id)
    if (foreign.has(r.id)) continue
    if (r.item && root.uid && r.item !== root.uid && !existing.has(r.id)) continue
    if (
      root.uid &&
      r.receiver === botId &&
      (r.item === root.uid || (byReceipt.has(r.id) && (!r.dstSid || r.dstSid === byReceipt.get(r.id))))
    )
      received.add(r.id)
    if (
      existing.has(r.id) ||
      dispatchedFor.has(r.id) ||
      received.has(r.id) ||
      (r.item && r.item === root.uid) ||
      (r.root && r.root === root.rootKey) ||
      ((!r.item || r.item === root.uid) &&
        ((link && !link.shared) || (r.sender === botId && byInput.has(sessionId(r.root || '')))))
    ) {
      direct.add(r.id)
      if (r.root) roots.add(r.root)
    }
  }
  // A selected item may be several handoffs below its initiating chat.
  // Follow the recorded parent ID even if mail was pruned or the parent
  // owns a different item. Never pull in another item by root key alone.
  const parentOf = (child: Request) => {
    const parent = known.get(child.parentRequest || '')
    if (!parent || parent.id === child.id || foreign.has(parent.id)) return
    if (!parent.root || parent.root !== child.root || parent.receiver !== child.sender) return
    if (child.srcSid && parent.dstSid && child.srcSid !== parent.dstSid) return
    if (parent.depth != null && child.depth != null && parent.depth >= child.depth) return
    return parent.id
  }
  const ancestors = new Set(direct)
  for (const id of ancestors) {
    const parent = parentOf(known.get(id)!)
    if (parent) ancestors.add(parent)
  }
  const calls = requests.filter(
    (r) => !foreign.has(r.id) && (ancestors.has(r.id) || (r.root && roots.has(r.root) && !r.item))
  )
  const callIds = new Set(calls.map((r) => r.id))
  const participants = distinct(calls.flatMap((r) => [r.sender, r.receiver]))
  const workspaces = distinct(participants.map((b) => local.get(b)?.workspace || ''))
  const sessions = workspaces.length
    ? await query<{ sid: string; workspace: string }>(
        agent,
        `
    SELECT session_id sid,record_json->>'$.location.workspaceId' workspace FROM agent_session_records
    WHERE record_json->>'$.location.workspaceId' IN (SELECT value FROM json_each(?))
      AND coalesce(record_json->>'$.location.executionHostId',record_json->>'$.hostId','local')='local'`,
        [JSON.stringify(workspaces)]
      ).catch(missing)
    : []
  const workspace = new Map(sessions.map((s) => [s.sid, s.workspace]))
  const owns = (id: string, sid: string) =>
    !!sid && !!local.get(id)?.workspace && workspace.get(sid) === local.get(id)?.workspace
  const startingSession = (r: Request) => {
    if (r.parentRequest || (r.depth ?? 0) > 1) return ''
    const key = sessionId(r.root || '')
    return key.includes(':') ? key.slice(0, key.indexOf(':')) : ''
  }
  const targetSids = new Set<string>()
  for (const r of calls) {
    const reply = main.find((d) => d.req === r.id)
    const sender = sessionId(r.srcSid || '') || startingSession(r)
    const dest = sessionId(r.dstSid || '') || sessionId(reply?.sender || '')
    for (const [id, s] of [
      [r.sender, sender],
      [r.receiver, dest]
    ]) {
      if (owns(id, s)) targetSids.add(s)
      else for (const j of sessions) if (owns(id, j.sid)) targetSids.add(j.sid)
    }
  }
  targetSids.delete(root.sid)
  const deliveries = [...main]
  if (targetSids.size)
    deliveries.push(...(await readDeliveries(query, agent, [...targetSids], callIds).catch(missing)))
  const rounds = calls.map((r) => {
    const incoming = only(
      deliveries.filter(
        (d) => d.isRequest && d.mid === r.id && owns(r.receiver, d.sid) && owns(r.sender, sessionId(d.sender))
      )
    )
    const result = only(
      deliveries.filter(
        (d) =>
          d.req === r.id &&
          owns(r.sender, d.sid) &&
          owns(r.receiver, sessionId(d.sender)) &&
          (!incoming || (d.sid === sessionId(incoming.sender) && sessionId(d.sender) === incoming.sid))
      )
    )
    const start = startingSession(r)
    const fromSid =
      result?.sid || sessionId(incoming?.sender || r.srcSid || '') || (owns(r.sender, start) ? start : '')
    const toSid = incoming?.sid || sessionId(result?.sender || r.dstSid || '')
    const parent = parentOf(r)
    return {
      r,
      incoming,
      result,
      fromSid,
      toSid,
      parent,
      fromItem: !!parent && received.has(parent),
      toItem: received.has(r.id),
      first: !!start && (!fromSid || fromSid === start)
    }
  })

  const byId = new Map(rounds.map((row) => [row.r.id, row]))
  for (const call of rounds) {
    const parent = byId.get(call.parent || '')
    if (!parent) continue
    if (call.fromSid && parent.toSid && call.fromSid !== parent.toSid) {
      call.fromItem = false
      continue
    }
    call.fromSid ||= parent.toSid
    parent.toSid ||= call.fromSid
  }

  return { rounds, originalEdges, known, linked, direct, callIds }
}

// A Bot may participate through more than one chat. Only coalesce
// endpoints with a matching session, or a single unambiguous legacy actor.
function relation(
  g: Graph,
  root: Candidate,
  local: Map<string, Bot>,
  originalEdges: Graph['edges'],
  call: Awaited<ReturnType<typeof resolveCalls>>['rounds'][number],
  subject: string,
  returned?: string
) {
  const { r, fromSid, toSid, fromItem, toItem, result } = call
  let edge = originalEdges.find((e) => e.id === r.id || e.mail === r.id)
  let back = returned ? originalEdges.find((e) => e.mail === returned) : undefined
  if (!edge && (!root.uid || root.dispatch)) return {}
  const endpoint = (id: string, sid: string, original?: string) => {
    const bot = 'local/' + id
    const prior = original && g.nodes.find((n) => n.id === original)
    // An exact item or worker association takes precedence over a mailbox.
    if (prior && prior.uid) return prior.id
    if (root.bot === bot && (!sid || root.sid === sid)) return root.id
    const peers = g.nodes.filter((n) => n.bot === bot && n.role === 'peer')
    const target =
      (sid && peers.find((n) => n.sid === sid)) ||
      (prior && (!sid || !prior.sid) && prior.bot === bot ? prior : undefined) ||
      (!sid && only(peers))
    if (target) {
      if (!target.sid && sid) target.sid = sid
      if (subject && id === r.receiver && target.title === target.owner) target.title = subject
      return target.id
    }
    const owner = local.get(id)!.name
    const nodeId = 'actor_' + g.nodes.length
    g.nodes.push({
      id: nodeId,
      kind: 'chat',
      role: 'peer',
      bot,
      owner,
      sid,
      uid: '',
      number: 0,
      version: 0,
      title: subject || owner,
      start: r.at || 0,
      end: 0,
      status: 'unknown',
      request: '',
      input: '',
      output: '',
      evidence: [],
      source: 'bot_requests'
    })
    return nodeId
  }
  const from = fromItem ? root.id : endpoint(r.sender, fromSid, edge?.from)
  const to = toItem ? root.id : endpoint(r.receiver, toSid, edge?.to)
  if (!edge) {
    const id = 'call_' + g.edges.length
    edge = {
      id,
      from,
      to,
      at: r.at,
      kind: r.purpose,
      summary: subject,
      outcome: result ? 'answered' : undefined
    }
    g.edges.push(edge)
  }
  if (!back && result) {
    back = { id: 'return_' + edge.id, from: to, to: from, kind: 'reply', at: result.at }
    g.edges.push(back)
  }
  // Keep the reader, ports and reply on the same endpoints after merging
  // per-message placeholders or splitting two sessions of the same Bot.
  const bind = (link: Graph['edges'][number], a: string, b: string) => {
    if (link.from === a && link.to === b) return
    link.from = a
    link.to = b
    const mail = link.mail && g.messages.find((m) => m.id === link.mail)
    if (mail) {
      mail.from = a
      mail.to = b
    }
  }
  bind(edge, from, to)
  if (back) bind(back, to, from)
  return { edge, returnEdge: back?.id }
}

export async function attachExecution(g: Graph, env: Env) {
  const { root, query, bindings } = env
  const local = new Map(env.bots.filter((b) => b.host === 'local').map((b) => [b.id, b]))
  const sources = new Map<string, Reader>()
  const entries: TraceEntry[] = []
  const indexed = new Map<string, TraceEntry>()
  traceByRequest.set(g, indexed)
  let gaps = false
  const missing = () => {
    gaps = true
    return []
  }
  function reader(read: Reader) {
    const id = 'step_' + randomUUID()
    sources.set(id, read)
    return id
  }
  const { rounds, originalEdges, known, linked, direct, callIds } = await resolveCalls(
    g,
    env,
    local,
    entries,
    missing
  )
  const nodes = new Map(g.nodes.map((n) => [n.id, n]))
  const workers = env.workers.filter(
    (w) => nodes.has(w.id) || ((!w.uid || w.uid === root.uid) && callIds.has(env.workerMail.get(w.id) || ''))
  )
  for (const w of workers) {
    for (const c of env.workers)
      if (c.parent === w.id && (!c.uid || c.uid === root.uid) && !workers.includes(c)) workers.push(c)
  }
  const workerSids = workers
    .filter((w) => w.sid && w.sid !== root.sid && env.workers.filter((x) => x.sid === w.sid).length === 1)
    .map((w) => w.sid)
  const turns: SessionTurn[] = [...bindings.filter((t) => !t.shared)]
  for (const { incoming } of rounds) if (incoming && incoming.size === 1) turns.push(incoming)
  const { byTurn, byWorker } = await toolsFor(env, turns, workerSids).catch(() => {
    gaps = true
    return { byTurn: new Map<string, TraceStep[]>(), byWorker: new Map<string, TraceStep[]>() }
  })
  const groups = new Map<string, number>()
  const routes = new Map<string, number>()
  const workerNumber = new Map(
    workers
      .slice()
      .sort((a, b) => a.start - b.start)
      .map((w, i) => [w.id, i + 1])
  )
  const consumed = new Set<string>()
  const consumedTurns = new Set<string>()
  const readMessage = async (mail: string | undefined, d?: Delivery, summary?: string): Promise<Letter> => {
    let partial: Letter | undefined
    if (mail) {
      const saved = await env.message(mail).catch(() => letter())
      if (saved.state === 'complete' || (saved.body && !d)) return { ...saved, origin: 'mail' }
      if (saved.body) partial = { ...saved, origin: 'mail' }
    }
    if (d) {
      const stored = await delivered(env, d).catch(() => letter())
      if (stored.body) return stored
    }
    if (partial) return partial
    if (summary) return { ...letter({ body: summary, payload: '{"summaryOnly":true}' }), origin: 'request' }
    return letter()
  }
  const starters: string[] = []
  for (const call of rounds) {
    const { r, incoming, result, fromSid, toSid, first } = call
    const link = linked.get(r.id)
    const group = r.root || r.id
    if (!groups.has(group)) groups.set(group, groups.size + 1)
    const route = JSON.stringify([r.sender, fromSid, r.receiver, toSid])
    if (!routes.has(route)) routes.set(route, routes.size + 1)
    const returned = g.messages.find((m) => m.reply === r.id)
    const saved = g.messages.find((m) => m.id === r.id)
    const subject = clean(r.subject || saved?.subject || incoming?.subject, 120)
    const steps = incoming && incoming.size === 1 ? byTurn.get(key(incoming)) || [] : []
    if (incoming) consumedTurns.add(key(incoming))
    consumed.add(r.id)
    if (returned) consumed.add(returned.id)
    const { edge, returnEdge } = relation(g, root, local, originalEdges, call, subject, returned?.id)
    if (first && edge) starters.push(edge.from)
    entries.push({
      kind: r.purpose,
      from: local.get(r.sender)!.name,
      to: local.get(r.receiver)!.name,
      edge: edge?.id,
      returnEdge,
      route: routes.get(route),
      at: r.at || incoming?.at || 0,
      end: returned?.at || r.recordedAt || result?.at || r.endedAt || undefined,
      subject,
      group: groups.get(group),
      depth: r.depth,
      association: link?.shared ? 'shared' : direct.has(r.id) ? 'direct' : 'chain',
      round: link?.round,
      steps,
      outcome: result || returned ? 'answered' : r.outcome,
      incomplete: !incoming || incoming.size !== 1,
      prompt: incoming || saved || r.req ? reader(() => readMessage(saved?.id, incoming, r.req)) : undefined,
      reply: result || returned ? reader(() => readMessage(returned?.id, result)) : undefined
    })
    indexed.set(r.id, entries.at(-1)!)
  }
  const connected = new Set(g.edges.flatMap((edge) => [edge.from, edge.to]))
  g.nodes = g.nodes.filter((n) => n.id === g.selected || n.role !== 'peer' || connected.has(n.id))
  g.origin = workflowOrigin(g, root.kind === 'chat' ? [root.id] : starters)
  const origin = g.nodes.find((n) => n.id === g.origin)
  if (origin?.role === 'peer' && origin.sid) origin.role = 'chat'
  const owner = (n: Candidate | undefined) => (n?.dispatch ? '' : n?.owner || '')
  for (const w of workers) {
    const source = nodes.get(w.parent || '') || workers.find((x) => x.id === w.parent)
    const edge =
      g.edges.find((e) => e.to === w.id && e.kind !== 'reply' && e.mail) || g.edges.find((e) => e.id === w.id)
    const reply = g.edges.find((e) => e.from === w.id && e.kind === 'reply')
    const related = known.get(env.workerMail.get(w.id) || '')
    const field = (name: 'spec' | 'result', mail?: string) =>
      reader(async () => {
        if (mail) {
          const saved = await readMessage(mail)
          if (saved.body) return saved
        }
        const [row] = await query<{ body: string }>(env.orch, `SELECT ${name} body FROM tasks WHERE id=?`, [
          w.task || ''
        ])
        return { ...letter({ body: row?.body, delivered: 'yes' }), origin: 'task' }
      })
    const steps = [
      ...(byWorker.get(w.sid) || []),
      ...(nodes.get(w.id)?.evidence || [])
        .filter((e) => e.source === 'machine' && e.ref.startsWith('receipt'))
        .map(traceReceipt)
    ]
    entries.push({
      kind: w.retry ? 'rework' : 'dispatch',
      from: owner(source) || (related ? local.get(related.receiver)?.name || '' : root.owner),
      worker: workerNumber.get(w.id),
      parentWorker: workerNumber.get(w.parent || ''),
      edge: edge?.id,
      returnEdge: reply?.id,
      to: '',
      at: w.start,
      end: w.end || reply?.at,
      subject: clean(w.title, 120),
      outcome: w.status,
      prompt: edge?.mail || w.task ? field('spec', edge?.mail) : undefined,
      reply: reply?.mail || (w.task && w.end) ? field('result', reply?.mail) : undefined,
      incomplete: !workerSids.includes(w.sid),
      steps
    })
    for (const e of [edge, reply]) if (e) consumed.add(e.id)
    indexed.set(w.id, entries.at(-1)!)
  }
  for (const e of originalEdges) {
    if (consumed.has(e.id) || consumed.has(e.mail || '') || (!e.mail && workerNumber.has(e.id))) continue
    const a = nodes.get(e.from),
      b = nodes.get(e.to)
    const message = g.messages.find((m) => m.id === e.mail)
    const reply = message ? g.messages.find((m) => m.reply === message.id) : undefined
    if (reply) consumed.add(reply.id)
    entries.push({
      kind: e.kind,
      edge: e.id,
      returnEdge: reply && originalEdges.find((link) => link.mail === reply.id)?.id,
      worker: workerNumber.get(e.to),
      parentWorker: workerNumber.get(e.from),
      at: e.at || message?.at || 0,
      from: owner(a),
      to: owner(b),
      subject: clean(message?.subject, 120),
      end: reply?.at,
      steps: [],
      incomplete: true,
      outcome: e.outcome,
      prompt: message
        ? reader(() => readMessage(message.id))
        : e.summary
          ? reader(() => readMessage(undefined, undefined, e.summary))
          : undefined,
      reply: reply ? reader(() => readMessage(reply.id)) : undefined
    })
    indexed.set(e.id, entries.at(-1)!)
  }
  for (const [i, t] of bindings.entries()) {
    if (t.shared || consumedTurns.has(key(t))) continue
    const steps = byTurn.get(key(t)) || []
    if (steps.length)
      entries.push({ kind: 'local', from: root.owner, to: '', at: t.at, end: t.end, round: i + 1, steps })
  }
  if (root.uid && !root.dispatch) {
    const waits = await query<{ at: number }>(
      env.bot,
      `SELECT created_at at FROM item_events WHERE item_uid=? AND kind='wait_ended' ORDER BY id`,
      [root.uid]
    ).catch(() => [])
    for (const w of waits) entries.push({ kind: 'automation', from: '', to: root.owner, at: w.at, steps: [] })
  }
  let reported = 0
  for (const n of g.nodes) {
    reported += n.evidence.filter((e) => e.source === 'reported').length
    if (workers.some((w) => w.id === n.id)) continue
    const steps = n.evidence
      .filter((e) => e.source === 'machine' && e.ref.startsWith('receipt'))
      .map(traceReceipt)
    if (steps.length) entries.push({ kind: 'receipt', from: owner(n), to: '', at: 0, steps })
  }
  entries.sort((a, b) => (a.at || Infinity) - (b.at || Infinity))
  g.trace = { entries, gaps: gaps || !!g.gaps.length, reported }
  readers.set(g, sources)
  return g
}

// Item traces and session context have separate, short-lived read handles.
// The browser never specifies a database message ID or a session to search.
const traceByRequest = new WeakMap<Graph, Map<string, TraceEntry>>()
const sessionSources = new WeakMap<Graph, Map<string, Reader>>()
export const sessionReaders = (g: Graph) => sessionSources.get(g)
type SessionEnv = Pick<Env, 'query' | 'agent' | 'orch' | 'message' | 'requests'> & {
  local: Map<string, Bot>
  timelines: { epoch: string | number; tid: string; input: string; key: string; received: string[]; items: string[] }[][]
  items: Candidate[]
  base: Candidate
  dispatches: {
    id: string
    task_id: string
    status: string
    start: number
    end: number
    creator_dispatch_id: string
    creator_orca_session_id: string
    assignee_orca_session_id: string
    for_message_id: string
    retry_of_dispatch_id: string
    follow_up_of_dispatch_id: string
    origin_ref: string
  }[]
  provenance: boolean
  hasMail: boolean
  localMail: (id: string) => string
}

type Arrival = SessionTurn & { mid: string; sender: string; count: number; at: number; end: number }
type SessionReply = { id: string; request: string; at: number }
type RecordSource = { call: SessionCall; parent?: string }

// Read only addressing metadata to establish processing windows. A batch
// cannot attribute its turn's time to one request. No input/output is read.
async function arrivals(env: SessionEnv, requests: Request[], spaces: Map<string, string>) {
  const targetWorkspaces = new Set(requests.map((r) => env.local.get(r.receiver)?.workspace))
  const sids = [...spaces].filter(([, workspace]) => targetWorkspaces.has(workspace)).map(([sid]) => sid)
  if (!sids.length || !requests.length) return []
  return env.query<Arrival>(
    env.agent,
    `SELECT t.session_id sid, t.epoch, t.item_id tid,
    m.value->>'$.messageId' mid, m.value->>'$.from' sender,
    json_array_length(u.payload_json,'$.body.from.orchestration.messages') count,
    t.payload_json->>'$.body.startedAt' at, t.payload_json->>'$.body.completedAt' end
    FROM journal_items t JOIN journal_items u
      ON u.session_id=t.session_id AND u.epoch=t.epoch AND u.item_id=t.payload_json->>'$.body.userItemId'
    JOIN json_each(u.payload_json,'$.body.from.orchestration.messages') m
    WHERE t.session_id IN (SELECT value FROM json_each(?)) AND t.kind='turn' AND t.hidden=0
      AND u.kind='message' AND u.hidden=0 AND coalesce(m.value->>'$.ownerSourced',0)=0
      AND m.value->>'$.messageId' IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(sids), JSON.stringify(requests.map((r) => r.id))]
  )
}

// Only a deliberate click can ask for a Bot-to-Bot letter. Re-use the
// existing verified envelope reader if the mailbox has since been pruned.
async function sessionLetter(
  env: SessionEnv,
  r: Request,
  source: string,
  destination: string,
  reply: boolean,
  saved?: string
): Promise<Letter> {
  let partial: Letter | undefined
  if (saved && mid(saved)) {
    const result = await env.message(saved).catch(() => letter())
    if (result.state === 'complete') return { ...result, origin: 'mail' }
    if (result.body) partial = { ...result, origin: 'mail' }
  }
  const sid = reply ? source : destination
  const remote = reply ? destination : source
  if (sid && remote) {
    const candidates = await readDeliveries(env.query, env.agent, [sid]).catch(() => [])
    const d = only(
      candidates.filter(
        (d) => sessionId(d.sender) === remote && (reply ? d.req === r.id : d.isRequest && d.mid === r.id)
      )
    )
    if (d) {
      const copy = await delivered(env, d).catch(() => letter())
      if (copy.body) return copy
    }
  }
  if (partial) return partial
  if (!reply && r.req) {
    // The catalog only retains a short preview. Read the entire saved
    // request on demand, without relabelling a summary as the original.
    const [row] = await env
      .query<{ summary: string }>(
        env.orch,
        `SELECT b.record->>'$.request' summary FROM bot_requests b
       WHERE b.message_id=? AND b.from_bot_id=? AND b.to_bot_id=? AND ${env.localMail('b.message_id')}`,
        [r.id, r.sender, r.receiver]
      )
      .catch(() => [])
    return { ...letter({ body: row?.summary || r.req, payload: '{"summaryOnly":true}' }), origin: 'request' }
  }
  return letter()
}

// Status records commonly omit the foreign key. Resolve only inside the
// same epoch. Explicit references to hidden turns are never reassigned.
export const effectiveTurn = `coalesce(nullif(n.turn_item_id,''), (
  SELECT t.item_id FROM journal_items t WHERE t.session_id=n.session_id AND t.epoch=n.epoch
    AND t.kind='turn' AND t.hidden=0 AND t.ordinal<=n.ordinal ORDER BY t.ordinal DESC LIMIT 1))`

type ActionRow = ToolRow & {
  kind: 'status' | 'automation-saved' | 'bot-item-note' | 'diff' | 'tool-call'
  path: string
  memAdded: number
  memRemoved: number
  memTopics: string
  ctxChanged: string
  hasAutoResult: number
  change: string
  notes: string
}

function addWrite(owner: SessionResources, write?: ContextWrite) {
  if (!write) return
  const writes = (owner.writes ??= [])
  const prior = writes.find(
    (w) =>
      w.kind === write.kind &&
      w.target === write.target &&
      (!w.detail || !write.detail || w.detail === write.detail)
  )
  if (prior) {
    if (write.detail) prior.detail = write.detail
  } else if (writes.length < 12) writes.push(write)
}

function classifyAction(owner: SessionResources, row: ActionRow, items: Map<string, number>) {
  const { kind } = row
  if (kind === 'status') {
    const { memAdded: added, memRemoved: removed } = row
    if (added || removed)
      addWrite(owner, {
        kind: 'memory',
        target: 'MEMORY.md',
        detail: [added ? '+' + added : '', removed ? '-' + removed : ''].filter(Boolean).join('/')
      })
    for (const topic of JSON.parse(row.memTopics || '[]')) {
      if (typeof topic !== 'string' || !/^[\p{L}\d_.-]{1,48}$/u.test(topic)) continue
      const file = extractFileWrite('diff', '', 'memory/' + topic.replace(/\.md$/i, '') + '.md')
      if (file?.kind === 'memory') addWrite(owner, file)
    }
    for (const file of JSON.parse(row.ctxChanged || '[]'))
      if (['SOUL.md', 'AGENTS.md', 'MEMORY.md'].includes(file))
        addWrite(owner, extractFileWrite('diff', '', file))
    if (row.hasAutoResult) addWrite(owner, { kind: 'automation', target: 'automation', detail: 'result' })
  } else if (kind === 'automation-saved') {
    if (['created', 'updated', 'deleted'].includes(row.change))
      addWrite(owner, { kind: 'automation', target: 'automation', detail: row.change })
  } else if (kind === 'bot-item-note') {
    for (const { uid, event, to } of JSON.parse(row.notes || '[]')) {
      const number = items.get(uid)
      if (!number || !['made', 'commented', 'edited', 'linked', 'status', 'automation'].includes(event))
        continue
      const status =
        event === 'status' &&
        ['working', 'needs_you', 'waiting', 'done', 'cancelled', 'canceled'].includes(to)
      addWrite(owner, { kind: 'item', target: '#' + number, detail: status ? 'status:' + to : event })
    }
  } else {
    const tool = typeof row.tool === 'string' ? row.tool : ''
    const command = typeof row.command === 'string' ? row.command : ''
    const path = typeof row.path === 'string' ? row.path : ''
    addWrite(owner, extractFileWrite(kind, tool, path))
    if (kind !== 'tool-call') return
    const skill = extractSkill(tool, path, command)
    if (skill && !owner.skills?.includes(skill) && (owner.skills?.length || 0) < 12)
      (owner.skills ??= []).push(skill)
    if ((owner.steps?.length || 0) >= 16) return
    const step = traceStep(command, tool, row.code, Number(row.at))
    if (step) (owner.steps ??= []).push(step)
  }
}

// Preserve SQLite's epoch type through json_each. Numeric epochs compare
// equal even when the database stores one as an integer and one as a real.
const actionKey = (r: SessionTurn) => JSON.stringify([r.sid, r.epoch, r.tid])

// Only visible timeline turns, unique arrivals and verified worker turns
// are registered. Project metadata for all of them in a single batch.
async function sessionActions(
  env: SessionEnv,
  owners: Map<string, SessionResources[]>,
  items: Map<string, number>
) {
  if (!owners.size) return
  const rows = await env.query<ActionRow>(
    env.agent,
    `
    WITH wanted AS MATERIALIZED (
      SELECT value->>0 sid, value->>1 epoch, value->>2 tid FROM json_each(?)
    )
    SELECT n.session_id sid,n.epoch,w.tid,n.kind,
      CASE WHEN n.kind='status' THEN json_array_length(n.payload_json,'$.body.botMemoryUpdated.added') END memAdded,
      CASE WHEN n.kind='status' THEN json_array_length(n.payload_json,'$.body.botMemoryUpdated.removed') END memRemoved,
      CASE WHEN n.kind='status' AND json_type(n.payload_json,'$.body.botMemoryUpdated.topics')='array'
        THEN n.payload_json->'$.body.botMemoryUpdated.topics' END memTopics,
      CASE WHEN n.kind='status' AND json_type(n.payload_json,'$.body.botContext.changed')='array'
        THEN n.payload_json->'$.body.botContext.changed' END ctxChanged,
      CASE WHEN n.kind='status' AND json_type(n.payload_json,'$.body.automationResult')='object' THEN 1 ELSE 0 END hasAutoResult,
      CASE WHEN n.kind='automation-saved' THEN n.payload_json->>'$.body.change' END change,
      CASE WHEN n.kind='bot-item-note' THEN (SELECT json_group_array(json_object('uid',e.value->>'$.uid',
        'event',e.value->>'$.event','to',e.value->>'$.to')) FROM json_each(n.payload_json,'$.body.entries') e) END notes,
      CASE WHEN n.kind='diff' THEN substr(n.payload_json->>'$.body.path',-160)
        WHEN n.kind='tool-call' THEN substr(coalesce(n.payload_json->>'$.body.input.Path',
          n.payload_json->>'$.body.input.file_path',n.payload_json->>'$.body.input.path',
          n.payload_json->>'$.body.input.TypeName',''),1,260) END path,
      CASE WHEN n.kind='tool-call' THEN n.payload_json->>'$.body.name' END tool,
      CASE WHEN n.kind='tool-call' THEN substr(n.payload_json->>'$.body.input.command',1,4096) END command,
      CASE WHEN n.kind='tool-call' THEN n.payload_json->>'$.body.exitCode' END code,
      CASE WHEN n.kind='tool-call' THEN n.payload_json->>'$.observedAt' END at
    FROM journal_items n JOIN wanted w ON w.sid=n.session_id AND w.epoch=n.epoch
      AND w.tid=${effectiveTurn}
    WHERE n.session_id IN (SELECT sid FROM wanted) AND n.hidden=0
      AND n.kind IN ('bot-item-note','status','automation-saved','diff','tool-call')
      AND NOT EXISTS (SELECT 1 FROM journal_items h WHERE h.session_id=w.sid AND h.epoch=n.epoch
        AND h.item_id=w.tid AND h.kind='turn' AND h.hidden<>0)
    ORDER BY n.session_id,n.epoch,n.ordinal`,
    [JSON.stringify([...owners.keys()])]
  )
  for (const row of rows) {
    for (const owner of owners.get(actionKey(row)) || []) {
      classifyAction(owner, row, items)
      if (row.hasAutoResult && 'wake' in owner) owner.wake = 'automation'
    }
  }
}

export async function attachSessionCalls(g: Graph, env: SessionEnv) {
  const { sessions } = g.log!
  const { query, local, base } = env
  const sources = new Map<string, Reader>()
  sessionSources.set(g, sources)
  const read = (fn: Reader) => {
    const handle = 'call_' + randomUUID()
    sources.set(handle, fn)
    return handle
  }
  const incomplete = () => {
    if (!g.gaps.includes('session')) g.gaps.push('session')
    return []
  }
  const requests = env.requests.filter((r) => mid(r.id) && local.has(r.sender) && local.has(r.receiver))
  const spaces = new Map(
    (
      await query<{ sid: string; workspace: string }>(
        env.agent,
        `SELECT session_id sid,record_json->>'$.location.workspaceId' workspace FROM agent_session_records
     WHERE record_json->>'$.location.workspaceId' IN (SELECT value FROM json_each(?))
       AND coalesce(record_json->>'$.location.executionHostId',record_json->>'$.hostId','local')='local'`,
        [JSON.stringify(distinct([...local.values()].map((b) => b.workspace)))]
      ).catch(incomplete)
    ).map((s) => [s.sid, s.workspace])
  )
  const owns = (bot: string, sid: string) =>
    !!sid && spaces.get(sid) === local.get(bot)?.workspace && spaces.has(sid)
  const [deliveredTo, replies, envelopes, completions] = await Promise.all([
    arrivals(env, requests, spaces).catch(incomplete),
    env.hasMail && requests.length
      ? query<SessionReply>(
          env.orch,
          `SELECT m.id, m.reply_to request, unixepoch(m.created_at)*1000 at FROM messages m
       JOIN bot_requests b ON b.message_id=m.reply_to
       WHERE m.type='status' AND ${env.localMail('m.id')} AND ${env.localMail('b.message_id')}
       ORDER BY m.created_at,m.sequence`
        ).catch(incomplete)
      : [],
    requests.length ? readDeliveries(query, env.agent, sessions.map((s) => s.sid)).catch(incomplete) : [],
    env.hasMail && env.dispatches.length
      ? query<{id: string; dispatch: string}>(env.orch, `SELECT m.id,
          ${env.provenance ? "coalesce(p.dispatch_id,m.payload->>'$.dispatchId')" : "m.payload->>'$.dispatchId'"} dispatch
          FROM messages m ${env.provenance ? 'LEFT JOIN message_dispatch_provenance p ON p.message_id=m.id' : ''}
          WHERE m.type='worker_done' AND ${env.localMail('m.id')}`).catch(incomplete)
      : []
  ])
  const received = new Map<string, Arrival[]>()
  for (const d of deliveredTo) {
    if (!received.has(d.mid)) received.set(d.mid, [])
    received.get(d.mid)!.push(d)
  }
  const replyByRequest = new Map<string, SessionReply | undefined>()
  for (const m of replies) replyByRequest.set(m.request, replyByRequest.has(m.request) ? undefined : m)
  const records = new Map<string, RecordSource>()
  const trace = traceByRequest.get(g)
  const traceIndex = (id: string) => {
    const entry = trace?.get(id)
    return entry ? g.trace!.entries.indexOf(entry) : undefined
  }
  const items = new Map(env.items.filter((n) => n.role === 'item').map((n) => [n.id, n.number]))
  const sessionIndex = new Map(sessions.map((s, i) => [s.sid, i]))
  type Location = [number, number]
  const owners = new Map<string, SessionResources[]>()
  const register = (turn: SessionTurn, owner: SessionResources) => {
    const k = actionKey(turn)
    if (!owners.has(k)) owners.set(k, [])
    owners.get(k)!.push(owner)
  }
  const locations = new Map<string, Location>()
  const incoming = new Map<string, Location | undefined>()
  const outgoing = new Map<string, Location | undefined>()
  const bind = (map: Map<string, Location | undefined>, key: string, location: Location) =>
    map.set(key, map.has(key) ? undefined : location)
  for (const [i, turns] of env.timelines.entries()) {
    for (const [j, t] of turns.entries()) {
      if (t.tid) {
        const turn = { sid: sessions[i].sid, epoch: t.epoch, tid: t.tid }
        locations.set(key(turn), [i, j])
        register(turn, sessions[i].rounds[j])
      }
      for (const input of distinct([t.input, t.key])) bind(outgoing, sessions[i].sid + ':' + input, [i, j])
      for (const mail of t.received) bind(incoming, mail, [i, j])
    }
  }
  // One envelope may be retained in both stores. Conflicting destinations
  // or a repeated inbox ID cannot identify a single wakeup.
  const wakeups = new Map<string, Location | undefined>()
  function wake(id: string, loc: Location | undefined) {
    if (!wakeups.has(id)) wakeups.set(id, loc)
    else if (wakeups.get(id)?.join() !== loc?.join()) wakeups.set(id, undefined)
  }
  for (const m of [...replies, ...completions]) {
    if (incoming.has(m.id)) wake('dispatch' in m ? m.dispatch : m.request, incoming.get(m.id))
  }
  for (const d of envelopes) {
    const loc = locations.get(key(d))
    if (d.req && loc) wake(d.req, loc)
  }
  const scope = (uid?: string, ids?: string[]): Pick<SessionCall, 'scope' | 'item'> => {
    if (uid) return { scope: uid === base.uid ? 'item' : 'other', item: items.get(uid) }
    if (base.uid && ids?.includes(base.uid))
      return { scope: ids.length === 1 ? 'turn' : 'shared', item: base.number }
    if (ids?.length === 1) return { scope: 'other', item: items.get(ids[0]) }
    return { scope: 'chat' }
  }
  const routes = new Map<string, number>()
  const known = new Map(requests.map((r) => [r.id, r]))
  const resolved = requests.map((r) => {
    const start = !r.parentRequest && (r.depth ?? 1) <= 1 ? sessionId(r.root || '').split(':')[0] : ''
    const arrival = only(
      (received.get(r.id) || []).filter(
        (d) =>
          owns(r.receiver, d.sid) &&
          (!r.dstSid || d.sid === r.dstSid) &&
          (!d.sender || owns(r.sender, sessionId(d.sender))) &&
          (!d.sender || !(r.srcSid || start) || sessionId(d.sender) === (r.srcSid || start))
      )
    )
    const a = r.srcSid || sessionId(arrival?.sender || '') || start
    const b = r.dstSid || arrival?.sid || ''
    const source = owns(r.sender, a) ? a : ''
    const destination = owns(r.receiver, b) ? b : ''
    const ids = distinct([source, destination]).flatMap((s) => sessionIndex.get(s) ?? [])
    const parent = known.get(r.parentRequest || '')
    const parentId =
      parent &&
      parent.root &&
      parent.root === r.root &&
      parent.receiver === r.sender &&
      parent.id !== r.id &&
      (!parent.dstSid || !source || parent.dstSid === source) &&
      (parent.depth == null || r.depth == null || parent.depth < r.depth)
        ? parent.id
        : undefined
    return { r, arrival, source, destination, ids, parentId, start }
  })
  // Traverse confirmed parent references, never neighbouring timestamps.
  const included = new Set(
    resolved.filter(({ ids, r }) => ids.length || trace?.has(r.id)).map(({ r }) => r.id)
  )
  const children = new Map<string, string[]>()
  const parents = new Map<string, string>()
  for (const { r, parentId } of resolved)
    if (parentId) {
      parents.set(r.id, parentId)
      if (!children.has(parentId)) children.set(parentId, [])
      children.get(parentId)!.push(r.id)
    }
  for (const id of included) for (const child of children.get(id) || []) included.add(child)
  for (const id of included) if (parents.has(id)) included.add(parents.get(id)!)
  for (const { r, arrival, source, destination, ids, parentId, start } of resolved) {
    if (!included.has(r.id)) continue
    const sourceTurn = start && source === start ? outgoing.get(sessionId(r.root)) : undefined
    const got = incoming.get(r.id)
    const targetTurn = got && sessions[got[0]].sid === destination ? got : undefined
    const loc = sourceTurn || targetTurn
    const related = loc ? env.timelines[loc[0]][loc[1]].items : undefined
    const index = traceIndex(r.id)
    const entry = index != null ? g.trace!.entries[index] : undefined
    const reply = replyByRequest.get(r.id)
    const route = JSON.stringify([r.sender, source, r.receiver, destination])
    if (!routes.has(route)) routes.set(route, routes.size + 1)
    const timing =
      arrival && arrival.count === 1 && arrival.at > 0 && arrival.end > arrival.at
        ? { start: arrival.at, end: arrival.end }
        : undefined
    const end = reply?.at || r.recordedAt || entry?.end || r.endedAt || 0
    const association = scope(r.item, related)
    if (association.scope === 'chat' && !ids.length) association.scope = 'chain'
    const location = wakeups.get(r.id)
    const replyTurn = location && (!sourceTurn || location[0] !== sourceTurn[0] || location[1] > sourceTurn[1])
      ? location : undefined
    const saved = r.outcome === 'answered' || !!reply || !!entry?.reply || !!replyTurn
    records.set(r.id, {
      parent: parentId,
      call: {
        kind: r.purpose,
        from: local.get(r.sender)!.name,
        to: local.get(r.receiver)!.name,
        sourceSid: source,
        targetSid: destination,
        sourceBot: 'local/' + r.sender,
        targetBot: 'local/' + r.receiver,
        sourceTurn,
        targetTurn,
        replyTurn,
        at: r.at || arrival?.at || 0,
        end: end && end >= r.at ? end : undefined,
        endSource: reply?.at
          ? 'reply'
          : r.recordedAt
            ? 'outcome'
            : entry?.end
              ? 'delivery'
              : r.endedAt
                ? 'closed'
                : undefined,
        processing: timing ? [timing] : undefined,
        batched: !!arrival && arrival.count > 1,
        scope: association.scope,
        item: association.item,
        sessions: ids,
        traceIndex: index,
        route: routes.get(route),
        steps: [],
        outcome: saved ? 'answered' : r.outcome,
        prompt: read(() => sessionLetter(env, r, source, destination, false, r.id)),
        reply: saved ? read(() => sessionLetter(env, r, source, destination, true, reply?.id)) : undefined
      }
    })
    if (arrival?.count === 1) register(arrival, records.get(r.id)!.call)
  }
  const workers = env.dispatches.filter(
    (w) => sessionIndex.has(w.creator_orca_session_id) || records.has(w.for_message_id) || trace?.has(w.id)
  )
  const workerIds = new Set(workers.map((w) => w.id))
  for (const w of workers)
    for (const child of env.dispatches) {
      if (child.creator_dispatch_id !== w.id || workerIds.has(child.id)) continue
      workers.push(child)
      workerIds.add(child.id)
    }
  workers.sort((a, b) => a.start - b.start)
  // A reopened worker can have several separate receiving turns. Only
  // attribute turns that start inside one unambiguous local dispatch.
  const workerSessions = distinct(workers.map((w) => w.assignee_orca_session_id))
  const turns = workerSessions.length
    ? await query<SessionTurn & { start: number; end: number }>(
        env.agent,
        `SELECT t.session_id sid,t.epoch,t.item_id tid,t.payload_json->>'$.body.startedAt' start,
    t.payload_json->>'$.body.completedAt' end FROM journal_items t
    JOIN agent_session_records a ON t.session_id=a.session_id
    WHERE t.session_id IN (SELECT value FROM json_each(?)) AND t.kind='turn' AND t.hidden=0
      AND coalesce(a.record_json->>'$.location.executionHostId',a.record_json->>'$.hostId','local')='local'
    ORDER BY start`,
        [JSON.stringify(workerSessions)]
      ).catch(incomplete)
    : []
  const work = new Map<string, { start: number; end: number }[]>()
  const workerTurns = new Map<string, SessionTurn[]>()
  for (const turn of turns) {
    const { sid, start, end } = turn
    if (!(start > 0)) continue
    const assignment = only(
      env.dispatches.filter(
        (d) =>
          d.assignee_orca_session_id === sid &&
          d.start > 0 &&
          d.start <= start &&
          (!d.end || start < d.end + 1000)
      )
    )
    if (!assignment || !workerIds.has(assignment.id)) continue
    if (!workerTurns.has(assignment.id)) workerTurns.set(assignment.id, [])
    workerTurns.get(assignment.id)!.push(turn)
    if (!(end > start)) continue
    const spans = work.get(assignment.id) || []
    if (!spans.some((s) => s.start === start && s.end === end)) spans.push({ start, end })
    work.set(assignment.id, spans)
  }
  const task = (field: 'spec' | 'result', id: string) =>
    read(async () => {
      const [row] = await query<{ value: string }>(env.orch, `SELECT ${field} value FROM tasks WHERE id=?`, [
        id
      ])
      return { ...letter({ body: row?.value, delivered: 'yes' }), origin: 'task' }
    })
  for (const [i, w] of workers.entries()) {
    const session = sessionIndex.get(w.creator_orca_session_id)
    const index = traceIndex(w.id)
    const entry = index != null ? g.trace!.entries[index] : undefined
    const parentWorker = workers.findIndex((x) => x.id === w.creator_dispatch_id)
    const uid = w.origin_ref?.startsWith('bot-item:') ? w.origin_ref.slice(9) : ''
    records.set(w.id, {
      parent:
        w.creator_dispatch_id || w.for_message_id || w.retry_of_dispatch_id || w.follow_up_of_dispatch_id,
      call: {
        ...scope(uid),
        kind: w.retry_of_dispatch_id ? 'rework' : 'dispatch',
        at: w.start,
        end: w.end || undefined,
        endSource: w.end ? 'closed' : undefined,
        worker: i + 1,
        parentWorker: parentWorker >= 0 ? parentWorker + 1 : undefined,
        from:
          (session != null && sessions[session].owner) ||
          entry?.from ||
          records.get(w.for_message_id)?.call.to ||
          '',
        to: '',
        sourceSid: w.creator_orca_session_id,
        targetSid: w.assignee_orca_session_id,
        sessions: session == null ? [] : [session],
        traceIndex: index,
        outcome: wakeups.get(w.id) && !w.task_id ? 'answered' : w.status,
        steps: [],
        processing: work.get(w.id),
        replyTurn: wakeups.get(w.id),
        prompt: w.task_id ? task('spec', w.task_id) : undefined,
        reply: w.task_id && (w.end || wakeups.get(w.id)) ? task('result', w.task_id) : undefined
      }
    })
    for (const t of workerTurns.get(w.id) || []) register(t, records.get(w.id)!.call)
  }
  await sessionActions(env, owners, items).catch(incomplete)
  // Preserve standalone mail that has no bot_requests or dispatch row.
  for (const [id, e] of trace || []) {
    if (records.has(id) || e.kind === 'reply') continue
    const link = g.edges.find((edge) => edge.id === e.edge)
    const mail = link?.mail && g.messages.find((m) => m.id === link.mail)
    if (mail && mail.dispatch && workerIds.has(mail.dispatch)) continue
    records.set(id, {
      call: {
        kind: e.kind,
        from: e.from,
        to: e.to,
        at: e.at,
        end: e.end,
        endSource: e.end ? 'reply' : undefined,
        traceIndex: traceIndex(id),
        sessions: [],
        scope: e.association === 'shared' ? 'shared' : 'chain',
        steps: []
      }
    })
  }
  const ordered = [...records.values()].sort((a, b) => (a.call.at || Infinity) - (b.call.at || Infinity))
  const numbering = new Map(ordered.map((v, i) => [v, i]))
  for (const row of ordered) {
    const parent = row.parent && records.get(row.parent)
    if (parent && parent !== row) row.call.parentCall = numbering.get(parent)
    const c = row.call
    const entry = c.traceIndex != null ? g.trace!.entries[c.traceIndex] : undefined
    if (entry?.steps.length) c.steps = entry.steps.slice(0, 16)
    for (const field of ['prompt', 'reply'] as const) {
      const id = entry?.[field]
      const primary = id && traceReaders(g)?.get(id)
      if (!primary) continue
      const key = c[field]
      const fallback = key && sources.get(key)
      if (key) sources.delete(key)
      c[field] = read(async () => {
        const first = await primary()
        if (first.state === 'complete' || !fallback) return first
        const extra = await fallback()
        if (extra.state === 'complete' || !first.body) return extra
        // The item reader can return the 400-character catalog preview.
        // Prefer the full retained summary when both sources are summaries.
        return first.state === 'summary' && extra.state === 'summary' && extra.body.length > first.body.length
          ? extra
          : first
      })
    }
    g.log!.calls.push(row.call)
  }
}

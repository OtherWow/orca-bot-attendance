import { randomUUID } from 'node:crypto'
import type { querySqlite } from './source.ts'
import { clean, letter, traceReceipt, traceStep } from './workflow-evidence.ts'
import {
  sessionId,
  type Candidate,
  type Graph,
  type Letter,
  type TraceEntry,
  type TraceStep
} from './workflow-model.ts'

type SessionTurn = { sid: string; epoch: string; tid: string }
export type TurnBinding = SessionTurn & { input: string; at: number; end: number; shared: boolean }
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
      CASE WHEN own=0 AND json_type(payload,'$.botAnswer')='object' THEN payload->>'$.requestId' END req,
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
async function delivered(env: Env, d: Delivery): Promise<Letter> {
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
  const requests = env.requests.filter((r) => local.has(r.sender) && local.has(r.receiver) && mid(r.id))
  const known = new Map(requests.map((r) => [r.id, r]))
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
  for (const r of requests) {
    const link = linked.get(r.id)
    if (foreign.has(r.id)) continue
    if (r.item && root.uid && r.item !== root.uid && !existing.has(r.id)) continue
    if (
      existing.has(r.id) ||
      (r.item && r.item === root.uid) ||
      (r.root && r.root === root.rootKey) ||
      ((!r.item || r.item === root.uid) &&
        ((link && !link.shared) || (r.sender === botId && byInput.has(sessionId(r.root || '')))))
    ) {
      direct.add(r.id)
      if (r.root) roots.add(r.root)
    }
  }
  const calls = requests.filter(
    (r) => !foreign.has(r.id) && (direct.has(r.id) || (r.root && roots.has(r.root) && !r.item))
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
  const targetSids = new Set<string>()
  for (const r of calls) {
    const reply = main.find((d) => d.req === r.id)
    const sender = sessionId(r.srcSid || '') || sessionId(r.root || '').split(':')[0]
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
    return { r, incoming, result }
  })

  return { rounds, originalEdges, known, linked, direct, callIds }
}

function relation(
  g: Graph,
  root: Candidate,
  local: Map<string, Bot>,
  originalEdges: Graph['edges'],
  r: Request,
  incoming: Delivery | undefined,
  result: Delivery | undefined,
  subject: string,
  returned?: string
) {
  const botId = root.bot.replace(/^local\//, '')
  // Pruned mail can still have a verifiable request and answer. Give its
  // actors an endpoint in the relationship view without inventing mail.
  let edge = originalEdges.find((e) => e.id === r.id || e.mail === r.id)
  let returnEdge = returned && originalEdges.find((e) => e.mail === returned)?.id
  if (!edge && root.uid && !root.dispatch) {
    const endpoint = (id: string, sid: string) => {
      if (id === botId) return root.id
      const bot = 'local/' + id
      const existing = g.nodes.find(
        (n) => n.role === 'peer' && n.bot === bot && (n.source === 'bot_requests' || n.sid === sid)
      )
      if (existing) {
        // One actor may receive calls in different sessions. Retain every
        // call on its edge and avoid jumping to an arbitrary session.
        if (existing.source === 'bot_requests') {
          if (existing.sid !== sid) existing.sid = ''
          if (subject && id === r.receiver) existing.title = subject
        }
        return existing.id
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
    const from = endpoint(r.sender, result?.sid || sessionId(incoming?.sender || ''))
    const to = endpoint(r.receiver, incoming?.sid || sessionId(result?.sender || ''))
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
    if (result) {
      returnEdge = 'return_' + id
      g.edges.push({ id: returnEdge, from: to, to: from, kind: 'reply', at: result.at })
    }
  }

  return { edge, returnEdge }
}

export async function attachExecution(g: Graph, env: Env) {
  const { root, query, bindings } = env
  const local = new Map(env.bots.filter((b) => b.host === 'local').map((b) => [b.id, b]))
  const sources = new Map<string, Reader>()
  const entries: TraceEntry[] = []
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
  for (const { r, incoming, result } of rounds) {
    const link = linked.get(r.id)
    const group = r.root || r.id
    if (!groups.has(group)) groups.set(group, groups.size + 1)
    const route = JSON.stringify([r.sender, r.receiver])
    if (!routes.has(route)) routes.set(route, routes.size + 1)
    const returned = g.messages.find((m) => m.reply === r.id)
    const saved = g.messages.find((m) => m.id === r.id)
    const subject = clean(r.subject || saved?.subject || incoming?.subject, 120)
    const steps = incoming && incoming.size === 1 ? byTurn.get(key(incoming)) || [] : []
    if (incoming) consumedTurns.add(key(incoming))
    consumed.add(r.id)
    if (returned) consumed.add(returned.id)
    const { edge, returnEdge } = relation(
      g,
      root,
      local,
      originalEdges,
      r,
      incoming,
      result,
      subject,
      returned?.id
    )
    entries.push({
      kind: r.purpose,
      from: local.get(r.sender)!.name,
      to: local.get(r.receiver)!.name,
      edge: edge?.id,
      returnEdge,
      route: routes.get(route),
      at: r.at || incoming?.at || 0,
      end: result?.at || returned?.at || r.endedAt || undefined,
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
  }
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

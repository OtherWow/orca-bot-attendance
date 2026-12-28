import { join } from 'node:path'
import { stat } from 'node:fs/promises'
import { profileStateFile, querySqlite as readSqlite } from './source.ts'
import { orcaDataDir } from './entry.ts'
import { clean, commandEvidence, letter, receipts, reported } from './workflow-evidence.ts'
import {
  associate,
  buildWorkflowCatalog,
  sessionId,
  type Candidate,
  type Edge,
  type Evidence,
  type Graph,
  type Mail,
  type NodeData,
  type Period,
  type Target,
  type WorkflowCatalog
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
  sid: string
  turn: string
  kind: string
  id: string
  value: string
  at: number
  end: number
  code: number | null
  output: string
}
type Journal = {
  periods: Period[]
  received: Map<string, string>
  sent: Map<string, string>
  commands: Map<string, Evidence[]>
}
const unique = (a: string[]) => [...new Set(a.filter(Boolean))]
const one = (a: string[]) => (unique(a).length === 1 ? a.find(Boolean) : undefined)
const placeholders = (ids: string[]) => ids.map(() => '?').join(',')

// Join through the actual input item, not its proximity in ordinal or wall time.
// Only project the structured mail IDs and CLI delivery receipts, never user text.
export function indexTurns(rows: TurnRow[], items: Candidate[]): Journal {
  const periods: Period[] = [],
    received = new Map<string, string>(),
    sent = new Map<string, string>(),
    commands = new Map<string, Evidence[]>()
  const turns = new Map<string, TurnRow[]>()
  const known = new Map(items.map((i) => [i.id, i]))
  for (const r of rows) {
    const key = r.sid + '|' + r.turn
    if (!r.turn) continue
    if (!turns.has(key)) turns.set(key, [])
    turns.get(key)!.push(r)
  }
  const link = (map: Map<string, string>, msg: string, id: string) => {
    if (!/^msg_[\w-]+$/.test(msg)) return
    map.set(msg, map.has(msg) && map.get(msg) !== id ? '' : id)
  }
  for (const group of turns.values()) {
    const turn = group.find((r) => r.kind === 'turn')
    if (!turn) continue
    const id = one(
      group
        .filter((r) => r.kind === 'bot-item-note')
        .flatMap((r) => JSON.parse(r.value || '[]').map((v: { uid: string }) => v.uid))
    )
    if (!id || known.get(id)?.sid !== turn.sid) continue
    periods.push({ id, turn: turn.id, start: turn.at, end: turn.end || 0 })
    for (const r of group) {
      if (r.kind === 'turn') {
        for (const m of JSON.parse(r.value || '[]')) if (m?.messageId) link(received, m.messageId, id)
      }
      if (r.kind !== 'tool-call' || !r.value) continue
      if (/\borca(?:\.exe)?\s+orchestration\s+(send|reply|ask)\b/i.test(r.value))
        for (const m of (r.output || '').matchAll(/(?:^|\n)messageId=(msg_[\w-]+)/g)) link(sent, m[1], id)
      const e = commandEvidence(r.value, r.code, 'journal_items · ' + r.at)
      if (e) {
        if (!commands.has(id)) commands.set(id, [])
        commands.get(id)!.push(e)
      }
    }
  }
  return { periods, received, sent, commands }
}
type MailRow = Mail & { item: string; sender: string; receiver: string }
type Details = { id: string; request: string; input: string; output: string }
type EventRow = { id: string; event: number; text: string; kind: string }

// SQLite commits can be visible in the WAL long before a checkpoint touches the database.
async function databaseVersion(file: string) {
  const versions = await Promise.all(
    [file, file + '-wal'].map((path) =>
      stat(path, { bigint: true }).then((s) => [s.ino, s.size, s.mtimeNs].join('/'), () => '')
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
    )
    return record &&
      !remote(record.host) &&
      record.workspace === (ctx?.workspaceId || workspace.activeWorkspaceKey || workspace.activeWorktreeId)
      ? id
      : ''
  }
  async function catalog(profileFile?: string) {
    const gaps: string[] = []
    const [{ bots }, raw, dispatches] = await Promise.all([
      profile(profileFile),
      querySqlite<Candidate>(
        bot,
        `SELECT uid id,uid,number,title,owner_bot_id bot,chat_id sid,
      created_at start,coalesce(closed_at,0) end,status,version FROM items ORDER BY created_at DESC`
      ),
      querySqlite<Candidate>(
        orch,
        `SELECT d.id id,d.id dispatch,d.task_id task,d.run_id run,
      d.assignee_orca_session_id sid,substr(d.origin_ref,10) uid,d.creator_dispatch_id parent,
      coalesce(d.retry_of_dispatch_id,d.follow_up_of_dispatch_id) retry,d.status status,t.task_title title,
      unixepoch(d.dispatched_at)*1000 start,coalesce(unixepoch(d.completed_at)*1000,0) end
      FROM dispatch_contexts d JOIN tasks t ON t.id=d.task_id
      WHERE d.origin_ref LIKE 'bot-item:%' AND (d.host_scope IS NULL OR d.host_scope->>'$.kind'='local')`
      ).catch(() => {
        gaps.push('dispatch_contexts')
        return []
      })
    ])
    const owners = new Map(bots.filter((b) => b.host === 'local').map((b) => [b.id, b.name]))
    const items = raw
      .filter((r) => owners.has(r.bot))
      .map((r) => ({
        ...r,
        title: clean(r.title),
        sid: sessionId(r.sid || ''),
        owner: owners.get(r.bot)!,
        bot: 'local/' + r.bot
      }))
    const byId = new Map(items.map((i) => [i.id, i]))
    for (const d of dispatches) {
      const base = byId.get(d.uid)
      if (!base) continue
      const item = {
        ...base,
        ...d,
        title: clean(d.title) || base.title,
        owner: sessionId(d.sid || '') || d.dispatch!,
        sid: sessionId(d.sid || ''),
        parent: d.parent || base.id
      }
      items.push(item)
    }
    return { items, bots, gaps }
  }
  async function journal(sids: string[], items: Candidate[], tools: boolean, gaps: string[]) {
    if (!sids.length) return indexTurns([], [])
    const list = placeholders(sids)
    const rows = await querySqlite<TurnRow>(
      agent,
      `
     SELECT j.session_id sid, j.item_id turn, j.kind, j.epoch||'/'||j.ordinal id,
        (SELECT json_group_array(json_object('messageId',inbox.value->>'$.messageId'))
          FROM json_each(u.payload_json,'$.body.from.orchestration.messages') inbox) value,
        coalesce(j.payload_json->>'$.body.startedAt',j.payload_json->>'$.observedAt') at,
        j.payload_json->>'$.body.completedAt' end,null code,null output
     FROM journal_items j LEFT JOIN journal_items u ON j.session_id=u.session_id AND j.epoch=u.epoch
        AND u.item_id=j.payload_json->>'$.body.userItemId' AND u.hidden=0
     WHERE j.session_id IN (${list}) AND j.kind='turn' AND j.hidden=0
     UNION ALL SELECT session_id,turn_item_id,kind,item_id,
        CASE WHEN kind='bot-item-note' THEN
          (SELECT json_group_array(json_object('uid',note.value->>'$.uid')) FROM json_each(payload_json,'$.body.entries') note)
          ELSE substr(payload_json->>'$.body.input.command',1,4096) END,
        payload_json->>'$.observedAt',null,payload_json->>'$.body.exitCode',
        substr(payload_json->>'$.body.output.head',1,1024)
     FROM journal_items WHERE session_id IN (${list}) AND hidden=0 AND kind IN ('bot-item-note'${tools ? ",'tool-call'" : ''})`,
      [...sids, ...sids]
    ).catch(() => {
      gaps.push('journal_items')
      return []
    })
    return indexTurns(rows, items)
  }
  // Keep just one short-lived catalog and journal across adjacent label batches.
  // New turns invalidate their journal without forcing another directory scan.
  let recent: {
    at: number
    stamp: string
    catalog: ReturnType<typeof catalog>
    journal?: { key: string; value: ReturnType<typeof journal> }
  } | undefined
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
    const [{ index, items, gaps }, turns] = await Promise.all([cachedCatalog(), databaseVersion(agent)])
    try {
      const sids = unique(targets.filter((t) => t.start || t.turn).map((t) => sessionId(t.sid || t.chatId))).sort()
      const key = JSON.stringify([turns, sids])
      if (index.journal?.key !== key) index.journal = { key, value: journal(sids, items, false, gaps) }
      const { periods } = await index.journal.value
      if (gaps.length && recent === index) recent = undefined
      return targets.map((t) => associate(items, t, periods))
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

  async function graph(selected: string): Promise<Graph> {
    const { items, bots, gaps } = await catalog()
    const byId = new Map<string, Candidate & { source?: string }>(items.map((i) => [i.id, i]))
    const current = byId.get(selected)
    if (!current) throw Error('Unavailable')
    const directory = new Map(bots.filter((b) => b.host === 'local').map((b) => [b.id, b]))
    const [mail, events, files] = await Promise.all([
      querySqlite<MailRow>(
        orch,
        `SELECT m.id, m.type, m.subject, coalesce(m.reply_to,'') reply, unixepoch(m.created_at)*1000 at,
       coalesce(CASE WHEN m.from_handle=d.assignee_handle THEN d.assignee_orca_session_id END,
          fr.coordinator_orca_session_id,m.from_handle) "from",
       coalesce(CASE WHEN m.to_handle=d.assignee_handle THEN d.assignee_orca_session_id END,
          tr.coordinator_orca_session_id,m.to_handle) "to",
       m.run_id run,coalesce(p.dispatch_id,m.payload->>'$.dispatchId','') dispatch,
       coalesce(p.task_id,m.payload->>'$.taskId','') task,coalesce(b.root_key,'') root,
       b.from_bot_id sender,b.to_bot_id receiver,b.record->>'$.item' item
       FROM messages m LEFT JOIN bot_requests b ON b.message_id=m.id
       LEFT JOIN message_dispatch_provenance p ON p.message_id=m.id
       LEFT JOIN dispatch_contexts d ON d.id=coalesce(p.dispatch_id,m.payload->>'$.dispatchId')
       LEFT JOIN runs fr ON m.from_handle='run:'||fr.id
       LEFT JOIN runs tr ON m.to_handle='run:'||tr.id
       WHERE NOT EXISTS(SELECT 1 FROM peer_mail_messages pm WHERE pm.message_id=m.id)
       ORDER BY m.created_at,m.sequence`
      ).catch(() => {
        gaps.push('messages')
        return []
      }),
      querySqlite<EventRow>(
        bot,
        `SELECT item_uid id,id event,kind,coalesce(data->>'$.text',data->>'$.note') text
       FROM item_events WHERE kind IN ('commented','status') AND text IS NOT NULL ORDER BY id`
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
      if (!eventsById.has(event.id)) eventsById.set(event.id, [])
      eventsById.get(event.id)!.push(event)
      for (const id of event.text?.match(/\bmsg_[\w-]+/g) || []) {
        if (!mentions.has(id)) mentions.set(id, [])
        mentions.get(id)!.push(event.id)
      }
    }
    const main = await journal(unique([current.sid]), items, true, gaps)
    const raw = mail.filter(
      (m) => (!m.sender || directory.has(m.sender)) && (!m.receiver || directory.has(m.receiver))
    )
    for (const m of raw) {
      m.from = sessionId(m.from || '')
      m.to = sessionId(m.to || '')
    }
    const index = new Map(raw.map((m) => [m.id, m]))
    const journals = [main]
    const endpoint = (m: MailRow, from: boolean) => {
      const sid = from ? m.from : m.to
      const ctx = byId.get(m.dispatch)
      if (ctx && (!m.task || ctx.task === m.task) && ctx.run === m.run) {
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
    // their recorded endpoints, without reading every tool output on the machine.
    if (other.length) journals.push(await journal(other, items, other.length <= 24, gaps))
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
      messages.push({ ...meta, from, to, subject: clean(m.subject, 512) })
      edges.push({
        id: m.id,
        from,
        to,
        mail: m.id,
        kind:
          m.reply || m.type === 'worker_done'
            ? 'reply'
            : /返修|退修|返工|重做|修訂|rework|revision|reject/i.test(m.subject + ' ' + byId.get(to)?.title)
              ? 'rework'
              : 'handoff'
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
    if (tasks.length)
      details.push(
        ...(await querySqlite<Details>(
          orch,
          `SELECT id, spec request, deps input,result output
     FROM tasks WHERE id IN (${placeholders(tasks)})`,
          tasks
        ))
      )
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
    return { selected, nodes, edges, messages, line, gaps, receiptDir }
  }
  return { focus, match, graph, message, list }
}

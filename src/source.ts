// Cross-platform adapter for Orca (macOS & Windows).
// No shell interpolation, credentials, raw CLI output buffers or database rows in logs.
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'
import { homedir } from 'node:os'
import { constants, realpathSync } from 'node:fs'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { Worker } from 'node:worker_threads'
import { childEnv, orcaDataDir, orcaPaths } from './entry.ts'
import {
  AVATAR_CHUNK,
  HISTORY_LIMIT,
  RETENTION,
  UNREAD_WINDOW,
  isAvatarEmoji,
  isFolderColor,
  peerWorkerKey,
  validTime,
  type Bot,
  type BotFolder,
  type BotTask,
  type Group,
  type Identity,
  type OpenChat,
  type Point,
  type Sample,
  type SessionMeta,
  type Signal,
  type Terminal
} from './model.ts'

const root = orcaDataDir()
type SqlParam = string | number
type SqliteModule = typeof import('node:sqlite')
let sqliteLoader: Promise<SqliteModule | null> | undefined

function loadNodeSqlite(): Promise<SqliteModule | null> {
  return (sqliteLoader ??= import('node:sqlite').catch(() => null))
}

const sqliteWorkerSource = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
let db;
try {
  db = new DatabaseSync(workerData.fullPath, { readOnly: true, timeout: 500 });
  const rows = db.prepare(workerData.query).all(...workerData.params);
  parentPort.postMessage({ ok: true, rows: rows.map((row) => ({ ...row })) });
} catch {
  parentPort.postMessage({ ok: false });
} finally {
  try {
    db?.close();
  } catch {}
}
`

function querySqliteInWorker<T>(fullPath: string, query: string, params: readonly SqlParam[]): Promise<T[]> {
  return new Promise((resolve, reject) => {
    let settled = false
    const worker = new Worker(sqliteWorkerSource, {
      eval: true,
      execArgv: ['--no-warnings'],
      workerData: { fullPath, query, params: [...params] }
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      worker.unref()
      void worker.terminate()
      reject(new Error('metadata unavailable'))
    }, 15_000)
    timer.unref?.()
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    worker.once('message', (msg: { ok?: boolean; rows?: T[] }) => {
      finish(() => {
        if (msg?.ok && Array.isArray(msg.rows)) resolve(msg.rows)
        else reject(new Error('metadata unavailable'))
      })
    })
    worker.once('error', () => finish(() => reject(new Error('metadata unavailable'))))
    worker.once('exit', () => finish(() => reject(new Error('metadata unavailable'))))
  })
}

export function interpolateFallbackSql(query: string, params: readonly SqlParam[]): string {
  if (!params.length) return query
  let idx = 0
  let out = ''
  let inSingleQuote = false
  for (let i = 0; i < query.length; i++) {
    const ch = query[i]
    if (inSingleQuote) {
      out += ch
      if (ch === "'") {
        if (query[i + 1] === "'") {
          out += "'"
          i++
        } else {
          inSingleQuote = false
        }
      }
      continue
    }
    if (ch === "'") {
      inSingleQuote = true
      out += ch
      continue
    }
    if (ch === '?') {
      if (idx >= params.length) throw new Error('metadata unavailable')
      const val = params[idx++]
      if (typeof val === 'number') {
        if (!Number.isFinite(val)) throw new Error('metadata unavailable')
        out += String(val)
      } else if (typeof val === 'string' && !val.includes('\0')) {
        out += "'" + val.replaceAll("'", "''") + "'"
      } else {
        throw new Error('metadata unavailable')
      }
      continue
    }
    out += ch
  }
  if (inSingleQuote || idx !== params.length) throw new Error('metadata unavailable')
  return out
}

function selectJson<T>(file: string, args: string[], maxBuffer = 4 * 1024 * 1024): Promise<T> {
  return new Promise((resolve, reject) =>
    execFile(
      file,
      args,
      { env: childEnv(), timeout: 8500, maxBuffer, encoding: 'utf8', windowsHide: true },
      (err, out) => {
        if (err) return reject(new Error('metadata unavailable'))
        try {
          resolve(JSON.parse(out.trim() || '[]') as T)
        } catch {
          reject(new Error('invalid metadata'))
        }
      }
    )
  )
}

export async function querySqlite<T>(
  fullPath: string,
  query: string,
  params: readonly SqlParam[] = []
): Promise<T[]> {
  const sqlite = await loadNodeSqlite()
  if (sqlite) {
    return querySqliteInWorker<T>(fullPath, query, params)
  }
  if (process.platform === 'win32') throw new Error('metadata unavailable')
  const rendered = interpolateFallbackSql(query, params)
  return selectJson<T[]>('/usr/bin/sqlite3', [
    '-init',
    '/dev/null',
    '-readonly',
    '-json',
    '-cmd',
    '.timeout 500',
    fullPath,
    rendered
  ])
}

const sql = <T>(db: string, query: string, params: readonly SqlParam[] = []) =>
  querySqlite<T>(join(root, db), query, params)

type Roster = Pick<Bot, 'id' | 'name' | 'workspace' | 'agent' | 'model' | 'effort' | 'paused' | 'avatar'> & {
  home: string
  avatarFolder?: string
}
export type DirectoryEntry = Pick<Bot, 'id' | 'name' | 'agent' | 'paused' | 'specialty'> & { server: string }
type Member = {
  gid: string
  name: string
  workspace?: string
  bot: string
  sid: string
  foreignCount: number
  former: number
}
export type RawNeedInterval = {
  uid: string
  number: number
  botId: string
  chatId: string
  title?: string
  start: number
  end: number
  snoozedUntil?: number
}
export type RawActiveItem = Omit<BotTask, 'bot' | 'group'> & { botId: string }
export type WorkerContextRow = {
  sid: string
  dispatchId: string
  parentSid?: string
  itemUid?: string
  taskTitle?: string
}
export type GroupOwnerTurn = { gid: string; sid: string; at: number }
export type LocalTurn = {
  parent?: string
  uid?: string
  submitted?: number
  personal?: number
  personTurns?: number
  convName?: string
  requested?: number
  current?: number
  activity?: number
  pending?: string
  pendingAt?: number
  retries?: number
  workspace: string
  sid: string
  start: number
  end: number
  result: string
  phase: string
  last: string
  at: number
}
type Agent = Point & {
  childWorking?: boolean
  tabTitle?: string
  parent?: string
  taskTitle?: string
  sid: string
  pane: string
  agent: string
}
type TerminalPane = Omit<Terminal, 'seen' | 'bot' | 'group'>
type Workspace = {
  host: string
  id: string
  home: boolean
  bot: string
  group: string
  agents: Agent[]
  terminals?: TerminalPane[]
  ownerId?: string
}
export type PeerEnv = { id: string; name: string }
export type Page = {
  knownPeers?: string[]
  hostNames?: Record<string, string>
  ownershipIncomplete?: boolean
  outside?: (Agent & { workspace: string; host: string })[]
  hosts: string[]
  omitted: string[]
  partialHosts?: string[]
  partial: boolean
  rows: Workspace[]
}
export type Inputs = {
  directory?: DirectoryEntry[] | null
  folders?: BotFolder[] | null
  roster: Roster[] | null
  rosterPartial?: boolean
  members: Member[] | null
  turns: LocalTurn[] | null
  page: Page | null
  needsYou?: RawNeedInterval[] | null
  activeItems?: RawActiveItem[] | null
  openChats?: OpenChat[] | null
  workerBindings?: Binding[]
  workerContexts?: WorkerContextRow[] | null
  groupOwnerTurns?: GroupOwnerTurn[] | null
  sessionAcks?: Record<string, number> | null
  incremental?: boolean
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function pausedFlag(value: unknown) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true
  if (value === false || value === 0 || value === '0' || value === 'false') return false
  return undefined
}

const cleanText = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

export function projectBotDirectory(raw: unknown): DirectoryEntry[] {
  const envelope = asObj(raw)
  const bots = asObj(envelope?.result)?.bots
  if (envelope?.ok !== true || !Array.isArray(bots)) throw new Error('invalid metadata')
  const entries: DirectoryEntry[] = []
  for (const rawBot of bots) {
    const item = asObj(rawBot)
    if (!item || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || !item.name)
      continue
    const host = asObj(item.server)
    const server = cleanText(host?.name) || cleanText(host?.on)
    if (item.server != null && !server) continue
    entries.push({
      id: item.id,
      name: item.name,
      server,
      agent: cleanText(item.agent),
      paused: pausedFlag(item.paused),
      specialty:
        typeof item.specialty === 'string'
          ? item.specialty.trim().replace(/\s+/g, ' ').slice(0, 240)
          : undefined
    })
  }
  return entries
}

export async function botDirectory() {
  return runOrcaCli(['bot', 'list', '--json'], projectBotDirectory).catch(() => null)
}

// Local ids are authoritative. Remote workspace ids are not directory ids.
export function applyDirectory(bots: Bot[], names: Page['hostNames'], entries?: DirectoryEntry[] | null) {
  if (!entries && !names) return
  const byKey = new Map<string, DirectoryEntry | null>()
  const pair = (server: string, name: string) => JSON.stringify([server, name])
  for (const entry of entries ?? []) {
    const key = entry.server ? pair(entry.server, entry.name) : 'local/' + entry.id
    byKey.set(key, byKey.has(key) ? null : entry)
  }
  const counts = new Map<string, number>()
  for (const bot of bots) {
    if (bot.host === 'local') continue
    const key = pair(bot.host, bot.name)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const bot of bots) {
    const local = bot.host === 'local'
    const server = names?.[bot.host]
    if (!local && !server) continue
    const entry = byKey.get(local ? bot.id : pair(server!, bot.name))
    if (!local && (entry === null || counts.get(pair(bot.host, bot.name)) !== 1)) {
      // A previously unique match may have become ambiguous since the last refresh.
      delete bot.botId
      delete bot.specialty
      delete bot.paused
      continue
    }
    if (!entry) continue
    if (!local) bot.botId = entry.id
    if (entry.specialty !== undefined) bot.specialty = entry.specialty
    if (entry.paused !== undefined && (!local || bot.paused === undefined)) bot.paused = entry.paused
    if (!bot.agent && entry.agent) bot.agent = entry.agent
  }
}

function projectAgents(rawAgents: unknown, ownerChat: string, outside: boolean, home: boolean): Agent[] {
  if (!Array.isArray(rawAgents)) return []
  const result: Agent[] = []
  for (const item of rawAgents) {
    const a = asObj(item)
    if (!a) continue
    const sid = a.orcaSessionId
    const pane = a.paneKey
    if (
      typeof sid !== 'string' ||
      !sid ||
      typeof pane !== 'string' ||
      !pane.startsWith('structured-agent-session-')
    )
      continue
    const main = asObj(a.mainAgent)
    const children = Array.isArray(a.children) ? a.children : []
    const state = (main?.state ?? a.state) as Point['state']
    // Bot-owned project worktrees bypass attachWorkers. Verify both ends of the
    // parent link before treating a structured chat as a dispatched task.
    const parent = ownerChat && sessionFromPane(cleanText(a.parentPaneKey))
    const validPane = sessionFromPane(pane) === sid
    const linked = validPane && parent && parent !== sid && parent === ownerChat
    const live = state === 'working' || state === 'waiting' || state === 'blocked'
    const taskTitle = live && (linked || (outside && validPane)) ? shortTitle(a.taskTitle) : ''
    result.push({
      sid,
      pane,
      ...(linked ? { parent } : {}),
      // The paired host's Bot workspace inventory includes idle chat tabs.
      // Exclude projects, group members and children even on a direct host read.
      ...(home && validPane && !a.parentPaneKey && isReopenableLocalBotChatId(sid)
        ? { tabTitle: shortTitle(a.conversationName) }
        : {}),
      ...(taskTitle ? { taskTitle } : {}),
      agent: typeof a.agentType === 'string' ? a.agentType : '',
      childWorking: children.some((c) => asObj(c)?.state === 'working'),
      state,
      at: (main?.stateStartedAt ?? a.stateStartedAt) as number,
      outcome: typeof main?.outcome === 'string' ? main.outcome : ''
    })
  }
  return result
}

export function terminalTab(pane: unknown): string {
  if (typeof pane !== 'string' || pane.length !== 73) return ''
  const [tab, leaf] = pane.split(':')
  return uuidPattern.test(tab) && uuidPattern.test(leaf) ? tab : ''
}

// Keep only explicit agent metadata. Shell labels, command lines, task
// descriptions and output previews must never serve as terminal titles.
function projectTerminals(raw: unknown, workspace: string): TerminalPane[] {
  if (!workspace || !Array.isArray(raw)) return []
  const out: TerminalPane[] = []
  for (const value of raw) {
    const a = asObj(value)
    if (!a || typeof a.paneKey !== 'string' || !terminalTab(a.paneKey) || a.hasLivePty === false) continue
    const main = asObj(a.mainAgent)
    const state = main?.outcome === 'unconfirmed' ? undefined : main?.state ?? a.state
    const started = main?.stateStartedAt ?? a.stateStartedAt
    const title = shortTitle(a.conversationName)
    const agent = cleanText(a.agentType)
    out.push({
      workspace, sid: a.paneKey,
      ...(isReopenableLocalBotChatId(a.orcaSessionId) ? { sessionId: a.orcaSessionId } : {}),
      ...(title ? { title } : {}),
      ...(/^[a-z0-9_-]{1,32}$/i.test(agent) ? { agent } : {}),
      ...(state === 'working' || state === 'done' || state === 'waiting' || state === 'blocked' ? { state } : {}),
      at: typeof started === 'number' && Number.isSafeInteger(started) && started > 0 ? started : 0
    })
  }
  return out
}

export function projectPairedHosts(raw: unknown): PeerEnv[] {
  const envelope = asObj(raw)
  if (!envelope || envelope.ok !== true) throw new Error('invalid metadata')
  const res = asObj(envelope.result)
  if (!res || !Array.isArray(res.hosts)) throw new Error('invalid metadata')
  const out: PeerEnv[] = []
  for (const item of res.hosts) {
    const h = asObj(item)
    if (
      !h ||
      h.kind !== 'environment' ||
      typeof h.id !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(h.id)
    )
      continue
    out.push({
      id: h.id,
      name: typeof h.name === 'string' ? h.name : ''
    })
  }
  return out
}

export function projectWorktreePage(raw: unknown): Page {
  const envelope = asObj(raw)
  if (!envelope || envelope.ok !== true) throw new Error('invalid metadata')
  const res = asObj(envelope.result)
  if (!res || !Array.isArray(res.worktrees)) throw new Error('invalid metadata')
  const scope = asObj(res.hostScope)
  if (
    !Array.isArray(scope?.hostIds) ||
    !Array.isArray(scope?.omittedHostIds) ||
    !scope.hostIds.every((x): x is string => typeof x === 'string') ||
    !scope.omittedHostIds.every((x): x is string => typeof x === 'string')
  )
    throw new Error('invalid metadata')
  const hosts = scope.hostIds
  const omitted = scope.omittedHostIds
  const worktrees = res.worktrees
  const partial =
    res.truncated !== false || (typeof res.totalCount === 'number' && res.totalCount > worktrees.length)

  const outside: (Agent & { workspace: string; host: string })[] = []
  const rows: Workspace[] = []
  for (const entry of worktrees) {
    const w = asObj(entry)
    if (!w) continue
    const host = typeof w.hostId === 'string' ? w.hostId : ''
    const worktreeId = typeof w.worktreeId === 'string' ? w.worktreeId : ''
    const bot = typeof w.bot === 'string' ? w.bot : ''
    const home = w.botHome === true
    const ownerChat = bot && !home && worktreeId ? cleanText(asObj(w.botOwner)?.originChatSessionId) : ''
    const agents = projectAgents(w.agents, ownerChat, !bot && !!worktreeId, home && !!bot && !!worktreeId)
    if (!bot) {
      for (const agent of agents) {
        outside.push({ ...agent, host, workspace: worktreeId })
      }
    }
    const normalizedPath = typeof w.path === 'string' ? w.path.replaceAll('\\', '/') : ''
    const group =
      w.workspaceKind === 'folder-workspace' && /\/\.orca\/bots\/group-[^/]+$/.test(normalizedPath)
        ? typeof w.displayName === 'string'
          ? w.displayName
          : ''
        : ''
    if (bot || group !== '') {
      const terminals = bot && !group ? projectTerminals(w.agents, worktreeId) : []
      const ownerId = terminals.length && !home ? asObj(w.botOwner)?.botId : undefined
      rows.push({
        host,
        id: home || group !== '' ? worktreeId : '',
        home,
        bot,
        group,
        agents,
        ...(terminals.length ? { terminals } : {}),
        ...(isValidLocalBotId(ownerId) ? { ownerId } : {})
      })
    }
  }
  return { hosts, omitted, partial, outside, rows }
}

export function projectActiveWorkers(raw: unknown): { id: string; task: string; workspace: string }[] {
  const envelope = asObj(raw)
  if (!envelope || envelope.ok !== true) throw new Error('invalid metadata')
  const res = asObj(envelope.result)
  const scope = asObj(res?.scope)
  const pageInfo = asObj(res?.page)
  if (
    !res ||
    scope?.source !== 'all' ||
    pageInfo?.hasMore !== false ||
    !Array.isArray(res.workers)
  )
    throw new Error('invalid metadata')
  const out: { id: string; task: string; workspace: string }[] = []
  for (const item of res.workers) {
    const w = asObj(item)
    const proj = asObj(w?.projection)
    const host = asObj(proj?.host)
    const liveness = asObj(proj?.liveness)
    const ws = asObj(proj?.workspace)
    if (
      w?.dispatchStatus === 'dispatched' &&
      host?.kind === 'local' &&
      liveness?.verdict === 'live'
    ) {
      out.push({
        id: typeof w.dispatchId === 'string' ? w.dispatchId : '',
        task: typeof w.taskId === 'string' ? w.taskId : '',
        workspace: typeof ws?.id === 'string' ? ws.id : ''
      })
    }
  }
  return out
}

export function projectDispatch(raw: unknown): {
  id: string
  task: string
  parent: string
  sid: string
  from: string
  status: string
} {
  const envelope = asObj(raw)
  if (!envelope || envelope.ok !== true) throw new Error('invalid metadata')
  const res = asObj(envelope.result)
  const d = asObj(res?.dispatch)
  if (!d) throw new Error('invalid metadata')
  return {
    id: typeof d.id === 'string' ? d.id : '',
    task: typeof d.task_id === 'string' ? d.task_id : '',
    parent: typeof d.creator_orca_session_id === 'string' ? d.creator_orca_session_id : '',
    sid: typeof d.assignee_orca_session_id === 'string' ? d.assignee_orca_session_id : '',
    from: typeof d.dispatched_at === 'string' ? d.dispatched_at : '',
    status: typeof d.status === 'string' ? d.status : ''
  }
}

export function projectPeerPulse(raw: unknown): (Pulse[number] & { pane: string })[] {
  const envelope = asObj(raw)
  if (!envelope || envelope.ok !== true) throw new Error('invalid metadata')
  const res = asObj(envelope.result)
  const scope = asObj(res?.hostScope)
  const hostIds = Array.isArray(scope?.hostIds) ? scope.hostIds : null
  if (
    !res ||
    res.truncated !== false ||
    !hostIds ||
    hostIds.length !== 1 ||
    hostIds[0] !== 'local' ||
    !Array.isArray(res.agents)
  )
    throw new Error('invalid metadata')
  const out: (Pulse[number] & { pane: string })[] = []
  for (const item of res.agents) {
    const a = asObj(item)
    if (!a || a.hostId !== 'local') continue
    if (a.kind === 'chat') {
      if (typeof a.paneKey !== 'string') continue
      out.push({
        sid: typeof a.orcaSessionId === 'string' ? a.orcaSessionId : '',
        workspace: typeof a.worktreeId === 'string' ? a.worktreeId : '',
        state: typeof a.state === 'string' ? a.state : '',
        updated: typeof a.updatedAt === 'number' ? a.updatedAt : Number.NaN,
        kind: 'chat',
        pane: a.paneKey
      })
    } else if (a.kind === 'terminal') {
      out.push({
        sid: typeof a.orcaSessionId === 'string' ? a.orcaSessionId : '',
        workspace: typeof a.worktreeId === 'string' ? a.worktreeId : '',
        state: typeof a.state === 'string' ? a.state : '',
        updated: typeof a.updatedAt === 'number' ? a.updatedAt : Number.NaN,
        kind: 'terminal',
        pane: typeof a.paneKey === 'string' ? a.paneKey : ''
      })
    }
  }
  return out
}

function runOrcaCli<T>(args: string[], project: (raw: unknown) => T): Promise<T> {
  return new Promise((resolve, reject) =>
    execFile(
      orcaPaths().cli,
      args,
      { env: childEnv(), timeout: 12_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (err, out) => {
        // Orca returns a structured per-chat refusal with exit code 1.
        // No other failed command, timeout, or receipt signals success.
        const refusal = err?.code === 1 && !err.killed && !err.signal &&
          args[0] === 'bot' && args[1] === 'chats' && args[2] === 'close'
        if (err && !refusal) return reject(new Error('metadata unavailable'))
        let parsed: unknown
        try {
          parsed = JSON.parse(out.trim() || 'null')
        } catch {
          return reject(new Error('invalid metadata'))
        }
        try {
          if (refusal) {
            const rows = asObj(asObj(parsed)?.result)?.chats
            if (!Array.isArray(rows) || rows.length !== 1 || asObj(rows[0])?.status !== 'refused')
              return reject(new Error('metadata unavailable'))
          }
          resolve(project(parsed))
        } catch {
          reject(new Error('invalid metadata'))
        }
      }
    )
  )
}

export type ReopenChatTarget = { botId?: string; botName?: string }
export type ReopenChatResult = {
  ok: boolean
  focused?: boolean
  reason?: 'invalid' | 'failed' | 'unfocused'
}
export type ProjectedReopenChatResult = {
  focused: boolean
  needsBotNameVerify?: string
}
export type LocalRosterLookup = () => Promise<readonly Pick<Roster, 'id' | 'name'>[] | null>
export type OrcaCliRunner = <T>(args: string[], project: (raw: unknown) => T) => Promise<T>
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isReopenableLocalBotChatId(chatId: unknown): chatId is string {
  return typeof chatId === 'string' && uuidPattern.test(chatId)
}

export function isValidLocalBotId(botId: unknown): botId is string {
  return typeof botId === 'string' && uuidPattern.test(botId)
}

export function isValidLocalBotName(botName: unknown): botName is string {
  return (
    typeof botName === 'string' &&
    botName.trim().length > 0 &&
    botName.length <= 200 &&
    !botName.startsWith('-') &&
    !/[\x00-\x1f\x7f]/.test(botName)
  )
}

function normalizeReturnedChatId(raw: string): string {
  return raw
    .trim()
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .toLowerCase()
}

function extractConsistentString(values: readonly unknown[], caseInsensitive = false): string | undefined {
  let picked: string | undefined
  for (const value of values) {
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || !value.trim()) throw new Error('invalid metadata')
    if (picked === undefined) {
      picked = value
    } else if (caseInsensitive ? picked.toLowerCase() !== value.toLowerCase() : picked !== value) {
      throw new Error('invalid metadata')
    }
  }
  return picked
}

export function projectReopenLocalBotChat(
  raw: unknown,
  expected?: { chatId?: string; botId?: string; botName?: string }
): ProjectedReopenChatResult {
  const envelope = asObj(raw)
  if (envelope?.ok !== true) throw new Error('invalid metadata')
  const res = asObj(envelope.result)
  if (!res) throw new Error('invalid metadata')
  if (res.opened === false) throw new Error('invalid metadata')
  if (res.focused !== undefined && typeof res.focused !== 'boolean') {
    throw new Error('invalid metadata')
  }
  if (expected?.chatId) {
    const wantChat = expected.chatId.toLowerCase()
    if (res.chat !== undefined && res.chat !== null && typeof res.chat !== 'string' && !asObj(res.chat)) {
      throw new Error('invalid metadata')
    }
    const chatObj = asObj(res.chat)
    // Handle chatId and sessionId separately: after /clear, chatId stays stable while sessionId can rotate.
    const chatIdFields = [
      res.chatId,
      typeof res.chat === 'string' ? res.chat : undefined,
      chatObj?.id,
      chatObj?.chatId
    ]
    let chatIdMatched = false
    for (const candidate of chatIdFields) {
      if (candidate === undefined || candidate === null) continue
      if (typeof candidate !== 'string' || normalizeReturnedChatId(candidate) !== wantChat) {
        throw new Error('invalid metadata')
      }
      chatIdMatched = true
    }
    const sessionIdFields = [res.sessionId, chatObj?.sessionId]
    let sessionIdMatched = false
    for (const candidate of sessionIdFields) {
      if (candidate === undefined || candidate === null) continue
      if (typeof candidate !== 'string' || !candidate.trim()) {
        throw new Error('invalid metadata')
      }
      if (!chatIdMatched) {
        if (normalizeReturnedChatId(candidate) !== wantChat) {
          throw new Error('invalid metadata')
        }
        sessionIdMatched = true
      }
    }
    if (!chatIdMatched && !sessionIdMatched) {
      throw new Error('invalid metadata')
    }
  }
  if (res.bot !== undefined && res.bot !== null && typeof res.bot !== 'string' && !asObj(res.bot)) {
    throw new Error('invalid metadata')
  }
  const botObj = asObj(res.bot)
  const returnedBotId = extractConsistentString([res.botId, botObj?.id], true)
  const returnedBotName = extractConsistentString([
    res.botName,
    botObj?.name,
    typeof res.bot === 'string' ? res.bot : undefined
  ])
  let botVerified = false
  let needsBotNameVerify: string | undefined
  if (returnedBotId !== undefined) {
    if (expected?.botId) {
      if (returnedBotId.toLowerCase() !== expected.botId.toLowerCase()) {
        throw new Error('invalid metadata')
      }
      botVerified = true
    }
  }
  if (!botVerified && returnedBotName !== undefined) {
    if (expected?.botId) {
      // Opened by UUID and response returned only a display name without botId;
      // always verify against the latest roster by UUID (even if the display name equals the UUID string).
      needsBotNameVerify = returnedBotName
    } else if (expected?.botName) {
      if (returnedBotName === expected.botName) {
        botVerified = true
      } else {
        throw new Error('invalid metadata')
      }
    }
  }
  if ((expected?.botId || expected?.botName) && !botVerified && !needsBotNameVerify) {
    throw new Error('invalid metadata')
  }
  return {
    focused: res.focused === true,
    ...(needsBotNameVerify ? { needsBotNameVerify } : {})
  }
}

export type CloseChatStatus =
  | 'closed' | 'already' | 'busy' | 'viewed' | 'items' | 'linked' | 'protected' | 'changed' | 'permission' | 'failed'

// Only an explicit, confirmed local UI action may reach this command. The
// host checks for subscribers, pending mail, work and other protected uses
// atomically. Do not retry, force, or fall back to a name or terminal ID.
export async function closeLocalBotChat(
  bot: Pick<Roster, 'id' | 'name'>,
  chatId: string,
  execCli: OrcaCliRunner = runOrcaCli
): Promise<CloseChatStatus> {
  if (!isValidLocalBotId(bot.id) || !isReopenableLocalBotChatId(chatId)) return 'changed'
  try {
    return await execCli(
      ['bot', 'chats', 'close', chatId, '--bot=' + bot.id, '--environment', 'local', '--json'],
      (raw): CloseChatStatus => {
        const envelope = asObj(raw)
        const result = asObj(envelope?.result)
        if (envelope?.ok !== true || result?.bot !== bot.name ||
            !Array.isArray(result.chats) || result.chats.length !== 1) return 'failed'
        const row = asObj(result.chats[0])
        if (!row || typeof row.chatId !== 'string' || normalizeReturnedChatId(row.chatId) !== chatId.toLowerCase())
          return 'failed'
        if (row.status === 'closed') return 'closed'
        if (row.status === 'already-closed') return 'already'
        if (row.status !== 'refused') return 'failed'
        // Keep diagnostic text and titles outside the panel and storage.
        const why = cleanText(row.reason)
        if (/looking at it|has it open/i.test(why)) return 'viewed'
        if (/open items/i.test(why)) return 'items'
        if (/working,|running workers|unread mail|waits for an answer/i.test(why)) return 'busy'
        if (/automation|another app/i.test(why)) return 'linked'
        if (/changed|cannot tell|no such chat/i.test(why)) return 'changed'
        if (/could not/i.test(why)) return 'failed'
        return 'protected'
      }
    )
  } catch {
    return 'failed'
  }
}

// A panel supplies a pane key only. Resolve the handle afresh in the
// authorized local workspace. A split tab without a unique pane fails closed.
export async function focusLocalTerminal(
  workspace: string,
  pane: string,
  sessionId: string | undefined,
  cancelled: () => boolean,
  execCli: OrcaCliRunner = runOrcaCli
): Promise<boolean> {
  const tabOnly = uuidPattern.test(pane)
  if ((!tabOnly && !terminalTab(pane)) || !workspace || workspace.length > 550 ||
      /[\x00-\x1f\x7f]/.test(workspace) || cancelled()) return false
  const handle = await execCli(
    ['agent', 'list', '--worktree=' + workspace, '--environment', 'local', '--json'],
    (raw) => {
      const envelope = asObj(raw)
      const result = asObj(envelope?.result)
      if (envelope?.ok !== true || !Array.isArray(result?.agents) || (tabOnly && result.truncated !== false)) return
      const matches = result.agents.map(asObj).filter((a) =>
        a?.kind === 'terminal' && a.hostId === 'local' && a.worktreeId === workspace &&
        (tabOnly ? terminalTab(a.paneKey) === pane : a.paneKey === pane) &&
        (!sessionId || a.orcaSessionId === sessionId)
      )
      const id = matches.length === 1 ? matches[0]?.terminalHandle : undefined
      return typeof id === 'string' && /^term_[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : undefined
    }
  )
  if (!handle || cancelled()) return false
  return execCli(['terminal', 'switch', '--terminal', handle, '--environment', 'local', '--json'], (raw) => {
    const envelope = asObj(raw)
    return envelope?.ok === true && asObj(asObj(envelope.result)?.focus)?.navigated === true
  })
}

export type PairedTab =
  | { host: string; kind: 'chat'; workspace: string; sid: string }
  | { host: string; kind: 'worker'; sid: string }
  | { host: string; kind: 'terminal'; workspace: string; pane: string; sessionId?: string }

type DesktopPane = { executionHostId: string; worktreeId: string; tabId: string; leafId?: string }

// Use the same local desktop reveal as Orca's paired terminal switch. Structured
// chats have no terminal handle. Never fall back to focusing the server's window.
async function revealOnDesktop(pane: DesktopPane) {
  const { app, cli } = orcaPaths()
  const resources = process.platform === 'darwin' ? 'Contents/Resources' : 'resources'
  const file = join(app, resources, 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
  if (relative(file, realpathSync.native(file))) throw new Error('unexpected desktop client path')
  const { RuntimeClient } = createRequire(file)(file) as {
    RuntimeClient: new (dir: string, timeout: number, pairing: null, environment: null, cli: string) => {
      call(method: 'terminal.reveal', pane: DesktopPane): Promise<unknown>
    }
  }
  const desktop = new RuntimeClient(orcaDataDir(), 12_000, null, null, cli)
  return desktop.call('terminal.reveal', pane)
}

// Only take host and workspace identifiers from the worker's inventory. Ask
// the selected server for fresh placement metadata before changing local focus.
export async function focusPairedTab(
  target: PairedTab,
  cancelled: () => boolean,
  execCli: OrcaCliRunner = runOrcaCli,
  reveal: (pane: DesktopPane) => Promise<unknown> = revealOnDesktop
): Promise<boolean> {
  const host = target.host
  if (!host.startsWith('runtime:') || !uuidPattern.test(host.slice(8)) || cancelled()) return false
  const env = ['--environment', host.slice(8), '--json']
  const validWorkspace = (s: unknown): s is string =>
    typeof s === 'string' && !!s.trim() && s.length <= 550 && !/[\x00-\x1f\x7f]/.test(s)
  let pane: DesktopPane
  if (target.kind === 'terminal') {
    const tabId = terminalTab(target.pane)
    if (!tabId || !validWorkspace(target.workspace)) return false
    const present = await execCli(['agent', 'list', '--worktree=' + target.workspace, ...env], (raw) => {
      const envelope = asObj(raw)
      const result = asObj(envelope?.result)
      if (envelope?.ok !== true || result?.truncated !== false || !Array.isArray(result.agents)) return false
      const matches = result.agents.map(asObj).filter((a) =>
        a?.hostId === 'local' && a.worktreeId === target.workspace && a.kind === 'terminal' &&
        a.paneKey === target.pane && (!target.sessionId || a.orcaSessionId === target.sessionId))
      return matches.length === 1
    })
    if (!present) return false
    pane = { executionHostId: host, worktreeId: target.workspace, tabId, leafId: target.pane.split(':')[1] }
  } else {
    if (!uuidPattern.test(target.sid)) return false
    const worktreeId = await execCli(['agent', 'show', 'orca_session_id:' + target.sid, ...env], (raw) => {
      const envelope = asObj(raw)
      const result = asObj(envelope?.result)
      if (envelope?.ok !== true || result?.kind !== 'chat' || result.orcaSessionId !== target.sid ||
          !Array.isArray(result.places) || result.places.length !== 1) return
      const place = asObj(result.places[0])
      if (place?.kind !== 'chat' || place.hostId !== 'local' || place.orcaSessionId !== target.sid ||
          typeof place.paneKey !== 'string' || sessionFromPane(place.paneKey) !== target.sid ||
          (target.kind === 'chat' && place.worktreeId !== target.workspace)) return
      return place.worktreeId
    })
    if (!validWorkspace(worktreeId)) return false
    // A chat has no split pane. Orca rejects an explicit null on input,
    // but normalizes an omitted leaf to null in its navigation receipt.
    pane = { executionHostId: host, worktreeId, tabId: 'agent-session:' + target.sid }
  }
  if (cancelled()) return false
  const response = asObj(await reveal(pane))
  const receipt = asObj(asObj(response?.result)?.reveal)
  return response?.ok === true && receipt?.navigated === true && receipt.executionHostId === host &&
    receipt.worktreeId === pane.worktreeId && receipt.tabId === pane.tabId && receipt.leafId === (pane.leafId ?? null)
}

export async function reopenLocalBotChat(
  bot: string | ReopenChatTarget,
  chatId: string,
  execCli: OrcaCliRunner = runOrcaCli,
  readRoster: LocalRosterLookup = () => roster().catch(() => null)
): Promise<ReopenChatResult> {
  const botId = typeof bot === 'string' ? undefined : bot?.botId
  const botName = typeof bot === 'string' ? bot : bot?.botName
  const validId = isValidLocalBotId(botId) ? botId : undefined
  const validName = isValidLocalBotName(botName) ? botName : undefined
  const selector = validId ?? validName
  if (!selector || !isReopenableLocalBotChatId(chatId)) {
    return { ok: false, reason: 'invalid' }
  }
  try {
    const projected = await execCli(
      ['bot', 'chats', 'open', chatId, '--bot=' + selector, '--environment', 'local', '--focus', '--json'],
      (raw) => projectReopenLocalBotChat(raw, { chatId, botId: validId, botName: validName })
    )
    if (projected.needsBotNameVerify !== undefined) {
      if (!validId) return { ok: false, reason: 'failed' }
      const latest = await readRoster().catch(() => null)
      const entry = latest?.find((r) => r.id.toLowerCase() === validId.toLowerCase())
      if (!entry || entry.name !== projected.needsBotNameVerify) {
        return { ok: false, reason: 'failed' }
      }
    }
    if (!projected.focused) return { ok: true, focused: false, reason: 'unfocused' }
    return { ok: true, focused: true }
  } catch {
    return { ok: false, reason: 'failed' }
  }
}

async function profileStatePath(baseRoot = root) {
  const index = JSON.parse(await readFile(join(baseRoot, 'orca-profile-index.json'), 'utf8'))
  const id = index.activeProfileId
  if (typeof id !== 'string' || !/^[-a-zA-Z0-9_]{1,96}$/.test(id)) throw new Error('profile')
  return join('profiles', id, 'profile-state.db')
}
export async function profileStateFile(baseRoot = root): Promise<string | null> {
  try {
    return join(baseRoot, await profileStatePath(baseRoot))
  } catch {
    return null
  }
}
// SQL NULL means all hosts. A missing or unreadable value must leave the panel alone.
export function sidebarHost(raw: unknown): string | null {
  if (raw === null) return ''
  let list = raw
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!Array.isArray(list) || !list.every((v) => typeof v === 'string')) return null
  if (list.length !== 1) return ''
  const host = list[0]
  if (host === 'local' || /^runtime:[0-9a-f-]{36}$/i.test(host)) return host
  return /^[0-9a-f-]{36}$/i.test(host) ? 'runtime:' + host : ''
}
export async function readSidebarHost(baseRoot = root): Promise<string | null> {
  try {
    const dbPath = join(baseRoot, await profileStatePath(baseRoot))
    const rows = await querySqlite<{ ids: string | null }>(
      dbPath,
      "SELECT payload->>'$.botsVisibleHostIds' ids FROM profile_state_documents WHERE domain='ui'"
    )
    return rows.length ? sidebarHost(rows[0].ids) : null
  } catch {
    return null
  }
}
function normalizeFolderKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(value)) return null
  const slash = value.indexOf('/')
  if (slash < 1 || slash === value.length - 1) return null
  let host = value.slice(0, slash)
  if (/^[0-9a-f-]{36}$/i.test(host)) host = 'runtime:' + host
  if (host !== 'local' && !/^runtime:[^/\s]+$/.test(host)) return null
  const normalized = host + value.slice(slash)
  return normalized.length <= 256 ? normalized : null
}
// SQL NULL clears the list. Invalid metadata leaves the last good observation intact.
export function parseBotFolders(raw: unknown): BotFolder[] | null {
  if (raw === null) return []
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return null
    }
  }
  const list = asObj(raw)?.folders
  if (!Array.isArray(list)) return null
  const folders: BotFolder[] = []
  const seen = new Set<string>()
  let remaining = 2000
  for (const item of list) {
    if (folders.length >= 100) break
    const f = asObj(item)
    if (!f) continue
    const id = cleanText(f.id)
    const name = cleanText(f.name).replace(/\s+/g, ' ').slice(0, 100).trimEnd()
    if (!id || id.length > 256 || seen.has(id) || !name) continue
    seen.add(id)
    const keys = new Set<string>()
    if (Array.isArray(f.keys)) {
      for (const value of f.keys) {
        if (!remaining) break
        const key = normalizeFolderKey(value)
        if (!key || keys.has(key)) continue
        keys.add(key)
        remaining--
      }
    }
    folders.push({
      id,
      name,
      ...(isFolderColor(f.color) ? { color: f.color } : {}),
      ...(typeof f.folded === 'boolean' ? { folded: f.folded } : {}),
      keys: [...keys]
    })
  }
  return folders
}
export async function readBotFolders(baseRoot = root): Promise<BotFolder[] | null> {
  try {
    const dbPath = join(baseRoot, await profileStatePath(baseRoot))
    const rows = await querySqlite<{ folders: string | null }>(
      dbPath,
      "SELECT payload->>'$.botSidebarFolders' folders FROM profile_state_documents WHERE domain='ui'"
    )
    return rows.length ? parseBotFolders(rows[0].folders) : []
  } catch {
    return null
  }
}
const botHomes = join(homedir(), '.orca', 'bots')
const uploadRef = /^upload:[a-zA-Z0-9_-]{1,64}$/
const mascotRef = /^mascot:[A-Z][0-9]$/
const validFolder = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[\p{L}\p{N}_-]{1,128}$/u.test(value) &&
  !/^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)$/i.test(value)

function avatarFields(value: unknown, revision: unknown, folder: unknown) {
  if (typeof value !== 'string') return {}
  if (uploadRef.test(value) && validFolder(folder)) {
    const rev = typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 ? ':' + revision : ''
    return { avatar: value + rev, avatarFolder: folder }
  }
  if (mascotRef.test(value) || isAvatarEmoji(value)) return { avatar: value }
  return {}
}

// Each base64 reply fits the 1 MiB panel bridge. Only the current roster supplies
// the folder. Panel requests cannot choose a file, URL, or remote machine.
export async function avatarChunk(
  bot: Pick<Roster, 'avatar' | 'avatarFolder'>,
  index: number,
  homes = botHomes,
  assets?: string
) {
  if (!Number.isInteger(index) || index < 0 || index > 3) return null
  const { avatar, avatarFolder } = bot
  if (!avatar) return null
  try {
    const mascot = mascotRef.test(avatar)
    let dir: string, file: string
    if (mascot) {
      if (index !== 0) return null
      dir = assets ?? join(dirname(dirname(orcaPaths().cli)), 'app.asar.unpacked', 'out', 'renderer', 'assets')
      const prefix = avatar.slice(7) + '-'
      const match = (await readdir(dir)).find((s) => s.startsWith(prefix) && /^[A-Z]\d-[\w-]+\.svg$/.test(s))
      if (!match) return null
      file = join(dir, match)
    } else {
      if (!avatar.startsWith('upload:') || !validFolder(avatarFolder)) return null
      dir = join(homes, avatarFolder)
      if (!(await lstat(homes)).isDirectory() || !(await lstat(dir)).isDirectory()) return null
      file = join(dir, 'avatar.png')
    }
    const info = await lstat(file)
    const offset = index * AVATAR_CHUNK
    const limit = mascot ? 64 * 1024 : 2 * 1024 * 1024
    if (!info.isFile() || info.nlink !== 1 || info.size > limit || info.size <= offset) return null
    const expected = mascot ? join(await realpath(dir), basename(file)) : join(await realpath(homes), avatarFolder!, 'avatar.png')
    if ((await realpath(file)) !== expected) return null
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const current = await handle.stat()
      if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size)
        return null
      if (!mascot) {
        // Validate even continuation requests, which can arrive out of order.
        const header = Buffer.alloc(24)
        if ((await handle.read(header, 0, header.length, 0)).bytesRead !== header.length) return null
        if (header.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452') return null
        const side = header.readUInt32BE(16)
        if (!side || side > 2000 || header.readUInt32BE(20) !== side) return null
      }
      const data = Buffer.alloc(Math.min(AVATAR_CHUNK, info.size - offset))
      const { bytesRead } = await handle.read(data, 0, data.length, offset)
      if (bytesRead !== data.length) return null
      if (mascot && !/^<svg[\s>]/.test(data.toString('utf8').trimStart())) return null
      return { data: data.toString('base64'), more: offset + bytesRead < info.size }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

export async function roster(): Promise<Roster[]> {
  return (await rosterSnapshot()).bots
}

async function rosterSnapshot() {
  // Orca 1.4.319+ splits bots across `bots` (legacy agent types) and
  // `botsNewerAgents` (newer agent types). Merge both domains and let
  // `botsNewerAgents` win if an id appears in both during a transition.
  const rows = await sql<
    {
      readable: number
      position: number | null
      id: string | null
      name: string | null
      workspace: string | null
      agent: string | null
      home: string | null
      model: string | null
      effort: string | null
      paused: unknown
      avatar: unknown
      revision: unknown
      folder: unknown
    }
  >(
    await profileStatePath(),
    `
    WITH domains AS (
      SELECT domain, CASE WHEN json_valid(payload) THEN
        CASE WHEN json_type(payload)='array' THEN payload END END bots
      FROM profile_state_documents WHERE domain IN ('bots', 'botsNewerAgents')
    ), entries AS (
      SELECT d.domain, d.bots IS NOT NULL readable, e.key position,
             CASE WHEN e.type='object' THEN
               CASE WHEN e.value->>'$.hostId'='local' THEN e.value END END value
      FROM domains d LEFT JOIN json_each(d.bots) e
        ON CASE WHEN e.type='object' AND json_valid(e.value)
                THEN json_type(e.value,'$.hostId') IS NOT 'text' OR trim(e.value->>'$.hostId') IN ('','local')
                ELSE 1 END
    )
    SELECT b.readable, b.position, CASE WHEN json_type(b.value,'$.id')='text' THEN b.value->>'$.id' END id,
           CASE WHEN json_type(b.value,'$.name')='text' THEN b.value->>'$.name' END name,
           CASE WHEN json_type(b.value,'$.folderWorkspaceId')='text' AND b.value->>'$.folderWorkspaceId' != ''
                THEN 'folder:'||(b.value->>'$.folderWorkspaceId') END workspace,
           CASE WHEN json_type(b.value,'$.agent')='text' THEN b.value->>'$.agent' END agent,
           CASE WHEN json_type(b.value,'$.chatSessionId')='text' THEN b.value->>'$.chatSessionId' END home,
           CASE WHEN json_type(b.value,'$.launch.model')='text' THEN b.value->>'$.launch.model' END model,
           CASE WHEN json_type(b.value,'$.launch.options.effort')='text' THEN b.value->>'$.launch.options.effort' END effort,
           b.value->>'$.paused' paused,
           CASE WHEN json_type(b.value,'$.avatar')='text' AND length(b.value->>'$.avatar') <= 71
                THEN b.value->>'$.avatar' END avatar,
           CASE WHEN json_type(b.value,'$.avatarRevision')='integer' AND b.value->>'$.avatarRevision' BETWEEN 0 AND 9007199254740991
                THEN b.value->>'$.avatarRevision' END revision,
           CASE WHEN json_type(b.value,'$.folder')='text' AND length(b.value->>'$.folder') <= 128 AND b.value->>'$.avatar' LIKE 'upload:%'
                THEN b.value->>'$.folder' END folder
    FROM entries b
    ORDER BY CASE b.domain WHEN 'bots' THEN 0 ELSE 1 END, b.position`
  )
  // An empty array positively identifies an empty roster. An absent or
  // unreadable document cannot establish that any Bot has been removed.
  let complete = rows.length > 0
  const byId = new Map<string, Roster>()
  for (const row of rows) {
    if (!row.readable) complete = false
    const { position, id, name, workspace, agent, home, model, effort, paused, avatar, revision, folder } = row
    if (position === null) continue
    if (!id || !workspace || !/^folder:[a-f0-9-]{36}$/i.test(workspace)) {
      complete = false
      continue
    }
    byId.set(id, {
      id,
      name: typeof name === 'string' ? name : '',
      workspace,
      agent: typeof agent === 'string' ? agent : '',
      home: typeof home === 'string' ? home : '',
      model: cleanText(model).slice(0, 80) || undefined,
      effort: cleanText(effort).slice(0, 32) || undefined,
      paused: pausedFlag(paused),
      ...avatarFields(avatar, revision, folder)
    })
  }
  return { bots: [...byId.values()], complete }
}
function groups() {
  return sql<Member>(
    'orchestration.db',
    `
    SELECT g.id gid,record->>'name' name,
           CASE WHEN record->>'$.folderWorkspaceId' IS NOT NULL AND record->>'$.folderWorkspaceId' != ''
                THEN 'folder:'||(record->>'$.folderWorkspaceId') ELSE '' END workspace,
           m.value->>'botId' bot,m.value->>'sessionId' sid,
           json_array_length(record,'$.remoteMembers') foreignCount,0 former
    FROM bot_groups g LEFT JOIN json_each(g.record,'$.members') m WHERE record->>'hostId'='local'
    UNION ALL
    SELECT g.id,record->>'name',
           CASE WHEN record->>'$.folderWorkspaceId' IS NOT NULL AND record->>'$.folderWorkspaceId' != ''
                THEN 'folder:'||(record->>'$.folderWorkspaceId') ELSE '' END,
           NULL,f.value,0,1 FROM bot_groups g,json_each(g.record,'$.formerSessionIds') f
    WHERE record->>'hostId'='local'`
  )
}

export type NeedEventRow = {
  uid: string
  number: number
  botId: string
  chatId: string | null
  title?: string | null
  status: string
  snoozedUntil: number | null
  createdAt: number
  updatedAt: number
  closedAt: number | null
  evAt: number | null
  evFrom: string | null
  evTo: string | null
}

// Reconstruct exact needs_you intervals from items + status events.
// Titles are bounded to 120 chars for local in-memory display only (never persisted to disk).
export function buildNeedIntervals(
  rows: readonly NeedEventRow[],
  now: number,
  cutoff: number
): RawNeedInterval[] {
  const byUid = new Map<
    string,
    {
      meta: Pick<
        NeedEventRow,
        'uid' | 'number' | 'botId' | 'chatId' | 'status' | 'snoozedUntil' | 'createdAt' | 'updatedAt' | 'closedAt'
      > & { title?: string }
      events: { at: number; from: string; to: string }[]
    }
  >()
  for (const r of rows) {
    if (typeof r.uid !== 'string' || !r.uid || typeof r.botId !== 'string' || !r.botId) continue
    let entry = byUid.get(r.uid)
    if (!entry) {
      const title = cleanText(r.title).replace(/\s+/g, ' ').slice(0, 120) || undefined
      entry = {
        meta: {
          uid: r.uid,
          number: Number.isSafeInteger(r.number) ? r.number : 0,
          botId: r.botId,
          chatId: typeof r.chatId === 'string' ? r.chatId : '',
          ...(title ? { title } : {}),
          status: typeof r.status === 'string' ? r.status : '',
          snoozedUntil: typeof r.snoozedUntil === 'number' && Number.isSafeInteger(r.snoozedUntil) ? r.snoozedUntil : null,
          createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
          updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : 0,
          closedAt: typeof r.closedAt === 'number' ? r.closedAt : null
        },
        events: []
      }
      byUid.set(r.uid, entry)
    }
    if (typeof r.evAt === 'number' && Number.isSafeInteger(r.evAt) && r.evAt > 0 && r.evAt <= now) {
      entry.events.push({
        at: r.evAt,
        from: typeof r.evFrom === 'string' ? r.evFrom : '',
        to: typeof r.evTo === 'string' ? r.evTo : ''
      })
    }
  }
  const out: RawNeedInterval[] = []
  for (const { meta, events } of byUid.values()) {
    events.sort((a, b) => a.at - b.at)
    const base = {
      uid: meta.uid,
      number: meta.number,
      botId: meta.botId,
      chatId: meta.chatId || '',
      ...(meta.title ? { title: meta.title } : {})
    }
    let openAt = 0
    for (const ev of events) {
      if (ev.to === 'needs_you') {
        if (!openAt) openAt = ev.at
      } else if (ev.from === 'needs_you') {
        const start = openAt || (validTime(meta.createdAt, ev.at) ? meta.createdAt : 0)
        if (start && ev.at > start && ev.at >= cutoff) {
          out.push({ ...base, start, end: ev.at })
        }
        openAt = 0
      }
    }
    if (meta.status === 'needs_you') {
      const start =
        openAt ||
        (validTime(meta.updatedAt, now) ? meta.updatedAt : validTime(meta.createdAt, now) ? meta.createdAt : 0)
      if (start) {
        out.push({
          ...base,
          start,
          end: 0,
          ...(meta.snoozedUntil && meta.snoozedUntil > now ? { snoozedUntil: meta.snoozedUntil } : {})
        })
      }
    } else if (openAt) {
      const end =
        meta.closedAt && validTime(meta.closedAt, now) && meta.closedAt > openAt
          ? meta.closedAt
          : validTime(meta.updatedAt, now) && meta.updatedAt > openAt
            ? meta.updatedAt
            : 0
      if (end && end >= cutoff) {
        out.push({ ...base, start: openAt, end })
      }
    }
  }
  return out
    .sort((a, b) => (a.end === 0 ? Infinity : a.end) - (b.end === 0 ? Infinity : b.end))
    .slice(-400)
}

export async function readNeedsYou(baseRoot = root, now = Date.now()): Promise<RawNeedInterval[]> {
  const cutoff = now - RETENTION
  const rows = await querySqlite<NeedEventRow>(
    join(baseRoot, 'bot-items.sqlite'),
    `
    WITH scoped AS MATERIALIZED (
      SELECT uid, number, owner_bot_id botId, chat_id chatId, title, status, snoozed_until snoozedUntil,
             created_at createdAt, updated_at updatedAt, closed_at closedAt
      FROM items
      WHERE status = 'needs_you' OR updated_at >= ? OR closed_at >= ?
    )
    SELECT s.uid, s.number, s.botId, s.chatId, s.title, s.status, s.snoozedUntil, s.createdAt, s.updatedAt, s.closedAt,
           e.created_at evAt, e.data->>'$.from' evFrom, e.data->>'$.to' evTo
    FROM scoped s
    LEFT JOIN item_events e ON e.item_uid = s.uid AND e.kind = 'status'
    ORDER BY s.uid, e.created_at ASC`,
    [cutoff, cutoff]
  )
  return buildNeedIntervals(rows, now, cutoff)
}

type ActiveItemRow = Pick<NeedEventRow, 'uid' | 'number' | 'botId' | 'chatId' | 'title' | 'status'> & {
  dispatch?: string | null
}
const shortTitle = (value: unknown) => cleanText(value).replace(/\s+/g, ' ').slice(0, 80)

// Recent Orca profiles keep the old document after moving workspace state
// into keyed parts. Select a single generation, even when all tabs are closed.
// Only literal layout keys are used here. No other profile parts are loaded.
const legacyTabs = `
  SELECT w.workspace,w.position,
         w.workspace=a.selected AND coalesce(payload->>'$.activeWorkspaceExecutionHostId','local')='local' focused,
         json_extract(payload,'$.unifiedTabs."'||w.workspace||'"') tabs,
         json_extract(payload,'$.tabGroups."'||w.workspace||'"') groups,
         json_extract(payload,'$.activeGroupIdByWorktree."'||w.workspace||'"') groupId,
         coalesce(json_extract(payload,'$.activeTabIdByWorktree."'||w.workspace||'"'),
                  payload->>'$.activeTabId') activeId
  FROM (
    SELECT payload, coalesce(nullif(payload->>'$.activeWorkspaceKey',''),payload->>'$.activeWorktreeId') selected
    FROM profile_state_documents WHERE domain='workspaceSession' AND NOT (SELECT useParts FROM storage)
  ) a CROSS JOIN requested w`

const splitTabs = `
  SELECT w.workspace,w.position,
         w.workspace=a.selected AND coalesce(a.host,'local')='local' focused,
         t.payload tabs, g.payload groups, f.payload->>'$' groupId,
         coalesce(s.payload->>'$',a.activeId) activeId
  FROM (
    SELECT coalesce(nullif(max(CASE WHEN part_key='["activeWorkspaceKey"]' THEN payload->>'$' END),''),
                    max(CASE WHEN part_key='["activeWorktreeId"]' THEN payload->>'$' END)) selected,
           max(CASE WHEN part_key='["activeWorkspaceExecutionHostId"]' THEN payload->>'$' END) host,
           max(CASE WHEN part_key='["activeTabId"]' THEN payload->>'$' END) activeId
    FROM parts WHERE part_key IN (
      '["activeWorkspaceKey"]','["activeWorktreeId"]','["activeWorkspaceExecutionHostId"]','["activeTabId"]'
    )
  ) a CROSS JOIN requested w
  CROSS JOIN parts t ON t.part_key=json_array('unifiedTabs',w.workspace)
  LEFT JOIN parts g ON g.part_key=json_array('tabGroups',w.workspace)
  LEFT JOIN parts f ON f.part_key=json_array('activeGroupIdByWorktree',w.workspace)
  LEFT JOIN parts s ON s.part_key=json_array('activeTabIdByWorktree',w.workspace)`

async function workspaceTabSource(db: string) {
  const schema = await sql<{ name: string }>(
    db,
    `SELECT name FROM sqlite_master WHERE type='table'
     AND name IN ('profile_state_document_parts','profile_state_document_parts_meta')`
  )
  if (!schema.some((s) => s.name === 'profile_state_document_parts'))
    return `storage(useParts) AS (SELECT 0), layout AS (${legacyTabs})`
  const current = schema.some((s) => s.name === 'profile_state_document_parts_meta')
    ? `SELECT 1 FROM profile_state_document_parts_meta m
       LEFT JOIN profile_state_documents d USING(domain)
       WHERE m.domain='workspaceSession' AND (d.revision IS NULL OR m.revision>=d.revision)`
    : `SELECT 1 FROM profile_state_document_parts WHERE domain='workspaceSession'`
  return `storage(useParts) AS (SELECT EXISTS(${current})),
    parts AS NOT MATERIALIZED (
      SELECT part_key,CASE WHEN json_valid(payload) THEN payload END payload
      FROM profile_state_document_parts WHERE domain='workspaceSession' AND (SELECT useParts FROM storage)
    ),
    layout AS MATERIALIZED (${splitTabs} UNION ALL ${legacyTabs})`
}

type ChatOwner = Pick<Roster, 'id' | 'workspace' | 'home'>
type ChatTab = OpenChat & { workspace: string; label: string; custom: string }
type ChatName = { sid: string; workspace: string; title: string | null }

// Resolve only display names for known sessions. A saved tab label can still be
// the provider default after the sidebar and tab strip have adopted the name.
async function chatNames(baseRoot: string, wanted: Set<string>) {
  if (!wanted.size) return new Map<string, ChatName>()
  const names = await querySqlite<ChatName>(
    join(baseRoot, 'agent-session-domain.db'),
    `SELECT session_id sid, record_json->>'$.location.workspaceId' workspace,
       substr(record_json->>'$.conversationName',1,80) title
     FROM agent_session_records WHERE session_id IN (SELECT value FROM json_each(?))
       AND json_valid(record_json) AND record_json->>'$.location.executionHostId'='local'`,
    [JSON.stringify([...wanted])]
  ).catch(() => [])
  return new Map(names.map((n) => [n.sid, n]))
}

// Only the foreground workspace can supply a current tab. Background workspaces
// also keep real open tabs, including after the user switches to a different Bot.
async function readTabLayout(bots: readonly ChatOwner[]): Promise<ChatTab[]> {
  const owners = new Map<string, ChatOwner | null>()
  for (const bot of bots) {
    if (!bot.workspace) continue
    owners.set(bot.workspace, owners.has(bot.workspace) ? null : bot)
  }
  const workspaces = [...owners.keys()].filter((key) => owners.get(key))
  if (!workspaces.length) return []
  const db = await profileStatePath()
  const rows = await sql<{
    workspace: string
    sid: string
    label: string | null
    terminal: number
    custom: string | null
    focused: number | null
    current: number | null
  }>(
    db,
    `
    WITH requested AS (SELECT value workspace, key position FROM json_each(?)),
    ${await workspaceTabSource(db)},
    active AS (
      SELECT l.workspace,l.position,l.tabs,l.focused,CASE WHEN l.focused THEN coalesce((
        SELECT g.value->>'$.activeTabId' FROM json_each(l.groups) g
        WHERE g.type='object'
          AND (g.value->>'$.id'=l.groupId OR (l.groupId IS NULL AND json_array_length(l.groups)=1))
          AND coalesce(g.value->>'$.worktreeId',l.workspace)=l.workspace
        LIMIT 1
      ),l.activeId) END activeId
      FROM layout l
    )
    SELECT a.workspace, a.focused,
           coalesce(nullif(t.value->>'$.entityId',''),
                    CASE WHEN t.value->>'$.contentType'='terminal' THEN t.value->>'$.id' END) sid,
           t.value->>'$.contentType'='terminal' terminal,
           substr(t.value->>'$.customLabel',1,80) custom,
           substr(CASE WHEN t.value->>'$.contentType'='agent-session' THEN t.value->>'$.label'
                       WHEN json_type(t.value,'$.aiVaultTitle')='text' THEN t.value->>'$.aiVaultTitle'
                       ELSE t.value->>'$.aiVaultTitle.title' END,1,80) label,
           (t.value->>'$.id')=a.activeId current
    FROM active a JOIN json_each(a.tabs) t
    WHERE json_type(a.tabs)='array' AND t.type='object' AND t.value->>'$.contentType' IN ('agent-session','terminal')
      AND coalesce(t.value->>'$.executionHostId','local')='local'
      AND coalesce(t.value->>'$.worktreeId',a.workspace)=a.workspace
    ORDER BY a.position,t.key`,
    [JSON.stringify(workspaces)]
  )
  const tabs = new Map<string, ChatTab>()
  for (const row of rows) {
    const { workspace, sid, current } = row
    const owner = owners.get(workspace)
    if (!owner || !isReopenableLocalBotChatId(sid)) continue
    const key = owner.id + (row.terminal ? '/terminal/' : '/') + sid
    const previous = tabs.get(key)
    if (previous && (previous.current || !current)) continue
    tabs.set(key, {
      bot: 'local/' + owner.id,
      sid,
      workspace,
      homeChat: !row.terminal && sid === owner.home,
      ...(row.terminal ? { terminal: true } : {}),
      label: shortTitle(row.label),
      custom: shortTitle(row.custom),
      ...(row.focused ? { activeWorkspace: true } : {}),
      ...(current ? { current: true } : {})
    })
  }
  return [...tabs.values()]
}

async function withTabNames(tabs: readonly ChatTab[]): Promise<OpenChat[]> {
  const wanted = new Set(tabs.filter((t) => !t.terminal && !t.homeChat && !t.custom).map((t) => t.sid))
  const names = await chatNames(root, wanted)
  return tabs.map(({ workspace, label, custom, ...chat }) => {
    const record = chat.terminal ? undefined : names.get(chat.sid)
    const name = !chat.homeChat && record?.workspace === workspace ? shortTitle(record.title) : ''
    const title = custom || name || (label === 'Codex Chat' ? '' : label)
    if (title && !(chat.homeChat && title === 'Home')) chat.title = title
    return chat
  })
}

export async function readOpenChats(bots: readonly ChatOwner[]): Promise<OpenChat[]> {
  return withTabNames(await readTabLayout(bots))
}

export function buildActiveItems(rows: readonly ActiveItemRow[]): RawActiveItem[] {
  const items = new Map<string, RawActiveItem>()
  for (const r of rows) {
    if (!cleanText(r.uid) || !cleanText(r.botId)) continue
    if (r.status !== 'working' && r.status !== 'needs_you' && r.status !== 'waiting') continue
    let item = items.get(r.uid)
    if (!item) {
      const title = shortTitle(r.title)
      item = {
        uid: r.uid,
        number: Number.isSafeInteger(r.number) ? r.number : 0,
        botId: r.botId,
        chatId: cleanText(r.chatId),
        status: r.status,
        ...(title ? { title } : {})
      }
      items.set(r.uid, item)
    }
    const ref = cleanText(r.dispatch)
    if (ref && !item.dispatches?.includes(ref)) (item.dispatches ??= []).push(ref)
  }
  return [...items.values()]
}

export async function readActiveItems(
  baseRoot = root,
  now = Date.now(),
  bots?: readonly Pick<Roster, 'id' | 'home' | 'workspace'>[] | null
): Promise<RawActiveItem[]> {
  // Limit items before expanding links so a multi-worker task never loses its last dispatch.
  const rows = await querySqlite<ActiveItemRow>(
    join(baseRoot, 'bot-items.sqlite'),
    `
    WITH active AS (
      SELECT uid, number, owner_bot_id botId, chat_id chatId, substr(title,1,80) title, status,
             CASE status WHEN 'working' THEN 0 WHEN 'needs_you' THEN 1 ELSE 2 END priority, updated_at
      FROM items
      WHERE status IN ('working','needs_you','waiting')
        AND (status != 'needs_you' OR snoozed_until IS NULL OR snoozed_until <= ?)
      ORDER BY priority, updated_at DESC LIMIT 120
    )
    SELECT i.uid, i.number, i.botId, i.chatId, i.title, i.status, l.ref dispatch
    FROM active i LEFT JOIN item_links l ON l.item_uid = i.uid AND l.kind = 'dispatch'
    ORDER BY i.priority, i.updated_at DESC, i.uid, l.ref`,
    [now]
  )
  const items = buildActiveItems(rows)
  if (!bots || !items.length) return items

  // Older chats can fall outside the turn window. Read only the names of
  // non-home chats that own an open item, scoped to their local Bot workspace.
  const byBot = new Map(bots.map((b) => [b.id, b]))
  const wanted = new Set<string>()
  for (const item of items) {
    const bot = byBot.get(item.botId)
    if (!bot || !item.chatId || item.chatId.startsWith('bot-group-member-')) continue
    item.homeChat = bot.home === item.chatId
    if (!item.homeChat && bot.workspace && sidPattern.test(item.chatId)) wanted.add(item.chatId)
  }
  const byId = await chatNames(baseRoot, wanted)
  for (const item of items) {
    const match = byId.get(item.chatId)
    if (match && match.workspace === byBot.get(item.botId)?.workspace && !item.homeChat) {
      const title = shortTitle(match.title)
      if (title) item.chatTitle = title
    }
  }
  return items
}

export async function readWorkerContexts(
  baseRoot = root,
  sids: readonly string[]
): Promise<WorkerContextRow[]> {
  if (!sids.length) return []
  const rows = await querySqlite<WorkerContextRow & { originRef: string | null }>(
    join(baseRoot, 'orchestration.db'),
    `
    SELECT d.id dispatchId, d.assignee_orca_session_id sid, d.creator_orca_session_id parentSid,
           d.origin_ref originRef, substr(COALESCE(NULLIF(t.task_title,''), NULLIF(t.display_name,'')),1,80) taskTitle
    FROM dispatch_contexts d LEFT JOIN tasks t ON t.id = d.task_id
    WHERE d.assignee_orca_session_id IN (${sids.map(() => '?').join(',')})
    ORDER BY d.dispatched_at DESC`,
    sids
  )
  return rows.map(({ sid, dispatchId, parentSid, originRef, taskTitle }) => {
    const itemUid = /^bot-item:([\w-]{1,128})$/.exec(cleanText(originRef))?.[1]
    const title = shortTitle(taskTitle)
    return {
      sid,
      dispatchId,
      ...(parentSid ? { parentSid } : {}),
      ...(itemUid ? { itemUid } : {}),
      ...(title ? { taskTitle: title } : {})
    }
  })
}

// Contexts are newest first. A known binding must never inherit another dispatch's task.
export function buildSessionMeta(
  session: Identity,
  turn: LocalTurn | undefined,
  data: Pick<Inputs, 'workerBindings' | 'workerContexts'>,
  previous?: SessionMeta
): SessionMeta | undefined {
  const { sid, group, worker } = session
  if (!worker) {
    const title = !group && (turn ? shortTitle(turn.convName) : previous?.title)
    return title ? { title } : undefined
  }
  const binding = data.workerBindings?.find((x) => x.sid === sid && x.until === undefined)
  const context = data.workerContexts?.find(
    (x) => x.sid === sid && (!binding || x.dispatchId === binding.dispatch)
  )
  const dispatch = binding?.dispatch || context?.dispatchId || previous?.dispatch
  const prior = previous?.dispatch === dispatch ? previous : undefined
  const title = shortTitle(context ? context.taskTitle : prior?.title)
  const itemUid = context ? context.itemUid : prior?.itemUid
  const parentSid = binding?.parent || context?.parentSid || turn?.parent || prior?.parentSid
  const workspace = binding?.workspace || prior?.workspace
  return {
    ...(dispatch ? { dispatch } : {}),
    ...(parentSid ? { parentSid } : {}),
    ...(workspace ? { workspace } : {}),
    ...(title ? { title } : {}),
    ...(itemUid ? { itemUid } : {})
  }
}

export async function readGroupOwnerTurns(
  baseRoot = root,
  cutoff = Date.now() - UNREAD_WINDOW
): Promise<GroupOwnerTurn[]> {
  const rows = await querySqlite<{ gid: string; sid: string; at: number }>(
    join(baseRoot, 'orchestration.db'),
    `
    WITH tail AS MATERIALIZED (
      SELECT sequence, group_id, record FROM bot_group_messages ORDER BY sequence DESC LIMIT 1500
    )
    SELECT tail.group_id gid, t.value->>'$.sessionId' sid, tail.record->>'$.createdAt' at
    FROM tail, json_each(tail.record, '$.turns') t
    WHERE tail.record->>'$.author.kind' = 'owner'
      AND (tail.record->>'$.createdAt') >= ?`,
    [cutoff]
  )
  return rows.filter(
    (r) =>
      typeof r.gid === 'string' &&
      typeof r.sid === 'string' &&
      sidPattern.test(r.sid) &&
      typeof r.at === 'number' &&
      Number.isSafeInteger(r.at) &&
      r.at > 0
  )
}

export function parseSessionAcks(raw: unknown): Record<string, number> {
  let obj = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return {}
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
  const out: Record<string, number> = {}
  for (const [pane, at] of Object.entries(obj)) {
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) continue
    const sid = sessionFromPane(pane)
    if (!sid) continue
    if (!out[sid] || at > out[sid]) out[sid] = at
  }
  return out
}

export async function readSessionAcks(baseRoot = root): Promise<Record<string, number>> {
  const dbPath = join(baseRoot, await profileStatePath(baseRoot))
  const rows = await querySqlite<{ ack: string | null }>(
    dbPath,
    "SELECT payload->>'$.acknowledgedAgentsByPaneKey' ack FROM profile_state_documents WHERE domain='ui'"
  )
  return rows.length ? parseSessionAcks(rows[0].ack) : {}
}
export type TurnBinding = {
  parent: string
  sid: string
  workspace: string
  from: number
  until?: number
}

export function buildTurnsQuery(
  workspaceIds: readonly string[],
  bound: readonly TurnBinding[],
  cutoff: number
): { query: string; params: SqlParam[] } {
  const params: SqlParam[] = []
  let joinLinks = ''
  if (bound.length) {
    const linkSelects = bound.map((x) => {
      params.push(x.sid, x.parent, x.workspace, x.from, x.until ?? Number.MAX_SAFE_INTEGER)
      return 'SELECT ? sid, ? parent, ? ws, ? since, ? until'
    })
    joinLinks =
      'LEFT JOIN (' +
      linkSelects.join(' UNION ALL ') +
      ') w ON w.sid=c.session_id AND c.workspace_id=w.ws LEFT JOIN journal_chat_state owner ON owner.session_id=w.parent'
  }
  const idPlaceholders = workspaceIds.map(() => '?').join(',')
  const innerColumns = bound.length
    ? 'COALESCE(owner.workspace_id,c.workspace_id) workspace,w.parent parent'
    : 'c.workspace_id workspace'
  const outerColumns = bound.length ? 't.workspace,t.parent' : 't.workspace'
  let condition: string
  if (bound.length) {
    params.push(...workspaceIds, ...workspaceIds)
    condition =
      '(c.workspace_id IN (' +
      idPlaceholders +
      ') OR (owner.workspace_id IN (' +
      idPlaceholders +
      ") AND i.payload_json->>'$.body.startedAt' BETWEEN w.since AND w.until))"
  } else {
    params.push(...workspaceIds)
    condition = 'c.workspace_id IN (' + idPlaceholders + ')'
  }
  params.push(cutoff)
  // Materialize one row beyond the history limit to detect truncation before aggregating attempts
  // and provider retries so large multi-GB session journals never fall into
  // O(turns x items) correlated scans before LIMIT.
  const query = `
    WITH top_turns AS MATERIALIZED (
      SELECT ${innerColumns},i.session_id sid,i.epoch epoch,i.item_id item_id,
        i.opener_item_id opener_item_id,i.owner_fence owner_fence,
        i.payload_json->>'$.body.startedAt' start,
        cast(i.epoch as text)||'/'||cast(i.ordinal as text) uid,
        i.payload_json->>'$.body.requestedAt' requested,i.owner_fence=c.highest_fence current,
        c.last_activity_at activity,
        i.turn_completed_at end,i.lifecycle_state phase,i.payload_json->>'$.body.outcome' result,
        r.record_json->>'$.lastTurn.state' last,r.record_json->>'$.lastTurn.at' at,
        CAST(r.record_json->>'$.botContextKeys.personTurns' AS INTEGER) personTurns,
        r.record_json->>'$.conversationName' convName
      FROM journal_chat_state c JOIN agent_session_records r ON r.session_id=c.session_id
      JOIN journal_items i INDEXED BY journal_items_turn_marker ON i.session_id=c.session_id AND i.epoch=c.epoch
      ${joinLinks}
      WHERE ${condition} AND r.record_json->>'$.location.executionHostId'='local'
        AND r.record_json->>'$.location.workspaceId'=c.workspace_id
        AND i.turn_marker=1 AND i.hidden=0 AND i.subagent_row=0 AND i.kind='turn'
        AND i.turn_scope_kind='thread' AND i.unverified_end=0
        AND (i.turn_completed_at IS NULL OR i.turn_completed_at>=?)
      ORDER BY coalesce(i.turn_completed_at, 9999999999999) DESC LIMIT ${HISTORY_LIMIT + 1}
    ),
    sessions AS MATERIALIZED (
      SELECT DISTINCT sid,epoch FROM top_turns
    ),
    sub_agg AS MATERIALIZED (
      SELECT a.session_id,a.epoch,a.item_id,a.dispatch_fence,
        max(a.submitted_at) submitted,
        max(a.admitted_personal) personal
      FROM sessions s
      CROSS JOIN journal_submission_attempts a ON a.session_id=s.sid AND a.epoch=s.epoch
      WHERE a.dispatch_state='accepted' AND a.item_id IS NOT NULL AND a.dispatch_fence IS NOT NULL
      GROUP BY a.session_id,a.epoch,a.item_id,a.dispatch_fence
    ),
    retry_agg AS MATERIALIZED (
      SELECT st.session_id,st.epoch,st.turn_item_id,count(*) retries
      FROM sessions s
      CROSS JOIN journal_items st INDEXED BY journal_items_kind ON st.session_id=s.sid AND st.epoch=s.epoch
      WHERE st.hidden=0 AND st.kind='status' AND st.turn_item_id IS NOT NULL
        AND st.payload_json->>'$.body.failure.kind'='providerRetrying'
      GROUP BY st.session_id,st.epoch,st.turn_item_id
    )
    SELECT ${outerColumns},t.sid,t.start,t.uid,t.requested,t.current,t.activity,
      sa.submitted,sa.personal,t.personTurns,t.convName,
      CASE WHEN t.phase='running' THEN
        (SELECT q.kind FROM journal_items q INDEXED BY journal_items_status_pending
          WHERE q.session_id=t.sid AND q.epoch=t.epoch AND q.turn_item_id=t.item_id
            AND q.hidden=0 AND q.kind IN ('approval','question') AND q.lifecycle_state='pending'
          ORDER BY q.ordinal LIMIT 1) END pending,
      CASE WHEN t.phase='running' THEN
        (SELECT q.payload_json->>'$.observedAt' FROM journal_items q INDEXED BY journal_items_status_pending
          WHERE q.session_id=t.sid AND q.epoch=t.epoch AND q.turn_item_id=t.item_id
            AND q.hidden=0 AND q.kind IN ('approval','question') AND q.lifecycle_state='pending'
          ORDER BY q.ordinal LIMIT 1) END pendingAt,
      coalesce(ra.retries, 0) retries,
      t.end,t.phase,t.result,t.last,t.at
    FROM top_turns t
    LEFT JOIN sub_agg sa ON sa.session_id=t.sid AND sa.epoch=t.epoch
      AND sa.item_id=t.opener_item_id AND sa.dispatch_fence=t.owner_fence
    LEFT JOIN retry_agg ra ON ra.session_id=t.sid AND ra.epoch=t.epoch
      AND ra.turn_item_id=t.item_id
    ORDER BY coalesce(t.end, 9999999999999) DESC`
  return { query, params }
}

async function turns(list: Roster[], since: number, snapshot: readonly Binding[]) {
  if (!list.length) return []
  // Validate workspace IDs as folder UUIDs and pass all dynamic values via bound parameters.
  const workspaceIds = list.map((b) => {
    if (!/^folder:[a-f0-9-]{36}$/i.test(b.workspace)) throw new Error('workspace')
    return b.workspace
  })
  // Only resolve workers reached from an exact host dispatch, and only when
  // the creator belongs to a Bot workspace. Never scan unrelated chat turns.
  const bound = snapshot.filter(
    (x) =>
      sidPattern.test(x.parent) &&
      sidPattern.test(x.sid) &&
      typeof x.workspace === 'string' &&
      x.workspace.length >= 1 &&
      x.workspace.length <= 550 &&
      !x.workspace.includes('\0') &&
      Number.isSafeInteger(x.from) &&
      (x.until === undefined || Number.isSafeInteger(x.until))
  )
  const { query, params } = buildTurnsQuery(workspaceIds, bound, Math.max(Date.now() - RETENTION, since))
  return sql<LocalTurn>('agent-session-domain.db', query, params)
}

async function pairedHosts(): Promise<PeerEnv[] | null> {
  try {
    return await runOrcaCli(['host', 'list', '--json'], projectPairedHosts)
  } catch {
    // Only a successful inventory can establish that a pairing was removed.
    return null
  }
}

async function worktreePage(environment?: string) {
  const data = await runOrcaCli(
    [
      'worktree',
      'ps',
      ...(environment ? ['--environment', environment] : []),
      '--since',
      '365d',
      '--limit',
      '1000',
      '--json'
    ],
    projectWorktreePage
  )
  if (!Array.isArray(data?.hosts) || !Array.isArray(data.omitted) || !Array.isArray(data.rows))
    throw Error('bad host list')
  return data
}

export async function collectPage(
  readLocal: () => Promise<Page>,
  readPeers: () => Promise<PeerEnv[] | null>,
  readEnvPage: (id: string) => Promise<Page | null>
) {
  const [local, peers] = await Promise.all([readLocal(), readPeers()])
  const outside = local.outside?.slice() ?? []
  const data: Page = {
    ...local,
    hosts: local.hosts.slice(),
    omitted: local.omitted.slice(),
    rows: local.rows.slice(),
    outside
  }
  const partialHosts = new Set<string>(local.partialHosts ?? [])
  if (local.partial) {
    for (const h of data.hosts) partialHosts.add(h)
    data.partial = false
  }
  if (peers === null) {
    if (partialHosts.size) data.partialHosts = [...partialHosts]
    return data
  }

  // Local `worktree ps --since` applies a tight 500ms budget per paired host and
  // places slower servers in `omittedHostIds`. Always fall back to direct
  // `--environment <id>` reads for any paired host not cleanly covered.
  const known = new Set<string>()
  const missing: { host: string; id: string }[] = []
  data.hostNames = {}
  for (const { id, name } of peers) {
    const host = 'runtime:' + id
    if (name.trim()) data.hostNames[host] = name.trim()
    if (known.has(host)) continue
    known.add(host)
    if (!data.hosts.includes(host) || partialHosts.has(host)) missing.push({ host, id })
  }
  data.knownPeers = [...known]
  const pages = await Promise.all(
    missing.map(async ({ host, id }) => {
      try {
        return { host, peer: await readEnvPage(id) }
      } catch {
        return { host, peer: null }
      }
    })
  )
  for (const { host, peer } of pages) {
    if (!peer || !peer.hosts.includes('local') || peer.omitted.includes('local')) {
      if (!data.hosts.includes(host) && !data.omitted.includes(host)) data.omitted.push(host)
      continue
    }
    // Only this environment's own rows belong to it, never its nested peers.
    data.omitted = data.omitted.filter((h) => h !== host)
    if (!data.hosts.includes(host)) {
      data.hosts.push(host)
    } else {
      data.rows = data.rows.filter((r) => r.host !== host)
      for (let i = outside.length - 1; i >= 0; i--) if (outside[i].host === host) outside.splice(i, 1)
    }
    if (peer.partial) partialHosts.add(host)
    else partialHosts.delete(host)
    for (const row of peer.rows) if (row.host === 'local') data.rows.push({ ...row, host })
    for (const agent of peer.outside ?? []) if (agent.host === 'local') outside.push({ ...agent, host })
  }
  if (partialHosts.size) data.partialHosts = [...partialHosts]
  else delete data.partialHosts
  return data
}

export async function page() {
  const data = await collectPage(
    () => worktreePage(),
    pairedHosts,
    (id) => worktreePage(id)
  )
  await resolveOutside(data)
  return data
}
type Binding = {
  parent: string
  sid: string
  workspace: string
  from: number
  dispatch: string
  until?: number
}
const dispatchCache = new Map<string, Binding>()
let localBindings: Binding[] = []
const outsideSeen = new Map<string, Set<string>>()
const peerBindings = new Map<string, Binding[]>()
const checkedBindings = new Map<string, { at: number; signature: string }>()
export const dispatchFile = join(root, 'orchestration.db')
export const itemsFile = join(root, 'bot-items.sqlite')
const selector = (host: string) =>
  host === 'local' ? 'local' : /^runtime:[a-f0-9-]{36}$/i.test(host) ? host.slice(8) : ''
function metadata<T>(host: string, project: (raw: unknown) => T, flags: string[]) {
  const target = selector(host)
  if (!target) throw Error('unknown host')
  return runOrcaCli(['--environment', target, 'orchestration', ...flags, '--json'], project)
}
async function bindings(host: string) {
  const rows = await metadata(host, projectActiveWorkers, ['worker-list', '--terminal-state', 'active', '--full'])
  if (!Array.isArray(rows) || rows.length > 24) throw Error('incomplete workers')
  const result: Binding[] = []
  for (const row of rows) {
    if (!/^task_[a-zA-Z0-9_-]+$/.test(row.task) || !row.workspace) throw Error('invalid task')
    const key = host + '/' + row.id
    let link = dispatchCache.get(key)
    if (!link) {
      const d = await metadata(host, projectDispatch, ['dispatch-show', '--task', row.task])
      const from = Date.parse(d.from?.replace(' ', 'T') + 'Z')
      if (
        d.id !== row.id ||
        d.task !== row.task ||
        d.status !== 'dispatched' ||
        !sidPattern.test(d.sid) ||
        !sidPattern.test(d.parent) ||
        !Number.isSafeInteger(from)
      )
        throw Error('unverified dispatch')
      link = { parent: d.parent, sid: d.sid, workspace: row.workspace, from, dispatch: row.id }
      if (dispatchCache.size >= 128) dispatchCache.clear()
      dispatchCache.set(key, link)
    }
    if (link.workspace !== row.workspace) throw Error('workspace changed')
    result.push(link)
  }
  return result
}
let discovering: Promise<boolean> | undefined
export function discoverLocal() {
  if (discovering) return discovering
  discovering = bindings('local')
    .then((next) => {
      // Keep the identity available for a final journal read after settlement.
      const previous = localBindings
      const all = [
        ...next,
        ...previous
          .filter((p) => !next.some((n) => n.sid === p.sid))
          .map((p) => ({ ...p, until: p.until ?? Date.now() }))
      ].slice(0, 48)
      localBindings = all
      return JSON.stringify(previous) !== JSON.stringify(all)
    })
    .finally(() => {
      discovering = undefined
    })
  return discovering
}
// Match the full dispatch chain by host and BOTH session ids. A workspace,
// display name, close timestamps or a live terminal alone never prove ownership.
export function attachWorkers(data: Page, host: string, links: Binding[]) {
  const candidates = data.outside?.filter((a) => a.host === host && sessionFromPane(a.pane) === a.sid) ?? []
  const rows = data.rows.filter((r) => r.host === host && r.bot && !r.group)
  const used = new Set<string>()
  for (const a of candidates) {
    if (rows.some((r) => r.agents.some((v) => v.sid === a.sid))) continue
    const owners = links.filter((x) => x.sid === a.sid && x.workspace === a.workspace)
    if (owners.length !== 1) continue
    const link = owners[0]
    if (a.at && a.at < link.from) continue
    let id = link.parent
    const visited = new Set([a.sid])
    while (!visited.has(id)) {
      visited.add(id)
      const ancestors = links.filter((x) => x.sid === id)
      if (ancestors.length !== 1) break
      id = ancestors[0].parent
    }
    const matches = rows.filter((r) => r.agents.some((v) => v.sid === id && !v.parent))
    if (matches.length !== 1 || id === a.sid) continue
    matches[0].agents.push({
      sid: a.sid,
      pane: a.pane,
      agent: a.agent,
      state: a.state,
      at: a.at,
      outcome: a.outcome,
      childWorking: a.childWorking,
      ...(a.taskTitle ? { taskTitle: a.taskTitle } : {}),
      parent: id
    })
    used.add(a.sid)
  }
  return used
}
async function resolveOutside(data: Page) {
  const outside = data.outside ?? []
  for (const host of data.hosts.filter((h) => h !== 'local')) {
    const candidates = outside.filter((a) => a.host === host)
    const active = candidates.filter((a) => a.state !== 'done')
    const previous = peerBindings.get(host) ?? []
    let links: Binding[] = []
    const signature = JSON.stringify(active.map((a) => [a.sid, a.workspace, a.at]).sort())
    const checked = checkedBindings.get(host)
    if (active.length) {
      if (
        checked &&
        signature === checked.signature &&
        Date.now() >= checked.at &&
        Date.now() - checked.at < (previous.length ? 210_000 : 30_000)
      )
        links = previous
      else
        try {
          links = await bindings(host)
          checkedBindings.set(host, { signature, at: Date.now() })
        } catch {
          data.ownershipIncomplete = true
          checkedBindings.delete(host)
        }
    } else checkedBindings.delete(host)
    if (!data.ownershipIncomplete) peerBindings.set(host, links)
    // A final, exactly linked agent timestamp can outlive the worker's resource.
    const ended = previous.filter(
      (x) =>
        candidates.some((a) => a.sid === x.sid && a.state === 'done') && !links.some((n) => n.sid === x.sid)
    )
    attachWorkers(data, host, [...links, ...ended])
    outsideSeen.set(host, new Set(active.map((a) => a.sid)))
  }
  delete data.outside
}
export const knownOutside = (host: string, sid: string) => !!outsideSeen.get(host)?.has(sid)
const optional = async <T>(p: Promise<T>) => p.catch(() => null)
async function workerMetadata(snapshot: Binding[], history: LocalTurn[] | null) {
  const workerBindings = snapshot.filter((b) => b.until === undefined)
  const sids = new Set(workerBindings.map((b) => b.sid))
  for (const t of history ?? []) {
    if (t.parent && !t.end && t.phase === 'running' && t.current === 1) sids.add(t.sid)
  }
  const workerContexts = sids.size ? await optional(readWorkerContexts(root, [...sids])) : []
  return { workerBindings, workerContexts }
}
export const journalFile = join(root, 'agent-session-domain.db')
export function localReader() {
  let lastNames = 0,
    lastRead = 0,
    full = 0
  let tabs: ChatTab[] | null = null
  let rosterData: Awaited<ReturnType<typeof rosterSnapshot>> | null = null,
    members: Member[] | null = null
  return async (force = false, profileChanged = false): Promise<Inputs> => {
    const now = Date.now()
    const refresh = force || !rosterData || !members || now - lastNames >= 60_000 || now < lastNames
    const folders = refresh || profileChanged ? optional(readBotFolders()) : undefined
    if (refresh) {
      ;[rosterData, members] = await Promise.all([optional(rosterSnapshot()), optional(groups())])
      lastNames = now
    } else if (profileChanged) {
      // Avatar and tab changes arrive via the profile watcher. Keep turn reads incremental.
      rosterData = await optional(rosterSnapshot())
    }
    const names = rosterData?.bots ?? null
    // A generated conversation name can arrive in the journal with no profile
    // change. Reuse the tab layout and refresh just the matching names.
    async function readTabs() {
      if (refresh || profileChanged || !tabs) tabs = await optional(readTabLayout(names ?? []))
      return tabs && withTabNames(tabs)
    }
    const openChats = readTabs()
    // Always include unfinished turns. Replay the last minute on incremental reads,
    // periodically recheck older corrections, and reconcile all on wake or startup.
    const all = refresh || now - full >= 300_000 || now - lastRead > 60_000 || now < lastRead
    const snapshot = localBindings.slice()
    const [history, needsYou, activeItems, groupOwnerTurns, sessionAcks] = await Promise.all([
      names ? optional(turns(names, all ? 0 : lastRead - 60_000, snapshot)) : Promise.resolve(null),
      optional(readNeedsYou(root, now)),
      optional(readActiveItems(root, now, names)),
      optional(readGroupOwnerTurns(root, now - UNREAD_WINDOW)),
      optional(readSessionAcks(root))
    ])
    if (history) {
      lastRead = now
      if (all) full = now
    }
    return {
      roster: names,
      rosterPartial: !rosterData?.complete,
      openChats: await openChats,
      members,
      folders: await folders,
      turns: history,
      page: null,
      needsYou,
      activeItems,
      ...(await workerMetadata(snapshot, history)),
      groupOwnerTurns,
      sessionAcks,
      incremental: !all
    }
  }
}

export async function collect(): Promise<Inputs> {
  const now = Date.now()
  const rosterData = optional(rosterSnapshot())
  const list = rosterData.then((r) => r?.bots ?? null)
  const openChats = list.then((bots) => optional(readOpenChats(bots ?? [])))
  const bindings = localBindings.slice()
  const [bots, members, folders, history, snapshot, needsYou, activeItems, groupOwnerTurns, sessionAcks] =
    await Promise.all([
      list,
      optional(groups()),
      optional(readBotFolders()),
      list.then((b) => (b ? optional(turns(b, 0, bindings)) : null)),
      optional(page()),
      optional(readNeedsYou(root, now)),
      list.then((bots) => optional(readActiveItems(root, now, bots))),
      optional(readGroupOwnerTurns(root, now - UNREAD_WINDOW)),
      optional(readSessionAcks(root))
    ])
  return {
    roster: bots,
    rosterPartial: !(await rosterData)?.complete,
    openChats: await openChats,
    members,
    folders,
    turns: history,
    page: snapshot,
    needsYou,
    activeItems,
    ...(await workerMetadata(bindings, history)),
    groupOwnerTurns,
    sessionAcks
  }
}
export const key = (host: string, id: string) => host + '/' + id
const sidPattern = /^(?:bot-group-member-)?[0-9a-f-]{36}$/i
const outcomes = new Set(['success', 'failure', 'cancellation', 'superseded', 'interruption', 'unconfirmed'])
export const outcome = (value: string) => (outcomes.has(value) ? value : '')
export const sessionFromPane = (pane: string) => {
  const id = /^structured-agent-session-([^:]+):[^:]+$/.exec(pane)?.[1] || ''
  return sidPattern.test(id) ? id : ''
}

export function assemble(input: Inputs, now: number): Sample {
  const { page, roster, members, turns } = input
  const warnings: string[] = []
  const hosts = new Set(page?.hosts ?? [])
  const rows = page?.rows ?? []
  const bots: Bot[] = [],
    groups: Group[] = []
  const liveOnly: import('./model.ts').Identity[] = []
  const peerWorkerTitles: Record<string, string> = {}
  const signals: Signal[] = [],
    history: Sample['turns'] = []
  if (!page || !hosts.size) warnings.push('主机状态不可用')
  if (page?.partial || page?.partialHosts?.length) warnings.push('工作区列表已截断')
  if (page?.ownershipIncomplete) warnings.push('子会话归属待核实')
  if (page?.omitted?.length) warnings.push(page.omitted.length + ' 台主机未覆盖')
  if (!roster) warnings.push('本机 Bot 名册不可用')
  if (!members) warnings.push('本机群名册不可用')
  if (!turns) warnings.push('本机轮次时间不可用')
  const hostPartial = (host: string) => !!page?.partial || !!page?.partialHosts?.includes(host)
  const covered = (host: string) => hosts.has(host) && !page?.omitted?.includes(host) && !hostPartial(host)
  const local = (id: string) => key('local', id)
  for (const r of roster ?? []) {
    bots.push({
      id: local(r.id),
      workspace: r.workspace,
      name: r.name,
      agent: r.agent,
      ...(r.avatar ? { avatar: r.avatar } : {}),
      model: r.model,
      effort: r.effort,
      paused: r.paused,
      host: 'local',
      ok:
        covered('local') && !!turns && rows.some((w) => w.host === 'local' && w.home && w.id === r.workspace)
    })
  }
  const membership = new Map<string, { bot: string; group: string }>()
  for (const m of members ?? []) {
    const id = local(m.gid)
    let group = groups.find((g) => g.id === id)
    if (!group) {
      const workspace =
        typeof m.workspace === 'string' && /^folder:[a-f0-9-]{36}$/i.test(m.workspace)
          ? m.workspace
          : undefined
      group = {
        id,
        name: m.name,
        host: 'local',
        ...(workspace ? { workspace } : {}),
        members: [],
        complete: !!roster && !m.foreignCount
      }
      groups.push(group)
    }
    if (!m.sid) continue
    if (!m.former) {
      if (!bots.some((b) => b.id === local(m.bot))) group.complete = false
      else if (!group.members.includes(local(m.bot))) group.members.push(local(m.bot))
    }
    membership.set(m.sid, { bot: m.former ? '' : local(m.bot), group: id })
  }
  for (const r of rows) {
    if (r.group) {
      if (r.host !== 'local')
        groups.push({
          id: key(r.host, r.id),
          name: r.group,
          host: r.host,
          ...(r.id ? { workspace: r.id } : {}),
          members: [],
          complete: false
        })
    } else if (r.home && r.bot && r.host !== 'local') {
      bots.push({
        id: key(r.host, r.id),
        name: r.bot,
        workspace: r.id,
        host: r.host,
        agent: r.agents[0]?.agent || '',
        ok: covered(r.host)
      })
    }
  }
  applyDirectory(bots, page?.hostNames, input.directory)
  function identify(bot: Bot, sid: string) {
    const link = bot.host === 'local' ? membership.get(sid) : undefined
    // Never infer a group from a shared member, a directory, or the number of groups.
    return {
      sid,
      bot: bot.id,
      group:
        link && (!link.bot || link.bot === bot.id)
          ? link.group
          : sid.startsWith('bot-group-member-')
            ? '?'
            : ''
    }
  }
  for (const row of rows) {
    if (row.group || !hosts.has(row.host)) continue
    if (row.host === 'local' && !roster) continue
    const matches = bots.filter(
      (b) => b.host === row.host && (row.home ? b.workspace === row.id : b.name === row.bot)
    )
    if (matches.length !== 1) {
      if (row.agents.length) warnings.push('Bot 归属待核实')
      continue
    }
    const bot = matches[0]
    for (const a of row.agents) {
      if (!a.sid || a.sid !== sessionFromPane(a.pane)) {
        bot.ok = false
        continue
      }
      const id = identify(bot, a.parent || a.sid)
      if (a.parent) {
        id.sid = a.sid
        Object.assign(id, { worker: true })
        if (bot.host !== 'local' && a.state !== 'done' && a.taskTitle)
          peerWorkerTitles[peerWorkerKey(id)] = a.taskTitle
      }
      if (a.childWorking && a.state !== 'working' && covered(bot.host)) liveOnly.push({ ...id, worker: true })
      if (a.state === 'done' && a.outcome === 'unconfirmed') {
        bot.ok = false
        warnings.push('部分会话结束待核实')
        continue
      }
      if (!['working', 'waiting', 'blocked', 'done'].includes(a.state) || !validTime(a.at, now)) {
        bot.ok = false
        if (
          a.state === 'working' &&
          covered(bot.host) &&
          row.agents.filter((v) => v.sid === a.sid).length === 1
        )
          liveOnly.push(id)
        warnings.push('部分会话状态或时间不完整')
        continue
      }
      signals.push({ ...id, state: a.state, at: a.at, outcome: outcome(a.outcome) })
    }
  }
  for (const t of turns ?? []) {
    const bot = bots.find((b) => b.host === 'local' && b.workspace === t.workspace)
    if (!bot || !sidPattern.test(t.sid)) continue
    const id = identify(bot, t.sid)
    if (
      t.result !== 'unconfirmed' &&
      ['completed', 'interrupted', 'failed', 'cancelled'].includes(t.phase) &&
      validTime(t.end, now)
    ) {
      const result =
        outcome(t.result) ||
        (t.phase === 'interrupted' ? 'interruption' : t.phase === 'failed' ? 'failure' : 'done')
      if (validTime(t.start, t.end)) history.push({ ...id, start: t.start, end: t.end, result })
      if (
        t.last === 'settled' &&
        t.at === t.end &&
        !signals.some((p) => p.bot === id.bot && p.sid === id.sid && p.at >= t.end)
      ) {
        signals.push({ ...id, at: t.end, state: 'done', outcome: result })
      }
    } else if (
      t.phase === 'running' &&
      t.last === 'open' &&
      !signals.some((p) => p.sid === t.sid && p.bot === bot.id)
    ) {
      // A stale open DB record cannot prove a running, blocked or sleeping chat.
      bot.ok = false
    }
  }
  return {
    bots,
    groups,
    ...(Array.isArray(input.folders) ? { folders: input.folders } : {}),
    signals,
    liveOnly,
    ...(Object.keys(peerWorkerTitles).length ? { peerWorkerTitles } : {}),
    turns: history,
    warnings: [...new Set(warnings)],
    complete:
      !!roster &&
      !!members &&
      !!turns &&
      !!page &&
      !page.partial &&
      !page.partialHosts?.length &&
      !!hosts.size &&
      page.omitted?.length === 0
  }
}

// The documented environment selector accepts the UUID from runtime:<uuid>.
// The list is a change detector only: updatedAt isn't a turn start or a finish.
// Project only ownership/status fields and discard the raw buffer immediately.
export type Pulse = {
  sid: string
  workspace: string
  state: string
  updated: number
  kind?: 'chat' | 'terminal'
}[]
export async function peerPulse(host: string): Promise<Pulse> {
  if (!/^runtime:[a-f0-9-]{36}$/i.test(host)) throw new Error('unsupported host')
  const rows = await runOrcaCli(
    ['agent', 'list', '--environment', host.slice('runtime:'.length), '--json'],
    projectPeerPulse
  )
  if (
    !Array.isArray(rows) ||
    rows.some((x) => x.kind !== 'terminal' && (!x.sid || sessionFromPane(x.pane) !== x.sid))
  )
    throw new Error('incomplete list')
  return rows.map(({ sid, workspace, state, updated, kind }) => ({
    sid,
    workspace,
    state,
    updated,
    ...(kind ? { kind } : {})
  }))
}

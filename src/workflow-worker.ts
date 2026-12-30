import type { PluginRequests } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { basename } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { boardFile, boardParentDir, openInOrca } from './entry.ts'
import { WORKFLOW_LABEL_BATCH, type OpenChat } from './model.ts'
import { workflowServer } from './workflow-server.ts'
import { windowWorkflow, workflowData } from './workflow-data.ts'
import { letter, redact } from './workflow-evidence.ts'
import {
  sessionId,
  snapshot,
  validChecks,
  type Check,
  type Candidate,
  type Target,
  type Match,
  type WorkflowCatalog,
  type WorkflowWindow,
  type WorkflowRevision,
  type Letter,
  type Version
} from './workflow-model.ts'
import { sessionReaders, traceReaders } from './workflow-trace.ts'

type DraftRequest = { scope: 'task' | 'line'; id: string; checks?: Check[]; base?: number }
type Appearance = { theme?: 'light' | 'dark'; locale?: string }
type Jump = PluginRequests['attendance.jump']
type Avatar = PluginRequests['attendance.avatar']
export type WorkflowSidebar = {
  snapshot(): Promise<{ avatars: Map<string, string>; tabs: readonly OpenChat[] }>
  readAvatar(input: Avatar['input']): Promise<Avatar['output']>
}
type CatalogPart = { revision: string; index: number }
type PackedCatalog = { revision: string; count: number; data: string }
type Selection = Match & WorkflowRevision & { picker?: boolean }
// Root keys correlate database rows. Only the opaque workflow ID crosses the bridge.
function publicCandidate<T extends Candidate>({ rootKey, ...candidate }: T) {
  return candidate
}
const publicMatch = (match: Match): Match => ({ ...match, choices: match.choices.map(publicCandidate) })
type WorkflowSource = Omit<ReturnType<typeof workflowData>, 'list'> & {
  list?: () => Promise<WorkflowCatalog>
}
declare module 'orca' {
  interface PluginRequests {
    'attendance.workflowLabels': { input: Target[]; output: Match[] }
    'attendance.workflowOpen': { input: Target; output: boolean }
    'attendance.workflowBrowser': { input: Target & Appearance; output: { url: string } }
    'attendance.workflowAppearance': { input: Appearance; output: null }
    'attendance.workflowTarget': { output: Selection }
    'attendance.workflowCatalog': { output: WorkflowCatalog | PackedCatalog }
    'attendance.workflowCatalogPart': { input: CatalogPart; output: string }
    'attendance.workflowGraph': { input: { id: string }; output: string }
    'attendance.workflowMessage': { input: { id: string; scope?: 'session' }; output: Letter }
    'attendance.workflowDraft': { input: DraftRequest; output: Version[] }
  }
  interface PluginPanelEvents {
    'attendance.workflowChanged': WorkflowRevision
  }
}

export function workflowHandlers(
  orca: OrcaWorkerApi,
  data: WorkflowSource = workflowData(),
  launch = async () => openInOrca(await boardFile(boardParentDir(), true)),
  jump: (input: Jump['input']) => Promise<Jump['output']> = async () => ({ ok: false }),
  serverFactory = workflowServer,
  sidebar?: WorkflowSidebar
) {
  const epoch = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  let seq = 0,
    target: Selection = { epoch, seq, basis: 'session', choices: [] }
  let opening: Promise<boolean> | undefined
  let writes = Promise.resolve()
  let allowed = new Set<string>(),
    scopes = new Set<string>()
  let graphSeq = 0
  let prompts: ReturnType<typeof traceReaders>
  let sessionPrompts: ReturnType<typeof sessionReaders>
  let catalogIds = new Set<string>()
  let catalogSessions = new Map<string, Candidate>()
  let links = new Set<string>()
  let lastGraph = ''
  let returnGraph = ''
  let catalogSeq = 0
  const catalogAvatars = new Map<string, string>()
  // Keep large directories below the panel bridge limit without hiding older
  // records. A page can only resume the same snapshot, never mix revisions.
  const chunkSize = 768 * 1024
  const chunks = new Map<string, string>()
  const catalogPart = ({ revision, index }: CatalogPart) => {
    const data = chunks.get(revision)
    if (!data || !Number.isSafeInteger(index) || index < 1 || index * chunkSize >= data.length)
      throw Error('catalog_part')
    return data.slice(index * chunkSize, (index + 1) * chunkSize)
  }
  const loadCatalog = async () => {
    const ticket = ++catalogSeq
    const [catalog, live] = await Promise.all([data.list?.(), sidebar?.snapshot()])
    const tabs = new Map<string, WorkflowWindow[]>()
    for (const { bot, sid, title, homeChat, terminal, current } of live?.tabs ?? []) {
      if (!bot.startsWith('local/') || !sid) continue
      const list = tabs.get(bot) ?? []
      list.push({ sid, homeChat, ...(title ? { title } : {}), ...(terminal ? { terminal } : {}),
        ...(current ? { current } : {}) })
      tabs.set(bot, list)
    }
    const sessions = new Map<string, Candidate>()
    const bots = (catalog?.bots ?? []).map((bot) => {
      const avatar = live?.avatars.get(bot.id)
      for (const tab of tabs.get(bot.id) ?? []) {
        const session = windowWorkflow(bot, tab)
        if (!session) continue
        tab.workflowId = session.id
        sessions.set(session.id, session)
      }
      return { ...bot, ...(avatar ? { avatar } : {}), ...(live ? { windows: tabs.get(bot.id) ?? [] } : {}),
        items: bot.items.map(publicCandidate) }
    })
    if (ticket === catalogSeq) {
      catalogSessions = sessions
      catalogIds = new Set(bots.flatMap((bot) => bot.items.map((item) => item.id)))
      catalogAvatars.clear()
      for (const bot of bots) if (bot.avatar) catalogAvatars.set(bot.id, bot.avatar)
    }
    const json = JSON.stringify({ bots })
    if (Buffer.byteLength(json) <= chunkSize) return { bots }
    const packed = deflateRawSync(json).toString('base64')
    const revision = epoch + '/' + ticket
    const count = Math.ceil(packed.length / chunkSize)
    if (count > 1) {
      chunks.set(revision, packed)
      if (chunks.size > 2) chunks.delete(chunks.keys().next().value!)
    }
    return { revision, count, data: packed.slice(0, chunkSize) }
  }
  const focusedChat = async () =>
    data.focus(await orca.host.call('workspace.readContext').catch(() => null), async (workspaceId) => {
      const list = await orca.host.call('agents.list', { workspaceId }).catch(() => null)
      if (!Array.isArray(list?.agents)) return []
      return list.agents.flatMap((a) => (a.sessionId ? [a.sessionId] : []))
    })
  const resolve = async (input: Target) => {
    const ticket = ++seq
    // A task selected in the editor can have no chat of its own.
    const explicit = input.sid || input.uid || input.id
    const sid = explicit ? input.sid : await focusedChat()
    const session = input.id && catalogSessions.get(input.id)
    if (input.id?.startsWith('session:') && (!session || input.uid ||
      [input.sid, input.chatId].some((s) => s && sessionId(s) !== session.sid))) throw Error('scope')
    const result = session
      ? { basis: 'session' as const, choices: [session] }
      : Array.isArray(sid)
        ? {
            picker: true,
            basis: 'session' as const,
            choices: (await data.match(sid.map((s) => ({ sid: s })))).flatMap((m) => m.choices)
          }
        : sid || explicit
          ? (await data.match([{ ...input, sid }]))[0]
          : { basis: 'session' as const, choices: [] }
    if (ticket !== seq) return
    target = { ...publicMatch(result), epoch, seq: ticket }
    graphSeq++
    allowed.clear()
    prompts = undefined
    sessionPrompts = undefined
    scopes.clear()
    links.clear()
    lastGraph = ''
    returnGraph = ''
    return { epoch, seq: ticket }
  }
  const changed = (rev: WorkflowRevision) => {
    if (rev.seq !== seq) return
    orca.panels.post('attendance.workflowChanged', rev)
    server.notifyChanged(rev)
  }
  const open = async (input: Target) => {
    try {
      const rev = await resolve(input)
      if (!rev) return true
      // One canonical document path re-focuses the existing editor. A cold
      // editor pulls the latest target, so it cannot miss an early post.
      opening ??= launch().finally(() => {
        opening = undefined
      })
      const ok = await opening
      if (ok) changed(rev)
      return ok
    } catch {
      return false
    }
  }
  const openBrowser = async ({ theme, locale, ...input }: Target & Appearance) => {
    const [rev] = await Promise.all([resolve(input), server.ensureRunning()])
    if (rev && rev.seq === seq) {
      if (theme || locale) server.setAppearance(theme, locale)
      changed(rev)
    }
    return { url: server.issueEntryUrl() }
  }
  const draft = async (req: DraftRequest) => {
    if (!['task', 'line'].includes(req.scope) || !scopes.has(req.id) || !/^[-\w]{1,96}$/.test(req.id))
      throw Error('scope')
    const key = 'workflow.v1.' + req.scope + '.' + req.id
    const value = await orca.storage.get(key)
    const history = (value ?? []) as Version[]
    if (!Array.isArray(history) || history.some((v) => !Number.isSafeInteger(v?.v) || !validChecks(v.checks)))
      throw Error('history')
    if (req.checks !== undefined) {
      if (
        (history.at(-1)?.v || 0) !== req.base ||
        !validChecks(req.checks) ||
        req.checks.some((c) => redact(c.name).redacted)
      )
        throw Error('checks')
      history.push(snapshot(history, req.checks, Date.now()))
      await orca.storage.set(key, history)
    }
    return history
  }
  const loadGraph = async ({ id }: { id: string }, browser = false) => {
    let session = catalogSessions.get(id)
    const known = target.choices.some((c) => c.id === id) || scopes.has(id) || catalogIds.has(id) || links.has(id)
    if (id.startsWith('session:') ? !session : !known) throw Error('scope')
    const ticket = ++graphSeq
    allowed.clear()
    prompts = undefined
    sessionPrompts = undefined
    // Only the catalog may issue a session target. Check that the same local tab is still open.
    if (session) {
      const { bot, sid, owner } = session
      const live = await sidebar?.snapshot()
      const tab = live?.tabs.find((t) => !t.terminal && t.bot === bot && sessionId(t.sid) === sid)
      if (!tab || !catalogSessions.has(id)) throw Error('scope')
      session = windowWorkflow({ id: bot, name: owner }, tab)
      if (session?.id !== id) throw Error('scope')
    }
    const graph = await data.graph(id, session)
    if (ticket === graphSeq) {
      prompts = traceReaders(graph)
      sessionPrompts = sessionReaders(graph)
      allowed = new Set(graph.messages.map((m) => m.id))
      scopes = new Set(graph.nodes.filter((n) => n.uid).map((n) => n.id))
      // Related workflows may be outside the catalog page. A link only lets
      // the user switch graphs. It never authorizes draft or message reads.
      if (id !== lastGraph) returnGraph = id !== returnGraph && links.has(id) ? lastGraph : ''
      lastGraph = id
      links = new Set(returnGraph ? [returnGraph] : [])
      for (const c of graph.activity?.calls || []) links.add(c.workflow)
      for (const r of graph.activity?.related || []) links.add(r.id)
    }
    // Large parent tasks have hundreds of links. Keep the bridge payload
    // small, like the existing attendance snapshot. Never include bodies.
    // Keep the worker's absolute profile path out of the browser.
    const payload = browser && graph.receiptDir ? { ...graph, receiptDir: basename(graph.receiptDir) } : graph
    return deflateRawSync(JSON.stringify({ ...payload, nodes: graph.nodes.map(publicCandidate) })).toString(
      'base64'
    )
  }
  const message = async ({ id, scope }: { id: string; scope?: 'session' }) => {
    const ticket = graphSeq
    const read = scope === 'session' ? sessionPrompts?.get(id) : prompts?.get(id)
    const result = read
      ? await read().catch(() => letter())
      : !scope && allowed.has(id)
        ? await data.message(id)
        : letter()
    return ticket === graphSeq ? result : letter()
  }
  const write = (input: DraftRequest) => {
    const pending = writes.then(() => draft(input))
    writes = pending.then(
      () => {},
      () => {}
    )
    return pending
  }
  const server = serverFactory((name, input) => {
    switch (name) {
      case 'attendance.workflowTarget':
        return target
      case 'attendance.workflowCatalog':
        return loadCatalog()
      case 'attendance.workflowCatalogPart':
        return catalogPart(input)
      case 'attendance.avatar':
        if (!input?.avatar || catalogAvatars.get(input.botId) !== input.avatar) return null
        return sidebar?.readAvatar(input) ?? null
      case 'attendance.workflowGraph':
        return loadGraph(input, true)
      case 'attendance.workflowMessage':
        return message(input)
      case 'attendance.workflowDraft':
        return write(input)
      case 'attendance.jump':
        return jump(input)
    }
  })
  const handlers = [
    orca.commands.register('openWorkflowBoard', async () => ((await open({})) ? '✓' : '×')),
    orca.panels.handle('attendance.workflowLabels', (input) =>
      data.match(input.slice(0, WORKFLOW_LABEL_BATCH)).then((matches) => matches.map(publicMatch))
    ),
    orca.panels.handle('attendance.workflowOpen', (input) => open(input)),
    orca.panels.handle('attendance.workflowBrowser', openBrowser),
    orca.panels.handle('attendance.workflowAppearance', ({ theme, locale }) => {
      server.setAppearance(theme, locale)
      return null
    }),
    orca.panels.handle('attendance.workflowTarget', () => target),
    orca.panels.handle('attendance.workflowCatalog', loadCatalog),
    orca.panels.handle('attendance.workflowCatalogPart', catalogPart),
    orca.panels.handle('attendance.workflowGraph', (input) => loadGraph(input)),
    orca.panels.handle('attendance.workflowMessage', (input, ctx) =>
      ctx.panel.contributionId === 'workflow-board' ? message(input) : letter()
    ),
    orca.panels.handle('attendance.workflowDraft', write)
  ]
  return () => {
    graphSeq++
    allowed.clear()
    prompts = undefined
    sessionPrompts = undefined
    links.clear()
    catalogAvatars.clear()
    chunks.clear()
    catalogSessions.clear()
    server.dispose()
    handlers.forEach((h) => h.dispose())
  }
}

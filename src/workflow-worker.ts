import type { PluginRequests } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { basename } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { boardFile, boardParentDir, openInOrca } from './entry.ts'
import { WORKFLOW_LABEL_BATCH } from './model.ts'
import { workflowServer } from './workflow-server.ts'
import { workflowData } from './workflow-data.ts'
import { letter, redact } from './workflow-evidence.ts'
import {
  snapshot,
  validChecks,
  type Check,
  type Candidate,
  type Target,
  type Match,
  type WorkflowCatalog,
  type WorkflowRevision,
  type Letter,
  type Version
} from './workflow-model.ts'
import { sessionReaders, traceReaders } from './workflow-trace.ts'

type DraftRequest = { scope: 'task' | 'line'; id: string; checks?: Check[]; base?: number }
type Appearance = { theme?: 'light' | 'dark'; locale?: string }
type Jump = PluginRequests['attendance.jump']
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
    'attendance.workflowCatalog': { output: WorkflowCatalog }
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
  serverFactory = workflowServer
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
  let links = new Set<string>()
  let lastGraph = ''
  let returnGraph = ''
  let catalogSeq = 0
  const loadCatalog = async () => {
    const ticket = ++catalogSeq
    const catalog = (await data.list?.()) ?? { bots: [] }
    if (ticket === catalogSeq)
      catalogIds = new Set(catalog.bots.flatMap((bot) => bot.items.map((item) => item.id)))
    return { bots: catalog.bots.map((bot) => ({ ...bot, items: bot.items.map(publicCandidate) })) }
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
    const result = Array.isArray(sid)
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
    if (!target.choices.some((c) => c.id === id) && !scopes.has(id) && !catalogIds.has(id) && !links.has(id))
      throw Error('scope')
    const ticket = ++graphSeq
    allowed.clear()
    prompts = undefined
    sessionPrompts = undefined
    const graph = await data.graph(id)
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
    server.dispose()
    handlers.forEach((h) => h.dispose())
  }
}

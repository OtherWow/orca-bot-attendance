import type { OrcaWorkerApi } from 'orca/worker'
import { deflateRawSync } from 'node:zlib'
import { boardFile, boardParentDir, openInOrca } from './entry.ts'
import { WORKFLOW_LABEL_BATCH } from './model.ts'
import { workflowData } from './workflow-data.ts'
import { letter, redact } from './workflow-evidence.ts'
import {
  snapshot,
  validChecks,
  type Check,
  type Target,
  type Match,
  type WorkflowRevision,
  type Letter,
  type Version
} from './workflow-model.ts'

type DraftRequest = { scope: 'task' | 'line'; id: string; checks?: Check[]; base?: number }
type Selection = Match & WorkflowRevision & { picker?: boolean }
declare module 'orca' {
  interface PluginRequests {
    'attendance.workflowLabels': { input: Target[]; output: Match[] }
    'attendance.workflowOpen': { input: Target; output: boolean }
    'attendance.workflowTarget': { output: Selection }
    'attendance.workflowGraph': { input: { id: string }; output: string }
    'attendance.workflowMessage': { input: { id: string }; output: Letter }
    'attendance.workflowDraft': { input: DraftRequest; output: Version[] }
  }
  interface PluginPanelEvents {
    'attendance.workflowChanged': WorkflowRevision
  }
}

export function workflowHandlers(
  orca: OrcaWorkerApi,
  data = workflowData(),
  launch = async () => openInOrca(await boardFile(boardParentDir(), true))
) {
  const epoch = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  let seq = 0,
    target: Selection = { epoch, seq, basis: 'session', choices: [] }
  let opening: Promise<boolean> | undefined
  let writes = Promise.resolve()
  let allowed = new Set<string>(),
    scopes = new Set<string>()
  let graphSeq = 0
  const open = async (input: Target) => {
    const ticket = ++seq
    try {
      const sid =
        input.sid ||
        (await data.focus(
          await orca.host.call('workspace.readContext').catch(() => null),
          async (workspaceId) => {
            const list = await orca.host.call('agents.list', { workspaceId }).catch(() => null)
            if (!Array.isArray(list?.agents)) return []
            return list.agents.flatMap((a) => (a.sessionId ? [a.sessionId] : []))
          }
        ))
      const result = Array.isArray(sid)
        ? {
            picker: true,
            basis: 'session' as const,
            choices: (await data.match(sid.map((s) => ({ sid: s })))).flatMap((m) => m.choices)
          }
        : sid
          ? (await data.match([{ ...input, sid }]))[0]
          : { basis: 'session' as const, choices: [] }
      if (ticket !== seq) return true
      target = { ...result, epoch, seq: ticket }
      graphSeq++
      allowed.clear()
      scopes.clear()
      // One canonical document path re-focuses the existing editor. A cold
      // editor pulls the latest target, so it cannot miss an early post.
      opening ??= launch().finally(() => {
        opening = undefined
      })
      const ok = await opening
      if (ok && ticket === seq) orca.panels.post('attendance.workflowChanged', { epoch, seq: ticket })
      return ok
    } catch {
      return false
    }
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
  const handlers = [
    orca.commands.register('openWorkflowBoard', async () => ((await open({})) ? '✓' : '×')),
    orca.panels.handle('attendance.workflowLabels', (input) => data.match(input.slice(0, WORKFLOW_LABEL_BATCH))),
    orca.panels.handle('attendance.workflowOpen', (input) => open(input)),
    orca.panels.handle('attendance.workflowTarget', () => target),
    orca.panels.handle('attendance.workflowGraph', async ({ id }) => {
      if (!target.choices.some((c) => c.id === id) && !scopes.has(id)) throw Error('scope')
      const ticket = ++graphSeq
      const graph = await data.graph(id)
      if (ticket === graphSeq) {
        allowed = new Set(graph.messages.map((m) => m.id))
        scopes = new Set(graph.nodes.filter((n) => n.uid).map((n) => n.id))
      }
      // Large parent tasks have hundreds of links. Keep the bridge payload
      // small, like the existing attendance snapshot. Never include bodies.
      return deflateRawSync(JSON.stringify(graph)).toString('base64')
    }),
    orca.panels.handle('attendance.workflowMessage', ({ id }, ctx) =>
      ctx.panel.contributionId === 'workflow-board' && allowed.has(id) ? data.message(id) : letter()
    ),
    orca.panels.handle('attendance.workflowDraft', (input) => {
      const pending = writes.then(() => draft(input))
      writes = pending.then(
        () => {},
        () => {}
      )
      return pending
    })
  ]
  return () => handlers.forEach((h) => h.dispose())
}

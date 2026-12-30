import { createI18n, english, newerLocale, resolveLocale, type LocaleReport } from './i18n.ts'
import { watchFile, unwatchFile } from 'node:fs'
import { checkPulse, syncLocal, syncPeers, transition } from './native.ts'
import { openCommand } from './entry.ts'
import { workflowHandlers, type WorkflowSidebar } from './workflow-worker.ts'
import { updater, type UpdateState } from './update.ts'
import type { JsonValue, PluginRequests } from 'orca'
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { apply, canCloseTab, empty, hostName, isCurrentWarning, observe, statusBarSummary, GAP, SNAPSHOT_BYTES, type Book } from './model.ts'
import {
  discoverLocal,
  dispatchFile,
  focusLocalTerminal,
  focusPairedTab,
  type PairedTab,
  terminalTab,
  closeLocalBotChat,
  type CloseChatStatus,
  isReopenableLocalBotChatId,
  isValidLocalBotId,
  isValidLocalBotName,
  itemsFile,
  peerPulse,
  reopenLocalBotChat,
  type Pulse,
  assemble,
  applyDirectory,
  avatarChunk,
  botDirectory,
  localReader,
  journalFile,
  profileStateFile,
  readSidebarHost,
  page,
  outcome,
  sessionFromPane,
  type Inputs
} from './source.ts'

declare module 'orca' {
  interface PluginRequests {
    'attendance.snapshot': {
      input: { refresh: boolean; open?: boolean; locale?: string; localeAt?: number }
      output: string
    }
    'attendance.read': { output: Book }
    'attendance.avatar': {
      input: { botId: string; avatar: string; index: number }
      output: Awaited<ReturnType<typeof avatarChunk>>
    }
    'attendance.refresh': { output: Book }
    'attendance.release': { input: { action: 'check' | 'install' | 'status' }; output: UpdateState }
    'attendance.closeChat': {
      input: { botId: string; chatId: string; confirmed: true }
      output: CloseChatStatus
    }
    'attendance.jump': {
      input: {
        kind: 'bot' | 'group' | 'chat' | 'terminal'
        paneKey?: string
        botId?: string
        groupId?: string
        chatId?: string
        exact?: boolean
        itemUid?: string
      }
      output: { ok: boolean; reason?: string; fallback?: 'workspace' }
    }
  }
  interface PluginPanelEvents {
    'attendance.update': { at: number }
    'attendance.locale': LocaleReport
    'attendance.release.changed': UpdateState
  }
}

const STORE = 'attendance.v1'
const FILTERS = 'panel.filters'
const SIDEBAR_HOST = 'panel.sidebarHost'
function panelFilters(raw: JsonValue) {
  const f = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    search: typeof f.search === 'string' ? f.search.slice(0, 200) : '',
    folder: typeof f.folder === 'string' ? f.folder : '',
    group: typeof f.group === 'string' ? f.group : '',
    host: typeof f.host === 'string' ? f.host : '',
    state: typeof f.state === 'string' && ['working', 'idle', 'unknown'].includes(f.state) ? f.state : 'all',
    sort: typeof f.sort === 'string' && ['today', 'start', 'name'].includes(f.sort) ? f.sort : 'state'
  }
}
export const persistable = (b: Book): Book => {
  const stripAvatars = b.bots.some((bot) => bot.avatar !== undefined)
  const stripNeeds = !!b.needsYou?.some((n) => n.title !== undefined)
  const stripReplies = !!b.unreadReplies?.some((r) => r.title !== undefined)
  const transient = b.activeItems || b.openChats || b.terminals || b.sessionMeta || b.peerWorkerTitles
  if (!stripAvatars && !stripNeeds && !stripReplies && !transient) return b
  const { activeItems: _items, openChats: _tabs, terminals: _terminals, sessionMeta: _meta, peerWorkerTitles: _peerTitles, ...ledger } = b
  return {
    ...ledger,
    ...(stripAvatars ? { bots: b.bots.map(({ avatar: _avatar, ...rest }) => rest) } : {}),
    ...(stripNeeds ? { needsYou: b.needsYou!.map(({ title: _title, ...rest }) => rest) } : {}),
    ...(stripReplies ? { unreadReplies: b.unreadReplies!.map(({ title: _title, ...rest }) => rest) } : {})
  }
}
// Never save a ledger the inflater cannot reopen or send an over-budget panel response.
// History is newest first. Only trim the serialized copy, leaving active state intact.
export function encode(b: Book): string {
  const packedLimit = 1024 * 1024 - 2 // JSON string quotes
  let next = b
  for (;;) {
    const json = JSON.stringify(next)
    const size = Buffer.byteLength(json)
    const packed = size <= SNAPSHOT_BYTES ? deflateRawSync(json).toString('base64') : ''
    if (packed && packed.length <= packedLimit) return packed
    if (!next.history.length) throw new Error('snapshot too large')
    const ratio = packed ? packedLimit / packed.length : SNAPSHOT_BYTES / size
    const count = Math.floor(next.history.length * ratio * 0.95)
    next = {
      ...b,
      history: b.history.slice(0, count),
      warnings: [...new Set([...b.warnings, '快照大小受限，已省略部分较早记录'])]
    }
  }
}
export function restore(value: unknown): Book {
  if (value === null) return empty()
  if (typeof value !== 'string') throw new Error('format')
  const b = JSON.parse(
    inflateRawSync(Buffer.from(value, 'base64'), { maxOutputLength: SNAPSHOT_BYTES }).toString('utf8')
  )
  if (b.v !== 1 || ![b.bots, b.groups, b.history, b.sessions, b.warnings].every(Array.isArray))
    throw new Error('format')
  b.warnings = b.warnings.filter(isCurrentWarning)
  delete b.liveOnly
  for (const bot of b.bots) delete bot.avatar
  delete b.activeItems
  delete b.openChats
  delete b.terminals
  delete b.sessionMeta
  delete b.peerWorkerTitles
  delete b.unreadHistory
  if (b.folders !== undefined && !Array.isArray(b.folders)) delete b.folders
  // Keep a recent observation only when the very first fresh sample proves
  // the same state and stateStartedAt. Otherwise fail closed on restart.
  for (const s of b.sessions)
    if (s.state !== 'done' && !s.lost) {
      s.lost = true
      s.recheck = true
    }
  return b
}

type Event = PluginEvents['agent.status.changed']
export function fromEvent(book: Book, event: Event, now: number) {
  const sid = sessionFromPane(event.paneKey)
  const m = event.mainAgent
  if (!sid || !m || event.receivedAt > now || event.receivedAt < m.stateStartedAt) return false
  const matches = book.sessions.filter((s) => s.sid === sid)
  if (matches.length !== 1) return false
  const s = matches[0]
  const b = book.bots.find((bot) => bot.id === s.bot)
  if (!b || b.host !== 'local' || (event.workspaceId && event.workspaceId !== b.workspace)) return false
  if (event.receivedAt < s.seen && m.stateStartedAt <= s.at) return false
  if (s.nativeStart)
    return transition(
      book,
      s,
      { state: m.state, at: m.stateStartedAt, outcome: outcome(m.outcome || '') },
      now
    )
  if (!s.lost && s.state === m.state && s.at === m.stateStartedAt && now - s.seen < GAP / 2) return false
  return observe(
    book,
    {
      bot: b.id,
      sid,
      group: s.group,
      state: m.state,
      at: m.stateStartedAt,
      outcome: outcome(m.outcome || '')
    },
    now
  )
}

export function peerDelay(failures: number, active: boolean, recentOpen: boolean, hosts: number, stable = 0) {
  if (failures) return Math.min(120_000, 4000 * 2 ** Math.min(failures - 1, 5))
  if (!hosts) return 120_000
  if (hosts > 1) return 26_000
  if (recentOpen) return 10_000
  // Two identical inventories move the worker into steady observation.
  // Keep the interval under the 30s stale guard, including normal CLI time.
  if (stable >= 2) return active ? 25_000 : 27_000
  return active ? 15_000 : 22_000
}
type JumpReq = PluginRequests['attendance.jump']['input']
type JumpResult = PluginRequests['attendance.jump']['output']
export function start(
  orca: OrcaWorkerApi,
  read: (force?: boolean, profileChanged?: boolean) => Promise<Inputs>,
  clock: () => number,
  period: number,
  peerRead?: () => Promise<Inputs['page']>,
  pulse?: (host: string) => Promise<Pulse>,
  sidebarHost?: () => Promise<string | null>,
  release: ReturnType<typeof updater> | typeof updater = updater,
  board?: {
    getFile?: () => Promise<string>
    open?: (target: string, sidebar?: boolean) => Promise<boolean>
  },
  readDirectory?: typeof botDirectory,
  reopenChat?: typeof reopenLocalBotChat,
  setupWorkflow?: (jump: (req: JumpReq) => Promise<JumpResult>, sidebar: WorkflowSidebar) => () => void,
  focusPane: typeof focusLocalTerminal = focusLocalTerminal,
  closeOne: typeof closeLocalBotChat = closeLocalBotChat,
  focusPeer: typeof focusPairedTab = focusPairedTab
) {
  // The worker has no locale API. Keep the newest observation in memory only.
  let latestLocale: LocaleReport | undefined
  let ui = english
  let book = empty(),
    stopped = false,
    pendingPeer = !!peerRead,
    writing = true,
    issue = '',
    selectedHost = '',
    lastBar = '',
    timer: ReturnType<typeof setInterval> | undefined
  let refreshing: Promise<void> | undefined
  let roster: Inputs['roster'] = null
  let verifiedRosterRevision = 0
  let persisted = 0
  let lastState = ''
  let lastTabs = ''
  let announced = 0
  let queue = Promise.resolve()
  const run = (job: () => Promise<void>) => {
    queue = queue.then(job).catch(() => {
      issue = '同步异常，等待重试'
    })
    return queue
  }
  function snapshot(): Book {
    return { ...book, peerPending: pendingPeer, warnings: issue ? [...book.warnings, issue] : book.warnings }
  }
  async function publish(notify = false) {
    const now = clock()
    // A WAL change can be unrelated to the visible bots. Save transitions promptly
    // but coalesce pure heartbeats; never cause a full panel reload per commit.
    const signature = JSON.stringify([
      book.history.length,
      book.history[0]?.until,
      book.pauses?.length,
      book.sessions
        .filter((s) => s.state !== 'done')
        .map((s) => [s.sid, s.at, s.state, s.worker, s.lost, s.gaps?.length, s.retries]),
      book.bots.map((b) => [b.id, b.botId, b.name, b.ok, b.model, b.effort, b.paused, b.specialty, b.avatar]),
      book.groups,
      book.folders,
      book.hostNames,
      book.dispatchIssue,
      book.liveOnly?.map((s) => [s.bot, s.sid, s.worker]),
      Object.entries(book.peerWorkerTitles ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      book.activeItems?.map((i) => [i.uid, i.status, i.dispatches?.length ?? 0, i.title, i.group, i.chatId, i.chatTitle, i.homeChat]),
      Object.entries(book.sessionMeta ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([sid, m]) => [sid, m.title, m.itemUid, m.dispatch, m.workspace]),
      book.needsYou?.map((n) => [n.uid, n.start, n.end, n.snoozedUntil ?? 0, n.title ?? '']),
      book.unreadReplies?.map((r) => [r.key, r.end, r.ackAt, r.title ?? '']),
      book.warnings
    ])
    // Switching tabs updates the panel without writing the attendance ledger.
    const tabs = JSON.stringify([book.openChats, book.terminals?.map(({ seen: _seen, ...pane }) => pane)])
    const changed = signature !== lastState
    if (writing && (changed || !persisted || now - persisted >= 24000 || issue)) {
      try {
        await orca.storage.set(STORE, encode(persistable(book)))
        persisted = now
        issue = ''
      } catch {
        issue = '本机保存失败，正在重试'
      }
    }
    await updateStatusBar(now)
    if (!stopped && (notify || changed || tabs !== lastTabs || !announced || now - announced >= 24000 || issue)) {
      lastTabs = tabs
      announced = now
      lastState = signature
      orca.panels.post('attendance.update', { at: now })
    }
  }
  async function updateStatusBar(now: number) {
    if (stopped) return
    const {
      active: count,
      unverified,
      uncertain,
      short,
      host,
      total,
      offlineCount,
      warning
    } = statusBarSummary(book, now, { host: selectedHost, ui, failed: !!issue, pending: pendingPeer })
    const text = ui.t('dashboard') + ' · ' + short + (warning && count ? ' !' : '')
    const tooltip = [
      ui.t('openBoard'),
      host && hostName(host, book.hostNames, ui),
      ui.count('bot', 'bots', total),
      ui.t('unverifiedCount', { count: unverified }),
      uncertain && ui.t('lowerBound'),
      offlineCount && ui.count('offlineOne', 'offline', offlineCount)
    ]
      .filter(Boolean)
      .join(' · ')
    const tone = warning ? 'warning' : count ? 'success' : 'neutral'
    if (lastBar !== text + tooltip + tone) {
      try {
        await orca.host.call('statusBar.update', { id: 'attendance', text, tooltip, tone })
        lastBar = text + tooltip + tone
      } catch {
        issue = '状态栏更新失败'
      }
    }
  }
  async function readHost() {
    try {
      selectedHost = panelFilters(await orca.storage.get(FILTERS)).host
    } catch {
      /* A preference read failure must not disable ledger writes. */
    }
  }
  // Compare consecutive sidebar observations, never the panel's independent choice.
  let lastSidebarHost: string | undefined
  let readingSidebar = false
  let sidebarAgain = false
  async function applySidebarHost(next: string, initial: boolean) {
    if (stopped || next === lastSidebarHost) return
    const first = lastSidebarHost === undefined
    lastSidebarHost = next
    await orca.storage.set(SIDEBAR_HOST, next).catch(() => {})
    if (stopped || (first && (!initial || !next))) return
    try {
      const raw = await orca.storage.get(FILTERS)
      if (stopped || (first && raw !== null)) return
      const current = panelFilters(raw)
      const keepGroup =
        !current.group || book.groups.some((g) => g.id === current.group && (!next || g.host === next))
      await orca.storage.set(FILTERS, { ...current, host: next, group: keepGroup ? current.group : '' })
      selectedHost = next
      await updateStatusBar(clock())
    } catch {
      /* Preference failures must not interrupt attendance tracking. */
    }
  }
  async function syncSidebarHost(initial = false) {
    if (!sidebarHost || stopped) return
    if (readingSidebar) {
      sidebarAgain = true
      return
    }
    readingSidebar = true
    try {
      // Keep SQLite off the ledger queue so an open panel can draw immediately.
      const next = await sidebarHost()
      if (next !== null && !stopped && next !== lastSidebarHost)
        await run(() => applySidebarHost(next, initial))
    } catch {
      /* An unreadable sidebar supplies no new observation. */
    } finally {
      readingSidebar = false
      if (sidebarAgain) {
        sidebarAgain = false
        void syncSidebarHost()
      }
    }
  }
  let directory: Inputs['directory']
  let directoryAt: number | undefined
  let loadingDirectory = false
  // Keep the CLI outside the serialized local turn and peer settlement queue.
  async function refreshDirectory(force: boolean) {
    if (!readDirectory || stopped || loadingDirectory) return
    const now = clock()
    if (!force && directoryAt !== undefined && now >= directoryAt && now - directoryAt < 300_000) return
    directoryAt = now
    loadingDirectory = true
    // Even locating the CLI can involve synchronous platform signature checks.
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (stopped) return
    const entries = await readDirectory().catch(() => null)
    loadingDirectory = false
    if (!entries || stopped) return
    await run(async () => {
      if (stopped) return
      directory = entries
      applyDirectory(book.bots, book.hostNames, entries)
      await publish()
    })
  }
  let rerun = false
  let profileDirty = false
  function refresh(force = false): Promise<void> {
    if (stopped) return Promise.resolve()
    if (refreshing) {
      rerun ||= force
      return refreshing
    }
    const profileChanged = profileDirty
    profileDirty = false
    refreshing = read(force, profileChanged)
      .then((data) =>
        run(async () => {
          if (stopped) return
          const now = clock()
          roster = data.roster
          if (peerRead) {
            const newTerminal = !force && data.openChats?.some((t) =>
              t.terminal && !book.openChats?.some((p) => p.terminal && t.bot === p.bot && t.sid === p.sid)
            )
            syncLocal(book, { ...data, directory: data.directory ?? directory }, now)
            if (force && book.localAt === now && roster && !data.rosterPartial && data.turns && data.openChats && data.activeItems)
              verifiedRosterRevision++
            if (newTerminal) triggerRemotePoll()
            await publish()
            void refreshDirectory(force)
            return
          }
          const sample = assemble(data, now)
          for (const s of book.sessions) {
            if (!s.recheck) continue
            delete s.recheck
            if (
              now >= s.seen &&
              now - s.seen <= GAP &&
              sample.signals.some(
                (p) => p.sid === s.sid && p.bot === s.bot && p.at === s.at && p.state === s.state
              )
            )
              s.lost = false
          }
          apply(book, sample, now)
          await publish()
        })
      )
      .catch(() => {
        issue = '主机同步失败'
      })
      .finally(() => {
        refreshing = undefined
        if (rerun || profileDirty) {
          const force = rerun
          rerun = false
          return refresh(force)
        }
      })
    return refreshing
  }
  let peers: Promise<void> | undefined
  let peerTimer: ReturnType<typeof setTimeout> | undefined
  let peerEventTimer: ReturnType<typeof setTimeout> | undefined
  let peerRerun = false
  let peerRerunForce = false
  let lastAttempt = 0,
    lastFull = 0,
    failures = 0,
    lastOpen = 0,
    stableChecks = 0
  function triggerRemotePoll() {
    if (!peerRead || stopped) return
    if (peers) {
      peerRerun = true
      peerRerunForce = true
      return
    }
    const elapsed = clock() - lastAttempt
    const minGap = failures ? peerDelay(failures, false, false, 1) : 2500
    if (elapsed >= minGap || elapsed < 0) {
      void pollPeers(true)
      return
    }
    if (!peerEventTimer) {
      peerEventTimer = setTimeout(() => {
        peerEventTimer = undefined
        void pollPeers(true)
      }, minGap - elapsed)
    }
  }
  function pollPeers(force = false) {
    if (!peerRead || stopped) return
    if (peers) {
      if (force) {
        peerRerun = true
        peerRerunForce = true
      }
      return peers
    }
    const fullRead = peerRead
    clearTimeout(peerTimer)
    clearTimeout(peerEventTimer)
    peerEventTimer = undefined
    const asOf = clock()
    lastAttempt = asOf
    const hosts = [...new Set(book.bots.filter((b) => b.host !== 'local').map((b) => b.host))]
    const canCheck =
      pulse &&
      !book.terminals?.length &&
      !book.openChats?.some((t) => t.terminal) &&
      hosts.length === 1 &&
      /^runtime:[a-f0-9-]{36}$/i.test(hosts[0]) &&
      !force &&
      !failures &&
      lastFull > 0 &&
      asOf >= lastFull &&
      asOf - lastFull < 120_000
    async function verify() {
      if (canCheck && pulse) {
        const hint = await pulse(hosts[0]).catch(() => null)
        if (stopped) return
        if (hint) {
          let stable = false
          await run(async () => {
            if (stopped) return
            stable = checkPulse(book, hosts[0], hint, clock())
            if (stable) {
              stableChecks++
              pendingPeer = false
              await publish(true)
            }
          })
          if (stable || stopped) return
        }
        // A list has no trustworthy stateStartedAt. Resolve all differences
        // with the main-agent snapshot, even if a subagent still runs.
      }
      const started = clock()
      const result = await fullRead().catch(() => null)
      await run(async () => {
        if (stopped) return
        const now = clock()
        const liveKey = () =>
          JSON.stringify(
            book.sessions
              .filter((s) => !s.bot.startsWith('local/') && !s.lost && s.state !== 'done')
              .map((s) => [s.bot, s.sid, s.state, s.at])
              .sort()
          )
        const before = liveKey()
        syncPeers(book, result, now, started, directory)
        pendingPeer = false
        const good = !!result && !book.remoteWarnings?.length && book.remoteAt === now
        failures = good ? 0 : failures + 1
        if (!good || before !== liveKey()) stableChecks = 0
        else if (lastFull) stableChecks++
        if (good) lastFull = now
        await publish(true)
      })
    }
    peers = verify()
      .catch(() =>
        run(async () => {
          if (stopped) return
          failures++
          pendingPeer = false
          syncPeers(book, null, clock())
          await publish(true)
        })
      )
      .finally(() => {
        peers = undefined
        if (stopped) return
        if (peerRerun) {
          const nextForce = peerRerunForce
          peerRerun = false
          peerRerunForce = false
          if (failures > 0) {
            const wait = peerDelay(failures, false, false, 1)
            clearTimeout(peerEventTimer)
            peerEventTimer = setTimeout(() => {
              peerEventTimer = undefined
              void pollPeers(nextForce)
            }, wait)
          } else {
            void pollPeers(nextForce)
          }
          return
        }
        if (period <= 0) return
        const active =
          !!book.liveOnly?.length ||
          !!book.terminals?.length ||
          book.sessions.some((s) => !s.bot.startsWith('local/') && s.state !== 'done' && !s.lost)
        const count = new Set(book.bots.filter((b) => b.host !== 'local').map((b) => b.host)).size
        const delay = peerDelay(
          failures,
          active,
          !!lastOpen && clock() - lastOpen < 7_000,
          count || (book.terminals?.length || book.openChats?.some((t) => t.terminal) ? 1 : 0),
          stableChecks
        )
        peerTimer = setTimeout(() => void pollPeers(), delay)
      })
    return peers
  }
  const ready = run(async () => {
    try {
      const original = await orca.storage.get(STORE)
      book = restore(original)
      if (period > 0 && peerRead) book.dispatchIssue = true
      if (
        peerRead &&
        typeof original === 'string' &&
        !book.native &&
        (await orca.storage.get('attendance.backup.v110')) === null
      )
        await orca.storage.set('attendance.backup.v110', original)
    } catch {
      writing = false
      issue = '存储异常，已保护原记录'
    }
    await readHost()
    if (sidebarHost) {
      const saved = await orca.storage.get(SIDEBAR_HOST).catch(() => null)
      if (typeof saved === 'string') lastSidebarHost = saved
    }
  })
    .then(() => syncSidebarHost(true))
    .then(() => refresh(true))
  const filterSubscription = orca.storage.onDidChange?.(({ key }) => {
    if (key !== FILTERS || stopped) return
    void run(async () => {
      await readHost()
      await updateStatusBar(clock())
    })
  })
  if (peerRead) void ready.then(() => pollPeers(true))
  let debounce: ReturnType<typeof setTimeout> | undefined
  const dirty = () => {
    if (stopped || debounce) return
    debounce = setTimeout(() => {
      debounce = undefined
      void ready.then(() => refresh())
    }, 300)
  }
  const files = [journalFile, journalFile + '-wal', itemsFile, itemsFile + '-wal']
  const ownershipFiles = [dispatchFile, dispatchFile + '-wal']
  const sidebarFiles: string[] = []
  let sidebarTimer: ReturnType<typeof setTimeout> | undefined
  const sidebarChanged = () => {
    if (stopped || sidebarTimer) return
    sidebarTimer = setTimeout(() => {
      sidebarTimer = undefined
      void ready.then(() => syncSidebarHost())
      // The profile contains the open workspace tabs as well as folders.
      // Keep incremental turn reads and the normal directory refresh cadence.
      void ready.then(() => {
        profileDirty = true
        return refresh()
      })
    }, 150)
  }
  let checkTimer: ReturnType<typeof setTimeout> | undefined
  let lastCheck = 0,
    unchangedOwners = 0
  const discover = () => {
    if (stopped || !peerRead || period <= 0 || checkTimer) return
    checkTimer = setTimeout(
      () => {
        checkTimer = undefined
        lastCheck = clock()
        void discoverLocal()
          .then((changed) =>
            run(async () => {
              if (stopped) return
              unchangedOwners = changed ? 0 : unchangedOwners + 1
              if (changed || book.dispatchIssue) dirty()
              book.dispatchIssue = false
            })
          )
          .catch(() =>
            run(async () => {
              if (stopped) return
              book.dispatchIssue = true
              await publish(true)
            })
          )
      },
      Math.max(400, Math.min(27_000, lastCheck + (unchangedOwners > 0 ? 27_000 : 15_000) - clock()))
    )
  }
  if (period > 0) {
    if (sidebarHost)
      void profileStateFile().then((file) => {
        if (!file || stopped) return
        sidebarFiles.push(file, file + '-wal')
        for (const path of sidebarFiles)
          watchFile(path, { interval: 1000, persistent: false }, sidebarChanged)
      })
    // stat notifications coalesce bursts of commits and survive WAL replacement.
    if (peerRead) for (const file of files) watchFile(file, { interval: 2400, persistent: false }, dirty)
    if (peerRead) {
      for (const file of ownershipFiles) watchFile(file, { interval: 2400, persistent: false }, discover)
      void ready.then(discover)
    }
    let previous = clock()
    timer = setInterval(() => {
      const now = clock()
      if (sidebarHost) void ready.then(() => syncSidebarHost())
      if (now - previous > period + 10_000 || now < previous) {
        void ready.then(() => refresh(true))
        void ready.then(() => pollPeers(true))
        discover()
      } else if (!book.localAt || now - book.localAt >= period - 1000) void ready.then(() => refresh())
      if (book.dispatchIssue || now - lastCheck > 300_000) discover()
      previous = now
    }, period)
  }
  const command = orca.commands.register(
    'openBoard',
    openCommand(board?.getFile, board?.open, () => ui)
  )
  const onChange = (next: UpdateState) => {
    if (!stopped) orca.panels.post('attendance.release.changed', next)
  }
  const updates = typeof release === 'function' ? release({ onChange }) : release
  const releases = orca.panels.handle('attendance.release', ({ action }) => updates.request(action))
  const readAvatar: WorkflowSidebar['readAvatar'] = async (request) => {
    await ready
    const bot = roster?.find((r) => 'local/' + r.id === request?.botId)
    if (!bot || !bot.avatar || bot.avatar !== request.avatar || stopped) return null
    return avatarChunk(bot, request.index)
  }
  const avatars = orca.panels.handle('attendance.avatar', readAvatar)
  // Serialize a complete snapshot before crossing the JSON-only bridge:
  // omit undefined optional fields and avoid a large graph of nested objects.
  const packed = orca.panels.handle('attendance.snapshot', async (options) => {
    await ready
    if (typeof options?.locale === 'string' && typeof options.localeAt === 'number') {
      const report = { locale: resolveLocale(options.locale), localeAt: options.localeAt }
      if (newerLocale(report, latestLocale)) {
        latestLocale = report
        // Even a same-language reopen supersedes older frames. Let them relay
        // this observation if the worker restarts while they are still mounted.
        orca.panels.post('attendance.locale', report)
        await run(async () => {
          if (latestLocale !== report || ui.locale === report.locale) return
          ui = createI18n(report.locale)
          await updateStatusBar(clock())
        })
      }
    }
    if (options?.open) void syncSidebarHost()
    if (options?.refresh) {
      discover()
      await Promise.all([refresh(true), pollPeers(true)])
    } else if (options?.open && peerRead) {
      const now = clock()
      // Opening related sidebar/editor views must not keep a fast timer alive.
      const firstOpen = !lastOpen || now < lastOpen || now - lastOpen > 60_000
      if (firstOpen) lastOpen = now
      if (!book.localAt || now - book.localAt > 2000) await refresh()
      // Opening a second panel shares the in-flight verification. Push its
      // result to all views; never block local drawing on a paired machine.
      if (peers) pendingPeer = true
      else if (
        !lastAttempt ||
        now < lastAttempt ||
        now - lastAttempt > (failures ? 10_000 : firstOpen ? 4000 : 9000)
      ) {
        pendingPeer = true
        void pollPeers()
      }
    }
    await queue
    return encode(snapshot())
  })
  const handle = orca.panels.handle('attendance.read', async () => {
    await ready
    await queue
    return JSON.parse(JSON.stringify(snapshot())) as Book
  })
  const manual = orca.panels.handle('attendance.refresh', async () => {
    await ready
    await Promise.all([refresh(true), pollPeers(true)])
    return JSON.parse(JSON.stringify(snapshot())) as Book
  })
  const closing = new Set<string>()
  const closeChat = orca.panels.handle('attendance.closeChat', async (req, ctx): Promise<CloseChatStatus> => {
    if (req?.confirmed !== true || typeof req.botId !== 'string' || !req.botId.startsWith('local/') ||
        !isValidLocalBotId(req.botId.slice(6)) || !isReopenableLocalBotChatId(req.chatId)) return 'changed'
    if (Array.isArray(orca.grantedCapabilities) && !orca.grantedCapabilities.includes('workspace:write'))
      return 'permission'
    if (closing.has(req.chatId)) return 'busy'
    closing.add(req.chatId)
    try {
      await ready
      const eligible = () => {
        const tab = book.openChats?.find((c) => !c.terminal && c.bot === req.botId && c.sid === req.chatId)
        return !stopped && !ctx?.signal?.aborted && !!tab && canCloseTab(book, tab, clock())
      }
      if (!eligible()) return 'changed'
      // A user may have switched tabs or started a new turn in the dialog.
      // Refresh profile, roster and journal together, then leave the final
      // decision to Orca. Never close the current tab or a pinned Home Chat.
      const previous = verifiedRosterRevision
      await refresh(true)
      const owner = roster?.find((r) => 'local/' + r.id === req.botId)
      if (previous === verifiedRosterRevision || !eligible() || !owner || !isValidLocalBotId(owner.home) ||
          owner.home === req.chatId || !book.bots.some((b) => b.id === req.botId && b.workspace === owner.workspace))
        return 'changed'
      const status = await closeOne(owner, req.chatId).catch(() => 'failed' as const)
      if (status === 'closed' || status === 'already') {
        await run(async () => {
          if (stopped) return
          // Invalidate the layout cached by localReader even if the host's
          // file notification was coalesced with the confirmation refresh.
          profileDirty = true
          book.openChats = book.openChats?.filter((t) => t.terminal || t.bot !== req.botId || t.sid !== req.chatId)
          await publish(true)
        })
      }
      return status
    } finally {
      closing.delete(req.chatId)
    }
  })
  type JumpWaiter = {
    signal?: AbortSignal
    resolve: (res: JumpResult) => void
    settled: boolean
    cleanup?: () => void
  }
  type ActiveJump = {
    key: string
    req: JumpReq
    waiters: JumpWaiter[]
    superseded: boolean
    reusableSuccess?: JumpResult
  }
  type PendingJump = {
    key: string
    req: JumpReq
    waiters: JumpWaiter[]
  }
  const AGENTS_LIST_PAGE_LIMIT = 50
  type AgentsListResponse = {
    agents?: { sessionId?: string | null; terminalId?: string | null }[]
    hasMore?: boolean
    truncated?: boolean
    partial?: boolean
    totalCount?: number
    total?: number
  }
  const isAgentsListTruncated = (
    res: AgentsListResponse | null | undefined,
    agents: readonly unknown[]
  ) =>
    agents.length >= AGENTS_LIST_PAGE_LIMIT ||
    res?.hasMore === true ||
    res?.truncated === true ||
    res?.partial === true ||
    (typeof res?.totalCount === 'number' && res.totalCount > agents.length) ||
    (typeof res?.total === 'number' && res.total > agents.length)
  let activeJump: ActiveJump | null = null
  let pendingJump: PendingJump | null = null
  const settleWaiter = (waiter: JumpWaiter, res: JumpResult) => {
    if (waiter.settled) return
    waiter.settled = true
    waiter.cleanup?.()
    waiter.resolve(res)
  }
  const settleAllWaiters = (waiters: readonly JumpWaiter[], res: JumpResult) => {
    for (const waiter of waiters) settleWaiter(waiter, res)
  }
  const hasLiveWaiter = (waiters: readonly JumpWaiter[]) =>
    waiters.some((w) => !w.settled && !w.signal?.aborted)
  const createJumpWaiter = (
    signal: AbortSignal | undefined,
    onAbort?: () => void
  ): { waiter: JumpWaiter; promise: Promise<JumpResult> } => {
    let resolve!: (res: JumpResult) => void
    const promise = new Promise<JumpResult>((r) => {
      resolve = r
    })
    const waiter: JumpWaiter = { signal, resolve, settled: false }
    if (signal) {
      const handleAbort = () => {
        if (waiter.settled) return
        waiter.settled = true
        waiter.cleanup?.()
        waiter.resolve({ ok: false, reason: 'cancelled' })
        onAbort?.()
      }
      signal.addEventListener('abort', handleAbort, { once: true })
      waiter.cleanup = () => signal.removeEventListener('abort', handleAbort)
    }
    return { waiter, promise }
  }
  const classifyHostError = (err: unknown): 'permission' | 'cancelled' | 'rate_limited' | null => {
    const raw = (err as { code?: unknown })?.code
    const code = typeof raw === 'string' ? raw.toLowerCase() : typeof raw === 'number' ? String(raw) : ''
    const status = (err as { status?: unknown })?.status
    if (code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted')
      return 'permission'
    if (code === 'cancelled' || code === 'canceled' || code === 'aborted') return 'cancelled'
    if (
      code === 'rate_limited' ||
      code === 'rate_limit' ||
      code === 'too_many_requests' ||
      code === '429' ||
      status === 429
    )
      return 'rate_limited'
    return null
  }
  const checkWorkspaceWriteCapability = (): 'ok' | 'permission' | 'unavailable' => {
    if (Array.isArray(orca.grantedCapabilities) && !orca.grantedCapabilities.includes('workspace:write'))
      return 'permission'
    if (orca.host.has?.('workspace.open') === false) return 'unavailable'
    return 'ok'
  }
  const validFolder = (ws?: string) => typeof ws === 'string' && /^folder:[a-f0-9-]{36}$/i.test(ws)
  function pairedTarget(req: JumpReq): PairedTab | undefined {
    const bot = book.bots.find((b) => b.id === req.botId)
    if (!bot || !bot.host.startsWith('runtime:') || !validFolder(bot.workspace) ||
        bot.id !== bot.host + '/' + bot.workspace || req.itemUid !== undefined || req.groupId !== undefined) return
    const { host, workspace } = bot
    if (req.kind === 'terminal') {
      const pane = book.terminals?.find((p) => p.bot === bot.id && p.sid === req.paneKey)
      if (pane) return { kind: 'terminal', host, workspace: pane.workspace, pane: pane.sid, sessionId: pane.sessionId }
      return
    }
    if (req.kind !== 'chat' || !isReopenableLocalBotChatId(req.chatId)) return
    const sid = req.chatId
    if (req.exact === true && book.openChats?.some((t) => t.bot === bot.id && t.sid === sid && !t.terminal))
      return { kind: 'chat', host, workspace, sid }
    if (!req.exact && book.sessions.some((s) => s.bot === bot.id && s.sid === sid &&
        s.worker && !s.group && !s.lost && s.state !== 'done'))
      return { kind: 'worker', host, sid }
  }
  const executeJump = async (req: JumpReq, entry: ActiveJump): Promise<JumpResult> => {
    const stopReason = (): 'superseded' | 'cancelled' | null => {
      if (stopped || entry.superseded) return 'superseded'
      if (!hasLiveWaiter(entry.waiters)) return 'cancelled'
      return null
    }
    const openWorkspace = async (workspaceId: string, allowReuse = false): Promise<JumpResult> => {
      const stop = stopReason()
      if (stop) return { ok: false, reason: stop }
      const access = checkWorkspaceWriteCapability()
      if (access === 'permission') return { ok: false, reason: 'permission' }
      if (access === 'unavailable') return { ok: false, reason: 'failed' }
      try {
        await orca.host.call('workspace.open', { workspaceId })
        if (allowReuse) entry.reusableSuccess = { ok: true }
        const after = stopReason()
        if (after) return { ok: false, reason: after }
        return { ok: true }
      } catch (err) {
        const after = stopReason()
        if (after) return { ok: false, reason: after }
        const classified = classifyHostError(err)
        if (classified) return { ok: false, reason: classified }
        return { ok: false, reason: 'failed' }
      }
    }
    const beforeReady = stopReason()
    if (beforeReady) return { ok: false, reason: beforeReady }
    await ready
    const afterReady = stopReason()
    if (afterReady) return { ok: false, reason: afterReady }
    await queue
    const afterQueue = stopReason()
    if (afterQueue) return { ok: false, reason: afterQueue }
    const paired = pairedTarget(req)
    if (paired) {
      const access = checkWorkspaceWriteCapability()
      if (access !== 'ok') return { ok: false, reason: access === 'permission' ? 'permission' : 'paired_failed' }
      const stale = () => !!stopReason() || JSON.stringify(pairedTarget(req)) !== JSON.stringify(paired)
      const focused = await focusPeer(paired, stale).catch(() => false)
      const reason = stopReason()
      if (reason) return { ok: false, reason }
      return focused ? { ok: true } : { ok: false, reason: 'paired_failed' }
    }
    if (req.kind === 'terminal') {
      const bot = book.bots.find((b) => b.id === req.botId)
      if (!bot || !req.paneKey || typeof req.paneKey !== 'string') return { ok: false, reason: 'not_found' }
      if (bot.host !== 'local') return { ok: false, reason: 'remote' }
      if (checkWorkspaceWriteCapability() !== 'ok') return { ok: false, reason: 'permission' }
      const pane = book.terminals?.find((s) => s.bot === bot.id && s.sid === req.paneKey)
      const tab = book.openChats?.find((t) => t.terminal && t.bot === bot.id && t.sid === req.paneKey)
      if (!pane && !tab) return { ok: false, reason: 'not_found' }
      const focused = await focusPane(pane?.workspace ?? bot.workspace, req.paneKey, pane?.sessionId,
        () => !!stopReason()).catch(() => false)
      const reason = stopReason()
      if (reason) return { ok: false, reason }
      return focused ? { ok: true } : { ok: false, reason: 'not_found' }
    }
    if (req.kind === 'group') {
      const target = book.groups.find((g) => g.id === req.groupId)
      if (!target) return { ok: false, reason: 'not_found' }
      if (target.host !== 'local') return { ok: false, reason: 'remote' }
      if (!validFolder(target.workspace)) return { ok: false, reason: 'not_found' }
      return openWorkspace(target.workspace!, true)
    }
    if (req.kind === 'bot' || req.kind === 'chat') {
      const target = book.bots.find((b) => b.id === req.botId)
      if (!target) return { ok: false, reason: 'not_found' }
      if (target.host !== 'local') return { ok: false, reason: 'remote' }
      if (!validFolder(target.workspace)) return { ok: false, reason: 'not_found' }
      if (req.kind === 'chat') {
        const hasChatId = typeof req.chatId === 'string' && req.chatId.length > 0
        const validChatId =
          hasChatId &&
          /^(?:bot-group-member-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            req.chatId!
          )
        // A queued click may outlive the assignment shown on the card. Never
        // reveal another tab when the item moved or its chat cannot be identified.
        const exact = req.exact === true || req.itemUid !== undefined
        if (exact && !isReopenableLocalBotChatId(req.chatId)) return { ok: false, reason: 'not_found' }
        if (
          req.itemUid !== undefined &&
          !book.activeItems?.some(
            (item) => item.uid === req.itemUid && item.bot === target.id && item.chatId === req.chatId && !item.group
          )
        ) return { ok: false, reason: 'not_found' }
        // Resolve worktrees only from a live local dispatch belonging to this Bot.
        const workspace = validChatId && !exact ? book.sessionMeta?.[req.chatId!]?.workspace : undefined
        const workerWorkspace =
          typeof workspace === 'string' &&
          workspace.trim() &&
          workspace.length <= 550 &&
          !/[\x00-\x1f\x7f]/.test(workspace) &&
          workspace !== target.workspace &&
          book.sessions.some(
            (s) => s.sid === req.chatId && s.bot === target.id && s.worker && !s.lost && s.state !== 'done'
          )
            ? workspace
            : undefined
        let confirmedClosed = false
        if (
          validChatId &&
          orca.host.has?.('agents.list') !== false &&
          orca.host.has?.('terminal.focus') !== false
        ) {
          const beforeList = stopReason()
          if (beforeList) return { ok: false, reason: beforeList }
          try {
            const listed = (await orca.host.call('agents.list', {
              workspaceId: workerWorkspace ?? target.workspace
            })) as AgentsListResponse
            const afterList = stopReason()
            if (afterList) return { ok: false, reason: afterList }
            const agents = Array.isArray(listed?.agents) ? listed.agents : null
            const sameSession = (a: { sessionId?: string | null }) =>
              typeof a.sessionId === 'string' && a.sessionId.toLowerCase() === req.chatId!.toLowerCase()
            const matchesTab = (a: { sessionId?: string | null; terminalId?: string | null }) =>
              sameSession(a) && typeof a.terminalId === 'string' && !!a.terminalId
            let focusable = agents?.find(matchesTab)
            const online = !!agents?.some(sameSession)
            // A new tab may be online before Orca assigns its terminal handle.
            // Request handles, then match again by session ID only, never by title.
            if (exact && online && !focusable && orca.host.has?.('terminal.list')) {
              await orca.host.call('terminal.list', { workspaceId: target.workspace })
              const afterHandles = stopReason()
              if (afterHandles) return { ok: false, reason: afterHandles }
              const fresh = await orca.host.call('agents.list', { workspaceId: target.workspace })
              const afterRefresh = stopReason()
              if (afterRefresh) return { ok: false, reason: afterRefresh }
              focusable = fresh.agents.find(matchesTab)
            }
            if (focusable?.terminalId) {
              const res = (await orca.host.call('terminal.focus', {
                terminalId: focusable.terminalId
              })) as { focused?: boolean }
              if (res?.focused === true) {
                entry.reusableSuccess = { ok: true }
                const afterFocus = stopReason()
                if (afterFocus) return { ok: false, reason: afterFocus }
                return { ok: true }
              }
              const afterFocus = stopReason()
              if (afterFocus) return { ok: false, reason: afterFocus }
              // Online tab matched but did not focus. Avoid forcing CLI reopen unless a non-truncated fresh list confirms the session is gone.
              if (!workerWorkspace && reopenChat && isReopenableLocalBotChatId(req.chatId)) {
                const recheck = (await orca.host.call('agents.list', {
                  workspaceId: target.workspace
                })) as AgentsListResponse
                const afterRecheck = stopReason()
                if (afterRecheck) return { ok: false, reason: afterRecheck }
                const recheckAgents = Array.isArray(recheck?.agents) ? recheck.agents : null
                const stillOnline = !!recheckAgents?.some(sameSession)
                if (recheckAgents && !stillOnline && !isAgentsListTruncated(recheck, recheckAgents)) {
                  confirmedClosed = true
                }
              }
            } else if (!workerWorkspace && agents && !online && !isAgentsListTruncated(listed, agents)) {
              confirmedClosed = true
            }
          } catch (err) {
            const afterErr = stopReason()
            if (afterErr) return { ok: false, reason: afterErr }
            const classified = classifyHostError(err)
            if (classified) return { ok: false, reason: classified }
            // Fall back cleanly to opening the Bot's home workspace without forcing CLI reopen.
          }
        }
        if (workerWorkspace) {
          const opened = await openWorkspace(workerWorkspace, false)
          if (opened.ok) return { ok: true, fallback: 'workspace' }
          if (opened.reason !== 'failed') return opened
        }
        const beforeReopen = stopReason()
        if (beforeReopen) return { ok: false, reason: beforeReopen }
        if (confirmedClosed && reopenChat && isReopenableLocalBotChatId(req.chatId)) {
          const access = checkWorkspaceWriteCapability()
          if (access === 'permission') return { ok: false, reason: 'permission' }
          if (access === 'ok') {
            const rawBotId = target.id.startsWith('local/') ? target.id.slice('local/'.length) : ''
            const dirName = directory?.find((e) => !e.server && e.id === rawBotId)?.name
            const botName = isValidLocalBotName(dirName) ? dirName : target.name
            const botRef = {
              ...(isValidLocalBotId(rawBotId) ? { botId: rawBotId } : {}),
              ...(isValidLocalBotName(botName) ? { botName } : {})
            }
            if (botRef.botId || botRef.botName) {
              const reopened = await reopenChat(botRef, req.chatId).catch(() => ({
                ok: false as const,
                reason: 'failed' as const
              }))
              if (reopened?.ok && reopened.focused === true) {
                entry.reusableSuccess = { ok: true }
                const afterReopen = stopReason()
                if (afterReopen) return { ok: false, reason: afterReopen }
                return { ok: true }
              }
              const afterReopen = stopReason()
              if (afterReopen) return { ok: false, reason: afterReopen }
            }
          }
        }
        if (exact) return { ok: false, reason: 'not_found' }
        const beforeFallback = stopReason()
        if (beforeFallback) return { ok: false, reason: beforeFallback }
        const opened = await openWorkspace(target.workspace, !hasChatId)
        return opened.ok && hasChatId ? { ok: true, fallback: 'workspace' as const } : opened
      }
      return openWorkspace(target.workspace, true)
    }
    return { ok: false, reason: 'invalid' }
  }
  const startJump = (key: string, req: JumpReq, waiters: JumpWaiter[]): void => {
    const entry: ActiveJump = {
      key,
      req,
      waiters,
      superseded: false
    }
    activeJump = entry
    void executeJump(req, entry)
      .catch(() => ({ ok: false as const, reason: 'failed' as const }))
      .then((res) => {
        if (activeJump === entry) activeJump = null
        let dropPending: PendingJump | null = null
        let cancelPending: PendingJump | null = null
        let reuseWaiters: JumpWaiter[] | null = null
        let reuseResult: JumpResult | null = null
        let nextToStart: PendingJump | null = null
        if (stopped) {
          if (pendingJump) {
            dropPending = pendingJump
            pendingJump = null
          }
        } else if (pendingJump) {
          const next = pendingJump
          pendingJump = null
          if (!hasLiveWaiter(next.waiters)) {
            cancelPending = next
          } else if (next.key === entry.key && entry.reusableSuccess?.ok) {
            reuseWaiters = next.waiters
            reuseResult = entry.reusableSuccess
          } else {
            nextToStart = next
          }
        }
        if (nextToStart) startJump(nextToStart.key, nextToStart.req, nextToStart.waiters)
        settleAllWaiters(entry.waiters, res)
        if (dropPending) settleAllWaiters(dropPending.waiters, { ok: false, reason: 'superseded' })
        if (cancelPending) settleAllWaiters(cancelPending.waiters, { ok: false, reason: 'cancelled' })
        if (reuseWaiters && reuseResult) settleAllWaiters(reuseWaiters, reuseResult)
      })
  }
  const requestJump = async (req: JumpReq, signal?: AbortSignal): Promise<JumpResult> => {
    if (!req || typeof req !== 'object') return { ok: false, reason: 'invalid' }
    if (req.kind !== 'bot' && req.kind !== 'group' && req.kind !== 'chat' && req.kind !== 'terminal') {
      return { ok: false, reason: 'invalid' }
    }
    if (stopped) return { ok: false, reason: 'superseded' }
    if (signal?.aborted) return { ok: false, reason: 'cancelled' }
    const targetKey = JSON.stringify([
      req.kind,
      typeof req.botId === 'string' ? req.botId : '',
      typeof req.groupId === 'string' ? req.groupId : '',
      typeof req.chatId === 'string' ? req.chatId : '',
      typeof req.paneKey === 'string' ? req.paneKey : '',
      req.exact === true,
      typeof req.itemUid === 'string' ? req.itemUid : null
    ])
    if (!activeJump) {
      const { waiter, promise } = createJumpWaiter(signal)
      startJump(targetKey, req, [waiter])
      return promise
    }
    if (!pendingJump && !activeJump.superseded && activeJump.key === targetKey) {
      const { waiter, promise } = createJumpWaiter(signal)
      activeJump.waiters.push(waiter)
      return promise
    }
    activeJump.superseded = true
    if (pendingJump) {
      if (pendingJump.key === targetKey) {
        const queued = pendingJump
        const { waiter, promise } = createJumpWaiter(signal, () => {
          if (pendingJump === queued && !hasLiveWaiter(queued.waiters)) {
            pendingJump = null
          }
        })
        queued.waiters.push(waiter)
        return promise
      }
      const supersededPending = pendingJump
      pendingJump = null
      settleAllWaiters(supersededPending.waiters, { ok: false, reason: 'superseded' })
    }
    const queued: PendingJump = { key: targetKey, req, waiters: [] }
    const { waiter, promise } = createJumpWaiter(signal, () => {
      if (pendingJump === queued && !hasLiveWaiter(queued.waiters)) {
        pendingJump = null
      }
    })
    queued.waiters.push(waiter)
    pendingJump = queued
    return promise
  }
  const jump = orca.panels.handle('attendance.jump', (req, ctx) => requestJump(req, ctx?.signal))
  const disposeWorkflow = setupWorkflow?.(requestJump, {
    readAvatar,
    async snapshot() {
      await ready
      const avatars = new Map<string, string>()
      for (const r of roster ?? []) if (r.avatar) avatars.set('local/' + r.id, r.avatar)
      return { avatars, tabs: book.openChats ?? [] }
    }
  })
  const subscription = orca.events.on('agent.status.changed', async (e) => {
    if (stopped) return
    const sid = sessionFromPane(e.paneKey)
    if (!sid) {
      if (peerRead && terminalTab(e.paneKey)) {
        await ready
        // Reconcile through the authoritative snapshot. Do not infer a
        // native chat turn from a terminal event or copy its window title.
        triggerRemotePoll()
      }
      return
    }
    await ready
    const wsMatches = (ws: string | undefined) => !!ws && (ws === e.workspaceId || ws === e.workspaceListId)
    const hasRemoteBots = book.bots.some((b) => b.host !== 'local')
    const localKnown =
      book.bots.some((b) => b.host === 'local' && wsMatches(b.workspace)) ||
      book.groups.some((g) => g.host === 'local' && wsMatches(g.workspace)) ||
      book.sessions.some((s) => s.bot.startsWith('local/') && s.sid === sid)
    const definiteRemote =
      peerRead &&
      (book.bots.some(
        (b) =>
          b.host !== 'local' &&
          (wsMatches(b.workspace) || book.sessions.some((s) => s.bot === b.id && s.sid === sid))
      ) ||
        book.groups.some(
          (g) =>
            g.host !== 'local' &&
            (wsMatches(g.workspace) ||
              (!!e.workspaceId && g.id === g.host + '/' + e.workspaceId) ||
              (!!e.workspaceListId && g.id === g.host + '/' + e.workspaceListId))
        ) ||
        (hasRemoteBots &&
          !localKnown &&
          ((typeof e.workspaceId === 'string' && /^(?:runtime|ssh):/i.test(e.workspaceId)) ||
            (typeof e.workspaceListId === 'string' && /^(?:runtime|ssh):/i.test(e.workspaceListId)) ||
            (sid.startsWith('bot-group-member-') &&
              typeof e.workspaceId === 'string' &&
              e.workspaceId.startsWith('folder:')))))
    const ambiguousRemoteGroup =
      peerRead &&
      !definiteRemote &&
      hasRemoteBots &&
      !localKnown &&
      sid.startsWith('bot-group-member-') &&
      e.workspaceId == null
    if (definiteRemote || ambiguousRemoteGroup) {
      // An event is only a hint. Ignore repeats of a verified state.
      const known = book.sessions.find((s) => !s.bot.startsWith('local/') && s.sid === sid)
      if (
        !(
          known &&
          !known.lost &&
          known.state === e.state &&
          e.mainAgent?.state === known.state &&
          e.mainAgent.stateStartedAt === known.at
        )
      )
        triggerRemotePoll()
      if (definiteRemote || !book.groups.some((g) => g.host === 'local')) return
    }
    if (
      peerRead &&
      e.workspaceId &&
      !book.bots.some((b) => b.host === 'local' && b.workspace === e.workspaceId)
    )
      return
    await run(async () => {
      // For local native chats, only the journal may create or end a turn.
      // A terminal event accelerates reconciliation, including first-ever sessions.
      if (!peerRead || book.sessions.some((s) => s.nativeStart && s.sid === sessionFromPane(e.paneKey)))
        if (fromEvent(book, e, clock())) await publish()
    })
    if (peerRead) dirty()
  })
  return async () => {
    stopped = true
    if (pendingJump) {
      const dropped = pendingJump
      pendingJump = null
      settleAllWaiters(dropped.waiters, { ok: false, reason: 'superseded' })
    }
    if (timer) clearInterval(timer)
    if (peerRead && period > 0) for (const file of files) unwatchFile(file, dirty)
    if (peerRead && period > 0) for (const file of ownershipFiles) unwatchFile(file, discover)
    for (const file of sidebarFiles) unwatchFile(file, sidebarChanged)
    clearTimeout(sidebarTimer)
    clearTimeout(checkTimer)
    clearTimeout(debounce)
    clearTimeout(peerTimer)
    clearTimeout(peerEventTimer)
    command.dispose()
    releases.dispose()
    avatars.dispose()
    packed.dispose()
    handle.dispose()
    manual.dispose()
    closeChat.dispose()
    disposeWorkflow?.()
    jump.dispose()
    subscription.dispose()
    filterSubscription?.dispose()
    await queue
  }
}
let close: (() => Promise<void>) | undefined
export default function activate(orca: OrcaWorkerApi) {
  close = start(
    orca,
    localReader(),
    Date.now,
    30_000,
    page,
    peerPulse,
    readSidebarHost,
    undefined,
    undefined,
    botDirectory,
    reopenLocalBotChat,
    (jump, sidebar) => workflowHandlers(orca, undefined, undefined, jump, undefined, sidebar)
  )
}
export async function deactivate() {
  await close?.()
}

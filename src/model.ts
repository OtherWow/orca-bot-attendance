import { english } from './i18n.ts'
// All instants are Unix milliseconds. A missing endpoint never becomes the sample time.
export const GAP = 32_000
// The original threshold only applies to legacy observations. Native turns survive
// a quiet event stream and are checked against the journal, independently of peers.
export const LOCAL_TTL = 90_000
export const TERMINAL_TTL = 60_000
export const PEER_TTL = 155_000
export const PEER_OFFLINE_TTL = 10 * 60_000
export const RETENTION = 30 * 86400_000
export const HISTORY_LIMIT = 3600
export const SNAPSHOT_BYTES = 2_000_000
export const UNREAD_WINDOW = 7 * 86400_000
export const AVATAR_CHUNK = 576 * 1024
export const isAvatarEmoji = (value: string) =>
  value.length <= 32 &&
  /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)[\p{Extended_Pictographic}\p{Emoji_Component}]*$/u.test(value)
export const WORKFLOW_LABEL_BATCH = 16
export type Bot = {
  id: string
  botId?: string
  host: string
  name: string
  workspace: string
  agent: string
  ok: boolean
  model?: string
  effort?: string
  paused?: boolean
  specialty?: string
  // A revisioned local reference or emoji. Image bytes never enter the book.
  avatar?: string
}

// The dashboard and workflow each keep a small thumbnail per visible Bot.
// Assets come from the worker by local Bot ID and revision, never from a URL.
type PortraitBot = Pick<Bot, 'id' | 'avatar'> & Partial<Pick<Bot, 'agent' | 'host'>>
export function createBotAvatars(
  read: (input: { botId: string; avatar: string; index: number }) => Promise<{ data: string; more: boolean } | null>
) {
  const robot = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 7V3H9M7 7h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3M1 12v3M23 12v3M9 12v3M15 12v3"/></svg>'
  type Portrait = { botId: string; ref: string; variable: string; failed?: boolean }
  const portraits = new Map<string, Portrait>()
  const pendingPortraits: Portrait[] = []
  let portraitId = 0
  let loadingPortraits = 0

  async function loadPortrait(job: Portrait) {
    const { botId, ref, variable } = job
    const mime = ref.startsWith('mascot:') ? 'image/svg+xml' : 'image/png'
    let base64 = ''
    for (let index = 0; index < 4; index++) {
      if (portraits.get(botId) !== job) return
      const part = await read({ botId, avatar: ref, index })
      if (!part || typeof part.data !== 'string' || part.data.length > (AVATAR_CHUNK * 4) / 3)
        throw Error('invalid avatar')
      base64 += part.data
      if (!part.more) break
      if (index === 3) throw Error('oversized avatar')
    }
    const image = new Image()
    image.src = 'data:' + mime + ';base64,' + base64
    await image.decode()
    if (portraits.get(botId) !== job) return
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 80
    const ctx = canvas.getContext('2d')!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image, 0, 0, 80, 80)
    document.documentElement.style.setProperty(
      variable,
      `var(--panel, var(--sheet)) url("${canvas.toDataURL()}") center / cover no-repeat`
    )
  }
  function pumpPortraits() {
    while (loadingPortraits < 3 && pendingPortraits.length) {
      const job = pendingPortraits.shift()!
      if (portraits.get(job.botId) !== job) continue
      loadingPortraits++
      void loadPortrait(job)
        .catch(() => {
          job.failed = true
        })
        .finally(() => {
          loadingPortraits--
          pumpPortraits()
        })
    }
  }
  function retain(bots: readonly PortraitBot[], retry = false) {
    const current = new Map(bots.map((bot) => [bot.id, bot.avatar]))
    for (const [id, job] of portraits) {
      if (current.get(id) === job.ref) {
        if (retry && job.failed) {
          job.failed = false
          pendingPortraits.push(job)
        }
        continue
      }
      document.documentElement.style.removeProperty(job.variable)
      portraits.delete(id)
    }
    pumpPortraits()
  }
  function avatar(bot?: PortraitBot) {
    const agent = bot?.agent
    const tint = agent === 'codex' || agent === 'claude' || agent === 'dsh' || agent === 'codebuddy' ? agent : ''
    const ref = bot?.id.startsWith('local/') && (bot.host ?? 'local') === 'local' && typeof bot.avatar === 'string'
      ? bot.avatar : ''
    const emoji = isAvatarEmoji(ref) ? ref : ''
    let photo = 'none'
    if (bot && /^(?:mascot:[A-Z]\d|upload:[\w-]{1,64}(?::\d+)?)$/.test(ref)) {
      let job = portraits.get(bot.id)
      if (!job) {
        job = { botId: bot.id, ref, variable: '--bot-avatar-' + ++portraitId }
        portraits.set(bot.id, job)
        pendingPortraits.push(job)
        pumpPortraits()
      }
      photo = 'var(' + job.variable + ', none)'
    }
    return `<i class="avatar ${tint}" aria-hidden="true" data-emoji="${emoji}" style="--photo:${photo}">${emoji ? '' : robot}</i>`
  }
  return { avatar, retain }
}

export type BotFolder = {
  id: string
  name: string
  color?: string
  folded?: boolean
  keys: string[]
}
export type Group = {
  id: string
  name: string
  host: string
  workspace?: string
  members: string[]
  complete: boolean
}
export type NeedRecord = {
  uid: string
  number: number
  bot: string
  group: string
  chatId: string
  title?: string
  start: number
  end: number
  snoozedUntil?: number
}
// Live panel metadata only. Never include these collections in the ledger.
export type OpenChat = {
  bot: string
  sid: string
  homeChat: boolean
  terminal?: boolean
  title?: string
  activeWorkspace?: boolean
  current?: boolean
}
export type BotTask = {
  uid: string
  number: number
  bot: string
  group: string
  chatId: string
  chatTitle?: string
  homeChat?: boolean
  status: 'working' | 'needs_you' | 'waiting'
  title?: string
  dispatches?: string[]
}
export type SessionMeta = {
  title?: string
  dispatch?: string
  itemUid?: string
  parentSid?: string
  workspace?: string
}
export type UnreadReply = {
  key: string
  bot: string
  group: string
  sid: string
  title?: string
  end: number
  ackAt: number
}
export type State = 'working' | 'done' | 'waiting' | 'blocked'
export type Point = { state: State; at: number; outcome: string }
export type Identity = { worker?: boolean; bot: string; sid: string; group: string }
// A standalone pane is not a journal turn. Its pane key (tab:leaf), not
// the agent's rotating session ID, identifies the card within a Bot.
export type Terminal = Identity & {
  workspace: string
  sessionId?: string
  title?: string
  agent?: string
  state?: State
  at: number
  seen: number
}
export type Signal = Identity & Point
export type Interval = [number, number]
export type Evidence = {
  uid?: string
  gaps?: Interval[]
  waits?: Interval[]
  retries?: number
}
export type Session = Signal &
  Evidence & {
    nativeStart?: number
    requested?: number
    pendingDB?: boolean
    evidenceAt?: number
    seen: number
    lost: boolean
    since: number
    recheck?: boolean
    absent?: boolean
  }
export type Span = Identity &
  Evidence & { start: number; end: number; until: number; result: string; resume?: number }
export type Turn = Identity & { start: number; end: number; result: string }
export type Sample = {
  bots: Bot[]
  groups: Group[]
  folders?: BotFolder[]
  liveOnly?: Identity[]
  peerWorkerTitles?: Record<string, string>
  signals: Signal[]
  turns: Turn[]
  warnings: string[]
  complete: boolean
}
export type Book = {
  v: 1
  native?: boolean
  localAt?: number
  remoteAt?: number
  peerSeenAt?: Record<string, number>
  hostNames?: Record<string, string>
  peerPending?: boolean
  remotePageAt?: number
  liveOnly?: (Identity & { seen: number })[]
  dispatchIssue?: boolean
  localWarnings?: string[]
  remoteWarnings?: string[]
  bots: Bot[]
  groups: Group[]
  folders?: BotFolder[]
  sessions: Session[]
  history: Span[]
  pauses?: Span[]
  needsYou?: NeedRecord[]
  unreadReplies?: UnreadReply[]
  activeItems?: BotTask[]
  openChats?: OpenChat[]
  terminals?: Terminal[]
  sessionMeta?: Record<string, SessionMeta>
  peerWorkerTitles?: Record<string, string>
  at: number
  warnings: string[]
}
export const empty = (): Book => ({
  v: 1,
  bots: [],
  groups: [],
  sessions: [],
  history: [],
  at: 0,
  warnings: []
})
// Older snapshots stored the retention notice alongside actual diagnostics.
export const isCurrentWarning = (warning: string) => warning !== '仅保留最近 1,800 条记录'
export const isFolderColor = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(value)
export function botFolderKey(bot: Pick<Bot, 'id' | 'host' | 'botId'>): string {
  return bot.host !== 'local' && bot.botId ? bot.host + '/' + bot.botId : bot.id
}
export function folderMemberIds(book: Pick<Book, 'bots' | 'groups'>, folder: BotFolder): Set<string> {
  const keys = new Set(folder.keys)
  const members = new Set<string>()
  for (const group of book.groups) {
    if (keys.has(group.id)) for (const id of group.members) members.add(id)
  }
  const ids = new Set<string>()
  for (const bot of book.bots)
    if (keys.has(bot.id) || keys.has(botFolderKey(bot)) || members.has(bot.id)) ids.add(bot.id)
  return ids
}
type FolderBook = Pick<Book, 'bots' | 'groups' | 'folders'>
export function botFoldersFor(book: FolderBook, bot: Bot): BotFolder[] {
  if (!book.folders?.length) return []
  const key = botFolderKey(bot)
  const groups = new Set(book.groups.filter((g) => g.members.includes(bot.id)).map((g) => g.id))
  const direct: BotFolder[] = []
  const indirect: BotFolder[] = []
  for (const folder of book.folders) {
    if (folder.keys.includes(bot.id) || folder.keys.includes(key)) direct.push(folder)
    else if (groups.size && folder.keys.some((id) => groups.has(id))) indirect.push(folder)
  }
  return [...direct, ...indirect]
}
export function primaryFolderId(book: FolderBook, bot: Bot): string {
  return botFoldersFor(book, bot)[0]?.id ?? ''
}
export const same = (a: Identity, b: Identity) => a.bot === b.bot && a.sid === b.sid
// Peer Bot ids already include the host. Session ids alone can repeat across machines.
export const peerWorkerKey = (s: Identity) => s.bot + '/' + s.sid
export const isWait = (s: string) => s === 'waiting' || s === 'blocked'
export const validTime = (n: number, now: number) => Number.isSafeInteger(n) && n > 0 && n <= now
export const origin = ({ bot, sid, group, worker }: Identity) => ({
  bot,
  sid,
  group,
  ...(worker ? { worker: true } : {})
})
const priority = { working: 0, waiting: 1, blocked: 1, done: 2 }
export const ttl = (b: Book, bot: string) =>
  !b.native ? GAP : bot.startsWith('local/') ? LOCAL_TTL : PEER_TTL
export function observe(book: Book, p: Signal, now: number) {
  if (!validTime(p.at, now) || !Object.hasOwn(priority, p.state)) return false
  if (p.state === 'done' && p.outcome === 'unconfirmed') return false
  const old = book.sessions.find((x) => same(x, p))
  if (old) {
    if (p.at < old.at || now < old.seen) return false
    if (p.group === '?' && old.group) p = { ...p, group: old.group }
    if (old.group === '?' && p.group !== '?') {
      old.group = p.group
      for (const h of book.history) if (same(h, p) && h.group === '?') h.group = p.group
    }
    if (old.group !== p.group) return false
    const repeat = old.at === p.at && old.state === p.state
    if (old.at === p.at && !repeat && priority[p.state] <= priority[old.state]) return false
    const gap = old.lost || now - old.seen > ttl(book, old.bot)
    if (repeat && (!gap || p.state === 'done')) {
      // A stored session may predate worker detection. Keep the original timer.
      if (p.worker) old.worker = true
      old.seen = now
      old.lost = false
      return true
    }
    if (isWait(old.state)) {
      const end = !gap && p.at >= old.since ? p.at : 0
      const pauses = book.pauses ?? (book.pauses = [])
      pauses.push({
        ...origin(old),
        start: old.at === old.since ? old.at : 0,
        resume: old.since,
        end,
        until: end || old.seen,
        result: old.state
      })
    }
    if (old.state === 'working') {
      // Missing observations freeze at the last confirmed instant. Never synthesize a checkout.
      const close = p.state !== 'working' && !gap && p.at >= old.since
      const end = close ? p.at : 0
      book.history.push({
        ...origin(old),
        start: old.since === old.at ? old.at : 0,
        end,
        until: end || old.seen,
        result: close ? (p.state === 'done' ? p.outcome || 'done' : p.state) : 'lost',
        ...(old.since !== old.at ? { resume: old.since } : {})
      })
    }
    Object.assign(old, p, { seen: now, lost: false, since: repeat ? now : p.at })
  } else {
    if (isWait(p.state))
      book.history.push({ ...origin(p), start: 0, end: p.at, until: p.at, result: p.state })
    book.sessions.push({ ...p, seen: now, lost: false, since: p.at })
  }
  return true
}

// A native completed turn can recover a short chat fully missed between polls.
// Preserve observed pauses and unobserved gaps instead of filling them from a wall-clock turn.
function reconcile(book: Book, t: Turn, now: number) {
  if (!validTime(t.end, now) || !validTime(t.start, t.end) || t.start === t.end) return
  const existing = book.history.filter((h) => same(h, t))
  if (t.group !== '?') for (const h of existing) if (h.group === '?') h.group = t.group
  if (
    existing.some(
      (h) =>
        h.end === t.end ||
        ((isWait(h.result) || h.result === 'lost') &&
          h.until > t.start &&
          (h.start || h.resume || h.until) < t.end)
    )
  )
    return
  if (book.pauses?.some((h) => same(h, t) && h.until > t.start && (h.start || h.resume || h.until) < t.end))
    return
  const s = book.sessions.find((x) => same(x, t))
  if (s && ((isWait(s.state) && s.at >= t.start && s.at < t.end) || (s.state === 'working' && s.at < t.end)))
    return
  book.history.push({ ...t, until: t.end })
}

export function retainHistory(book: Book, earliest: number) {
  book.history = book.history
    .filter((h) => h.until >= earliest)
    .sort((a, b) => b.until - a.until)
    .slice(0, HISTORY_LIMIT)
  if (book.history.length === HISTORY_LIMIT) book.warnings.push('仅保留最近 3,600 条记录')
}

export function apply(book: Book, data: Sample, now: number) {
  if (now < book.at) return
  if (Array.isArray(data.folders)) book.folders = data.folders
  const missing = book.bots.filter((b) => !data.bots.some((n) => n.id === b.id))
  const keep = (host: string) => !data.complete || !data.bots.some((b) => b.host === host)
  book.bots = [
    ...data.bots,
    ...missing
      .filter((b) => keep(b.host) || book.sessions.some((s) => s.bot === b.id && s.state !== 'done'))
      .map((b) => ({ ...b, ok: false }))
  ]
  book.groups = [
    ...data.groups,
    ...book.groups
      .filter((g) => keep(g.host) && !data.groups.some((n) => n.id === g.id))
      .map((g) => ({ ...g, complete: false }))
  ]
  const found = new Set<Session>()
  for (const p of data.signals) {
    const prev = book.sessions.find((s) => same(s, p))
    if (observe(book, p, now)) found.add(prev ?? book.sessions[book.sessions.length - 1])
    else if (prev && prev.at >= p.at && !prev.lost && now - prev.seen <= ttl(book, prev.bot)) found.add(prev)
  }
  for (const s of book.sessions) {
    if (!found.has(s) && s.state !== 'done') s.lost = true
  }
  for (const t of data.turns) reconcile(book, t, now)
  const cutoff = now - RETENTION
  book.sessions = book.sessions.filter((s) => s.at > cutoff || s.seen > cutoff)
  if (book.pauses) book.pauses = book.pauses.filter((h) => h.until > cutoff).slice(-600)
  book.at = now
  book.warnings = data.warnings.slice()
  retainHistory(book, cutoff + 1)
}

export function counted(s: Span): Interval[] {
  const ranges: Interval[] = []
  let through = s.start || s.resume || 0
  if (!through || through >= s.until) return ranges
  for (const [l, r] of [...(s.gaps ?? []), ...(s.waits ?? [])].sort((a, b) => a[0] - b[0])) {
    if (l >= r || r <= through) continue
    if (l > through) ranges.push([through, Math.min(l, s.until)])
    through = Math.max(r, through)
    if (through >= s.until) return ranges
  }
  if (through < s.until) ranges.push([through, s.until])
  return ranges
}
export function total(spans: Span[], from: number, to: number) {
  let sum = 0,
    through = from
  const ranges = spans.flatMap(counted)
  for (const [l, r] of ranges.sort((a, b) => a[0] - b[0])) {
    const end = Math.min(to, r)
    sum += Math.max(0, end - Math.max(through, l))
    through = Math.max(through, end)
  }
  return sum
}
// Orca hosts and viewer may have different time zones. Today's boundary is UTC+08.
export const HOUR = 3_600_000
export const midnightBJ = (ms: number) => Math.floor((ms + 8 * HOUR) / (24 * HOUR)) * 24 * HOUR - 8 * HOUR
export function describe(book: Book, bot: Bot, group: string, now: number) {
  const scoped = (x: Identity) => x.bot === bot.id && (!group || x.group === group)
  const sessions = book.sessions.filter((s) => s.bot === bot.id)
  const alive = (s: Session) => !s.lost && s.seen <= now && now - s.seen <= ttl(book, bot.id)
  const here = sessions.filter(scoped)
  const timed = here.filter((s) => s.state === 'working' && alive(s))
  const unclocked = (book.liveOnly ?? []).filter(
    (s) => scoped(s) && now >= s.seen && now - s.seen <= 30_000 && !timed.some((t) => same(t, s))
  )
  // The runtime can prove present activity but cannot reconstruct terminal
  // history. Keep these observations out of all duration and pause totals.
  const terminals = (book.terminals ?? []).filter((s) =>
    scoped(s) && now >= s.seen && now - s.seen <= TERMINAL_TTL
  )
  unclocked.push(...terminals.filter((s) => s.state === 'working'))
  const active: Identity[] = [...timed, ...unclocked]
  const waiting = [
    ...here.filter((s) => isWait(s.state) && alive(s)),
    ...terminals.filter((s) => s.state && isWait(s.state))
  ]
  const elsewhere = sessions.filter((s) => !scoped(s) && s.state === 'working' && alive(s))
  const stamp = book.native ? (bot.host === 'local' ? book.localAt : book.remoteAt) : book.at
  const unknown =
    !bot.ok ||
    !stamp ||
    now - stamp > ttl(book, bot.id) ||
    now < stamp ||
    here.some((s) => s.state !== 'done' && !(s.lost && s.absent) && !alive(s))
  const state = active.length ? 'working' : waiting.length ? 'waiting' : unknown ? 'unknown' : 'idle'
  const spans = book.history.filter(scoped)
  for (const s of here) {
    if (s.nativeStart && s.state !== 'done') {
      const until = alive(s) ? now : s.seen
      const waits: Interval[] = [...(s.waits ?? [])]
      if (isWait(s.state)) waits.push([s.at, until])
      spans.push({
        ...origin(s),
        uid: s.uid,
        start: s.nativeStart,
        end: 0,
        until,
        gaps: s.gaps,
        waits,
        retries: s.retries,
        result: !alive(s) ? 'lost' : isWait(s.state) ? 'suspended' : 'working'
      })
    } else if (s.state === 'working') {
      spans.push({
        ...origin(s),
        start: s.since === s.at ? s.at : 0,
        resume: s.since,
        end: 0,
        until: alive(s) ? now : s.seen,
        result: alive(s) ? 'working' : 'lost'
      })
    } else if (
      s.state === 'done' &&
      s.at >= now - RETENTION &&
      !spans.some((h) => same(h, s) && h.end === s.at)
    ) {
      // A terminal snapshot with no observed start has no billable duration.
      spans.push({ ...origin(s), start: 0, end: s.at, until: s.at, result: s.outcome || 'done' })
    }
  }
  spans.sort((a, b) => b.until - a.until)
  const midnight = midnightBJ(now)
  const pauses = (book.pauses ?? []).filter(scoped)
  for (const s of here.filter((s) => isWait(s.state))) {
    pauses.push({
      ...origin(s),
      start: s.at === s.since ? s.at : 0,
      resume: s.since,
      end: 0,
      until: alive(s) ? now : s.seen,
      result: s.state
    })
  }
  return {
    bot,
    state,
    unknown,
    active,
    timed,
    terminals,
    unclocked,
    waiting,
    elsewhere,
    spans,
    pauses,
    elapsed: total(
      spans.filter((h) => h.result === 'working'),
      0,
      now
    ),
    today: total(spans, midnight, now)
  }
}
// Evaluate the full, unfiltered snapshot. A hidden item or a dismissed
// unread badge must not turn an occupied tab into a close target.
export function canCloseTab(book: Book, tab: OpenChat, now: number): boolean {
  if (tab.terminal || tab.current || tab.homeChat !== false || !tab.bot.startsWith('local/') ||
      !book.localAt || now < book.localAt || now - book.localAt > LOCAL_TTL) return false
  const owns = (s: { bot: string; sid: string }) => s.bot === tab.bot && s.sid === tab.sid
  return !!book.bots.find((b) => b.id === tab.bot && b.host === 'local' && b.ok) &&
    !book.sessions.some((s) => owns(s) && (s.state !== 'done' || s.worker || s.group)) &&
    !book.liveOnly?.some(owns) && !book.unreadReplies?.some(owns) &&
    !book.activeItems?.some((i) => i.bot === tab.bot && i.chatId === tab.sid)
}

export type Row = ReturnType<typeof describe>

// Both surfaces report the same lower bound. Never infer zero work from
// unverified sessions or from a newer sample of the other machine.
export function activity(
  book: Book,
  rows: Row[],
  now: number,
  extras: { failed?: boolean; partial?: boolean; pending?: boolean; host?: string; ui?: typeof english } = {}
) {
  const active = rows.filter((r) => r.active.length > 0).length
  const tasks = rows.reduce((sum, r) => sum + r.active.length, 0)
  const waiting = rows.filter((r) => r.waiting.length > 0).length
  const unverified = rows.filter((r) => r.unknown).length
  const local = !extras.host || extras.host === 'local'
  const remote = extras.host
    ? !local
    : extras.pending || book.bots.some((b) => b.host !== 'local') || !!book.remoteWarnings?.length
  const outdated = (at: number | undefined, ttl: number) => !at || now < at || now - at > ttl
  const stale =
    book.native &&
    ((local && (outdated(book.localAt, LOCAL_TTL) || !!book.localWarnings?.length || !!book.dispatchIssue)) ||
      (remote && (outdated(book.remoteAt, 30_000) || !!book.remoteWarnings?.length)))
  const pending = !book.at || !!(remote && extras.pending)
  const partial = !!(
    unverified ||
    stale ||
    extras.failed ||
    extras.partial ||
    (!book.native && book.warnings.length)
  )
  const uncertain = partial || pending
  const { t, number } = extras.ui ?? english
  const state = pending ? t('syncing') : t('unknown')
  const suffix = tasks > active ? ' · ' + t('parallel', { count: tasks }) : ''
  const count = (uncertain ? '≥' : '') + number(active)
  const label = active || !uncertain ? t('active', { count }) + suffix : state
  const short = active || !uncertain ? t('activeShort', { count }) + suffix : state
  return { active, tasks, waiting, unverified, uncertain, label, short }
}

export function hostName(host: string, names?: Record<string, string>, ui = english, compact = false) {
  if (host === 'local') return ui.t('local')
  const label = names?.[host]?.trim()
  return (
    (compact ? '' : ui.t('paired') + ' · ') +
    (label ? label.slice(0, 32) : host.replace(/^runtime:/, '').slice(0, 8))
  )
}
const peerStamp = (book: Book, host: string) => book.peerSeenAt?.[host] ?? book.remoteAt ?? 0
function longOffline(book: Book, host: string, now: number, pending: boolean) {
  const seen = peerStamp(book, host)
  if (seen > 0 ? now < seen || now - seen <= PEER_OFFLINE_TTL : pending) return false
  if (book.bots.some((b) => b.host === host && b.ok)) return false
  const recent = (s: { bot: string; seen: number }, limit: number) =>
    s.bot.startsWith(host + '/') && now >= s.seen && now - s.seen <= limit
  return (
    !book.sessions.some((s) => !s.lost && s.state !== 'done' && recent(s, PEER_TTL)) &&
    !book.liveOnly?.some((s) => recent(s, 30_000))
  )
}

// Only the status bar may omit dormant hosts. Keep the ledger intact for all panel views.
export function statusBarSummary(
  book: Book,
  now: number,
  options: { host?: string; pending?: boolean; failed?: boolean; ui?: typeof english } = {}
) {
  const { host: selected = '', pending = !!book.peerPending, failed = false } = options
  const peers = new Set([...book.bots, ...book.groups].map((b) => b.host))
  const host = peers.has(selected) ? selected : ''
  peers.delete('local')
  const offline = new Set<string>()
  if (!host && book.native === true && book.bots.some((b) => b.host === 'local')) {
    for (const h of peers) if (longOffline(book, h, now, pending)) offline.add(h)
  }
  const bots = book.bots.filter((b) => (host ? b.host === host : !offline.has(b.host)))
  const scope = host || (offline.size && offline.size === peers.size ? 'local' : '')
  let view = book
  if (scope !== 'local' && (host || offline.size)) {
    const included = host ? [host] : [...peers].filter((h) => !offline.has(h))
    // A missing peer prevents remoteAt advancing even for hosts covered by the latest page.
    view = {
      ...book,
      bots,
      remoteAt: Math.min(...included.map((h) => peerStamp(book, h))),
      remoteWarnings:
        offline.size || bots.some((b) => b.ok)
          ? book.remoteWarnings?.filter((w) => w !== '配对主机未覆盖')
          : book.remoteWarnings
    }
  }
  const rows = bots.map((b) => describe(view, b, '', now))
  const summary = activity(view, rows, now, { host: scope, failed, pending, ui: options.ui })
  const warning =
    summary.uncertain || (!scope && book.warnings.some((w) => !offline.size || w !== '配对主机未覆盖'))
  return { ...summary, host, total: rows.length, offlineCount: offline.size, warning }
}

export type NeedFilter = { host?: string; group?: string; botIds?: ReadonlySet<string> }

export function isNeedActive(record: NeedRecord, now: number) {
  return record.end === 0 && (!record.snoozedUntil || record.snoozedUntil <= now)
}

export function matchLocalScope(entry: { bot: string; group: string }, filter: NeedFilter = {}) {
  if (filter.host && filter.host !== 'local') return false
  if (filter.group && entry.group !== filter.group) return false
  if (filter.botIds && !filter.botIds.has(entry.bot)) return false
  return true
}

export function scopedNeeds(
  book: Book,
  ignored: ReadonlySet<string>,
  now: number,
  filter: NeedFilter = {}
): NeedRecord[] {
  return (book.needsYou ?? []).filter(
    (n) => !ignored.has(n.uid) && matchLocalScope(n, filter) && (n.end > 0 || isNeedActive(n, now))
  )
}

export function activeNeeds(
  book: Book,
  ignored: ReadonlySet<string>,
  now: number,
  filter: NeedFilter = {}
): NeedRecord[] {
  return scopedNeeds(book, ignored, now, filter).filter((n) => isNeedActive(n, now))
}

export function ignoredActiveNeeds(
  book: Book,
  ignored: ReadonlySet<string>,
  now: number,
  filter: NeedFilter = {}
): NeedRecord[] {
  const seen = new Set<string>()
  const out: NeedRecord[] = []
  for (const n of book.needsYou ?? []) {
    if (!ignored.has(n.uid) || !matchLocalScope(n, filter)) continue
    if (n.end === 0 && !isNeedActive(n, now)) continue
    if (seen.has(n.uid)) continue
    seen.add(n.uid)
    out.push(n)
  }
  return out
}

export function scopedUnreadReplies(
  book: Book,
  dismissed: Readonly<Record<string, number>>,
  filter: NeedFilter = {}
): UnreadReply[] {
  return (book.unreadReplies ?? []).filter(
    (r) => matchLocalScope(r, filter) && (dismissed[r.key] ?? 0) < r.end
  )
}

export function needDuration(records: readonly NeedRecord[], from: number, to: number, now: number) {
  const ranges: Interval[] = []
  for (const n of records) {
    const end = n.end || now
    if (end <= from || n.start >= to || n.start >= end) continue
    ranges.push([Math.max(from, n.start), Math.min(to, end)])
  }
  let sum = 0,
    through = from
  for (const [l, r] of ranges.sort((a, b) => a[0] - b[0])) {
    sum += Math.max(0, r - Math.max(through, l))
    through = Math.max(through, r)
  }
  return sum
}

// One identity per native thread turn. Session + journal epoch + ordinal are
// stable across revisions. Submission and requested timestamps are NOT starts.
import {
  applyDirectory,
  knownOutside,
  assemble,
  outcome,
  sessionFromPane,
  type GroupOwnerTurn,
  type Inputs,
  type LocalTurn
} from './source.ts'
import {
  apply,
  empty,
  isWait,
  LOCAL_TTL,
  PEER_TTL,
  origin,
  RETENTION,
  same,
  UNREAD_WINDOW,
  validTime,
  type Bot,
  type Book,
  type Identity,
  type Interval,
  type NeedRecord,
  type Point,
  type Session,
  type Span,
  type UnreadInterval,
  type UnreadReply
} from './model.ts'

const local = (id: string) => id.startsWith('local/')
function addGap(s: { gaps?: Interval[] }, from: number, until: number) {
  if (from >= until) return
  const list = s.gaps ?? (s.gaps = [])
  const last = list.at(-1)
  if (last && last[1] >= from) last[1] = Math.max(last[1], until)
  else list.push([from, until])
}

function pauseEnd(b: Book, s: Session, at: number) {
  if (!isWait(s.state) || at <= s.at) return
  ;(s.waits ??= []).push([s.at, at])
  ;(b.pauses ??= []).push({ ...origin(s), start: s.at, end: at, until: at, result: s.state, uid: s.uid })
}

// Terminal and peer snapshots can prove a pause or resume, but never mint a local turn.
export function transition(b: Book, s: Session, point: Point, now: number, journal = false) {
  if (!s.nativeStart || point.at < s.nativeStart || point.at < s.at || !validTime(point.at, now)) return false
  if (point.state === 'done' || (point.state === 'working' && !isWait(s.state))) return false
  if (point.state === s.state || (point.at === s.at && isWait(s.state))) return false
  pauseEnd(b, s, point.at)
  s.state = point.state
  s.at = point.at
  s.since = point.at
  s.pendingDB = journal && isWait(point.state)
  return true
}

function attached(s: Session, t: LocalTurn) {
  return s.uid ? s.uid === t.uid : s.state !== 'done' && [t.start, t.requested, t.submitted].includes(s.at)
}

// Apply only deterministic legacy links: exact end, start/request timestamp,
// or the accepted attempt joined by opener ID + owner fence. No proximity merge.
function adopt(b: Book, s: Session, t: LocalTurn, until: number, previous?: Session) {
  const candidates = b.history.filter(
    (h) => same(h, s) && !h.uid && (!h.group || h.group === '?' || h.group === s.group)
  )
  const anchor = candidates.filter(
    (h) =>
      (t.end && h.end === t.end) ||
      (h.start > 0 && (h.start === t.start || h.start === t.requested) && h.until <= until)
  )
  const match = new Set(anchor)
  if (anchor.length || previous) {
    for (const h of candidates) {
      if (h.result === 'lost' && !h.end && h.start && h.start === t.submitted && h.until <= t.start)
        match.add(h)
      if (
        !h.start &&
        h.resume &&
        h.resume >= t.start &&
        h.until <= until &&
        (h.result === 'lost' || h.end === t.end)
      )
        match.add(h)
    }
  }
  const evidence: Interval[] = []
  for (const h of match) {
    const a = h.start || h.resume
    if (a && h.until > t.start) evidence.push([Math.max(a, t.start), Math.min(h.until, until)])
  }
  if (previous && previous.state === 'working' && previous.since < until)
    evidence.push([Math.max(t.start, previous.since), Math.min(until, previous.seen)])
  const pauses = (b.pauses ?? []).filter(
    (p) => same(s, p) && (p.start || p.resume || 0) >= t.start && p.until <= until
  )
  for (const p of pauses) {
    const a = p.start || p.resume!
    ;(s.waits ??= []).push([a, p.until])
    evidence.push([a, p.until])
  }
  if (evidence.length || anchor.length) {
    let cursor = t.start
    for (const [a, z] of evidence.sort((a, b) => a[0] - b[0])) {
      addGap(s, cursor, a)
      cursor = Math.max(cursor, z)
    }
    // A terminal timestamp validates a formerly active span only up to its
    // last confirmation if we did not observe the end before going offline.
    if (!previous || (previous.lost && !previous.recheck) || until - previous.seen > LOCAL_TTL)
      addGap(s, cursor, until)
  }
  if (match.size) b.history = b.history.filter((h) => !match.has(h))
}

function applyTurn(b: Book, id: Identity, t: LocalTurn, now: number) {
  const end = t.end || 0
  if (!t.uid || !validTime(t.start, end || now) || t.start === end || end > now) return false
  const done =
    end && ['completed', 'failed', 'cancelled', 'interrupted'].includes(t.phase) && t.result !== 'unconfirmed'
  const live = !end && t.phase === 'running' && t.last === 'open' && t.current === 1
  if (!done && !live) return false
  const existing = b.history.find((h) => same(h, id) && h.uid === t.uid)
  if (existing) {
    if (existing.group === '?' && id.group !== '?') existing.group = id.group
    return !!done
  }
  const old = b.sessions.find((v) => same(v, id))
  if (!done && old && old.state === 'done' && old.at >= t.start) return false
  const prev = old && attached(old, t) ? old : undefined
  const s: Session = prev?.uid
    ? prev
    : {
        ...id,
        uid: t.uid,
        nativeStart: t.start,
        since: t.start,
        at: t.start,
        state: 'working',
        seen: now,
        outcome: '',
        lost: false
      }
  if (id.group !== '?') s.group = id.group
  else if (prev?.group) s.group = prev.group
  if (t.requested && t.requested <= t.start) s.requested = t.requested
  if (t.retries) s.retries = t.retries
  if (!prev?.uid) {
    adopt(b, s, t, end || now, prev)
    if (prev && isWait(prev.state)) transition(b, s, prev, now)
  } else if ((s.lost && !s.recheck) || (end || now) - s.seen > LOCAL_TTL) addGap(s, s.seen, end || now)
  if (done) {
    pauseEnd(b, s, end)
    const result =
      outcome(t.result) ||
      (t.phase === 'interrupted'
        ? 'interruption'
        : t.phase === 'failed'
          ? 'failure'
          : t.phase === 'cancelled'
            ? 'cancellation'
            : 'done')
    b.history.push({
      ...origin(s),
      uid: t.uid,
      start: t.start,
      end,
      until: end,
      result,
      gaps: s.gaps,
      waits: s.waits,
      retries: s.retries
    })
    if (old && (prev || (old.state === 'done' && old.at <= end)))
      b.sessions.splice(b.sessions.indexOf(old), 1)
    return true
  }
  if (old && old !== prev && old.state !== 'done') {
    // Another turn appeared without a verified end for the previous turn.
    // Retain the partial range; never treat this start as a checkout.
    if ((old.nativeStart || old.since) < t.start && old.seen >= old.since)
      b.history.push({
        ...origin(old),
        start: old.nativeStart || old.since,
        end: 0,
        until: Math.min(old.seen, t.start),
        result: 'lost',
        gaps: old.gaps,
        waits: old.waits
      })
    else if (old.at > t.start) return false
  }
  if (old !== s) {
    if (old) b.sessions.splice(b.sessions.indexOf(old), 1)
    b.sessions.push(s)
  }
  // An abandoned open row alone is not enough to keep a stopped process live.
  s.evidenceAt = Math.max(t.activity || 0, t.start, s.evidenceAt || 0)
  if (now - s.evidenceAt > 180_000 || s.evidenceAt > now) {
    if (!prev) s.seen = Math.min(now, Math.max(t.start, validTime(t.activity || 0, now) ? t.activity! : 0))
    s.lost = true
    return false
  }
  if (t.pending) {
    transition(
      b,
      s,
      {
        state: t.pending === 'approval' ? 'blocked' : 'waiting',
        at: validTime(t.pendingAt || 0, now) ? Math.max(t.pendingAt!, t.start) : now,
        outcome: ''
      },
      now,
      true
    )
    if (isWait(s.state)) s.pendingDB = true
  } else if (s.pendingDB) transition(b, s, { state: 'working', at: now, outcome: '' }, now, true)
  s.seen = now
  s.lost = false
  delete s.recheck
  return true
}

function finish(b: Book, now: number) {
  b.history = b.history
    .filter((h) => h.until >= now - RETENTION)
    .sort((a, b) => b.until - a.until)
    .slice(0, 1800)
  b.pauses = b.pauses?.filter((p) => p.until >= now - RETENTION).slice(-600)
  b.sessions = b.sessions.filter((s) => s.seen >= now - RETENTION)
  b.at = Math.max(b.at, now)
  b.warnings = [...new Set([...(b.localWarnings ?? []), ...(b.remoteWarnings ?? [])])]
  if (b.history.length === 1800) b.warnings.push('仅保留最近 1,800 条记录')
}

function retainProfiles(previous: Bot[], next: Bot[]) {
  const byId = new Map(previous.map((bot) => [bot.id, bot]))
  for (const bot of next) {
    const old = byId.get(bot.id)
    if (!old || (bot.host !== 'local' && old.name !== bot.name)) continue
    bot.model ??= old.model
    bot.effort ??= old.effort
    bot.paused ??= old.paused
    bot.specialty ??= old.specialty
  }
}

export function syncLocal(b: Book, data: Inputs, now: number) {
  if (now < (b.localAt ?? 0)) return
  b.native = true
  if (!data.roster || !data.turns) {
    b.localWarnings = ['本机轮次同步中断，等待重试']
    finish(b, now)
    return
  }
  const sample = assemble({ ...data, turns: [], page: null }, now)
  retainProfiles(b.bots, sample.bots)
  const warnings: string[] = []
  if (!data.members) warnings.push('本机群成员名册未同步')
  if (data.turns.length >= 1801) warnings.push('本机轮次记录已截断')
  const names = new Set(sample.bots.map((v) => v.id))
  b.bots = [
    ...sample.bots.map((v) => ({ ...v, ok: true })),
    ...b.bots.filter((v) => !names.has(v.id)).map((v) => (v.host === 'local' ? { ...v, ok: false } : v))
  ]
  if (data.members) b.groups = [...sample.groups, ...b.groups.filter((g) => g.host !== 'local')]
  const links = new Map((data.members ?? []).map((m) => [m.sid, m]))
  const found = new Set<string>()
  for (const t of [...data.turns].sort((a, b) => a.start - b.start)) {
    const bot = sample.bots.find((v) => v.workspace === t.workspace)
    if (!bot || !/^(bot-group-member-)?[a-f0-9-]{36}$/i.test(t.sid)) continue
    const m = links.get(t.parent || t.sid)
    const group =
      m && (m.former || 'local/' + m.bot === bot.id)
        ? 'local/' + m.gid
        : (t.parent || t.sid).startsWith('bot-group-member-')
          ? '?'
          : ''
    const ok = applyTurn(b, { bot: bot.id, sid: t.sid, group, ...(t.parent ? { worker: true } : {}) }, t, now)
    if (!t.end && ok) found.add(t.sid)
    if (!ok) {
      b.bots.find((v) => v.id === bot.id)!.ok = false
      warnings.push('部分本机会话状态待核实')
    }
  }
  for (const s of b.sessions) if (local(s.bot) && s.state !== 'done' && !found.has(s.sid)) s.lost = true
  if (Array.isArray(data.needsYou)) {
    const botIds = new Set(b.bots.filter((v) => v.host === 'local').map((v) => v.id))
    const nextNeeds: NeedRecord[] = []
    for (const item of data.needsYou) {
      const botId = 'local/' + item.botId
      if (!botIds.has(botId)) continue
      const m = item.chatId ? links.get(item.chatId) : undefined
      const group =
        m && (m.former || 'local/' + m.bot === botId)
          ? 'local/' + m.gid
          : item.chatId.startsWith('bot-group-member-')
            ? '?'
            : ''
      nextNeeds.push({
        uid: item.uid,
        number: item.number,
        bot: botId,
        group,
        chatId: item.chatId,
        ...(item.title ? { title: item.title } : {}),
        start: item.start,
        end: item.end,
        ...(item.snoozedUntil ? { snoozedUntil: item.snoozedUntil } : {})
      })
    }
    b.needsYou = nextNeeds
  }
  if (data.sessionAcks) {
    const runningSids = new Set<string>(found)
    for (const s of b.sessions) {
      if (local(s.bot) && s.state !== 'done' && !s.lost) runningSids.add(s.sid)
    }
    b.unreadReplies = computeUnreadReplies(
      data.turns,
      sample.bots,
      links,
      data.groupOwnerTurns ?? [],
      data.sessionAcks,
      runningSids,
      now,
      data.incremental ? b.unreadReplies : undefined
    )
    b.unreadHistory = computeUnreadIntervals(
      data.turns,
      sample.bots,
      links,
      data.groupOwnerTurns ?? [],
      data.sessionAcks,
      runningSids,
      now,
      b.unreadHistory
    )
  }
  b.localAt = now
  b.localWarnings = warnings
  finish(b, now)
}

export function computeUnreadReplies(
  turns: readonly LocalTurn[],
  bots: readonly Bot[],
  links: ReadonlyMap<string, { gid: string; bot: string; former: number }>,
  groupOwnerTurns: readonly GroupOwnerTurn[],
  sessionAcks: Readonly<Record<string, number>>,
  runningSids: ReadonlySet<string>,
  now: number,
  previous?: readonly UnreadReply[]
): UnreadReply[] {
  const cutoff = now - UNREAD_WINDOW
  const ownerTimesBySid = new Map<string, number[]>()
  for (const row of groupOwnerTurns) {
    let list = ownerTimesBySid.get(row.sid)
    if (!list) {
      list = []
      ownerTimesBySid.set(row.sid, list)
    }
    list.push(row.at)
  }
  const byKey = new Map<string, UnreadReply>()
  if (previous) {
    for (const item of previous) {
      if (item.end < cutoff || runningSids.has(item.sid)) continue
      const ackAt = sessionAcks[item.sid] ?? 0
      if (item.end > ackAt) byKey.set(item.key, { ...item, ackAt })
    }
  }
  for (const t of turns) {
    if (t.parent || !t.end || t.phase !== 'completed' || t.result === 'unconfirmed') continue
    if (!validTime(t.end, now) || t.end < cutoff || runningSids.has(t.sid)) continue
    const bot = bots.find((v) => v.workspace === t.workspace)
    if (!bot || !/^(bot-group-member-)?[a-f0-9-]{36}$/i.test(t.sid)) continue
    const isGroup = t.sid.startsWith('bot-group-member-')
    let human = false
    if (!isGroup) {
      // Scheduled/automated Bot chats can emit admitted_personal=1 while having no
      // human turns recorded in botContextKeys.personTurns. Require both signals.
      human = t.personal === 1 && typeof t.personTurns === 'number' && t.personTurns > 0
    } else {
      const ownerTimes = ownerTimesBySid.get(t.sid)
      if (ownerTimes) {
        for (const ownerAt of ownerTimes) {
          if (ownerAt <= t.end && t.start >= ownerAt - 5000 && t.start <= ownerAt + 300_000) {
            human = true
            break
          }
        }
      }
    }
    if (!human) continue
    const ackAt = sessionAcks[t.sid] ?? 0
    if (t.end <= ackAt) continue
    const m = links.get(t.sid)
    const group =
      m && (m.former || 'local/' + m.bot === bot.id)
        ? 'local/' + m.gid
        : isGroup
          ? '?'
          : ''
    const rawConv = typeof t.convName === 'string' ? t.convName.trim().replace(/\s+/g, ' ').slice(0, 80) : ''
    const title = !isGroup && rawConv ? (rawConv === 'Home' ? '主聊天' : rawConv) : undefined
    const key = bot.id + '|' + t.sid
    const prev = byKey.get(key)
    if (!prev || t.end > prev.end) {
      byKey.set(key, {
        key,
        bot: bot.id,
        group,
        sid: t.sid,
        ...(title ? { title } : {}),
        end: t.end,
        ackAt
      })
    }
  }
  return [...byKey.values()].sort((a, b) => b.end - a.end).slice(0, 60)
}

export function computeUnreadIntervals(
  turns: readonly LocalTurn[],
  bots: readonly Bot[],
  links: ReadonlyMap<string, { gid: string; bot: string; former: number }>,
  groupOwnerTurns: readonly GroupOwnerTurn[],
  sessionAcks: Readonly<Record<string, number>>,
  runningSids: ReadonlySet<string>,
  now: number,
  previous?: readonly UnreadInterval[]
): UnreadInterval[] {
  const cutoff = now - UNREAD_WINDOW
  const ownerTimesBySid = new Map<string, number[]>()
  for (const row of groupOwnerTurns) {
    let list = ownerTimesBySid.get(row.sid)
    if (!list) {
      list = []
      ownerTimesBySid.set(row.sid, list)
    }
    list.push(row.at)
  }
  for (const list of ownerTimesBySid.values()) list.sort((a, b) => a - b)

  const prevByUid = new Map<string, UnreadInterval>()
  const byUid = new Map<string, UnreadInterval>()
  if (previous) {
    for (const item of previous) {
      if ((item.end || now) < cutoff) continue
      prevByUid.set(item.uid, item)
    }
  }

  type HumanCompleted = {
    uid: string
    bot: string
    group: string
    sid: string
    title?: string
    turnStart: number
    start: number
  }
  const bySid = new Map<string, HumanCompleted[]>()
  for (const t of turns) {
    if (t.parent || !t.end || t.phase !== 'completed' || t.result === 'unconfirmed') continue
    if (!validTime(t.end, now) || t.end < cutoff) continue
    const bot = bots.find((v) => v.workspace === t.workspace)
    if (!bot || !/^(bot-group-member-)?[a-f0-9-]{36}$/i.test(t.sid)) continue
    const isGroup = t.sid.startsWith('bot-group-member-')
    let human = false
    if (!isGroup) {
      human = t.personal === 1 && typeof t.personTurns === 'number' && t.personTurns > 0
    } else {
      const ownerTimes = ownerTimesBySid.get(t.sid)
      if (ownerTimes) {
        for (const ownerAt of ownerTimes) {
          if (ownerAt <= t.end && t.start >= ownerAt - 5000 && t.start <= ownerAt + 300_000) {
            human = true
            break
          }
        }
      }
    }
    if (!human) continue
    const m = links.get(t.sid)
    const group =
      m && (m.former || 'local/' + m.bot === bot.id)
        ? 'local/' + m.gid
        : isGroup
          ? '?'
          : ''
    const rawConv = typeof t.convName === 'string' ? t.convName.trim().replace(/\s+/g, ' ').slice(0, 80) : ''
    const title = !isGroup && rawConv ? (rawConv === 'Home' ? '主聊天' : rawConv) : undefined
    const uid = bot.id + '|' + t.sid + '|' + t.end
    const turnStart = Math.min(
      t.end,
      [t.submitted, t.requested, t.start].find((v) => typeof v === 'number' && validTime(v, now)) ?? t.end
    )
    let list = bySid.get(t.sid)
    if (!list) {
      list = []
      bySid.set(t.sid, list)
    }
    list.push({ uid, bot: bot.id, group, sid: t.sid, ...(title ? { title } : {}), turnStart, start: t.end })
  }

  for (const list of bySid.values()) list.sort((a, b) => a.start - b.start)

  // Reconcile previous intervals AFTER building bySid so incremental reads still
  // close an older open interval when a follow-up turn or owner message arrives.
  for (const item of prevByUid.values()) {
    if (item.end > 0) {
      byUid.set(item.uid, item)
      continue
    }
    const sidList = bySid.get(item.sid) ?? []
    const nextTurn = sidList.find((x) => x.uid !== item.uid && x.start > item.start)
    const ownerTimes = ownerTimesBySid.get(item.sid) ?? []
    const nextOwnerAt = ownerTimes.find((at) => at > item.start)
    let nextHumanStart = 0
    if (nextTurn) nextHumanStart = Math.max(item.start, nextTurn.turnStart)
    if (nextOwnerAt && (!nextHumanStart || nextOwnerAt < nextHumanStart)) nextHumanStart = nextOwnerAt
    const ackAt = sessionAcks[item.sid] ?? 0
    let end = 0
    if (nextHumanStart > 0) {
      end = ackAt >= item.start && ackAt <= nextHumanStart ? Math.min(ackAt, now) : Math.min(nextHumanStart, now)
    } else if (runningSids.has(item.sid)) {
      end = ackAt >= item.start ? Math.min(ackAt, now) : now
    } else if (ackAt >= item.start) {
      end = Math.min(ackAt, now)
    }
    if (end > 0) {
      if (end - item.start >= 1000) byUid.set(item.uid, { ...item, end })
    } else {
      byUid.set(item.uid, item)
    }
  }

  for (const [sid, list] of bySid) {
    const ackAt = sessionAcks[sid] ?? 0
    const ownerTimes = ownerTimesBySid.get(sid) ?? []
    for (let i = 0; i < list.length; i++) {
      const cur = list[i]
      const prev = prevByUid.get(cur.uid)
      if (prev && prev.end > 0) {
        byUid.set(cur.uid, {
          ...prev,
          group: cur.group,
          ...(cur.title ? { title: cur.title } : {})
        })
        continue
      }
      const nextTurn = list[i + 1]
      const nextOwnerAt = ownerTimes.find((at) => at > cur.start)
      let nextHumanStart = 0
      if (nextTurn && nextTurn.start > cur.start) nextHumanStart = Math.max(cur.start, nextTurn.turnStart)
      if (nextOwnerAt && (!nextHumanStart || nextOwnerAt < nextHumanStart)) nextHumanStart = nextOwnerAt

      let end = 0
      if (nextHumanStart > 0) {
        end = ackAt >= cur.start && ackAt <= nextHumanStart ? Math.min(ackAt, now) : Math.min(nextHumanStart, now)
      } else if (runningSids.has(sid)) {
        end = ackAt >= cur.start ? Math.min(ackAt, now) : now
      } else if (ackAt >= cur.start) {
        end = Math.min(ackAt, now)
      } else {
        end = 0
      }

      if (end > 0 && end - cur.start < 1000) {
        byUid.delete(cur.uid)
        continue
      }
      byUid.set(cur.uid, {
        uid: cur.uid,
        bot: cur.bot,
        group: cur.group,
        sid: cur.sid,
        ...(cur.title ? { title: cur.title } : {}),
        start: cur.start,
        end
      })
    }
  }

  return [...byUid.values()]
    .filter((r) => (r.end || now) >= cutoff && (r.end === 0 || r.end > r.start))
    .sort((a, b) => (a.end === 0 ? 0 : 1) - (b.end === 0 ? 0 : 1) || b.start - a.start)
    .slice(0, 300)
}

export function syncPeers(
  b: Book,
  page: Inputs['page'],
  now: number,
  asOf = now,
  directory?: Inputs['directory']
) {
  if (now < (b.remoteAt ?? 0)) return
  const known = Array.isArray(page?.knownPeers)
    ? new Set([...page.knownPeers, ...page.hosts, ...page.omitted])
    : null
  const paired = (host: string) => host !== 'local' && (!known || known.has(host))
  const data = assemble(
    {
      page: page ? { ...page, rows: page.rows.filter((r) => paired(r.host)) } : null,
      roster: [],
      members: [],
      turns: []
    },
    now
  )
  if (page && b.bots.some((bot) => paired(bot.host) && !page.hosts.includes(bot.host))) {
    data.warnings.push('配对主机未覆盖')
    data.complete = false
  }
  b.liveOnly = (data.liveOnly ?? []).map((id) => ({ ...id, seen: now }))
  // Keep unpaired sessions at their last observed instant until normal retention expires.
  const retained: Session[] = []
  const sessions: Session[] = []
  for (const s of b.sessions) {
    if (local(s.bot)) retained.push(s)
    else if (known && !known.has(s.bot.slice(0, s.bot.indexOf('/')))) {
      if (s.state !== 'done') {
        s.lost = true
        s.absent = true
        delete s.recheck
      }
      retained.push(s)
    } else sessions.push(s)
  }
  const peer = {
    ...empty(),
    native: true,
    bots: b.bots.filter((v) => paired(v.host)),
    groups: b.groups.filter((g) => paired(g.host)),
    sessions,
    history: b.history.filter((h) => !local(h.bot)),
    pauses: b.pauses?.filter((h) => !local(h.bot))
  }
  const lostBefore = new Set(peer.sessions.filter((s) => s.lost && !s.recheck))
  // Only peer rows enter the snapshot model. A peer timeout cannot split a local turn.
  for (const s of peer.sessions)
    if (s.recheck) {
      if (
        now - s.seen <= PEER_TTL &&
        data.signals.some((p) => same(p, s) && p.at === s.at && p.state === s.state)
      )
        s.lost = false
      delete s.recheck
    }
  retainProfiles(peer.bots, data.bots)
  apply(peer, data, now)
  // A complete inventory can attest that a formerly frozen row is no longer
  // present. Leave its last known endpoint untouched and visible in history.
  for (const s of peer.sessions) {
    if (!s.lost) delete s.absent
    else if (
      data.complete &&
      !data.warnings.length &&
      data.bots.some((bot) => bot.id === s.bot && bot.ok) &&
      (lostBefore.has(s) || now - s.seen > PEER_TTL) &&
      !data.signals.some((p) => same(p, s))
    )
      s.absent = true
  }
  b.bots = [...b.bots.filter((v) => v.host === 'local'), ...peer.bots]
  b.groups = [...b.groups.filter((v) => v.host === 'local'), ...peer.groups]
  for (const host of page?.hosts ?? [])
    if (host !== 'local' && !page?.partial && !page?.omitted?.includes(host))
      (b.peerSeenAt ??= {})[host] = now
  if (page?.hostNames) b.hostNames = { ...b.hostNames, ...page.hostNames }
  const hosts = new Set([...peer.bots, ...peer.groups].map((v) => v.host))
  for (const map of [b.peerSeenAt, b.hostNames])
    if (map) for (const host of Object.keys(map)) if (!hosts.has(host)) delete map[host]
  if (b.hostNames && !Object.keys(b.hostNames).length) delete b.hostNames
  applyDirectory(peer.bots, b.hostNames, directory)
  b.sessions = [...retained, ...peer.sessions]
  b.history = [...b.history.filter((v) => local(v.bot)), ...peer.history]
  b.pauses = [...(b.pauses ?? []).filter((v) => local(v.bot)), ...(peer.pauses ?? [])]
  for (const row of page?.rows ?? [])
    if (row.host === 'local')
      for (const a of row.agents) {
        const s = b.sessions.find((v) => local(v.bot) && v.sid === a.sid && v.nativeStart)
        if (a.childWorking && a.state !== 'working' && !page?.partial && sessionFromPane(a.pane) === a.sid) {
          const bot = b.bots.find((v) => local(v.id) && v.workspace === row.id)
          if (bot)
            b.liveOnly.push({
              bot: bot.id,
              sid: a.sid,
              group: s?.group ?? (a.sid.startsWith('bot-group-member-') ? '?' : ''),
              seen: now,
              worker: true
            })
        }
        if (
          !s ||
          sessionFromPane(a.pane) !== a.sid ||
          !validTime(a.at, asOf) ||
          a.outcome === 'unconfirmed' ||
          a.state === 'done' ||
          !['working', 'waiting', 'blocked'].includes(a.state)
        )
          continue
        if ((a.at >= s.nativeStart! || a.at === s.requested) && asOf >= s.at) {
          s.evidenceAt = asOf
          if (!s.pendingDB) transition(b, s, a, now)
        }
      }
  b.remoteWarnings = data.warnings.map((w) => (w === '主机状态不可用' ? '配对端状态不可用' : w))
  // A failed or partial read is not a new successful verification.
  if (page && data.complete && !data.warnings.length) b.remotePageAt = b.remoteAt = now
  finish(b, now)
}

// Only known, unambiguous rows can confirm that the official host list still
// agrees with the last authoritative page. Any transition, disappearance or
// new member requires mainAgent + stateStartedAt from worktree ps.
export function checkPulse(b: Book, host: string, observations: import('./source.ts').Pulse, now: number) {
  if (
    b.liveOnly?.length ||
    !b.remoteAt ||
    now < b.remoteAt ||
    now - b.remoteAt > PEER_TTL ||
    b.remoteWarnings?.length
  )
    return false
  const bots = b.bots.filter((bot) => bot.host !== 'local')
  if (!bots.length || bots.some((bot) => bot.host !== host || !bot.ok)) return false
  const ids = new Set(bots.map((bot) => bot.id))
  const known = b.sessions.filter(
    (s) => ids.has(s.bot) && !s.lost && s.seen === (b.remotePageAt ?? b.remoteAt)
  )
  const found = new Set<Session>()
  for (const row of observations) {
    const matches = known.filter((s) => s.sid === row.sid)
    const bot = bots.find((v) => v.workspace === row.workspace)
    if (!bot && !matches.length) {
      if (row.state !== 'done' && !knownOutside(host, row.sid)) return false
      continue
    }
    if (matches.length !== 1 || (bot && bot.id !== matches[0].bot)) return false
    const s = matches[0]
    if (
      found.has(s) ||
      s.state !== row.state ||
      !Number.isSafeInteger(row.updated) ||
      row.updated <= 0 ||
      row.updated > now
    )
      return false
    if (s.state === 'done' && row.updated > b.remoteAt) return false
    found.add(s)
  }
  if (!found.size || found.size !== known.length) return false
  for (const s of b.sessions)
    if (ids.has(s.bot) && s.lost && !observations.some((r) => r.sid === s.sid)) s.absent = true
  // Do not mint a new span endpoint from a state-only hint.
  b.remotePageAt ??= b.remoteAt
  b.remoteAt = now
  ;(b.peerSeenAt ??= {})[host] = now
  b.at = Math.max(b.at, now)
  return true
}

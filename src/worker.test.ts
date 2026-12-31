import { createI18n } from './i18n.ts'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import {
  activeNeeds,
  AVATAR_CHUNK,
  apply,
  botFolderKey,
  botFoldersFor,
  describe,
  empty,
  folderMemberIds,
  GAP,
  HOUR,
  ignoredActiveNeeds,
  midnightBJ,
  needDuration,
  observe,
  primaryFolderId,
  scopedNeeds,
  scopedUnreadReplies,
  total,
  type Book,
  type BotFolder,
  type NeedRecord,
  type Signal,
  type Span
} from './model.ts'
import {
  applyDirectory,
  assemble,
  buildActiveItems,
  buildNeedIntervals,
  buildSessionMeta,
  parseBotFolders,
  parseSessionAcks,
  readActiveItems,
  readWorkerContexts,
  focusLocalTerminal,
  closeLocalBotChat,
  type CloseChatStatus,
  type OrcaCliRunner,
  reopenLocalBotChat,
  type Inputs,
  sessionFromPane,
  sidebarHost
} from './source.ts'
import { computeUnreadReplies } from './native.ts'
import { layoutNeeds, workflowTipLabels } from './timeline.ts'
import { encode, persistable, restore, start, fromEvent } from './worker.ts'
import { buildBotTopology, buildGlobalTopology, layoutGlobalTopology } from './topology.ts'

const t = Date.parse('2026-12-10T12:00:00+08:00')
const testId = (n: number) => ['00000000', '1111', '2222', '3333', '44444444444' + n].join('-')
const sid = 'bot-group-member-' + testId(4)
const other = 'bot-group-member-' + testId(5)
const pane = 'structured-agent-session-' + sid + ':123'
const solo = testId(6)
const a = { bot: 'local/b', sid, group: 'local/g' }
const signal = (state: Signal['state'], at: number) => ({ ...a, state, at, outcome: '' })
const span = (start: number, end: number): Span => ({ ...a, start, end, until: end, result: 'done' })
function input(): Inputs {
  return {
    roster: [
      { id: 'b', name: 'A', workspace: 'folder:b', home: solo, agent: 'codex' },
      { id: 'c', name: 'B', workspace: 'folder:c', home: '', agent: 'codex' }
    ],
    members: [
      { gid: 'g', name: '开发', bot: 'b', sid, foreignCount: 0, former: 0 },
      { gid: 'g', name: '开发', bot: 'c', sid: other, foreignCount: 0, former: 0 }
    ],
    page: {
      hosts: ['local'],
      omitted: [],
      partial: false,
      rows: [
        {
          host: 'local',
          id: 'folder:b',
          bot: 'A',
          home: true,
          group: '',
          agents: [{ agent: 'codex', sid, pane, state: 'working', at: t, outcome: '' }]
        },
        { host: 'local', id: 'folder:c', bot: 'B', home: true, group: '', agents: [] }
      ]
    },
    turns: []
  }
}
function run() {
  const b = empty()
  apply(b, assemble(input(), t), t)
  return b
}
const row = (b: Book, now: number, group = '') => describe(b, b.bots[0], group, now)
test('live workflow labels survive ticks, a slow refresh, lookup failure and locale changes', () => {
  const labels = workflowTipLabels()
  const zh = createI18n('zh-Hans')
  const lookup = (at: number) => labels.begin('live', ['live'], at)
  const first = lookup(0)!
  assert.equal(labels.text('live', zh), '…')
  assert.equal(lookup(1000), undefined)
  first.apply(0, [{ basis: 'time', choices: [{ number: 12, title: 'Review' }] }])
  first.finish(1200)
  for (const at of [2000, 3000, 4000]) {
    assert.equal(lookup(at), undefined)
    assert.equal(labels.text('live', zh), '时间推断 · #12 Review')
  }
  const refresh = lookup(7000)!
  assert.equal(lookup(14000), undefined)
  assert.equal(labels.text('live'), 'Time-inferred · #12 Review')
  refresh.finish(15000)
  assert.equal(labels.text('live', zh), '时间推断 · #12 Review')
})

test('a dense tip keeps all active workflow titles and releases excess cache entries on close', () => {
  const labels = workflowTipLabels()
  const keys = Array.from({ length: 65 }, (_, i) => 'piece-' + i)
  const matches = keys.map((title, number) => ({ basis: 'turn', choices: [{ number, title }] }))
  for (const at of [0, 6000]) {
    const request = labels.begin(keys[0], keys, at)!
    for (let i = 0; i < keys.length; i += 16) {
      request.apply(i, matches.slice(i, i + 16))
      assert.equal(labels.text(keys[i]), '#' + i + ' ' + keys[i])
      assert.equal(labels.begin(keys[0], keys, at + 6000), undefined)
    }
    request.finish(at + 100)
    keys.forEach((key, i) => assert.equal(labels.text(key), '#' + i + ' ' + key))
  }
  labels.cancel()
  assert.equal(labels.text(keys[0]), '…')
  assert.equal(labels.text(keys[1]), '#1 piece-1')
})

test('switching after only the first workflow batch always bounds cached titles', () => {
  const labels = workflowTipLabels()
  const seen: string[] = []
  const matches = Array.from({ length: 16 }, (_, number) => ({
    basis: 'turn', choices: [{ number, title: 'Review' }]
  }))
  for (let i = 0; i < 128; i++) {
    const keys = Array.from({ length: 17 }, (_, j) => i + '-' + j)
    const request = labels.begin(keys[0], keys, i)!
    request.apply(0, matches)
    seen.push(...keys.slice(0, 16))
    assert.equal(labels.text(keys[15]), '#15 Review')
    assert.equal(labels.text(keys[16]), '…')
    assert.equal(seen.filter((key) => labels.text(key) !== '…').length, Math.min(64, seen.length))
    // The pointer moves before the second batch or finish can run.
  }
  const oldest = seen[seen.length - 64]
  const next = [...matches.map((_, i) => 'new-' + i), oldest]
  labels.begin(next[0], next, 200)!.apply(0, matches)
  assert.equal(labels.text(oldest), '#0 Review', 'a later batch still needs this cached title')
  assert.equal(labels.text(seen[seen.length - 63]), '…')
})

test('workflow labels show chat titles without a synthetic item number', () => {
  const labels = workflowTipLabels()
  labels.begin('chat', ['chat'], 0)!.apply(0, [
    { basis: 'session', choices: [{ kind: 'chat', number: 0, title: 'Review' }] }
  ])
  assert.equal(labels.text('chat'), 'Review')
})

test('workflow label replies cannot cross pieces or overwrite a reopened target', () => {
  const labels = workflowTipLabels()
  const late = labels.begin('a', ['a'], 0)!
  const other = labels.begin('b', ['b'], 100)!
  assert.equal(late.current(), false)
  assert.equal(labels.text('b'), '…')
  other.apply(0, [{ basis: 'session', choices: [] }])
  other.finish(200)
  assert.equal(labels.text('b'), 'No linked workflow')
  const newer = labels.begin('a', ['a'], 300)!
  newer.apply(0, [{ basis: 'turn', choices: [{ number: 13, title: 'Follow up' }] }])
  newer.finish(400)
  late.apply(0, [{ basis: 'session', choices: [] }])
  late.finish(500)
  assert.equal(labels.text('a'), '#13 Follow up')
  const merged = labels.begin('a', ['a', 'b'], 600)!
  labels.cancel()
  assert.equal(merged.current(), false)
  assert.equal(labels.text('a'), '#13 Follow up')
})

test('exact group member, idle peer and ordinary pane isolation', () => {
  const b = run()
  assert.equal(b.groups[0].members.length, 2)
  assert.equal(b.sessions[0].group, a.group)
  assert.equal(describe(b, b.bots[1], a.group, t).state, 'idle')
  assert.equal(sessionFromPane('terminal:' + sid), '')
  assert.equal(sessionFromPane('structured-agent-session-' + sid + '-more:x'), '')
  assert.equal(
    fromEvent(
      b,
      {
        workspaceId: 'folder:c',
        paneKey: pane,
        receivedAt: t,
        state: 'done',
        mainAgent: { state: 'done', stateStartedAt: t }
      },
      t
    ),
    false
  )
})
test('dedup, out of order, blocked pause, waiting and checkout', () => {
  const b = run()
  for (const [state, at] of [
    ['working', 0],
    ['blocked', 5],
    ['waiting', 6],
    ['working', 9],
    ['done', 11],
    ['working', 9],
    ['done', 11]
  ] as const) {
    observe(b, signal(state, t + at), t + 11)
  }
  assert.equal(b.history.length, 2)
  assert.equal(row(b, t + 12).today, 7)
  assert.equal(row(b, t + 12).state, 'idle')
  assert.equal(observe(b, signal('working', t + 13), t + 12), false)
})
test('simultaneous direct and two groups union only within selected scope', () => {
  const b = run()
  observe(b, { ...signal('working', t + 2), sid: solo, group: '' }, t + 2)
  observe(b, { ...signal('working', t + 3), sid: other, group: 'else' }, t + 3)
  observe(b, signal('done', t + 4), t + 4)
  assert.equal(row(b, t + 10).today, 10)
  assert.equal(row(b, t + 10).elapsed, 8)
  assert.equal(row(b, t + 10, a.group).today, 4)
  assert.equal(row(b, t + 10, a.group).elsewhere.length, 2)
  assert.equal(row(b, t + 10, a.group).state, 'idle')
})
test('midnight clips at the UTC+8 day and merges intersections', () => {
  const b = run(),
    day = midnightBJ(t)
  b.history = [span(day - 100, day + 30), span(day + 20, day + 40)]
  assert.equal(row(b, t).today, 40)
  assert.equal(total(b.history, day - 10, day + 5), 15)
})
test('sleep, missing host, restart and late checkout cannot silently bill the gap', () => {
  const b = run()
  observe(b, signal('working', t), t + 10)
  assert.equal(row(b, t + GAP + 11).today, 10)
  assert.equal(row(b, t + GAP + 11).state, 'unknown')
  const missing = input()
  missing.page = null
  apply(b, assemble(missing, t + GAP + 20), t + GAP + 20)
  assert.equal(b.sessions[0].lost, true)
  observe(b, signal('working', t), t + GAP + 30)
  observe(b, signal('done', t + GAP + 39), t + GAP + 40)
  assert.equal(row(b, t + GAP + 41).today, 19)
  assert.equal(b.history[0].end, 0)
  assert.equal(b.history[1].start, 0)
})
test('verified overlapping native turns backfill once and a lone completion has no start', () => {
  const b = empty(),
    data = assemble(input(), t)
  data.signals = [signal('done', t)]
  data.turns = [span(t - 500, t - 200), span(t - 300, t - 100)]
  apply(b, data, t)
  apply(b, data, t + 1)
  assert.equal(row(b, t + 1).spans.length, 3)
  assert.equal(row(b, t + 1).spans[0].start, 0)
  assert.equal(row(b, t + 1).today, 400)
})
test('host and member IDs outrank coincident names, remote group remains unverified', () => {
  const i = input(),
    p = i.page!
  p.hosts.push('runtime:remote')
  p.rows.push({ ...p.rows[0], host: 'runtime:remote' })
  p.rows.push({
    ...p.rows[0],
    id: 'folder:r',
    host: 'runtime:remote',
    bot: '',
    group: '远端',
    home: false,
    agents: []
  })
  const data = assemble(i, t)
  assert.equal(data.bots.length, 3)
  assert.equal(data.signals[1].group, '?')
  assert.equal(data.groups[1].complete, false)
  const b = empty()
  apply(b, data, t)
  p.rows = p.rows.slice(0, 1)
  p.omitted = ['runtime:remote']
  p.partial = true
  apply(b, assemble(i, t + 1), t + 1)
  assert.equal(b.bots.length, 3)
  assert.equal(describe(b, b.bots[2], '', t + 1).state, 'unknown')
  assert.equal(b.warnings.length, 2)
})
test('worker subscribes and saves without an open panel, persists restart and unmounts', async () => {
  let now = t
  const host = mockHost()
  let stop: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => input(),
          () => now,
          0
        )
      },
      async deactivate() {
        await stop()
      }
    },
    { host }
  )
  await worker.request('attendance.read')
  now += 100
  await worker.emit('agent.status.changed', {
    workspaceId: 'folder:b',
    paneKey: pane,
    state: 'waiting',
    receivedAt: now,
    mainAgent: { state: 'waiting', stateStartedAt: now }
  })
  const book = await worker.request('attendance.read')
  assert.equal(row(book, now).state, 'waiting')
  assert.equal(row(book, now).today, 100)
  const restored = restore(host.data().storage['attendance.v1'])
  assert.equal(restored.history[0].end, now)
  assert.equal(restored.sessions[0].lost, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
test('a transient roster outage never introduces duplicate Bot or group identities', () => {
  const b = run(),
    i = input()
  i.roster = null
  i.members = null
  i.turns = null
  apply(b, assemble(i, t + 100), t + 100)
  assert.equal(b.bots.length, 2)
  assert.equal(b.groups.length, 1)
  assert.equal(row(b, t + 100).state, 'unknown')
  assert.equal(row(b, t + 100).spans[0].end, 0)
})
test('an unconfirmed outcome freezes a missing session without inventing a checkout', () => {
  const b = run(),
    i = input()
  Object.assign(i.page!.rows[0].agents[0], { state: 'done', at: t + 500, outcome: 'unconfirmed' })
  apply(b, assemble(i, t + 500), t + 500)
  assert.equal(row(b, t + 500).state, 'unknown')
  assert.equal(row(b, t + 500).spans[0].end, 0)
})
test('starting while waiting cannot later charge a full wall-clock turn', () => {
  const b = empty(),
    data = assemble(input(), t)
  data.signals = [signal('waiting', t)]
  apply(b, data, t)
  data.signals = [signal('done', t + 500)]
  data.turns = [span(t - 500, t + 500)]
  apply(b, data, t + 500)
  assert.equal(row(b, t + 500).today, 0)
})

import {
  cap,
  contours,
  fitPiece,
  MERGE_GAP,
  timeScale,
  timeAt,
  probeTime,
  windowFor,
  layout,
  parts,
  incomplete,
  marks,
  dateBJ,
  clock
} from './timeline.ts'

test('Beijing day and rolling time windows clip bars across midnight, without resetting sessions', () => {
  const edge = Date.UTC(2026, 11, 15, 16)
  assert.equal(midnightBJ(edge + 1), edge)
  assert.equal(dateBJ(edge - 1), '2026-12-15')
  assert.equal(clock(edge), '00:00:00')
  const b = run()
  b.sessions = []
  b.history = [span(edge - 120000, edge + 5000)]
  const r = row(b, edge + 8000)
  assert.equal(r.today, 5000)
  const day = windowFor('day', edge + 8000)
  assert.equal(
    marks(day, 1130)
      .map((x) => x.label)
      .join(','),
    '00:00,04:00,08:00,12:00,16:00,20:00,24:00'
  )
  assert.equal(parts(r, day)[0].a, edge)
  assert.equal(parts(r, windowFor('3', edge + 8000))[0].a, edge - 120000)
  assert.equal(parts(r, windowFor('work', edge + 8000)).length, 0)
})
test('timeline paints the union, preserves hit targets and lists unmeasured records', () => {
  const b = run()
  b.sessions = []
  b.history = [span(t, t + 100), span(t + 1, t + 500), span(0, t + 600), span(t + 1000, t + 2000)]
  const r = row(b, t + 3000)
  const period = { from: t, to: t + 3000 }
  const { items, targets } = layout(r, period, 180)
  assert.equal(items.length, 2)
  assert.equal(items[0].x, 0)
  assert.equal(items[0].w, 30)
  assert.equal(items[1].x, 60)
  assert.equal(targets.length, 3)
  assert.equal(incomplete(r, period)[0].span.end, t + 600)
  assert.equal(parts(r, period).length, 4)
  assert.equal(r.today, 1500)
  assert.ok(items.every((x) => x.w > 0 && x.x + x.w <= 180))
})
test('wait intervals stay separate from worked time, including group switching and restoration', () => {
  const b = run()
  observe(b, signal('blocked', t + 1000), t + 1000)
  assert.equal(
    parts(row(b, t + 2000), windowFor('day', t)).some((x) => x.kind === 'pause'),
    true
  )
  observe(b, signal('working', t + 3000), t + 3000)
  assert.equal(row(b, t + 4000, 'other').pauses.length, 0)
  assert.equal(row(b, t + 4000).today, 2000)
  const saved = JSON.parse(JSON.stringify(b))
  assert.equal(row(saved, t + 4000).pauses[0].end, t + 3000)
  assert.equal(row(saved, t + 4000).pauses[0].start, t + 1000)
})

import { syncLocal, syncPeers, transition } from './native.ts'
import { openCommand, pickPluginKey } from './entry.ts'
import { type LocalTurn } from './source.ts'
function native(start = t, end = 0, uid = '1/3'): LocalTurn {
  return {
    workspace: 'folder:b',
    sid,
    start,
    requested: start - 300,
    submitted: start - 800,
    uid,
    end,
    phase: end ? 'completed' : 'running',
    result: end ? 'success' : '',
    current: 1,
    at: end || start - 300,
    last: end ? 'settled' : 'open',
    activity: end || start
  }
}
function local(b: Book, ts: LocalTurn[], now: number) {
  syncLocal(b, { ...input(), turns: ts, page: null }, now)
}
test('native and legacy history keep all records past the old 1800 limit without a retention warning', () => {
  const history = Array.from({ length: 1805 }, (_, i) => {
    const end = t - (1804 - i) * 1000
    return span(end - 500, end)
  })
  const newest = history.slice().reverse()
  for (const native of [true, false]) {
    const b = { ...empty(), history: history.slice() }
    if (native) local(b, [], t)
    else apply(b, assemble(input(), t), t)
    assert.equal(b.history.length, 1805)
    assert.deepEqual(b.history, newest)
    assert.deepEqual(b.warnings, [])

    const missing = { ...input(), members: null }
    if (native) syncLocal(b, missing, t)
    else apply(b, assemble(missing, t), t)
    assert.deepEqual(b.history, newest)
    assert.deepEqual(b.warnings, [native ? '本机群成员名册未同步' : '本机群名册不可用'])
  }
})
test('restore drops only the old retention notice from saved warnings', async () => {
  const { deflateRawSync } = await import('node:zlib')
  const saved = { ...empty(), warnings: ['本机轮次记录已截断', '仅保留最近 1,800 条记录'] }
  const restored = restore(deflateRawSync(JSON.stringify(saved)).toString('base64'))
  assert.deepEqual(restored.warnings, ['本机轮次记录已截断'])
})
test('accepted and requested are not separate turns; only exact opener and endpoint links migrate', () => {
  const b = empty()
  b.history = [
    { ...span(t - 800, 0), until: t - 780, result: 'lost' },
    { ...span(t - 300, 0), until: t + 100, result: 'lost' },
    { ...span(0, 0), resume: t + 170, until: t + 300, result: 'lost' },
    { ...span(0, t + 600), resume: t + 450 },
    { ...span(t - 900, 0), until: t - 810, result: 'lost' }
  ]
  const ts = [{ ...native(t, t + 600), retries: 4 }]
  local(b, ts, t + 800)
  local(b, ts, t + 900)
  const r = row(b, t + 900)
  assert.equal(r.spans.length, 2)
  assert.equal(r.today, 100 + 130 + 150 + 90)
  assert.equal(r.spans[0].start, t)
  assert.equal(r.spans[0].end, t + 600)
  assert.equal(r.spans[0].retries, 4)
  assert.deepEqual(r.spans[0].gaps, [
    [t + 100, t + 170],
    [t + 300, t + 450]
  ])
  assert.equal(total(r.spans, t + 200, t + 470), 120)
  assert.equal(parts(r, windowFor('day', t))[1].kind, 'finished')
})
test('local native stays live across 32 seconds, blocked inputs pause, peer timeouts are isolated', () => {
  const b = empty()
  local(b, [native()], t + 20)
  syncPeers(b, null, t + 35000)
  assert.equal(row(b, t + 35000).state, 'working')
  local(b, [native()], t + 38000)
  local(b, [{ ...native(), pending: 'approval', pendingAt: t + 39000 }], t + 40000)
  assert.equal(row(b, t + 41000).state, 'waiting')
  assert.equal(row(b, t + 41000).today, 39000)
  local(b, [native()], t + 45000)
  local(b, [native(t, t + 50000)], t + 50000)
  assert.equal(row(b, t + 50000).today, 44000)
  assert.equal(row(b, t + 50000).spans.length, 1)
  assert.equal(row(b, t + 50000).pauses[0].end, t + 45000)
})
test('real wake gap survives settlement and is not backfilled by the full wall clock', () => {
  const b = empty()
  local(b, [native()], t + 50)
  local(b, [{ ...native(), activity: t + 120000 }], t + 120000)
  const final = { ...native(t, t + 123000), phase: 'interrupted', result: '' }
  local(b, [final], t + 124000)
  local(b, [final], t + 170000)
  assert.equal(row(b, t + 170000).today, 3050)
  assert.equal(b.history[0].result, 'interruption')
  assert.equal(b.history.length, 1)
})
test('events pause an existing native turn, not a different workspace or stale state', () => {
  const b = empty()
  local(b, [native()], t + 1)
  const s = b.sessions[0]
  assert.equal(transition(b, s, signal('waiting', t + 100), t + 110), true)
  assert.equal(transition(b, s, signal('working', t + 80), t + 120), false)
  assert.equal(transition(b, s, signal('working', t + 140), t + 145), true)
  local(b, [native(t, t + 250)], t + 260)
  assert.equal(row(b, t + 260).today, 210)
})
test('two adjacent native turns in one session retain individual distinct identities and outcomes', () => {
  const b = empty()
  local(b, [native(t + 200, t + 230, '1/4'), native(t, t + 200)], t + 500)
  assert.equal(row(b, t + 500).spans.length, 2)
  assert.equal(row(b, t + 500).today, 230)
  local(b, [native(t, t + 200)], t + 600)
  assert.equal(row(b, t + 600).spans.length, 2)
})
test('old unverified open row is not proof of a still running task', () => {
  const b = empty()
  local(b, [native()], t + 600000)
  assert.equal(row(b, t + 600000).state, 'unknown')
  assert.equal(row(b, t + 600000).today, 0)
})
test('pickPluginKey preserves publisher casing for a sole installation', () => {
  for (const pluginKey of ['OtherWow.bot-attendance', 'otherwow.bot-attendance', 'local.bot-attendance']) {
    assert.equal(pickPluginKey([{ pluginKey }], '/plugins/checkout'), pluginKey)
  }
})
test('pickPluginKey prefers the exact source over another running copy', () => {
  const root = '/projects/Bot 工作面板'
  const plugins = [
    { pluginKey: 'OtherWow.bot-attendance', status: 'running' },
    { pluginKey: 'local.bot-attendance', source: { reference: root } }
  ]
  assert.equal(pickPluginKey(plugins, root), 'local.bot-attendance')
})
test('pickPluginKey matches an installed folder even with multiple running publishers', () => {
  const plugins = [
    { pluginKey: 'local.bot-attendance', status: 'running' },
    { pluginKey: 'fork.bot-attendance', status: 'running' }
  ]
  assert.equal(pickPluginKey(plugins, '/plugins/fork.bot-attendance/'), 'fork.bot-attendance')
})
test('pickPluginKey recognizes a different id only with both board contributions', () => {
  const root = '/plugins/checkout'
  const panels = [{ id: 'bot-attendance' }]
  const customEditors = [{ id: 'attendance-board' }]
  const plugins = [
    { pluginKey: 'unrelated.panel', panels, source: { reference: root } },
    { pluginKey: 'unrelated.editor', customEditors, source: { reference: root } },
    { pluginKey: 'fork.board', panels, customEditors, source: { reference: root } }
  ]
  assert.equal(pickPluginKey(plugins, root), 'fork.board')
})
test('pickPluginKey prefers a running copy when no path matches', () => {
  const plugins = [
    { pluginKey: 'local.bot-attendance', status: 'disabled' },
    { pluginKey: 'otherwow.bot-attendance', status: 'running' }
  ]
  assert.equal(pickPluginKey(plugins, '/plugins/checkout'), 'otherwow.bot-attendance')
})
test('pickPluginKey falls back to the installed folder or the local key', () => {
  assert.equal(pickPluginKey([], '/plugins/OtherWow.bot-attendance'), 'OtherWow.bot-attendance')
  assert.equal(pickPluginKey([{ pluginKey: 'unrelated.notes' }], '/plugins/checkout'), 'local.bot-attendance')
  const ambiguous = [{ pluginKey: 'a.bot-attendance' }, { pluginKey: 'b.bot-attendance' }]
  assert.equal(pickPluginKey(ambiguous, '/plugins/checkout'), 'local.bot-attendance')
})
test('openCommand shares a pending board request and opens again after it settles', async () => {
  const calls: [string, boolean][] = []
  const open = openCommand(
    async () => '/fixed',
    async (file, sidebar = false) => {
      calls.push([file, sidebar])
      return true
    }
  )
  const first = open()
  assert.equal(open(), first)
  assert.equal(await first, 'Opened the bot dashboard')
  assert.deepEqual(calls, [['/fixed', false]])
  assert.equal(await open(), 'Opened the bot dashboard')
  assert.deepEqual(calls, [
    ['/fixed', false],
    ['/fixed', false]
  ])
})

test('openCommand tries the sidebar only after the standalone board fails', async () => {
  const calls: [string, boolean][] = []
  const fallback = openCommand(
    async () => '/fixed',
    async (file, sidebar = false) => {
      calls.push([file, sidebar])
      return sidebar
    }
  )
  const requested = 'Requested the sidebar. If group chat hides it, switch to a regular workspace and open the bot dashboard in the right sidebar.'
  assert.equal(await fallback(), requested)
  assert.deepEqual(calls, [
    ['/fixed', false],
    ['', true]
  ])

  calls.length = 0
  const conflict = openCommand(
    async () => {
      throw Error('occupied folder')
    },
    async (file, sidebar = false) => {
      calls.push([file, sidebar])
      return true
    }
  )
  assert.equal(await conflict(), requested)
  assert.deepEqual(calls, [['', true]])

  calls.length = 0
  const failed = openCommand(
    async () => '/fixed',
    async (file, sidebar = false) => {
      calls.push([file, sidebar])
      throw Error('open failed')
    }
  )
  assert.equal(await failed(), 'Could not open the standalone view. Open the bot dashboard in the right sidebar.')
  assert.deepEqual(calls, [
    ['/fixed', false],
    ['', true]
  ])
})

test('worker openBoard opens only the editor without workspace queries or built-in commands', async () => {
  const boardTarget = 'Bot 工作面板.bot-attendance-orca'
  const calls: [string, boolean][] = []
  const host = mockHost()
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => input(),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          updater,
          {
            getFile: async () => boardTarget,
            open: async (file, sidebar = false) => {
              calls.push([file, sidebar])
              return true
            }
          }
        )
      },
      deactivate: () => stop()
    },
    { host }
  )
  try {
    assert.equal(await worker.command('openBoard'), 'Opened the bot dashboard')
    assert.deepEqual(calls, [[boardTarget, false]])
    for (const method of ['commands.run', 'workspace.list', 'workspace.readContext'])
      assert.deepEqual(host.callsOf(method), [], method)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
test('an unavailable peer cannot delay first draw or a local native settlement', async () => {
  let now = t + 100
  let release!: (value: null) => void
  const peer = new Promise<null>((resolve) => {
    release = resolve
  })
  let ts = [native()]
  const host = mockHost()
  let stop: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({ ...input(), turns: ts, page: null }),
          () => now,
          0,
          () => peer
        )
      },
      async deactivate() {
        await stop()
      }
    },
    { host }
  )
  let b = await worker.request('attendance.read')
  assert.equal(row(b, now).state, 'working')
  ts = [native(t, t + 150)]
  now = t + 200
  release(null)
  b = await worker.request('attendance.refresh')
  assert.equal(row(b, now).today, 150)
  assert.equal(row(b, now).state, 'idle')
  assert.equal(restore(host.data().storage['attendance.v1']).history[0].start, t)
  await worker.deactivate()
})

test('original gap grid is independent of the 3px visual floor: sequential and adjacent native turns share one lane', () => {
  const b = run()
  b.sessions = []
  b.history = [
    span(t, t + 10),
    span(t + 10, t + 20),
    span(t + 21, t + 22),
    span(t + 23, t + 1000),
    span(t + 1000, t + 2000)
  ]
  for (const width of [110, 300, 625, 1250, 2500]) {
    const { targets: items, items: paint } = layout(row(b, t + 2001), { from: t, to: t + 100000 }, width)
    assert.equal(paint.length, 3)
    assert.equal(items.length, 5)
    assert.deepEqual(
      items.slice(0, 3).map((i) => i.w),
      [1, 1, 1]
    )
    assert.ok(Math.abs(items[3].w - (977 * width) / 100000) < 0.0000001)
    assert.ok(items[1].x < 1)
    assert.equal(total(b.history, t, t + 2000), 1998)
  }
})
test('millisecond overlap, adjacency and a 1 ms gap survive all scales', () => {
  const b = run()
  b.sessions = []
  b.history = [span(t, t + 100), span(t + 99, t + 140), span(t + 140, t + 200), span(t + 201, t + 202)]
  for (const width of [150, 797, 1500, 6400]) {
    const { items, targets } = layout(row(b, t + 203), { from: t, to: t + 100000 }, width)
    assert.deepEqual(
      items.map(({ a, b }) => [a - t, b - t]),
      [
        [0, 200],
        [201, 202]
      ]
    )
    assert.equal(targets.length, 4)
  }
})
test('first and last pixel, live right edge and cross-midnight clipping preserve elapsed time', () => {
  const b = run()
  b.sessions = []
  const edge = midnightBJ(t),
    end = edge + 24 * HOUR
  b.history = [span(edge - 60000, edge + 8), span(end - 18, end + 100)]
  let r = row(b, end + 101)
  const g = layout(r, { from: edge, to: end }, 625)
  assert.equal(g.items[0].x, 0)
  assert.equal(g.items[1].x, 624)
  assert.equal(total(r.spans, edge, end), 26)
  r.spans = [{ ...span(t, t + 90), result: 'working', end: 0 }]
  const live = layout(r, { from: t - 100000, to: t + 90 }, 625)
  assert.equal(live.items[0].x, 624)
  assert.equal(live.items[0].w, 1)
  assert.equal(live.items[0].kind, 'working')
})

test('one track for nested, simultaneous, adjacent and disjoint intervals', () => {
  const b = run()
  b.sessions = []
  b.history = [
    [0, 80],
    [10, 20],
    [15, 50],
    [80, 100],
    [120, 220],
    [200, 275],
    [275, 280],
    [300, 301]
  ].map(([l, r]) => span(t + l, t + r))
  for (const width of [110, 625, 2500]) {
    const { items, targets } = layout(row(b, t + 400), { from: t, to: t + 10000 }, width)
    assert.deepEqual(
      items.map(({ a, b }) => [a - t, b - t]),
      [
        [0, 100],
        [120, 280],
        [300, 301]
      ]
    )
    assert.equal(targets.length, 8)
    assert.ok(items.every((s) => s.w >= 1 && s.x + s.w <= width))
  }
})
test('parallel work overrides waiting, live overrides past and color transitions have no fake gap', () => {
  const b = run()
  b.sessions = []
  b.history = [span(t + 5, t + 15), { ...span(t + 10, t + 20), end: 0, result: 'working' }]
  b.pauses = [{ ...span(t, t + 25), result: 'blocked' }]
  const r = row(b, t + 26)
  const { items, targets } = layout(r, { from: t, to: t + 25 }, 500)
  assert.deepEqual(
    items.map((x) => [x.kind, x.a - t, x.b - t]),
    [
      ['pause', 0, 5],
      ['finished', 5, 10],
      ['working', 10, 20],
      ['pause', 20, 25]
    ]
  )
  assert.equal(targets.length, 3)
  assert.deepEqual(
    items.map((x) => [x.startRadius, x.endRadius]),
    [
      [cap(100).x, 0],
      [0, 0],
      [0, 0],
      [0, cap(100).x]
    ]
  )
  assert.equal(r.today, 15)
})
test('rounded caps stay within the visible time range and do not change width', () => {
  const b = run()
  b.sessions = []
  b.history = [
    span(t - 10, t + 20),
    span(t + 21, t + 22),
    span(t + 23, t + 24),
    span(t + 25, t + 30),
    span(t + 60, t + 110)
  ]
  const { items } = layout(row(b, t + 110), { from: t, to: t + 100 }, 150)
  assert.deepEqual(
    items.map((s) => s.w),
    [30, 1.5, 1.5, 7.5, 60]
  )
  assert.deepEqual(
    items.map((s) => s.startRadius),
    [0, cap(1.5).x, cap(1.5).x, cap(7.5).x, cap(60).x]
  )
  assert.deepEqual(
    items.map((s) => s.endRadius),
    [cap(30).x, cap(1.5).x, cap(1.5).x, cap(7.5).x, 0]
  )
  assert.equal(items[0].x, 0)
  assert.equal(items[4].x + items[4].w, 150)
})
test('unmeasured ends, evidence gaps and interrupted observations count once in review', () => {
  const b = run()
  b.sessions = []
  b.history = [
    span(0, t + 1),
    span(0, t + 100),
    {
      ...span(t, t + 50),
      gaps: [
        [t + 5, t + 10],
        [t + 20, t + 25]
      ]
    },
    { ...span(0, t + 95), resume: t + 85, end: 0, result: 'lost' }
  ]
  const r = row(b, t + 110)
  const period = { from: t, to: t + 100 }
  assert.equal(incomplete(r, period).length, 3)
  const { items, targets } = layout(r, period, 625)
  assert.deepEqual(
    items.map((x) => [x.a - t, x.b - t]),
    [
      [0, 5],
      [10, 20],
      [25, 50],
      [85, 95]
    ]
  )
  assert.equal(targets.length, 4)
  assert.equal(total(r.spans, t, t + 100), 50)
})
test('another session covers only its own portion of a gap, never the rest', () => {
  const b = run()
  b.sessions = []
  b.history = [
    { ...span(t, t + 100), gaps: [[t + 15, t + 65]], waits: [[t + 70, t + 95]] },
    span(t + 20, t + 40)
  ]
  b.pauses = [{ ...span(t + 70, t + 95), result: 'waiting' }]
  const r = row(b, t + 110)
  const { items } = layout(r, { from: t + 3, to: t + 99 }, 110)
  assert.deepEqual(
    items.map((x) => [x.kind, x.a - t, x.b - t]),
    [
      ['finished', 3, 15],
      ['finished', 20, 40],
      ['finished', 65, 70],
      ['pause', 70, 95],
      ['finished', 95, 99]
    ]
  )
  assert.equal(
    items.filter((x) => x.kind !== 'pause').reduce((n, x) => n + x.b - x.a, 0),
    total(r.spans, t + 3, t + 99)
  )
})
test('confirmed active time counts as work without flagging an absent finish', () => {
  const b = run()
  const r = row(b, t + 500)
  const period = { from: t - 1, to: t + 500 }
  assert.equal(incomplete(r, period).length, 0)
  assert.equal(layout(r, period, 125).items[0].kind, 'working')
})

test('near 3h keeps all three measured hours left of a centered now at every scale', () => {
  const now = Date.parse('2026-12-16T15:31:06+08:00')
  for (const width of [110, 196, 254, 390, 625, 1250, 2500]) {
    const { period, display, dataWidth, pos, ticks } = timeScale('3', now, width)
    assert.deepEqual(period, { from: now - 3 * HOUR, to: now })
    assert.deepEqual(display, { from: period.from, to: now + 3 * HOUR })
    assert.equal(pos, 50)
    assert.equal(dataWidth, width / 2)
    assert.equal(ticks[0].label, '12:31')
    assert.equal(ticks.at(-1)?.label, '18:31')
    assert.ok(ticks.every((t) => t.x !== 50 && t.future === t.x > 50))
    const b = run()
    b.sessions = []
    b.history = [
      span(period.from - 500, period.from + 1),
      span(now - 2 * HOUR, now - HOUR),
      span(now - 1, now),
      span(now, now + 1),
      span(now + 1, now + HOUR),
      span(0, now + 1)
    ]
    const r = row(b, now)
    const { items, targets } = layout(r, period, dataWidth)
    assert.equal(items.length, 3)
    assert.equal(targets.length, 3)
    assert.equal(items[0].x, 0)
    assert.equal(items[0].w, 1)
    assert.ok(Math.abs(items[1].x - width / 6) < 1e-8)
    assert.ok(Math.abs(items[1].w - width / 6) < 1e-8)
    assert.equal(items[2].w, 1)
    assert.equal(items[2].x, dataWidth - 1)
    assert.equal(incomplete(r, period).length, 0)
    assert.equal(total(r.spans, period.from, period.to), HOUR + 2)
  }
})
test('three hours across Beijing midnight show past times and ignore future observations', () => {
  const now = Date.parse('2026-12-17T00:05:27+08:00')
  const { period, display, ticks, dataWidth } = timeScale('3', now, 625)
  assert.equal(dateBJ(period.from), '2026-12-16')
  assert.deepEqual(
    ticks.map((x) => x.label),
    ['21:05', '22:05', '23:05', '01:05', '02:05', '03:05']
  )
  assert.equal(display.to, now + 3 * HOUR)
  const b = run()
  b.sessions = []
  b.history = [
    span(period.from - HOUR, period.from),
    span(period.from, now + 500),
    span(now + 1, now + 500),
    span(0, now + 1)
  ]
  const r = row(b, now)
  const { items, targets } = layout(r, period, dataWidth)
  assert.equal(targets.length, 1)
  assert.equal(items[0].w, dataWidth)
  assert.equal(items[0].x, 0)
  assert.equal(items[0].b, now)
  assert.equal(total(r.spans, period.from, period.to), 3 * HOUR)
  assert.equal(r.today, 327000)
  const late = timeScale('3', Date.parse('2026-12-16T21:00:00+08:00'), 625)
  assert.equal(late.ticks.at(-1)?.label, '00:00')
})
test('6h reserves the future half without changing the six real hours, even across midnight', () => {
  const now = Date.parse('2026-12-17T01:15:15+08:00')
  const { period, display, pos, dataWidth, ticks } = timeScale('6', now, 625)
  assert.deepEqual(period, { from: now - 6 * HOUR, to: now })
  assert.deepEqual(display, { from: period.from, to: now + 6 * HOUR })
  assert.equal(pos, 50)
  assert.equal(dataWidth, 312.5)
  assert.deepEqual(
    ticks.map((x) => x.label),
    ['19:15', '21:15', '23:15', '03:15', '05:15', '07:15']
  )
  const b = run()
  b.sessions = []
  b.history = [span(period.from - HOUR, period.from + 1), span(now - 1, now + 2), span(now + 3, now + HOUR)]
  const r = row(b, now)
  const { items, targets } = layout(r, period, dataWidth)
  assert.equal(items.length, 2)
  assert.equal(targets.length, 2)
  assert.equal(items[0].a, period.from)
  assert.equal(items[1].b, now)
  assert.equal(total(r.spans, period.from, period.to), 2)
  assert.equal(probeTime(timeAt(display, 0), now), 'Yesterday 19:15:15')
  assert.equal(probeTime(timeAt(display, 0.5), now), '01:15:15')
  assert.equal(probeTime(timeAt(display, 1), now), 'Future 07:15:15')
  const late = Date.parse('2026-12-16T22:05:31+08:00')
  assert.equal(probeTime(timeAt(timeScale('6', late, 625).display, 1), late), 'Tomorrow Future 04:05:31')
})
test('readout uses the continuous Beijing scale, independently of drawn widths', () => {
  const now = Date.parse('2026-12-16T17:16:05+08:00')
  const { display } = timeScale('work', now, 625)
  assert.equal(probeTime(timeAt(display, (453.5 - 141) / 625), now), '14:00:00')
  assert.equal(probeTime(timeAt(display, (624 - 141) / 625), now), 'Future 17:16:24')
  assert.equal(timeAt(display, -1), display.from)
  assert.equal(timeAt(display, 2), display.to)
  assert.equal(probeTime(now + 23, now), '17:16:05')
})
test('rolling rulers do not change day and work scales', () => {
  for (const range of ['day', 'work'])
    for (const width of [110, 239, 625, 1230]) {
      const { period, display, dataWidth, ticks, pos } = timeScale(range, t, width)
      assert.deepEqual(period, windowFor(range, t))
      assert.deepEqual(display, period)
      assert.equal(dataWidth, width)
      assert.equal(pos, ((t - period.from) * 100) / (period.to - period.from))
      assert.deepEqual(
        ticks,
        marks(period, width).map((t) => ({ ...t, future: false }))
      )
    }
})

import { activity, hostName, PEER_OFFLINE_TTL, PEER_TTL, RETENTION, statusBarSummary } from './model.ts'
import { peerDelay } from './worker.ts'
import { checkPulse } from './native.ts'
import { attachWorkers, collectPage } from './source.ts'

const remoteHost = 'runtime:' + solo
const uid = testId(7)
const chat = (id: string, state: Signal['state'], at: number) => ({
  sid: id,
  pane: 'structured-agent-session-' + id + ':11',
  state,
  at,
  agent: 'codex',
  outcome: ''
})
function peerPage(state: Signal['state'] = 'done', at = t): NonNullable<Inputs['page']> {
  return {
    hosts: ['local', remoteHost],
    partial: false,
    omitted: [],
    rows: [
      {
        host: remoteHost,
        id: 'folder:peer',
        home: true,
        bot: 'Peer',
        group: '',
        agents: [chat(solo, state, at)]
      }
    ]
  }
}
test('saved environments supplement missing and omitted hosts and keep nested peers out of the sample', async () => {
  const localPage = peerPage()
  const missing = 'runtime:' + uid
  const omitted = testId(8)
  localPage.omitted.push('runtime:' + omitted)
  const env = input().page!
  env.rows.push(...peerPage().rows)
  env.outside = ['local', remoteHost].map((host) => ({
    ...chat(uid, 'working', t),
    host,
    workspace: 'outside'
  }))
  const before = structuredClone([localPage, env])
  const reads: string[] = []
  const page = await collectPage(
    async () => localPage,
    async () => [
      { id: solo, name: 'Existing' },
      { id: uid, name: '  Office  ' },
      { id: uid, name: '' },
      { id: omitted, name: ' ' }
    ],
    async (id) => {
      reads.push(id)
      if (id === omitted) return null
      return env
    }
  )
  assert.deepEqual(reads, [uid, omitted])
  assert.deepEqual(page.hosts, [...localPage.hosts, missing])
  assert.deepEqual(page.omitted, localPage.omitted)
  assert.deepEqual(page.knownPeers, [remoteHost, missing, 'runtime:' + omitted])
  assert.deepEqual(page.hostNames, { [remoteHost]: 'Existing', [missing]: 'Office' })
  assert.deepEqual(page.rows, [
    ...localPage.rows,
    ...env.rows.slice(0, 2).map((r) => ({ ...r, host: missing }))
  ])
  assert.deepEqual(page.outside, [{ ...env.outside[0], host: missing }])
  assert.deepEqual([localPage, env], before)
})
test('failed, partial, omitted and non-local environment pages leave healthy rows verified while retaining partial rows', async () => {
  const ids = [1, 2, 3, 4, 5].map(testId)
  const page = await collectPage(
    async () => input().page!,
    async () => ids.map((id) => ({ id, name: '' })),
    async (id) => {
      const env = input().page!
      if (id === ids[0]) throw Error('offline')
      if (id === ids[1]) env.partial = true
      if (id === ids[2]) env.omitted.push('local')
      if (id === ids[3]) env.hosts = ['nested']
      return env
    }
  )
  assert.equal(page.partial, false)
  assert.deepEqual(page.hosts, ['local', 'runtime:' + ids[1], 'runtime:' + ids[4]])
  assert.deepEqual(page.partialHosts, ['runtime:' + ids[1]])
  assert.deepEqual(
    page.omitted,
    [ids[0], ids[2], ids[3]].map((id) => 'runtime:' + id)
  )
  const sample = assemble({ ...input(), page }, t)
  assert.equal(sample.bots.length, 6)
  assert.ok(sample.bots.filter((bot) => bot.host === 'runtime:' + ids[4]).every((bot) => bot.ok))
  assert.ok(sample.bots.filter((bot) => bot.host === 'runtime:' + ids[1]).every((bot) => !bot.ok))
  assert.ok(sample.signals.some((sig) => sig.bot.startsWith('runtime:' + ids[1] + '/')))
  assert.deepEqual(sample.warnings, ['工作区列表已截断', '3 台主机未覆盖'])
})
test('only confirmed unpairing retires the roster and freezes sessions without dropping history', async () => {
  const b = empty()
  local(b, [], t)
  const active = peerPage('working')
  active.rows.push({ host: remoteHost, id: 'g', home: false, bot: '', group: 'Group', agents: [] })
  active.hostNames = { [remoteHost]: 'Old name' }
  syncPeers(b, active, t)
  const session = b.sessions.find((s) => s.bot.startsWith(remoteHost + '/'))!
  const history = { ...span(t - 200, t - 100), bot: session.bot }
  b.history.push(history)
  const localOnly = async () => input().page!
  const unsupported = await collectPage(localOnly, async () => null, localOnly)
  assert.equal(unsupported.knownPeers, undefined)
  syncPeers(b, unsupported, t + 1)
  assert.ok(b.remoteWarnings?.includes('配对主机未覆盖'))
  assert.equal(b.hostNames?.[remoteHost], 'Old name')
  const offline = await collectPage(
    localOnly,
    async () => [{ id: solo, name: 'Office' }],
    async () => null
  )
  syncPeers(b, offline, t + 2)
  assert.equal(b.bots.find((bot) => bot.host === remoteHost)?.ok, false)
  assert.ok(b.groups.some((g) => g.host === remoteHost))
  assert.ok(b.remoteWarnings?.includes('配对主机未覆盖'))
  assert.equal(b.hostNames?.[remoteHost], 'Office')
  assert.ok(!session.absent)

  // A successful empty inventory differs from an unavailable host list.
  syncPeers(b, active, t + 3)
  assert.equal(session.lost, false)
  const unpaired = await collectPage(localOnly, async () => [], localOnly)
  const previous = structuredClone(b.history)
  syncPeers(b, unpaired, t + 4)
  assert.ok(b.bots.length && b.bots.every((bot) => bot.host === 'local'))
  assert.ok(b.groups.every((g) => g.host === 'local'))
  assert.deepEqual(b.remoteWarnings, [])
  assert.equal(b.hostNames, undefined)
  assert.equal(b.peerSeenAt?.[remoteHost], undefined)
  assert.ok(b.sessions.includes(session) && session.lost && session.absent)
  assert.equal(session.seen, t + 3)
  assert.deepEqual(b.history, previous)
  assert.ok(b.history.includes(history))
  syncPeers(b, unpaired, t + 4 + RETENTION)
  assert.ok(!b.sessions.includes(session) && !b.history.includes(history))
})
test('re-pairing the same workspace keeps the old session separate from the new environment', () => {
  const b = empty()
  local(b, [], t)
  const page = peerPage('working')
  syncPeers(b, { ...page, knownPeers: [remoteHost], hostNames: { [remoteHost]: 'Old' } }, t)
  const replacement = 'runtime:' + uid
  const current = {
    ...page,
    hosts: ['local', replacement],
    knownPeers: [replacement],
    hostNames: { [replacement]: 'New' },
    rows: page.rows.map((r) => ({ ...r, host: replacement }))
  }
  syncPeers(b, current, t + 10)
  assert.deepEqual(b.hostNames, current.hostNames)
  assert.deepEqual(b.remoteWarnings, [])
  assert.ok(!b.bots.some((bot) => bot.host === remoteHost))
  const old = b.sessions.find((s) => s.bot.startsWith(remoteHost + '/'))
  assert.ok(old?.lost && old.absent && old.seen === t)
  assert.equal(statusBarSummary(b, t + 10).short, '1 active')
  // Host inventory and worktree scope can change between the two commands.
  syncPeers(b, { ...current, knownPeers: [] }, t + 20)
  assert.equal(b.sessions.find((s) => s.bot.startsWith(replacement + '/'))?.seen, t + 20)
  syncPeers(b, { ...input().page!, knownPeers: [], omitted: [replacement] }, t + 30)
  assert.equal(b.bots.find((bot) => bot.host === replacement)?.ok, false)
})
test('paired host labels trim, truncate and fall back to the short id', () => {
  assert.equal(hostName('local', { local: 'Another' }), 'Local')
  assert.equal(hostName(remoteHost, { [remoteHost]: ' Office ' }), 'Paired · Office')
  assert.equal(hostName(remoteHost, { [remoteHost]: '字'.repeat(40) }), 'Paired · ' + '字'.repeat(32))
  assert.equal(hostName(remoteHost, { [remoteHost]: ' ' }), 'Paired · ' + solo.slice(0, 8))
  assert.equal(hostName(remoteHost), 'Paired · ' + solo.slice(0, 8))
})
const summaryOf = (b: Book, n: number) =>
  activity(
    b,
    b.bots.map((x) => describe(b, x, '', n)),
    n
  )

const afterTimeout = t + PEER_OFFLINE_TTL + 1
function disconnected(now = afterTimeout) {
  const b = empty()
  local(b, [], t)
  syncPeers(b, peerPage(), t)
  local(b, [], now)
  syncPeers(b, { ...peerPage(), hosts: ['local'], rows: [] }, now)
  return b
}
test('local status bar ignores paired warnings and pending reads but keeps local failures', () => {
  const now = t + 100
  const b = disconnected(now)
  const localBar = () => statusBarSummary(b, now, { host: 'local', pending: true })
  assert.equal(statusBarSummary(b, now).short, 'Unverified')
  assert.equal(localBar().short, '0 active')
  assert.equal(localBar().warning, false)
  local(b, [native()], now)
  assert.equal(localBar().short, '1 active')
  assert.equal(statusBarSummary(b, now, { host: 'local', failed: true }).warning, true)
  b.dispatchIssue = true
  assert.equal(localBar().short, '≥1 active')
  b.dispatchIssue = false
  b.localWarnings = ['本机群成员名册未同步']
  assert.equal(localBar().warning, true)
})
test('explicit paired status bar keeps an offline host, excludes local issues and accepts group-only hosts', () => {
  const b = disconnected()
  const bar = () => statusBarSummary(b, afterTimeout, { host: remoteHost })
  local(b, [native(afterTimeout)], afterTimeout)
  assert.equal(bar().short, 'Unverified')
  assert.equal(bar().offlineCount, 0)
  assert.equal(bar().total, 1)
  b.dispatchIssue = true
  b.localWarnings = ['本机轮次同步中断，等待重试']
  syncPeers(b, peerPage('waiting', afterTimeout), afterTimeout)
  assert.equal(bar().short, '0 active')
  assert.equal(bar().waiting, 1)
  assert.equal(bar().warning, false)
  b.groups.push({ id: 'other/g', host: 'other', name: '另一组', complete: false, members: [] })
  const groupOnly = statusBarSummary(b, afterTimeout, { host: 'other' })
  assert.equal(groupOnly.host, 'other')
  assert.equal(groupOnly.total, 0)
})
test('global status bar excludes a peer only after ten minutes, including during a new poll', () => {
  assert.equal(PEER_OFFLINE_TTL, 600_000)
  const b = disconnected(afterTimeout - 1)
  assert.equal(statusBarSummary(b, afterTimeout - 1).offlineCount, 0)
  const before = JSON.stringify(b)
  for (const host of ['', 'removed']) {
    const bar = statusBarSummary(b, afterTimeout, { host, pending: true })
    assert.equal(bar.offlineCount, 1)
    assert.equal(bar.total, 2)
    assert.equal(bar.short, '0 active')
    assert.equal(bar.warning, false)
  }
  assert.equal(JSON.stringify(b), before)
  assert.equal(summaryOf(b, afterTimeout).short, 'Unverified')
  local(b, [native(afterTimeout)], afterTimeout)
  assert.equal(statusBarSummary(b, afterTimeout).short, '1 active')
  b.dispatchIssue = true
  assert.equal(statusBarSummary(b, afterTimeout).warning, true)
  b.dispatchIssue = false
  syncPeers(b, peerPage('working', afterTimeout), afterTimeout)
  assert.equal(b.peerSeenAt?.[remoteHost], afterTimeout)
  assert.equal(statusBarSummary(b, afterTimeout).offlineCount, 0)
  assert.equal(statusBarSummary(b, afterTimeout).short, '2 active')
})
test('status bar handles old ledgers, missing or future verification times and remote-only rosters', () => {
  const b = disconnected()
  const count = (pending = false) => statusBarSummary(b, afterTimeout, { pending }).offlineCount
  delete b.peerSeenAt
  assert.equal(count(true), 1)
  b.remoteAt = afterTimeout
  assert.equal(count(), 0)
  delete b.remoteAt
  assert.equal(count(true), 0)
  assert.equal(count(), 1)
  b.peerSeenAt = { [remoteHost]: afterTimeout + 1 }
  assert.equal(count(), 0)
  b.peerSeenAt[remoteHost] = t
  b.native = false
  assert.equal(count(), 0)
  b.native = true
  b.bots = b.bots.filter((bot) => bot.host !== 'local')
  assert.equal(count(), 0)
  assert.equal(statusBarSummary(b, afterTimeout).short, 'Unverified')
})
test('status bar retains verified peers and recent session or live-only evidence through their TTLs', () => {
  const b = disconnected()
  const peer = b.bots.find((bot) => bot.host === remoteHost)!
  const bar = () => statusBarSummary(b, afterTimeout)
  peer.ok = true
  assert.equal(bar().offlineCount, 0)
  peer.ok = false
  const seen = afterTimeout - PEER_TTL
  const s = { ...signal('blocked', seen), bot: peer.id, lost: false, since: seen, seen }
  b.sessions = [s]
  assert.equal(bar().waiting, 1)
  assert.equal(bar().offlineCount, 0)
  s.lost = true
  assert.equal(bar().offlineCount, 1)
  s.lost = false
  s.seen--
  assert.equal(bar().offlineCount, 1)
  b.liveOnly = [{ ...a, bot: peer.id, seen: afterTimeout - 30_000 }]
  assert.equal(bar().active, 1)
  assert.equal(bar().offlineCount, 0)
  b.liveOnly[0].seen--
  assert.equal(bar().offlineCount, 1)
})
test('multi-peer status bar uses the oldest included verification and preserves real remote warnings', () => {
  const b = disconnected()
  const page = peerPage('working', afterTimeout)
  page.hosts = ['local', 'online']
  page.rows[0].host = 'online'
  syncPeers(b, page, afterTimeout)
  assert.equal(b.remoteAt, t)
  assert.deepEqual(b.peerSeenAt, { [remoteHost]: t, online: afterTimeout })
  assert.deepEqual(b.remoteWarnings, ['配对主机未覆盖'])
  const bar = () => statusBarSummary(b, afterTimeout)
  assert.equal(bar().offlineCount, 1)
  assert.equal(bar().short, '1 active')
  assert.equal(bar().warning, false)
  assert.equal(statusBarSummary(b, afterTimeout, { host: 'online' }).warning, false)
  for (const warning of ['工作区列表已截断', '配对端状态不可用']) {
    b.remoteWarnings = ['配对主机未覆盖', warning]
    assert.equal(bar().short, '≥1 active')
    assert.equal(bar().warning, true)
  }
  b.remoteWarnings = ['配对主机未覆盖']
  b.bots.push({ ...b.bots[0], id: 'second/b', host: 'second', ok: true })
  b.peerSeenAt!.second = afterTimeout - 30_001
  assert.equal(bar().short, '≥1 active')
  b.peerSeenAt!.second++
  assert.equal(bar().short, '1 active')
})
test('per-host peer verification skips partial and omitted pages and prunes vanished hosts', () => {
  const b = empty()
  local(b, [], t)
  syncPeers(b, peerPage(), t)
  b.peerSeenAt!.gone = t
  syncPeers(b, { ...peerPage(), partial: true }, t + 1)
  syncPeers(b, { ...peerPage(), omitted: [remoteHost] }, t + 2)
  assert.deepEqual(b.peerSeenAt, { [remoteHost]: t })
  syncPeers(b, { ...peerPage(), omitted: ['other'] }, t + 3)
  assert.deepEqual(b.peerSeenAt, { [remoteHost]: t + 3 })
  assert.equal(b.remoteAt, t)
})

test('sidebar host distinguishes all hosts from an unreadable selection', () => {
  assert.equal(sidebarHost(null), '')
  assert.equal(sidebarHost('["local"]'), 'local')
  assert.equal(sidebarHost(JSON.stringify([remoteHost])), remoteHost)
  assert.equal(sidebarHost(JSON.stringify([solo])), remoteHost)
  assert.equal(sidebarHost([remoteHost]), remoteHost)
  for (const raw of ['[]', ['local', remoteHost], '["ssh:foo"]', '["other"]'])
    assert.equal(sidebarHost(raw), '')
  for (const raw of [undefined, 'null', '"local"', '["local"', '{}', '[1]', ['local', false]])
    assert.equal(sidebarHost(raw), null)
})

const defaults = { search: '', folder: '', group: '', host: '', state: 'all', sort: 'state' }
const scoped = { search: 'dev', folder: 'first', group: a.group, host: '', state: 'working', sort: 'name' }
async function sidebarWorker(sidebar: () => Promise<string | null>, host = mockHost()) {
  let stop: () => Promise<void>
  let save!: (filters: typeof defaults) => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        save = (filters) => orca.storage.set('panel.filters', filters)
        const data = input()
        const page = peerPage('working')
        page.rows.push(...data.page!.rows)
        stop = start(
          orca,
          async () => ({ ...data, page }),
          () => t,
          0,
          undefined,
          undefined,
          sidebar
        )
      },
      deactivate() {
        return stop()
      }
    },
    { host }
  )
  const read = () => worker.request('attendance.read')
  await read()
  return {
    worker,
    host,
    save,
    read,
    async open() {
      await worker.request('attendance.snapshot', { refresh: false, open: true })
      await read()
    },
    filters: () => host.data().storage['panel.filters'],
    baseline: () => host.data().storage['panel.sidebarHost'],
    bar: () => (host.callsOf('statusBar.update').at(-1) as { tooltip: string }).tooltip,
    writes: (key: string) =>
      host.callsOf('storage.set').filter((p) => (p as { key: string }).key === key).length
  }
}
test('frame snapshots switch worker language without ledger or filter writes', async () => {
  const s = await sidebarWorker(async () => 'local')
  try {
    const before = s.host.data().storage
    const saves = s.host.callsOf('storage.set').length
    let stamp = 0
    const setLanguage = (locale: string, localeAt = ++stamp) =>
      s.worker.request('attendance.snapshot', { refresh: false, locale, localeAt })
    assert.match(s.bar(), /Local · 2 bots/)
    await setLanguage('ZH_Hant_cn')
    assert.match(s.bar(), /開啟 Bot 工作面板獨立工作區 · 本機 · 2 個 Bot/)
    await setLanguage('zh')
    assert.match(s.bar(), /本机 · 2 个 Bot/)
    await setLanguage('fr')
    assert.match(s.bar(), /Local · 2 bots/)
    await Promise.all([setLanguage('zh-TW'), setLanguage('en')])
    const bars = s.host.callsOf('statusBar.update').length
    await setLanguage('en', 10)
    await setLanguage('zh', 9)
    await setLanguage('zh-Hant', 10)
    await s.worker.request('attendance.snapshot', { refresh: false, locale: 'zh' })
    assert.equal(s.host.callsOf('statusBar.update').length, bars)
    assert.match(s.bar(), /Local · 2 bots/)
    assert.deepEqual(s.host.data().storage, before)
    assert.equal(s.host.callsOf('storage.set').length, saves)
  } finally {
    await s.worker.deactivate()
  }
})

test('first sidebar observation preserves existing panel filters and records the independent baseline', async () => {
  const saved = { ...defaults, host: remoteHost }
  const s = await sidebarWorker(async () => 'local', mockHost({ storage: { 'panel.filters': saved } }))
  try {
    assert.equal(s.baseline(), 'local')
    assert.deepEqual(s.filters(), saved)
    assert.equal(s.writes('panel.filters'), 0)
    assert.match(s.bar(), /Paired · 00000000 · 1 bot/)
  } finally {
    await s.worker.deactivate()
  }
})
test('first startup seeds a missing panel preference only for a specific sidebar host', async () => {
  for (const host of ['local', '']) {
    const s = await sidebarWorker(async () => host)
    try {
      assert.equal(s.baseline(), host)
      assert.equal(s.writes('panel.filters'), host ? 1 : 0)
      if (host) {
        assert.deepEqual(s.filters(), { ...defaults, host })
        assert.equal(s.bar().includes('Blocked'), false)
        assert.match(s.bar(), /Local · 2 bots · 0 unverified/)
      }
    } finally {
      await s.worker.deactivate()
    }
  }
})
test('only a sidebar change updates filters, preserves compatible groups and scopes the status bar', async () => {
  let left = ''
  const s = await sidebarWorker(async () => left, mockHost({ storage: { 'panel.filters': scoped } }))
  try {
    const posts = s.worker.posts.length
    const saves = s.writes('attendance.v1')
    left = 'local'
    await s.open()
    assert.deepEqual(s.filters(), { ...scoped, host: left })
    assert.equal(s.bar().includes('Blocked'), false)
    assert.match(s.bar(), /Local · 2 bots · 0 unverified/)
    left = remoteHost
    await s.open()
    assert.deepEqual(s.filters(), { ...scoped, host: left, group: '' })
    assert.match(s.bar(), /Paired · 00000000 · 1 bot/)
    left = ''
    await s.open()
    assert.deepEqual(s.filters(), { ...scoped, group: '' })
    assert.match(s.bar(), /dashboard · 3 bots/)
    assert.equal(s.baseline(), '')
    assert.equal(s.writes('panel.filters'), 3)
    assert.equal(s.writes('panel.sidebarHost'), 4)
    assert.equal(s.writes('attendance.v1'), saves)
    assert.equal(s.worker.posts.length, posts)
    assert.deepEqual(s.worker.refusals, [])
  } finally {
    await s.worker.deactivate()
  }
})
test('sidebar sync normalizes legacy waiting state filter to all', async () => {
  let left = ''
  const legacy = { ...defaults, state: 'waiting' }
  const s = await sidebarWorker(async () => left, mockHost({ storage: { 'panel.filters': legacy } }))
  try {
    left = 'local'
    await s.open()
    assert.deepEqual(s.filters(), { ...defaults, host: 'local', state: 'all' })
  } finally {
    await s.worker.deactivate()
  }
})
test('panel edits and reset survive repeated opens until the sidebar changes again', async () => {
  let left = 'local'
  const s = await sidebarWorker(async () => left)
  try {
    for (const filters of [{ ...defaults, host: remoteHost }, defaults]) {
      await s.save(filters)
      await s.open()
      await s.open()
      assert.deepEqual(s.filters(), filters)
      assert.equal(s.baseline(), left)
    }
    assert.equal(s.writes('panel.filters'), 3)
    assert.equal(s.writes('panel.sidebarHost'), 1)
    left = remoteHost
    await s.open()
    assert.deepEqual(s.filters(), { ...defaults, host: remoteHost })
    assert.match(s.bar(), /Paired · 00000000/)
  } finally {
    await s.worker.deactivate()
  }
})
test('failed sidebar reads are inert and a late first observation only establishes the baseline', async () => {
  let left: string | null = null
  const s = await sidebarWorker(async () => {
    if (left === 'error') throw Error('unavailable')
    return left
  })
  try {
    assert.equal(s.writes('panel.sidebarHost'), 0)
    left = 'local'
    await s.open()
    assert.equal(s.baseline(), left)
    assert.equal(s.writes('panel.filters'), 0)
    await s.save(scoped)
    for (left of [null, 'error', 'local']) {
      await s.open()
      assert.equal(s.baseline(), 'local')
      assert.deepEqual(s.filters(), scoped)
    }
    assert.equal(s.writes('panel.sidebarHost'), 1)
    assert.equal(s.writes('panel.filters'), 1)
    assert.deepEqual((await s.read()).warnings, [])
  } finally {
    await s.worker.deactivate()
  }
})
test('restart honors panel overrides unless the sidebar changed while the worker was stopped', async () => {
  const host = mockHost()
  const first = await sidebarWorker(async () => 'local', host)
  await first.save(scoped)
  await first.worker.deactivate()
  const same = await sidebarWorker(async () => 'local', host)
  try {
    assert.deepEqual(same.filters(), scoped)
    assert.equal(same.baseline(), 'local')
  } finally {
    await same.worker.deactivate()
  }
  const changed = await sidebarWorker(async () => remoteHost, host)
  try {
    assert.equal(changed.baseline(), remoteHost)
    assert.deepEqual(changed.filters(), { ...scoped, host: remoteHost, group: '' })
    assert.match(changed.bar(), /Paired · 00000000/)
  } finally {
    await changed.worker.deactivate()
  }
})
test('concurrent panel opens share a slow sidebar read and catch up once without blocking snapshots', async () => {
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const s = await sidebarWorker(async () => {
    const n = ++calls
    if (n === 2) await gate
    return n <= 2 ? '' : remoteHost
  })
  try {
    await Promise.all([s.open(), s.open(), s.open()])
    assert.equal(calls, 2)
    assert.equal(s.writes('panel.filters'), 0)
    release()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await s.read()
    assert.equal(calls, 3)
    assert.equal(s.writes('panel.filters'), 1)
    assert.deepEqual(s.filters(), { ...defaults, host: remoteHost })
  } finally {
    release()
    await s.worker.deactivate()
  }
})
test('a sidebar read completing after deactivation cannot change the baseline or panel', async () => {
  let release!: (host: string) => void
  const gate = new Promise<string>((resolve) => (release = resolve))
  let first = true
  const s = await sidebarWorker(async () => {
    if (!first) return gate
    first = false
    return ''
  })
  await s.open()
  await s.worker.deactivate()
  release('local')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(s.baseline(), '')
  assert.equal(s.writes('panel.filters'), 0)
})

import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

// source.ts captures the data directory at import time. Load fresh modules for
// each temporary profile and restore env before starting any worker.
async function loadProfileModules(home: string, dataDir: string) {
  for (const file of [
    'source.ts', 'worker.ts', 'model.ts', 'native.ts', 'entry.ts', 'update.ts', 'i18n.ts', 'locales.ts',
    'workflow-worker.ts', 'workflow-server.ts', 'workflow-data.ts', 'workflow-trace.ts', 'workflow-evidence.ts', 'workflow-model.ts'
  ])
    await copyFile(new URL(file, import.meta.url), join(home, file))
  const prevHome = process.env.HOME
  const prevProfile = process.env.USERPROFILE
  const prevData = process.env.ORCA_USER_DATA_PATH
  try {
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.ORCA_USER_DATA_PATH = dataDir
    const source: typeof import('./source.ts') = await import(pathToFileURL(join(home, 'source.ts')).href)
    const worker: typeof import('./worker.ts') = await import(pathToFileURL(join(home, 'worker.ts')).href)
    return { source, worker, home }
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevProfile
    if (prevData === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = prevData
  }
}

async function withProfile(
  check: (db: DatabaseSync, file: string, modules: Awaited<ReturnType<typeof loadProfileModules>>) => Promise<void>
) {
  const home = await mkdtemp(join(tmpdir(), 'attendance-test-'))
  try {
    const root = orcaDataDir({}, home, process.platform)
    const profile = join(root, 'profiles', 'sample')
    await mkdir(profile, { recursive: true })
    await writeFile(join(root, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: 'sample' }))
    const file = join(profile, 'profile-state.db')
    const modules = await loadProfileModules(home, root)
    assert.equal(await modules.source.profileStateFile(), file)
    const db = new DatabaseSync(file)
    try {
      db.exec('CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY, payload TEXT)')
      await check(db, file, modules)
    } finally {
      db.close()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test('sidebar folders distinguish SQL NULL from invalid data and project only safe fields', () => {
  assert.deepEqual(parseBotFolders(null), [])
  assert.deepEqual(parseBotFolders('{"folders":[]}'), [])
  for (const bad of [undefined, '{', 'null', 1, [], {}, { folders: {} }])
    assert.equal(parseBotFolders(bad), null)
  const result = parseBotFolders(
    JSON.stringify({
      folders: [
        null,
        { id: '', name: 'Missing' },
        { id: 'a', name: '  ' },
        { id: 'x'.repeat(257), name: 'Long' },
        {
          id: 'a',
          name: '  Test \n  Folder  ',
          color: '#3b82F6',
          folded: true,
          icon: { name: 'Folder' },
          keys: [
            a.bot,
            a.bot,
            a.group,
            solo + '/p',
            remoteHost + '/p',
            'runtime:env%3A1/path/b',
            'remote/b',
            'runtime:/p',
            'runtime:bad host/p',
            '/p',
            'local/',
            'local',
            'local/a\u0000b',
            'local/a\n',
            'local/' + 'x'.repeat(251),
            '',
            7,
            null
          ]
        },
        { id: 'a', name: 'Duplicate', keys: ['local/other'] },
        { id: 'b', name: 'Blank', color: 'red;background:url(test)', folded: 'true', keys: 'local/b' },
        { id: 'c', name: 'x'.repeat(110), color: '#AbC', folded: false }
      ]
    })
  )
  assert.deepEqual(result, [
    {
      id: 'a',
      name: 'Test Folder',
      color: '#3b82F6',
      folded: true,
      keys: [a.bot, a.group, remoteHost + '/p', 'runtime:env%3A1/path/b']
    },
    { id: 'b', name: 'Blank', keys: [] },
    { id: 'c', name: 'x'.repeat(100), color: '#AbC', folded: false, keys: [] }
  ])
})

test('folder limits count distinct keys per folder against a shared budget', () => {
  const keys = Array.from({ length: 1200 }, (_, i) => 'local/' + i)
  const folders = Array.from({ length: 105 }, (_, i) => ({
    id: String(i),
    name: 'Folder',
    keys: [keys[0], ...keys]
  }))
  const parsed = parseBotFolders({ folders })!
  assert.equal(parsed.length, 100)
  assert.deepEqual(parsed[0].keys, keys)
  assert.deepEqual(parsed[1].keys, keys.slice(0, 800))
  assert.ok(parsed.slice(2).every((f) => !f.keys.length))
})

test('folders read only the active UI document and preserve failed reads', async () => {
  await withProfile(async (db, _file, { source }) => {
    const put = db.prepare('INSERT OR REPLACE INTO profile_state_documents VALUES (?, ?)')
    const folders = [{ id: 'work', name: 'Work', keys: [a.bot] }]
    put.run('other', JSON.stringify({ botSidebarFolders: { folders } }))
    assert.deepEqual(await source.readBotFolders(), [])
    put.run('ui', '{}')
    assert.deepEqual(await source.readBotFolders(), [])
    put.run('ui', JSON.stringify({ botSidebarFolders: { folders } }))
    assert.deepEqual(await source.readBotFolders(), folders)
    const read = source.localReader()
    assert.deepEqual((await read(true)).folders, folders)
    put.run('ui', JSON.stringify({ botSidebarFolders: { folders: [] } }))
    assert.deepEqual((await read(false, true)).folders, [])
    put.run('ui', JSON.stringify({ botSidebarFolders: { folders: false } }))
    assert.equal(await source.readBotFolders(), null)
    put.run('ui', '{')
    assert.equal(await source.readBotFolders(), null)
  })
})

test('folder changes survive turn failures, absent samples and restore, while empty lists clear them', async () => {
  const book = empty()
  const folders = [{ id: 'work', name: 'Work', keys: [a.group] }]
  apply(book, assemble({ ...input(), folders }, t), t)
  assert.deepEqual(book.folders, folders)
  apply(book, assemble({ ...input(), folders: null }, t + 1), t + 1)
  assert.deepEqual(book.folders, folders)
  apply(book, assemble({ ...input(), folders: [] }, t + 2), t + 2)
  assert.deepEqual(book.folders, [])
  syncLocal(book, { ...input(), folders, turns: null }, t + 3)
  assert.deepEqual(book.folders, folders)
  syncLocal(book, { ...input(), folders: null }, t + 4)
  assert.deepEqual(book.folders, folders)
  syncLocal(book, { ...input(), folders: [] }, t + 5)
  assert.deepEqual(book.folders, [])
  const { deflateRawSync } = await import('node:zlib')
  const encoded = deflateRawSync(JSON.stringify({ ...book, folders: {} })).toString('base64')
  assert.equal(restore(encoded).folders, undefined)
})

test('folder-only changes immediately publish and persist even within a single heartbeat', async () => {
  const host = mockHost()
  let folders: BotFolder[] = []
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({ ...input(), folders }),
          () => t,
          0
        )
      },
      deactivate: () => stop()
    },
    { host }
  )
  try {
    await worker.request('attendance.read')
    const one = { id: 'one', name: 'First', keys: [a.bot] }
    const two = { id: 'two', name: 'Second', keys: [a.group] }
    for (const next of [
      [one, two],
      [two, one],
      [two, { ...one, name: 'New' }],
      [two, { ...one, name: 'New', keys: [] }],
      []
    ]) {
      const before = worker.posts.length
      folders = next
      assert.deepEqual((await worker.request('attendance.refresh')).folders, next)
      assert.equal(worker.posts.length, before + 1)
      assert.deepEqual(restore(host.data().storage['attendance.v1']).folders, next)
      await worker.request('attendance.refresh')
      assert.equal(worker.posts.length, before + 1)
    }
  } finally {
    await worker.deactivate()
  }
})

test('sidebar reads only committed UI selections from an isolated SQLite WAL', async () => {
  await withProfile(async (db, file, { source }) => {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    const put = db.prepare('INSERT OR REPLACE INTO profile_state_documents VALUES (?, ?)')
    put.run('other', JSON.stringify({ botsVisibleHostIds: ['local'] }))
    assert.equal(await source.readSidebarHost(), null)
    put.run('ui', JSON.stringify({ botsVisibleHostIds: [solo] }))
    assert.ok((await stat(file + '-wal')).size > 0)
    db.exec('BEGIN')
    put.run('ui', JSON.stringify({ botsVisibleHostIds: null }))
    assert.equal(await source.readSidebarHost(), remoteHost)
    db.exec('COMMIT')
    assert.equal(await source.readSidebarHost(), '')
    put.run('ui', '{')
    assert.equal(await source.readSidebarHost(), null)
  })
})

for (const mode of ['DELETE', 'WAL']) {
  test('sidebar watcher follows SQLite changes without a panel open and stops on deactivation: ' + mode, async () => {
    await withProfile(async (db, file, { source, worker }) => {
      db.exec('PRAGMA journal_mode=' + mode + '; PRAGMA wal_autocheckpoint=0')
      const put = db.prepare("INSERT OR REPLACE INTO profile_state_documents VALUES ('ui', ?)")
      put.run(JSON.stringify({ botsVisibleHostIds: ['local'] }))
      const host = mockHost()
      let reads = 0
      let stop!: () => Promise<void>
      const mounted = await mountWorker(
        {
          default(orca) {
            stop = worker.start(
              orca,
              async (force, profileChanged) => ({
                ...input(),
                folders: force || profileChanged ? await source.readBotFolders() : undefined
              }),
              () => t,
              30_000,
              undefined,
              undefined,
              () => {
                reads++
                return source.readSidebarHost()
              }
            )
          },
          deactivate: () => stop()
        },
        { host }
      )
      const filters = () => host.data().storage['panel.filters']
      try {
        await mounted.request('attendance.read')
        assert.deepEqual(filters(), { ...defaults, host: 'local' })
        const before = await stat(file)
        const original = [{ id: 'first', name: 'Original', keys: [a.bot] }]
        put.run(JSON.stringify({ botsVisibleHostIds: [remoteHost], botSidebarFolders: { folders: original } }))
        const deadline = Date.now() + 6000
        while (Date.now() < deadline) {
          const snapshot = await mounted.request('attendance.read')
          if (host.data().storage['panel.sidebarHost'] === remoteHost && snapshot.folders?.length) break
          await delay(50)
        }
        assert.deepEqual((await mounted.request('attendance.read')).folders, original)
        assert.deepEqual(filters(), { ...defaults, host: remoteHost })
        // Folder-only writes must trigger a read even with no unread replies or host change.
        const folders = [{ id: 'first', name: 'First', keys: [a.bot] }]
        put.run(JSON.stringify({ botsVisibleHostIds: [remoteHost], botSidebarFolders: { folders } }))
        const until = Date.now() + 6000
        while ((await mounted.request('attendance.read')).folders?.[0]?.name !== 'First' && Date.now() < until)
          await delay(50)
        assert.deepEqual((await mounted.request('attendance.read')).folders, folders)
        if (mode === 'WAL') assert.equal((await stat(file)).mtimeMs, before.mtimeMs)
      } finally {
        await mounted.deactivate()
      }
      const stopped = reads
      put.run(JSON.stringify({ botsVisibleHostIds: [] }))
      await delay(1500)
      assert.equal(reads, stopped)
      assert.deepEqual(filters(), { ...defaults, host: remoteHost })
    })
  })
}

test('worker follows the stored host on startup and changes only the status bar on filter edits', async () => {
  const host = mockHost({ storage: { 'panel.filters': { host: 'local' } } })
  let now = t + 100
  let page = peerPage('working')
  let stop: () => Promise<void>
  let save!: (value: { host: string; search?: string } | null) => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        save = (value) => orca.storage.set('panel.filters', value)
        stop = start(
          orca,
          async () => ({ ...input(), turns: [{ ...native(), activity: now }] }),
          () => now,
          0,
          async () => page
        )
      },
      deactivate() {
        return stop()
      }
    },
    { host }
  )
  const bars = () => host.callsOf('statusBar.update') as { text: string; tooltip: string; tone: string }[]
  const last = () => bars().at(-1)!
  const writes = () =>
    host.callsOf('storage.set').filter((p) => (p as { key: string }).key === 'attendance.v1')
  try {
    await worker.request('attendance.refresh')
    assert.equal(bars()[0].text, 'Dashboard · 1 active')
    assert.match(last().tooltip, /Local · 2 bots/)
    assert.equal(last().tone, 'success')
    const saved = writes().length
    const posts = worker.posts.length
    assert.ok(saved && posts)
    assert.equal(restore(host.data().storage['attendance.v1']).peerSeenAt?.[remoteHost], t + 100)
    await save({ host: remoteHost, search: 'irrelevant' })
    await worker.request('attendance.read')
    assert.match(last().tooltip, /Paired · 00000000 · 1 bot/)
    assert.equal(last().text, 'Dashboard · 1 active')
    const count = bars().length
    await save({ host: remoteHost, search: 'changed' })
    await worker.request('attendance.read')
    assert.equal(bars().length, count)
    await save(null)
    await worker.request('attendance.read')
    assert.equal(last().text, 'Dashboard · 2 active')
    assert.equal(writes().length, saved)
    assert.equal(worker.posts.length, posts)

    page.hostNames = { [remoteHost]: 'Office' }
    await worker.request('attendance.refresh')
    assert.equal(restore(host.data().storage['attendance.v1']).hostNames?.[remoteHost], 'Office')
    await save({ host: remoteHost })
    await worker.request('attendance.read')
    assert.match(last().tooltip, /Paired · Office · 1 bot/)
    await save(null)

    now += PEER_OFFLINE_TTL + 1
    page = { ...peerPage(), hosts: ['local'], rows: [] }
    const ledger = await worker.request('attendance.refresh')
    assert.equal(ledger.bots.length, 3)
    assert.deepEqual(ledger.remoteWarnings, ['配对主机未覆盖'])
    assert.equal(last().text, 'Dashboard · 1 active')
    assert.equal(last().tone, 'success')
    assert.match(last().tooltip, /Skipped 1 offline paired host$/)
    await save({ host: remoteHost })
    await worker.request('attendance.read')
    assert.equal(last().text, 'Dashboard · Unverified')
    assert.equal(last().tone, 'warning')
    assert.equal(last().tooltip.includes('Skipped'), false)
    await save({ host: 'removed' })
    await worker.request('attendance.read')
    assert.match(last().tooltip, /Skipped 1 offline paired host$/)
    page = peerPage('working', now)
    await worker.request('attendance.refresh')
    assert.equal(last().text, 'Dashboard · 2 active')
    assert.equal(last().tooltip.includes('Skipped'), false)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
test('verified zero differs from loading, offline, partial, stale, and omitted host', () => {
  const b = empty()
  local(b, [], t)
  syncPeers(b, peerPage(), t)
  assert.equal(summaryOf(b, t).short, '0 active')
  assert.equal(activity(b, [], t, { pending: true }).label, 'Syncing')
  local(b, [], t + 31000)
  assert.equal(summaryOf(b, t + 31000).label, 'Unverified')
  assert.equal(activity(b, [], t + 31000, { host: 'local' }).label, '0 active')
  for (const partial of [
    null,
    { ...peerPage(), partial: true },
    { ...peerPage(), omitted: [remoteHost] },
    { ...peerPage(), hosts: ['local'], rows: [] }
  ]) {
    syncPeers(b, partial, t + 32000)
    assert.equal(b.remoteAt, t)
    assert.equal(summaryOf(b, t + 32000).short, 'Unverified')
  }
  syncPeers(b, peerPage(), t + 33000)
  assert.equal(summaryOf(b, t + 33000).label, '0 active')
})
test('confirmed working without a valid start remains green without creating hours', () => {
  for (const at of [0, t + 9999]) {
    const b = empty()
    local(b, [], t)
    syncPeers(b, peerPage('working', at), t)
    const r = describe(b, b.bots.at(-1)!, '', t)
    assert.equal(r.state, 'working')
    assert.equal(r.today, 0)
    assert.equal(r.timed.length, 0)
    assert.equal(layout(r, windowFor('day', t), 625).items.length, 0)
    assert.equal(summaryOf(b, t).label, '≥1 active')
    assert.equal(summaryOf(b, t + 31000).short, 'Unverified')
    syncPeers(b, peerPage('done', t + 50), t + 100)
    assert.equal(summaryOf(b, t + 100).active, 0)
    assert.equal(b.history.length, 0)
  }
})
test('stable hints never fabricate seen and any fresh activity or state change forces authoritative read', () => {
  const b = empty()
  local(b, [], t)
  syncPeers(b, peerPage('working'), t + 10)
  const h = { workspace: 'folder:peer', sid: solo, state: 'working', updated: t + 10 }
  assert.ok(checkPulse(b, remoteHost, [h], t + 200))
  assert.ok(checkPulse(b, remoteHost, [h], t + 300))
  assert.equal(b.sessions[0].seen, t + 10)
  for (const hint of [
    [],
    [h, h],
    [{ ...h, sid: uid }],
    [{ ...h, state: 'done' }],
    [{ ...h, updated: t + 350 }],
    [{ ...h, updated: t + 500 }],
    [h, { ...h, workspace: 'work', sid: uid }],
    [h, { workspace: 'work', sid: uid, state: 'working', updated: t + 5, kind: 'terminal' as const }]
  ]) {
    assert.equal(checkPulse(b, remoteHost, hint, t + 400), false)
  }
  assert.equal(b.sessions[0].seen, t + 10)
  assert.equal(b.remoteAt, t + 300)
  assert.equal(b.peerSeenAt?.[remoteHost], t + 300)
  syncPeers(b, null, t + 500)
  assert.equal(summaryOf(b, t + 500).active, 0)
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 500).today, 10)
  // Transient outage within PEER_TTL recovers cleanly when exact same state & start return.
  syncPeers(b, peerPage('working'), t + 1000)
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 1100).today, 1100)
  // Outage longer than PEER_TTL still fails closed and does not bill the missing gap.
  syncPeers(b, null, t + 1200)
  syncPeers(b, peerPage('working'), t + 1200 + PEER_TTL + 100)
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 1200 + PEER_TTL + 200).today, 1000 + 100)
})
test('a fresh disappearance is uncertain until reconfirmed; the old gap then affects only history', () => {
  const b = empty()
  local(b, [], t)
  syncPeers(b, peerPage('working'), t + 10)
  const page = peerPage()
  page.rows[0].agents = []
  syncPeers(b, page, t + 200)
  assert.equal(summaryOf(b, t + 200).label, 'Unverified')
  syncPeers(b, page, t + 500)
  assert.equal(summaryOf(b, t + 500).label, '0 active')
  const r = describe(b, b.bots.at(-1)!, '', t + 500)
  assert.equal(incomplete(r, windowFor('day', t)).length, 1)
  assert.equal(r.today, 10)
})
const binding = { parent: solo, sid: uid, workspace: 'independent', from: t, dispatch: 'ctx_dispatch' }
function linked(parent: Signal['state'], at: number, child: Signal['state'], time: number) {
  const p = peerPage(parent, at)
  p.outside = [{ ...chat(uid, child, time), workspace: 'independent', host: remoteHost }]
  return p
}
test('independent work needs both dispatched identities, host, workspace and valid start', () => {
  for (const l of [
    { ...binding, sid: other },
    { ...binding, parent: other },
    { ...binding, workspace: 'wrong' },
    { ...binding, from: t + 100 }
  ]) {
    const p = linked('done', t, 'working', t + 5)
    assert.equal(attachWorkers(p, remoteHost, [l]).size, 0)
  }
  assert.equal(attachWorkers(linked('done', t, 'working', t + 5), 'local', [binding]).size, 0)
})
test('only a verified independent dispatch contributes a paired worker title', () => {
  const b = empty()
  const p = linked('done', t, 'working', t + 5)
  p.outside![0].taskTitle = 'Verify the release'
  assert.equal(attachWorkers(p, remoteHost, [{ ...binding, parent: other }]).size, 0)
  syncPeers(b, p, t + 10)
  assert.equal(b.peerWorkerTitles, undefined)
  assert.equal(attachWorkers(p, remoteHost, [binding]).size, 1)
  syncPeers(b, p, t + 20)
  const lane = buildBotTopology(row(b, t + 20), b, '', t + 20)!
  assert.deepEqual(
    lane.execs.map((e) => [e.kind, e.name]),
    [['worker', 'Verify the release']]
  )
  assert.equal(persistable(b).peerWorkerTitles, undefined)
})
test('two parent turns and one overlapping dispatch stay one Bot until final settlement', () => {
  const b = empty()
  local(b, [], t)
  for (const [p, n] of [
    [linked('working', t, 'working', t + 100), 150],
    [linked('done', t + 200, 'working', t + 100), 300],
    [linked('working', t + 400, 'working', t + 100), 450],
    [linked('done', t + 500, 'working', t + 100), 600],
    [linked('done', t + 500, 'done', t + 700), 800]
  ] as const) {
    assert.equal(attachWorkers(p, remoteHost, [binding]).size, 1)
    syncPeers(b, p, t + n)
    const r = describe(b, b.bots.at(-1)!, '', t + n)
    assert.equal(summaryOf(b, t + n).active, n === 800 ? 0 : 1)
    assert.equal(r.today, Math.min(700, n))
    for (const range of ['day', '3']) {
      const { period, dataWidth } = timeScale(range, t + n, 625)
      const chart = layout(r, period, dataWidth)
      assert.equal(chart.items.at(-1)?.kind, n === 800 ? 'finished' : 'working')
      assert.equal(chart.items.at(-1)?.w, 1)
    }
  }
  assert.equal(b.history.length, 3)
  assert.equal(b.history.filter((h) => h.worker).length, 1)
})
test('multiple local chats, a group worker and a remote Bot are counted by owner', () => {
  const b = empty()
  local(b, [native(), { ...native(t + 1), sid: solo }, { ...native(t + 2), sid: uid, parent: sid }], t + 100)
  syncPeers(b, peerPage('working'), t + 100)
  assert.equal(summaryOf(b, t + 100).active, 2)
  assert.equal(row(b, t + 100).active.length, 3)
  assert.equal(row(b, t + 100, a.group).active.length, 2)
  assert.equal(row(b, t + 100, a.group).today, 100)
})
test('child activity when parent is done needs no fictitious start', () => {
  const b = empty()
  local(b, [], t)
  const page = peerPage()
  page.rows[0].agents[0].childWorking = true
  syncPeers(b, page, t)
  assert.equal(summaryOf(b, t).active, 1)
  assert.equal(describe(b, b.bots.at(-1)!, '', t).today, 0)
  syncPeers(b, peerPage(), t + 100)
  assert.equal(summaryOf(b, t + 100).active, 0)
})
test('bounded backoff, panel burst and concurrent open request coalescing', async () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map((n) => peerDelay(n, true, true, 1)),
    [4000, 8000, 16000, 32000, 64000, 120000, 120000]
  )
  assert.ok(peerDelay(0, false, true, 1) < peerDelay(0, false, false, 1))
  let stop: () => Promise<void>,
    now = t,
    full = 0,
    pulses = 0
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => input(),
          () => now,
          0,
          async () => {
            full++
            return peerPage()
          },
          async () => {
            pulses++
            await gate
            return [{ workspace: 'folder:peer', sid: solo, state: 'done', updated: t }]
          }
        )
      },
      deactivate() {
        return stop()
      }
    },
    { host: mockHost() }
  )
  await worker.request('attendance.read')
  await new Promise((r) => setTimeout(r, 5))
  now += 5000
  await Promise.all(
    [1, 2, 3].map(() => worker.request('attendance.snapshot', { refresh: false, open: true }))
  )
  assert.equal(full, 1)
  assert.equal(pulses, 1)
  release()
  await new Promise((r) => setTimeout(r, 5))
  const b = await worker.request('attendance.read')
  assert.equal(b.remoteAt, now)
  assert.equal(b.peerPending, false)
  await worker.deactivate()
})

test('incremental verification slows only after stability, then reopens under the stale guard', () => {
  for (const active of [false, true]) {
    const fresh = peerDelay(0, active, false, 1, 0)
    const stable = peerDelay(0, active, false, 1, 3)
    assert.ok(stable > fresh && stable <= 27000)
    assert.equal(peerDelay(0, active, true, 1, 8), 10000)
    assert.equal(peerDelay(2, active, true, 1, 8), 8000)
  }
})

test('rolling 3h and 6h advance fixed records together by whole physical pixels while now stays centered', () => {
  const b = run()
  b.sessions = []
  const reference = Date.parse('2026-12-16T16:19:40+08:00')
  b.history = [
    span(reference - 5760000, reference - 5724000),
    span(reference - 5706000, reference - 4300000),
    span(reference - 4100000, reference - 4099900)
  ]
  for (const range of ['3', '6'])
    for (const density of [1, 2])
      for (const width of [196, 625, 1179, 2500]) {
        let prior: number[] = []
        for (let sec = 0; sec <= 75; sec++) {
          const n = reference + sec * 1000
          const { period, dataWidth } = timeScale(range, n, width)
          const r = row(b, n)
          const raw = layout(r, period, dataWidth),
            painted = layout(r, period, dataWidth, density)
          const offsets: number[] = []
          painted.items.forEach((s, i) => {
            assert.ok(Math.abs(s.x - raw.items[i].x) <= 0.5 / density + 0.008)
            assert.equal(s.w, raw.items[i].w)
            assert.ok(s.w >= 1 && s.x >= 0 && s.x + s.w <= dataWidth)
            assert.equal(s.x, painted.targets[i].x)
            offsets.push(Math.round(s.x * density), Math.round((s.x + s.w) * density))
          })
          if (prior.length) assert.equal(new Set(offsets.map((v, i) => v - prior[i])).size, 1)
          prior = offsets
        }
      }
})

test('elliptic ends soften even a 1px run and change continuously up to 3px', () => {
  let previous = { x: 0, y: 0 }
  for (let n = 100; n <= 3000; n++) {
    const w = n / 100,
      { x, y } = cap(w)
    assert.ok(x <= Math.min(3, w / 2) && y <= 3 && y >= 2)
    assert.ok(x >= previous.x && y >= previous.y)
    if (n > 100) assert.ok(x - previous.x < 0.006 && y - previous.y < 0.003)
    previous = { x, y }
  }
  assert.equal(cap(1).x, 0.5)
  assert.ok(cap(12).x > 2.9)
})
test('closing a subpixel seam does not fill a gap or change any hit area', () => {
  const b = run()
  b.sessions = []
  b.history = [span(t, t + 70), span(t + 74, t + 120), span(t + 130, t + 180)]
  const r = row(b, t + 200)
  const { items, targets } = layout(r, { from: t, to: t + 200 }, 20)
  const groups = contours(items, 1)
  assert.equal(groups.length, 2)
  assert.equal(groups[0].parts.length, 2)
  assert.equal(contours(items, 2).length, 3)
  assert.equal(groups[0].parts[0].b, t + 70)
  assert.equal(groups[0].parts[1].a, t + 74)
  assert.equal(r.today, 166)
  assert.deepEqual(
    targets.map((v) => v.w),
    [7, 46 * 0.1, 5]
  )
})
test('coincident samples preserve all sources under one rounded silhouette', () => {
  const b = run()
  b.sessions = []
  b.history = [span(t, t + 1), { ...span(t + 2, t + 3), result: 'working', end: 0 }]
  const { items, targets } = layout(row(b, t + 4), { from: t, to: t + 1000 }, 100)
  const groups = contours(items, 1)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].parts.length, 2)
  assert.ok(groups[0].parts.some((p) => p.kind === 'working'))
  assert.equal(groups[0].w, 3)
  assert.equal(targets.length, 2)
  assert.equal(items.length, 2)
  assert.equal(items[0].b + 1, items[1].a)
})
test('adjacent red blue and green use a single outside silhouette without merging sources', () => {
  const b = run()
  b.sessions = []
  b.history = [span(t + 5, t + 10), { ...span(t + 10, t + 15), result: 'working', end: 0 }]
  b.pauses = [{ ...span(t, t + 5), result: 'blocked' }]
  const { items, targets } = layout(row(b, t + 20), { from: t, to: t + 20 }, 100)
  const joined = contours(items, 2)
  assert.equal(joined.length, 1)
  assert.deepEqual(
    joined[0].parts.map((v) => v.kind),
    ['pause', 'finished', 'working']
  )
  assert.equal(joined[0].w, 75)
  assert.equal(targets.length, 3)
})

test('3px minimum is centered, clips at both limits and grows left from now', () => {
  for (const w of [1, 2, 3, 4, 6, 8, 12, 33]) {
    const p = {
      x: 12,
      w,
      kind: 'finished' as const,
      a: t,
      b: t + 1,
      startRadius: cap(w).x,
      endRadius: cap(w).x
    }
    const [v] = contours([p], 2, 0, 0, 100)
    assert.equal(v.w, Math.max(w, 3))
    assert.equal(v.x + v.w / 2, p.x + p.w / 2)
    assert.ok(v.startRadius >= 1.48 && v.startRadius <= 3)
    assert.equal(contours([{ ...p, x: 0 }], 1, 0, 0, 100)[0].x, 0)
    const [end] = contours([{ ...p, x: 100 - w }], 1, 0, 0, 100)
    assert.equal(end.x + end.w, 100)
    const [live] = contours([{ ...p, kind: 'working' }], 1, 0, 0, 100)
    assert.equal(live.x + live.w, p.x + p.w)
    assert.equal(fitPiece(p, v).w, v.w)
  }
})
test('3px join chains follow the pre-expansion grid; zoom splits them and leaves time untouched', () => {
  const b = run()
  b.sessions = []
  b.history = [10, 14, 18, 23].map((n) => span(t + n * 100, t + n * 100 + 2))
  const r = row(b, t + 9999)
  const period = { from: t, to: t + 10000 }
  for (const dpr of [1, 1.5, 2, 3]) {
    const { items, targets } = layout(r, period, 100)
    const off = contours(items, dpr)
    const on = contours(items, dpr, MERGE_GAP)
    assert.equal(off.length, 4)
    assert.deepEqual(
      on.map((g) => g.parts.length),
      [3, 1]
    )
    assert.deepEqual(
      on.map((g) => [g.x, g.w]),
      [
        [10, 9],
        [22, 3]
      ]
    )
    assert.equal(contours(layout(r, period, 200).items, dpr, MERGE_GAP).length, 4)
    assert.equal(targets.length, 4)
    assert.equal(r.today, 8)
  }
})
test('a shared clock grid keeps near-threshold gaps stable across sliding windows', () => {
  const b = run()
  b.sessions = []
  b.history = [0, 4.1, 9.11, 13.2, 18.3].map((n) => span(t + n * 1000, t + n * 1000 + 1000))
  const r = row(b, t + 40000)
  for (const density of [1, 2]) {
    for (let ms = 0; ms < 4000; ms += 31) {
      const from = t - 50000 + ms
      const { items, gridOrigin } = layout(r, { from, to: from + 100000 }, 100, density)
      const clusters = contours(items, density, MERGE_GAP, gridOrigin)
      assert.deepEqual(
        clusters.map((g) => g.parts.length),
        [2, 2, 1]
      )
    }
  }
})
test('the far endpoint survives nested fractional coordinates in both views', () => {
  const items = [404.40392, 405.34916, 408.5116].map((x, i) => ({
    x,
    w: 1,
    kind: 'finished' as const,
    a: t + i * 2,
    b: t + i * 2 + 1,
    startRadius: 0.5,
    endRadius: 0.5
  }))
  for (const dpr of [1, 2]) {
    const off = contours(items, dpr),
      on = contours(items, dpr, MERGE_GAP)
    assert.equal(off.length, 2)
    assert.equal(on.length, 1)
    const right = on[0].x + on[0].w
    assert.equal(right, 409.5)
    for (const g of [on[0], off.at(-1)!]) assert.ok(g.x + g.w >= 409.5)
  }
})

test('outer contours at both time boundaries stay rounded across 3px without moving the cut', () => {
  const b = run()
  b.sessions = []
  b.history = [span(t - 5000, t + 3328), span(t + 93000, t + 110000)]
  const r = row(b, t + 120000)
  for (const delta of [-1000, 0, 329, 1328, 2328, 3327]) {
    const period = { from: t + delta, to: t + delta + 100000 }
    const { items, targets } = layout(r, period, 100)
    for (const density of [1, 2])
      for (const gap of [0, MERGE_GAP]) {
        const [left, right] = contours(items, density, gap, 0, 100)
        assert.equal(left.x, 0)
        assert.ok(Math.abs(right.x + right.w - 100) <= 1 / 64)
        assert.ok(left.w >= 2 && left.startRadius === cap(left.w).x)
        assert.equal(right.endRadius, cap(right.w).x)
        assert.equal(targets[0].start, t - 5000)
        assert.equal(targets[1].end, t + 110000)
      }
  }
})

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  boardFile,
  boardParentDir,
  childEnv,
  findOrcaApp,
  isTrustedWinPublisher,
  orcaDataDir,
  orcaFromPath,
  type ProbeFn
} from './entry.ts'
import {
  interpolateFallbackSql,
  projectActiveWorkers,
  projectDispatch,
  projectPeerPulse,
  profileStateFile,
  projectBotDirectory,
  projectPairedHosts,
  projectWorktreePage,
  querySqlite,
  buildTurnsQuery,
  readSidebarHost
} from './source.ts'

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-attendance-test-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function makeFakeWinOrca(dir: string, yml = 'owner: stablyai\nrepo: orca\n') {
  fs.mkdirSync(path.join(dir, 'resources', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'Orca.exe'), 'fake-exe')
  fs.writeFileSync(path.join(dir, 'resources', 'bin', 'orca.exe'), 'fake-cli')
  if (yml !== null) fs.writeFileSync(path.join(dir, 'resources', 'app-update.yml'), yml, 'utf8')
  return {
    app: fs.realpathSync.native(dir),
    exe: fs.realpathSync.native(path.join(dir, 'Orca.exe')),
    cli: fs.realpathSync.native(path.join(dir, 'resources', 'bin', 'orca.exe'))
  }
}

function makeFakeMacOrca(dir: string) {
  const app = path.join(dir, 'Orca.app')
  fs.mkdirSync(path.join(app, 'Contents', 'Resources', 'bin'), { recursive: true })
  const cli = path.join(app, 'Contents', 'Resources', 'bin', 'orca')
  fs.writeFileSync(cli, '#!/bin/sh\n')
  try {
    fs.chmodSync(cli, 0o755)
  } catch {
    /* chmod is a no-op on some filesystems */
  }
  fs.writeFileSync(
    path.join(app, 'Contents', 'Info.plist'),
    '<plist><dict><key>CFBundleIdentifier</key><string>com.stablyai.orca</string></dict></plist>',
    'utf8'
  )
  return { app: fs.realpathSync.native(app), cli: fs.realpathSync.native(cli) }
}

test('orcaDataDir, boardParentDir and childEnv cover darwin, win32 and posix without leaking secrets', () => {
  assert.equal(
    orcaDataDir({}, '/home/demo', 'darwin'),
    '/home/demo/Library/Application Support/orca'
  )
  assert.equal(
    orcaDataDir({ APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, 'C:\\Users\\demo', 'win32'),
    'C:\\Users\\demo\\AppData\\Roaming\\orca'
  )
  assert.equal(
    orcaDataDir({}, 'C:\\Users\\demo', 'win32'),
    'C:\\Users\\demo\\AppData\\Roaming\\orca'
  )
  assert.equal(
    orcaDataDir({ ORCA_USER_DATA_PATH: 'D:\\custom\\orca-data' }, 'C:\\Users\\demo', 'win32'),
    'D:\\custom\\orca-data'
  )
  assert.equal(
    orcaDataDir({ XDG_CONFIG_HOME: '/home/demo/.cfg' }, '/home/demo', 'linux'),
    '/home/demo/.cfg/orca'
  )

  assert.equal(boardParentDir({}, '/home/demo', 'darwin'), '/home/demo/Library/Application Support')
  assert.equal(
    boardParentDir({ APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, 'C:\\Users\\demo', 'win32'),
    'C:\\Users\\demo\\AppData\\Roaming'
  )
  assert.equal(boardParentDir({}, 'C:\\Users\\demo', 'win32'), 'C:\\Users\\demo\\AppData\\Roaming')

  const winEnv = childEnv('win32', {
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
    ORCA_USER_DATA_PATH: 'C:\\Users\\demo\\orca-alt',
    ORCA_PROFILE_ID: 'prof-1',
    SECRET_API_KEY: 'must-never-leak',
    GITHUB_TOKEN: 'example-token-value'
  })
  assert.equal(winEnv.PATH, 'C:\\Windows\\System32;C:\\Windows')
  assert.equal(winEnv.APPDATA, 'C:\\Users\\demo\\AppData\\Roaming')
  assert.equal(winEnv.ORCA_USER_DATA_PATH, 'C:\\Users\\demo\\orca-alt')
  assert.equal(winEnv.ORCA_PROFILE_ID, 'prof-1')
  assert.equal(winEnv.SECRET_API_KEY, undefined)
  assert.equal(winEnv.GITHUB_TOKEN, undefined)

  const macEnv = childEnv('darwin', {
    HOME: '/home/demo',
    ORCA_USER_DATA_PATH: '/tmp/orca',
    SECRET_API_KEY: 'must-never-leak'
  })
  assert.equal(macEnv.HOME, '/home/demo')
  assert.equal(macEnv.PATH, '/usr/bin:/bin:/usr/sbin:/sbin')
  assert.equal(macEnv.ORCA_USER_DATA_PATH, '/tmp/orca')
  assert.equal(macEnv.SECRET_API_KEY, undefined)
})

test('win32 and darwin orcaFromPath and findOrcaApp enforce signatures, publisher and ignore lists', async () => {
  await withTempDir((tmp) => {
    const validWin = makeFakeWinOrca(path.join(tmp, 'Programs', 'orca'))
    assert.equal(
      orcaFromPath(path.join(validWin.app, 'resources', 'app.asar', 'out', 'worker.js'), 'win32'),
      validWin.app
    )

    // Host process path on win32 trusts valid metadata without external signature call.
    let sigCalls = 0
    const countRun: ProbeFn = () => {
      sigCalls++
      return undefined
    }
    const viaHost = findOrcaApp({
      platform: 'win32',
      env: {},
      home: tmp,
      hosts: [path.join(validWin.app, 'Orca.exe')],
      applications: [],
      run: countRun
    })
    assert.equal(viaHost.app, validWin.app)
    assert.equal(viaHost.cli, path.join(validWin.app, 'resources', 'bin', 'orca.exe'))
    assert.equal(sigCalls, 0)

    // ORCA_APP override always requires Authenticode signature verification for both binaries.
    let capturedExtraEnv: Record<string, string> | undefined
    const validSigRun: ProbeFn = (_file, args, extraEnv) => {
      assert.ok(!args.join(' ').includes(validWin.app), 'path must never be interpolated into PowerShell command')
      capturedExtraEnv = extraEnv
      return JSON.stringify([
        { Status: 'Valid', Subject: 'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Delaware, C=US' },
        { Status: 'Valid', Subject: 'CN="Lovecast Inc. d/b/a Stably AI", O=Stably' }
      ])
    }
    const viaOverride = findOrcaApp({
      platform: 'win32',
      env: { ORCA_APP: validWin.exe },
      home: tmp,
      hosts: [],
      applications: [],
      run: validSigRun
    })
    assert.equal(viaOverride.app, validWin.app)
    assert.equal(capturedExtraEnv?.ORCA_VERIFY_EXE, validWin.exe)
    assert.equal(capturedExtraEnv?.ORCA_VERIFY_CLI, validWin.cli)

    // Reject invalid signature status, substring CN spoofing, non-CN RDN spoofing, and quoted/multi-CN DN spoofing.
    for (const badPayload of [
      JSON.stringify([
        { Status: 'NotSigned', Subject: 'CN=SignPath Foundation' },
        { Status: 'Valid', Subject: 'CN=SignPath Foundation' }
      ]),
      JSON.stringify([
        { Status: 'Valid', Subject: 'CN=Unknown Untrusted Publisher' },
        { Status: 'Valid', Subject: 'CN=SignPath Foundation' }
      ]),
      JSON.stringify([
        { Status: 'Valid', Subject: 'CN=Evil Stably AI Tools, O=Evil' },
        { Status: 'Valid', Subject: 'CN=SignPath Foundation, O=SignPath Foundation' }
      ]),
      JSON.stringify([
        { Status: 'Valid', Subject: 'CN=Other, OU=SignPath Foundation' },
        { Status: 'Valid', Subject: 'CN=SignPath Foundation, O=SignPath Foundation' }
      ]),
      JSON.stringify([
        { Status: 'Valid', Subject: 'CN="Evil, CN=Stably AI, LLC", O=Evil, C=US' },
        { Status: 'Valid', Subject: 'CN=SignPath Foundation, O=SignPath Foundation' }
      ]),
      JSON.stringify([
        { Status: 'Valid', Subject: 'CN=Evil, CN=SignPath Foundation, O=Evil' },
        { Status: 'Valid', Subject: 'CN=SignPath Foundation, O=SignPath Foundation' }
      ])
    ]) {
      assert.throws(() =>
        findOrcaApp({
          platform: 'win32',
          env: { ORCA_APP: validWin.app },
          home: tmp,
          hosts: [],
          applications: [],
          run: () => badPayload
        })
      )
    }

    // Reject wrong app-update.yml metadata.
    const badMeta = makeFakeWinOrca(path.join(tmp, 'bad-meta'), 'owner: other\nrepo: fork\n')
    assert.throws(() =>
      findOrcaApp({
        platform: 'win32',
        env: { ORCA_APP: badMeta.app },
        home: tmp,
        hosts: [],
        applications: [],
        run: validSigRun
      })
    )

    // Ignore daemon-host-profiles and $Recycle.Bin even with valid files and signature.
    const daemonProfile = makeFakeWinOrca(
      path.join(tmp, 'Local', 'Orca', 'daemon-host-profiles', 'p1')
    )
    const recycle = makeFakeWinOrca(path.join(tmp, '$Recycle.Bin', 'orca'))
    for (const ignoredDir of [daemonProfile.app, recycle.app]) {
      assert.throws(() =>
        findOrcaApp({
          platform: 'win32',
          env: { ORCA_APP: ignoredDir },
          home: tmp,
          hosts: [],
          applications: [],
          run: validSigRun
        })
      )
    }

    // Standard installation discovery picks signed candidate and skips daemon-host-profiles.
    const viaCandidate = findOrcaApp({
      platform: 'win32',
      env: {},
      home: tmp,
      hosts: [path.join(daemonProfile.app, 'Orca.exe')],
      applications: [daemonProfile.app, validWin.app],
      run: validSigRun
    })
    assert.equal(viaCandidate.app, validWin.app)

    // Quoted Windows PATH entry containing orca.cmd + orca.exe resolves back to installation root.
    const quotedBinDir = path.join(validWin.app, 'resources', 'bin')
    fs.writeFileSync(path.join(quotedBinDir, 'orca.cmd'), '@echo off\r\n')
    const viaQuotedPath = findOrcaApp({
      platform: 'win32',
      env: { PATH: `C:\\nonexistent;"${quotedBinDir}"` },
      home: tmp,
      hosts: [],
      applications: [],
      run: validSigRun
    })
    assert.equal(viaQuotedPath.app, validWin.app)

    // darwin regression: host path and signed override still work identically.
    const validMac = makeFakeMacOrca(path.join(tmp, 'mac-apps'))
    assert.equal(
      orcaFromPath(path.join(validMac.app, 'Contents', 'Resources', 'app.asar', 'worker.js'), 'darwin'),
      validMac.app
    )
    const macHost = findOrcaApp({
      platform: 'darwin',
      env: {},
      home: tmp,
      hosts: [validMac.cli],
      applications: [],
      links: [],
      run: () => undefined
    })
    assert.equal(macHost.app, validMac.app)
    const macOverride = findOrcaApp({
      platform: 'darwin',
      env: { ORCA_APP: validMac.app },
      home: tmp,
      hosts: [],
      applications: [],
      links: [],
      run: (cmd) => (cmd === '/usr/bin/codesign' ? '' : undefined)
    })
    assert.equal(macOverride.app, validMac.app)
  })
})

test('pickPluginKey normalizes Windows paths case-insensitively while preserving macOS exact match', () => {
  const plugins = [
    { pluginKey: 'OtherWow.bot-attendance', status: 'running' },
    { pluginKey: 'local.bot-attendance', source: { reference: 'C:\\Profiles\\Demo\\Plugins\\Bot-Attendance\\' } }
  ]
  assert.equal(
    pickPluginKey(plugins, 'c:/profiles/demo/plugins/bot-attendance', 'win32'),
    'local.bot-attendance'
  )
  assert.equal(
    pickPluginKey([{ pluginKey: 'OtherWow.bot-attendance' }], 'C:\\Plugins\\otherwow.bot-attendance', 'win32'),
    'OtherWow.bot-attendance'
  )
  assert.equal(
    pickPluginKey(
      [{ pluginKey: 'local.bot-attendance', source: { reference: '/home/Demo/Plugin' } }],
      '/home/Demo/Plugin',
      'darwin'
    ),
    'local.bot-attendance'
  )
  // Relative source references (e.g. '.' or 'owner/repo') must never resolve against process.cwd().
  const cwdPluginRoot = process.cwd()
  assert.equal(
    pickPluginKey(
      [
        { pluginKey: 'other.bot-attendance', source: { reference: '.' } },
        { pluginKey: 'repo.bot-attendance', source: { reference: 'owner/repo' } },
        { pluginKey: 'active.bot-attendance', status: 'running' }
      ],
      cwdPluginRoot,
      'win32'
    ),
    'active.bot-attendance'
  )
})

test('boardFile creates, reuses and rejects occupied or non-empty directories', async () => {
  await withTempDir(async (tmp) => {
    const first = await boardFile(tmp)
    const second = await boardFile(tmp)
    assert.equal(first, second)
    assert.equal(fs.statSync(first).size, 0)

    const occupiedParent = path.join(tmp, 'occupied')
    const occupiedDir = path.join(occupiedParent, 'Bot 工作面板')
    fs.mkdirSync(occupiedDir, { recursive: true })
    fs.writeFileSync(path.join(occupiedDir, 'unrelated.txt'), 'keep')
    await assert.rejects(() => boardFile(occupiedParent), /occupied folder/)

    fs.writeFileSync(first, 'non-empty')
    await assert.rejects(() => boardFile(tmp), /unsafe document/)
  })
})

test('in-memory CLI projections match closed schemas including Windows group paths and pane filtering', () => {
  const validPane = 'structured-agent-session-' + sid + ':1'
  const page = projectWorktreePage({
    ok: true,
    result: {
      truncated: false,
      totalCount: 3,
      hostScope: { hostIds: ['local', 'runtime:' + solo], omittedHostIds: ['runtime:' + uid] },
      worktrees: [
        {
          hostId: 'local',
          worktreeId: 'folder:bot-home',
          bot: 'Alpha',
          botHome: true,
          workspaceKind: 'folder-workspace',
          path: 'C:\\Users\\demo\\.orca\\bots\\bot-1',
          agents: [
            {
              orcaSessionId: sid,
              paneKey: validPane,
              agentType: 'codex',
              children: [{ state: 'working' }],
              mainAgent: { state: 'waiting', stateStartedAt: t, outcome: '' }
            },
            { orcaSessionId: other, paneKey: 123, agentType: 'codex', state: 'working', stateStartedAt: t }
          ]
        },
        {
          hostId: 'local',
          worktreeId: 'folder:group-1',
          bot: '',
          botHome: false,
          workspaceKind: 'folder-workspace',
          displayName: 'Alpha Team',
          path: 'C:\\Users\\demo\\.orca\\bots\\group-alpha',
          agents: []
        },
        {
          hostId: 'runtime:' + solo,
          worktreeId: 'C:\\work\\repo\\child-wt',
          bot: '',
          botHome: false,
          workspaceKind: 'git-worktree',
          path: 'C:\\work\\repo\\child-wt',
          agents: [
            {
              orcaSessionId: uid,
              paneKey: 'structured-agent-session-' + uid + ':9',
              agentType: 'claude',
              state: 'working',
              stateStartedAt: t + 50
            }
          ]
        }
      ]
    }
  })
  assert.deepEqual(page.hosts, ['local', 'runtime:' + solo])
  assert.deepEqual(page.omitted, ['runtime:' + uid])
  assert.equal(page.partial, false)
  assert.equal(page.rows.length, 2)
  assert.equal(page.rows[0].agents.length, 1)
  assert.equal(page.rows[0].agents[0].childWorking, true)
  assert.equal(page.rows[1].group, 'Alpha Team')
  assert.equal(page.outside?.length, 1)
  assert.equal(page.outside?.[0].workspace, 'C:\\work\\repo\\child-wt')

  const truncated = projectWorktreePage({
    ok: true,
    result: { truncated: false, totalCount: 5, hostScope: { hostIds: ['local'], omittedHostIds: [] }, worktrees: [] }
  })
  assert.equal(truncated.partial, true)

  // Fail closed when omittedHostIds is missing, non-array, or hostScope contains non-string elements.
  for (const badHostScope of [
    { hostIds: ['local'] },
    { hostIds: ['local'], omittedHostIds: null },
    { hostIds: ['local'], omittedHostIds: 'runtime:1' },
    { hostIds: ['local', 42], omittedHostIds: [] },
    { hostIds: ['local'], omittedHostIds: [123] }
  ]) {
    assert.throws(
      () =>
        projectWorktreePage({
          ok: true,
          result: { truncated: false, totalCount: 0, hostScope: badHostScope, worktrees: [] }
        }),
      /invalid metadata/
    )
  }

  const workers = projectActiveWorkers({
    ok: true,
    result: {
      scope: { source: 'all' },
      page: { hasMore: false },
      workers: [
        {
          dispatchId: 'ctx_1',
          taskId: 'task_1',
          dispatchStatus: 'dispatched',
          projection: {
            host: { kind: 'local' },
            liveness: { verdict: 'live' },
            workspace: { id: 'C:\\work\\repo\\wt1' }
          }
        },
        {
          dispatchId: 'ctx_2',
          taskId: 'task_2',
          dispatchStatus: 'completed',
          projection: {
            host: { kind: 'local' },
            liveness: { verdict: 'live' },
            workspace: { id: 'C:\\work\\repo\\wt2' }
          }
        }
      ]
    }
  })
  assert.deepEqual(workers, [{ id: 'ctx_1', task: 'task_1', workspace: 'C:\\work\\repo\\wt1' }])

  const dispatch = projectDispatch({
    ok: true,
    result: {
      dispatch: {
        id: 'ctx_1',
        task_id: 'task_1',
        creator_orca_session_id: sid,
        assignee_orca_session_id: uid,
        dispatched_at: '2026-12-20 10:00:00',
        status: 'dispatched'
      }
    }
  })
  assert.equal(dispatch.parent, sid)
  assert.equal(dispatch.sid, uid)

  const pulse = projectPeerPulse({
    ok: true,
    result: {
      truncated: false,
      hostScope: { hostIds: ['local'] },
      agents: [
        {
          kind: 'chat',
          hostId: 'local',
          orcaSessionId: sid,
          worktreeId: 'folder:peer',
          state: 'working',
          updatedAt: t,
          paneKey: validPane
        },
        {
          kind: 'chat',
          hostId: 'local',
          orcaSessionId: other,
          worktreeId: 'folder:peer',
          state: 'working',
          updatedAt: t,
          paneKey: null
        },
        {
          kind: 'terminal',
          hostId: 'local',
          orcaSessionId: uid,
          worktreeId: 'folder:peer',
          state: 'working',
          updatedAt: t,
          paneKey: 'structured-agent-session-' + uid + ':1'
        }
      ]
    }
  })
  assert.equal(pulse.length, 2)
  assert.equal(pulse[0].sid, sid)
  assert.equal(pulse[0].kind, 'chat')
  assert.equal(pulse[1].sid, uid)
  assert.equal(pulse[1].kind, 'terminal')
})

function peerWorktreeSample(host: string, titles: string[], parent = solo) {
  const pane = (id: string) => 'structured-agent-session-' + id + ':11'
  const agent = (id: string) => ({
    orcaSessionId: id,
    paneKey: pane(id),
    agentType: 'codex',
    mainAgent: { state: 'working', stateStartedAt: t },
    prompt: 'excluded prompt',
    lastAssistantMessage: 'excluded reply',
    toolInput: 'excluded tool input'
  })
  return projectWorktreePage({
    ok: true,
    result: {
      hostScope: { hostIds: [host], omittedHostIds: [] },
      truncated: false,
      worktrees: [
        {
          hostId: host,
          worktreeId: 'folder:peer',
          bot: 'Peer',
          botHome: true,
          agents: [{ ...agent(solo), mainAgent: { state: 'done', stateStartedAt: t } }]
        },
        ...titles.map((taskTitle, i) => ({
          hostId: host,
          worktreeId: 'repo::C:/example/project-' + i,
          workspaceKind: 'git',
          bot: 'Peer',
          botOwner: { originChatSessionId: solo },
          agents: [
            {
              ...agent(testId(i + 7)),
              parentPaneKey: pane(parent),
              taskTitle,
              conversationName: 'excluded chat label',
              displayName: 'excluded display name'
            }
          ]
        }))
      ]
    }
  })
}

test('paired home labels recognize a unique Bot name without hiding a separate Home or same-named chats', () => {
  const view = (titles: string[], live = false) => {
    const page = peerWorktreeSample(remoteHost, ['Run checks'])
    const home = page.rows[0]
    home.agents = titles.map((tabTitle, index) => ({
      ...chat(index ? testId(index + 2) : solo, live && !index ? 'working' : 'done', t),
      tabTitle
    }))
    const book = empty()
    syncPeers(book, page, t)
    return book.openChats!.map((tab) => [tab.homeChat, tab.title ?? ''])
  }
  for (const live of [false, true])
    assert.deepEqual(view(['Peer', 'Peer: review'], live), [[true, ''], [false, 'Peer: review']])
  assert.deepEqual(view(['Peer', 'Home']), [[false, 'Peer'], [true, '']])
  assert.deepEqual(view(['Peer', 'Peer']), [[false, 'Peer'], [false, 'Peer']])
  assert.deepEqual(view(['Project']), [[false, 'Project']])
})

test('paired workspace tabs include idle chats beside the active worker, across local reads and closures', async () => {
  const p = peerWorktreeSample('local', ['Run checks'])
  const home = p.rows[0]
  const chats = Array.from({ length: 8 }, (_, i) => {
    const chatId = testId(i)
    return {
      orcaSessionId: chatId, paneKey: chat(chatId, 'done', t).pane, conversationName: 'Window ' + i,
      mainAgent: { state: 'done', stateStartedAt: t }, prompt: 'excluded', lastAssistantMessage: 'excluded'
    }
  })
  const tabs = projectWorktreePage({ ok: true, result: {
    hostScope: { hostIds: ['local'], omittedHostIds: [] }, truncated: false,
    worktrees: [{ hostId: 'local', worktreeId: home.id, bot: home.bot, botHome: true,
      agents: [
        ...chats, { ...chats[0], orcaSessionId: testId(8), parentPaneKey: chats[1].paneKey, paneKey: chat(testId(8), 'done', t).pane,
          conversationName: 'excluded' },
        { ...chats[0], orcaSessionId: sid, paneKey: pane, conversationName: 'excluded' }
      ] }]
  } })
  // The dispatched agent must have a different identity from its parent and all tabs.
  Object.assign(p.rows[1].agents[0], { sid: testId(9), pane: chat(testId(9), 'working', t).pane })
  p.rows[0] = tabs.rows[0]
  assert.equal(JSON.stringify(p).includes('excluded'), false)
  const data = await collectPage(
    async () => ({ hosts: ['local'], partial: false, omitted: [remoteHost], rows: [] }),
    async () => [{ id: solo, name: 'Paired' }], async () => p
  )
  const b = empty()
  const graph = () => buildGlobalTopology(b.bots.map((v) => describe(b, v, '', b.at)), b, '', b.at)
  syncPeers(b, data, t + 10)
  const bot = b.bots[0]
  const top = graph()
  assert.equal(top.lanes.length, 1)
  assert.equal(top.lanes[0].execs.length, 9)
  assert.equal(top.lanes[0].execs.filter((n) => n.tab === 'open').length, 8)
  assert.equal(top.lanes[0].execs.filter((n) => n.kind === 'worker').length, 1)
  assert.ok(top.lanes[0].execs.every((n) => !n.jump && !n.closable))
  assert.equal(top.lanes[0].bot.activeCount, 1)
  assert.equal(persistable(b).openChats, undefined)
  syncLocal(b, { ...input(), openChats: [{ bot: a.bot, sid: solo, homeChat: true }] }, t + 20)
  assert.equal(b.openChats!.length, 9)
  const homeRows = data.rows.find((w) => w.home)!.agents
  Object.assign(homeRows[0], { state: 'working', at: t + 25, tabTitle: 'Renamed' })
  syncPeers(b, data, t + 30)
  const sameTab = graph().lanes[0].execs.filter((n) => n.name === 'Renamed')
  assert.equal(sameTab.length, 1)
  assert.equal(sameTab[0].status, 'working')
  assert.equal(sameTab[0].tab, 'open')
  assert.equal(buildGlobalTopology([describe(b, bot, 'other', b.at)], b, 'other', b.at).lanes.length, 0)
  homeRows.splice(0, 1)
  for (const w of data.rows) for (const s of w.agents) Object.assign(s, { state: 'done', at: t + 40 })
  syncPeers(b, data, t + 50)
  assert.equal(graph().lanes.length, 0)
  assert.equal([...graph().idle, ...graph().unknown].find((v) => v.botId === bot.id)?.openTabs?.length, 7)
  syncPeers(b, null, t + 60)
  assert.equal(b.openChats!.length, 1)
  assert.equal(b.openChats![0].bot, a.bot)
})

test('paired Bot worktrees keep three distinct live tasks and their titles across local refreshes', async () => {
  const titles = ['Review  filters', 'Run\nchecks', 'Verify UI']
  const page = await collectPage(
    async () => ({ hosts: ['local'], omitted: [remoteHost], partial: false, rows: [] }),
    async () => [{ id: solo, name: 'Example Windows' }],
    async () => peerWorktreeSample('local', titles)
  )
  assert.equal(JSON.stringify(page).includes('excluded'), false)
  const b = empty()
  const topology = () => {
    const bot = b.bots.find((x) => x.host === remoteHost)!
    return buildBotTopology(describe(b, bot, '', b.at), b, '', b.at)!
  }
  syncPeers(b, page, t + 400)
  const first = topology()
  assert.equal(first.bot.activeCount, 3)
  assert.deepEqual(
    first.execs.map((e) => e.name),
    ['Review filters', 'Run checks', 'Verify UI']
  )
  assert.ok(first.execs.every((e) => e.kind === 'worker' && e.since === t && !e.jump))
  assert.equal(new Set(first.execs.map((e) => e.id)).size, 3)
  syncLocal(b, dispatchedInput(), t + 500)
  assert.deepEqual(topology().execs, first.execs)
  assert.equal(b.sessionMeta![uid].title, 'Private worker')
  const { deflateRawSync } = await import('node:zlib')
  for (const saved of [persistable(b), restore(deflateRawSync(JSON.stringify(b)).toString('base64'))]) {
    assert.equal(JSON.stringify(saved).includes('Review filters'), false)
  }
  syncPeers(b, peerWorktreeSample(remoteHost, ['Renamed', '', 'x'.repeat(100)]), t + 600)
  assert.deepEqual(
    topology().execs.map((e) => e.name),
    ['Renamed', 'Worker', 'x'.repeat(80)]
  )
  syncPeers(b, null, t + 700)
  assert.equal(JSON.stringify(b).includes('Renamed'), false)
})

test('paired titles follow pending workers and disappear on settlement', () => {
  const b = empty()
  const p = peerWorktreeSample(remoteHost, ['Verify UI'])
  syncPeers(b, p, t + 10)
  const agent = p.rows[1].agents[0]
  Object.assign(agent, { state: 'waiting', at: t + 20 })
  syncPeers(b, p, t + 30)
  const waiting = buildBotTopology(row(b, t + 30), b, '', t + 30)!
  assert.equal(waiting.execs[0].name, 'Verify UI')
  assert.equal(waiting.execs[0].status, 'waiting')
  Object.assign(agent, { state: 'done', at: t + 40 })
  syncPeers(b, p, t + 50)
  assert.equal(b.peerWorkerTitles, undefined)
  assert.equal(buildBotTopology(row(b, t + 50), b, '', t + 50), null)
  assert.equal(JSON.stringify(b).includes('Verify UI'), false)
})

test('a title alone or a mismatched parent cannot turn a chat into a worker', () => {
  const b = empty()
  const invalid = peerWorktreeSample(remoteHost, ['Wrong owner'], other)
  syncPeers(b, invalid, t + 10)
  const first = buildBotTopology(row(b, t + 10), b, '', t + 10)!
  assert.equal(first.execs[0].kind, 'chat')
  assert.equal(JSON.stringify(first).includes('Wrong owner'), false)
  // A pre-upgrade ledger may already contain this exact active session.
  syncPeers(b, peerWorktreeSample(remoteHost, ['Confirmed task']), t + 20)
  const fixed = buildBotTopology(row(b, t + 20), b, '', t + 20)!
  assert.equal(fixed.execs.length, 1)
  assert.equal(fixed.execs[0].kind, 'worker')
  assert.equal(fixed.execs[0].name, 'Confirmed task')
  assert.equal(fixed.execs[0].since, t)
})

test('peer task names cannot cross hosts even when Bot, workspace and session ids match', () => {
  const second = 'runtime:' + uid
  const firstPage = peerWorktreeSample(remoteHost, ['From A'])
  const secondPage = peerWorktreeSample(second, ['From B'])
  const b = empty()
  syncPeers(
    b,
    { ...firstPage, hosts: [remoteHost, second], rows: [...firstPage.rows, ...secondPage.rows] },
    t
  )
  const lanes = buildGlobalTopology(
    b.bots.map((bot) => describe(b, bot, '', t)),
    b,
    '',
    t
  ).lanes
  assert.equal(lanes.length, 2)
  for (const lane of lanes) {
    assert.equal(lane.execs[0].name, lane.bot.host === remoteHost ? 'From A' : 'From B')
    assert.equal(lane.execs[0].jump, undefined)
  }
})

test('querySqlite executes read-only WAL queries with json_each, ->> and Windows workspace bindings', async () => {
  await withTempDir(async (tmp) => {
    const dbPath = path.join(tmp, 'sample.db')
    const { DatabaseSync } = await import('node:sqlite')
    const writer = new DatabaseSync(dbPath)
    try {
      writer.exec('PRAGMA journal_mode = WAL;')
      writer.exec(`
        CREATE TABLE docs (domain TEXT, payload TEXT);
        CREATE TABLE sessions (workspace_id TEXT, sid TEXT, payload_json TEXT);
      `)
      writer
        .prepare('INSERT INTO docs (domain, payload) VALUES (?, ?)')
        .run(
          'bots',
          JSON.stringify([{ id: 'bot-a', name: 'Bot Alpha', hostId: 'local', folderWorkspaceId: 'w-1' }])
        )
      const winWorkspace = 'C:\\Users\\Demo\\工作区\\repo-a'
      writer
        .prepare('INSERT INTO sessions (workspace_id, sid, payload_json) VALUES (?, ?, ?)')
        .run(winWorkspace, sid, JSON.stringify({ body: { startedAt: t, outcome: 'success' } }))
    } finally {
      writer.close()
    }

    const bots = await querySqlite<{ id: string; name: string }>(
      dbPath,
      `SELECT b.value->>'id' id, b.value->>'name' name
       FROM docs d, json_each(d.payload) b
       WHERE d.domain='bots' AND b.value->>'hostId'='local'`
    )
    assert.deepEqual(bots, [{ id: 'bot-a', name: 'Bot Alpha' }])

    const winWorkspace = 'C:\\Users\\Demo\\工作区\\repo-a'
    const sessions = await querySqlite<{ ws: string; start: number; outcome: string }>(
      dbPath,
      `SELECT workspace_id ws, payload_json->>'$.body.startedAt' start, payload_json->>'$.body.outcome' outcome
       FROM sessions WHERE workspace_id = ? AND sid = ?`,
      [winWorkspace, sid]
    )
    assert.deepEqual(sessions, [{ ws: winWorkspace, start: t, outcome: 'success' }])

    // Read-only handle must reject any write statement and never leak SQL/path details.
    await assert.rejects(
      () => querySqlite(dbPath, "INSERT INTO docs (domain, payload) VALUES ('x', '[]')"),
      (err: unknown) => err instanceof Error && err.message === 'metadata unavailable'
    )
  })
})

test('interpolateFallbackSql skips single-quoted literals, escapes quotes and rejects NUL bytes', () => {
  const rendered = interpolateFallbackSql(
    "SELECT 'is? ''quoted?''' AS label, ? AS ws, ? AS since WHERE note <> '?'",
    ["C:\\Users\\O'Brien\\repo", 12345]
  )
  assert.equal(
    rendered,
    "SELECT 'is? ''quoted?''' AS label, 'C:\\Users\\O''Brien\\repo' AS ws, 12345 AS since WHERE note <> '?'"
  )
  assert.throws(
    () => interpolateFallbackSql('SELECT ?', ['bad\0value']),
    (err: unknown) => err instanceof Error && err.message === 'metadata unavailable'
  )
  assert.throws(
    () => interpolateFallbackSql('SELECT ?', [Number.NaN]),
    (err: unknown) => err instanceof Error && err.message === 'metadata unavailable'
  )
  assert.throws(
    () => interpolateFallbackSql("SELECT '?'", ['extra']),
    (err: unknown) => err instanceof Error && err.message === 'metadata unavailable'
  )
})

test('isTrustedWinPublisher parses X.500 DN quotes and rejects spoofed, multi-CN and malformed DNs', () => {
  for (const validSubject of [
    'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Delaware, C=US',
    'CN="Lovecast Inc. d/b/a Stably AI", O=Stably, C=US',
    'O=Other, CN=Stably AI, C=US',
    'CN=Lovecast Inc., O="Acme, Inc.", C=US',
    'CN=SignPath Foundation, O=Acme\\'
  ]) {
    assert.equal(isTrustedWinPublisher(validSubject), true, validSubject)
  }

  for (const spoofedOrMalformed of [
    'CN="Evil, CN=Stably AI, LLC", O=Evil, C=US',
    'CN=Evil Corp, STREET="123 Main, CN=SignPath Foundation, Suite 2", O=Evil, C=US',
    'CN=Evil, O="Acme, CN=SignPath Foundation, Inc.", C=US',
    'CN=Evil, O="a\\"", CN=SignPath Foundation, b"',
    'CN=Evil, CN=SignPath Foundation, O=Evil',
    'CN=Sign\\Path Foundation, O=Evil',
    'O=Foo\\, CN=Evil, CN=SignPath Foundation',
    'CN=SignPath Foundation\u00A0, O=Evil',
    'CN=\uFEFFSignPath Foundation, O=Evil',
    'CN=SignPath Foundation\u3000, O=Evil',
    '2.5.4.3=Evil, CN=SignPath Foundation',
    'OID.2.5.4.3=Evil, CN=SignPath Foundation',
    'CN=SignPath Foundation; O=Evil',
    'CN="SignPath Foundation',
    'CN=SignPath Foundation+O=Evil',
    'O=Evil+CN=SignPath Foundation',
    '',
    'SignPath Foundation',
    'CN=SignPath Foundation, ',
    'CN=SignPath Foundation\\'
  ]) {
    assert.equal(isTrustedWinPublisher(spoofedOrMalformed), false, spoofedOrMalformed)
  }
})

test('bot directory only projects identity, agent, pause state and a bounded role summary', () => {
  const item = {
    id: 'b',
    name: 'Local',
    agent: 'codex',
    paused: true,
    specialty: '  Code\n review\t and   testing  ',
    chats: [{ text: 'ignored' }],
    linked: ['ignored'],
    extra: 'ignored'
  }
  const entries = projectBotDirectory({
    ok: true,
    result: {
      bots: [
        item,
        {
          ...item,
          id: 'p',
          server: { name: 'Desk', on: 'fallback' },
          paused: '0',
          specialty: 'x'.repeat(300)
        },
        { ...item, id: 'q', server: { on: 'Lab' }, paused: 1 },
        { ...item, id: 'invalid', server: {} },
        null,
        { name: 'missing id' }
      ]
    }
  })
  assert.deepEqual(entries, [
    {
      id: 'b',
      name: 'Local',
      agent: 'codex',
      paused: true,
      server: '',
      specialty: 'Code review and testing'
    },
    { id: 'p', name: 'Local', agent: 'codex', paused: false, server: 'Desk', specialty: 'x'.repeat(240) },
    {
      id: 'q',
      name: 'Local',
      agent: 'codex',
      paused: true,
      server: 'Lab',
      specialty: 'Code review and testing'
    }
  ])
  for (const bad of [
    null,
    [],
    { ok: false, result: { bots: [] } },
    { ok: true },
    { ok: true, result: { bots: {} } }
  ])
    assert.throws(() => projectBotDirectory(bad), /invalid metadata/)
})

test('roster reads only local launch settings and normalizes pause flags in an isolated profile', async () => {
  await withProfile(async (db, _file, { source }) => {
    const bots = [true, 'true', '1', 1, false, '0', 'invalid'].map((paused, i) => ({
      id: String(i),
      name: 'Agent',
      folderWorkspaceId: solo,
      chatSessionId: sid,
      hostId: 'local',
      agent: 'codex',
      paused,
      launch: { model: '  ' + 'm'.repeat(90), options: { effort: ' ' + 'e'.repeat(45), ignored: 'unused' } }
    }))
    db.prepare("INSERT INTO profile_state_documents VALUES ('bots', ?)").run(
      JSON.stringify([...bots, { ...bots[0], hostId: 'other' }])
    )
    const rows = await source.roster()
    assert.deepEqual(
      rows.map((b) => b.paused),
      [true, true, true, true, false, false, undefined]
    )
    assert.deepEqual(rows[0], {
      id: '0',
      name: 'Agent',
      workspace: 'folder:' + solo,
      home: sid,
      agent: 'codex',
      paused: true,
      model: 'm'.repeat(80),
      effort: 'e'.repeat(32)
    })
  })
})

test('Windows profile with 15 legacy, 6 DSH and one CodeBuddy bot reaches the board and status bar once each', async () => {
  await withProfile(async (db, _file, { source }) => {
    const bots = Array.from({ length: 22 }, (_, i) => ({
      id: 'bot-' + i,
      name: 'Member ' + i,
      agent: i < 15 ? 'codex' : i < 21 ? 'dsh' : 'codebuddy',
      hostId: 'local',
      folderWorkspaceId: solo.slice(0, -2) + String(i).padStart(2, '0'),
      chatSessionId: testId(7).slice(0, -3) + String(i).padStart(3, '0')
    }))
    const put = db.prepare('INSERT INTO profile_state_documents VALUES (?, ?)')
    put.run('bots', JSON.stringify(bots.slice(0, 15)))
    put.run('botsNewerAgents', JSON.stringify(bots.slice(15)))
    const roster = await source.roster()
    const book = empty()
    const turns = bots.slice(15).map((b) => ({
      ...native(t - 1000), sid: b.chatSessionId, workspace: 'folder:' + b.folderWorkspaceId
    }))
    syncLocal(book, { roster, turns, page: null, members: [] }, t)
    assert.deepEqual(book.bots.map((b) => [b.id, b.agent]), bots.map((b) => ['local/' + b.id, b.agent]))
    const summary = statusBarSummary(book, t, { host: 'local' })
    assert.equal(summary.total, 22)
    assert.equal(summary.active, 7)
    assert.equal(describe(book, book.bots[21], '', t).today, 1000)
  })
})

test('avatar references follow the active roster, never persist and cannot select arbitrary files', async () => {
  await withProfile(async (db, file, { source, worker }) => {
    const put = db.prepare('INSERT OR REPLACE INTO profile_state_documents VALUES (?, ?)')
    const base = { hostId: 'local', folderWorkspaceId: solo, name: 'Sample', agent: 'dsh' }
    const uploaded = { ...base, id: 'b', folder: 'bot-1', avatar: 'upload:a1b2', avatarRevision: 1 }
    put.run('bots', JSON.stringify([
      { ...base, id: 'b', avatar: '🦊' }, { ...base, id: 'c', avatar: 'mascot:D1' },
      { ...base, id: 'd', avatar: '👩‍💻' }, { ...base, id: 'e', avatar: 'https://example.invalid/p.png' },
      { ...base, id: 'f', avatar: '<img onerror=alert(1)>' }, { ...uploaded, id: 'g', folder: '../etc' },
      { ...base, id: 'h', avatar: 'mascot:../../secret' }, { ...uploaded, id: 'i', folder: 'CON' }
    ]))
    put.run('botsNewerAgents', JSON.stringify([uploaded]))
    const rows = await source.roster()
    assert.deepEqual(rows.map((r) => r.avatar), [
      'upload:a1b2:1', 'mascot:D1', '👩‍💻', undefined, undefined, undefined, undefined, undefined
    ])
    const book = empty()
    syncLocal(book, { ...input(), roster: rows }, t)
    assert.equal(book.bots[0].avatar, 'upload:a1b2:1')
    assert.equal(JSON.stringify(book).includes('bot-1'), false)
    assert.ok(!JSON.stringify(worker.persistable(book)).includes('avatar'))
    assert.equal(worker.restore(encode(book)).bots[0].avatar, undefined)
    const homes = path.dirname(file)
    const folder = join(homes, 'bot-1')
    await mkdir(folder)
    const png = Buffer.alloc(AVATAR_CHUNK + 24)
    png.write('89504e470d0a1a0a0000000d49484452', 'hex')
    png.writeUInt32BE(512, 16)
    png.writeUInt32BE(512, 20)
    png.fill(42, AVATAR_CHUNK)
    const image = join(folder, 'avatar.png')
    await writeFile(image, png)
    const first = await source.avatarChunk(rows[0], 0, homes)
    const last = await source.avatarChunk(rows[0], 1, homes)
    assert.equal(first?.more, true)
    assert.equal(last?.more, false)
    assert.ok(Buffer.byteLength(JSON.stringify(first)) < 1024 * 1024)
    assert.ok(Buffer.from(first!.data + last!.data, 'base64').equals(png))
    for (const index of [-1, 0.5, 2, 4, NaN]) assert.equal(await source.avatarChunk(rows[0], index, homes), null)
    for (const bad of ['..', '..\\etc', 'C:\\temp', '/tmp', '.', 'NUL', 'a:stream', 'x\0x'])
      assert.equal(await source.avatarChunk({ ...rows[0], avatarFolder: bad }, 0, homes), null)
    await writeFile(join(homes, 'D1-Test.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    assert.ok((await source.avatarChunk(rows[1], 0, homes, homes))?.data)
    assert.equal(await source.avatarChunk(rows[2], 0, homes, homes), null)
    await writeFile(image, 'not a PNG')
    assert.equal(await source.avatarChunk(rows[0], 0, homes), null)
    await writeFile(image, Buffer.alloc(2 * 1024 * 1024 + 1))
    assert.equal(await source.avatarChunk(rows[0], 0, homes), null)
    await rm(image)
    if (process.platform !== 'win32') {
      await writeFile(join(homes, 'sample.png'), png)
      fs.symlinkSync(join(homes, 'sample.png'), image)
      assert.equal(await source.avatarChunk(rows[0], 0, homes), null)
    }
    const read = source.localReader()
    assert.equal((await read(true)).roster?.[0].avatar, 'upload:a1b2:1')
    put.run('botsNewerAgents', JSON.stringify([{ ...uploaded, avatarRevision: 2 }]))
    assert.equal((await read(false, true)).roster?.[0].avatar, 'upload:a1b2:2')
    put.run('botsNewerAgents', JSON.stringify([{ ...uploaded, avatar: null }]))
    assert.equal((await read(false, true)).roster?.[0].avatar, undefined)
  })
})

test('avatar bridge requires a current local bot and revision and ignores panel-supplied folders', async () => {
  await withProfile(async (db, _file, { source, worker, home }) => {
    const put = db.prepare("INSERT OR REPLACE INTO profile_state_documents VALUES ('bots', ?)")
    const item = { id: 'b', folder: 'example', hostId: 'local', folderWorkspaceId: solo, avatar: 'upload:v1' }
    put.run(JSON.stringify([item]))
    const folder = join(home, '.orca', 'bots', 'example')
    await mkdir(folder, { recursive: true })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvZAAAAAElFTkSuQmCC', 'base64')
    await writeFile(join(folder, 'avatar.png'), png)
    let stop!: () => Promise<void>
    const host = mockHost()
    const mounted = await mountWorker({
      default(orca) {
        stop = worker.start(
          orca,
          async () => ({
            ...input(),
            roster: await source.roster(),
            openChats: [{ bot: 'local/b', sid: solo, homeChat: true, current: true }]
          }),
          () => t,
          0,
          async () => null,
          undefined, undefined, undefined, undefined, undefined, undefined,
          (jump, sidebar) => workflowHandlers(
            orca,
            {
              focus: async () => '',
              match: async (targets) => targets.map((target) => associate([], target)),
              list: async () => buildWorkflowCatalog([{ host: 'local', id: 'b', name: 'B' }], []),
              graph: async () => { throw Error('not selected') },
              message: async () => letter()
            },
            undefined,
            jump,
            (rpc) => workflowServer(rpc, { port: 0 }),
            sidebar
          )
        )
      },
      deactivate: () => stop()
    }, { host })
    try {
      const query = { botId: 'local/b', avatar: 'upload:v1', index: 0, folder: '../ignored' }
      const { url } = await mounted.request('attendance.workflowBrowser', { sid: 'unlinked' })
      const { rpc } = await enterWorkflow(url)
      const portrait = async (request: typeof query) => (await (await rpc('attendance.avatar', request)).json()).output
      assert.equal(await portrait(query), null)
      const { output } = await (await rpc('attendance.workflowCatalog')).json()
      assert.equal(output.bots[0].avatar, query.avatar)
      const workflowId = output.bots[0].windows[0].workflowId
      assert.match(workflowId, /^session:[a-f0-9]{20}$/)
      assert.deepEqual(output.bots[0].windows, [{ sid: solo, homeChat: true, current: true, workflowId }])
      assert.ok(!JSON.stringify(output).includes('example'))
      assert.equal((await portrait(query)).data, png.toString('base64'))
      assert.equal(await portrait({ ...query, botId: 'peer/b' }), null)
      assert.equal(await portrait({ ...query, avatar: 'upload:v2' }), null)
      const reply = await mounted.request('attendance.avatar', query)
      assert.equal(reply?.data, png.toString('base64'))
      assert.equal(await mounted.request('attendance.avatar', { ...query, botId: 'peer/b' }), null)
      assert.equal(await mounted.request('attendance.avatar', { ...query, avatar: 'upload:v2' }), null)
      const before = mounted.posts.length
      put.run(JSON.stringify([{ ...item, avatar: '🌱' }]))
      await mounted.request('attendance.refresh')
      assert.ok(mounted.posts.length > before)
      assert.equal(await mounted.request('attendance.avatar', query), null)
      assert.equal(await portrait(query), null)
      assert.equal(restore(host.data().storage['attendance.v1']).bots[0].avatar, undefined)
    } finally {
      await mounted.deactivate()
    }
  })
})

test('both history paths retain beyond 1,800 records and bound the latest 3,600 independently of roster size', () => {
  const turns = Array.from({ length: 3601 }, (_, i) => span(t - 2 * i - 2, t - 2 * i - 1))
  for (const legacy of [true, false]) {
    const book = empty()
    book.history = turns.slice().reverse()
    if (legacy) apply(book, assemble(input(), t), t)
    else syncLocal(book, input(), t)
    assert.equal(book.history.length, 3600)
    assert.equal(book.history[0].until, t - 1)
    assert.equal(book.history.at(-1)?.until, t - 7199)
    assert.ok(book.warnings.some((w) => w.includes('3,600')))
    assert.equal(restore(encode(book)).history.length, 3600)
  }
})

test('oversized history snapshots remain readable and keep the most recent turns and live state', () => {
  const book = run()
  book.history = Array.from({ length: 3600 }, (_, i) => ({
    ...span(t - i - 1, t - i), uid: String(i), group: '组'.repeat(180)
  }))
  const saved = restore(encode(book))
  assert.equal(book.history.length, 3600)
  assert.ok(saved.history.length > 1800 && saved.history.length < book.history.length)
  assert.equal(saved.history[0].uid, '0')
  assert.equal(saved.history.at(-1)?.uid, String(saved.history.length - 1))
  assert.equal(saved.sessions.length, book.sessions.length)
  assert.ok(saved.warnings.includes('快照大小受限，已省略部分较早记录'))
})

test('confirmed local deletion retires the roster and active references but preserves work history', async () => {
  const b = empty()
  const x = input()
  const item = { uid: 'one', botId: 'b', chatId: solo, number: 1 }
  x.needsYou = [{ ...item, start: t, end: 0 }]
  x.activeItems = [{ ...item, status: 'needs_you' }]
  x.turns = [{ ...native(), sid: solo, convName: 'private' }]
  x.openChats = [{ bot: a.bot, sid: solo, homeChat: true }]
  syncLocal(b, x, t)
  b.history = [span(t - 5000, t - 3000)]
  b.pauses = [span(t - 3000, t - 2000)]
  b.liveOnly = [{ ...a, seen: t }]
  b.unreadReplies = [{ ...a, key: 'reply', end: t, ackAt: 0 }]
  const peer = { ...b.bots[0], host: 'peer', id: 'peer/b' }
  b.bots.push(peer)
  const remaining = x.roster!.slice(1)
  const snapshot = { ...x, roster: remaining, turns: null, openChats: undefined }
  for (const data of [{ ...snapshot, roster: null }, { ...snapshot, rosterPartial: true }]) {
    syncLocal(b, data, t + 1)
    assert.equal(b.bots.length, 3)
    assert.equal(b.sessions.length, 1)
    assert.equal(b.needsYou?.length, 1)
  }
  syncLocal(b, { ...snapshot, rosterPartial: true, turns: [] }, t + 2)
  assert.equal(b.bots.find((bot) => bot.id === a.bot)?.ok, false)
  syncLocal(b, x, t + 3)
  assert.ok(b.sessions.length && b.sessionMeta?.[solo] && b.groups[0].members.includes(a.bot))
  syncLocal(b, snapshot, t + 4)
  assert.deepEqual(b.bots.map((bot) => bot.id), ['local/c', peer.id])
  assert.deepEqual(b.groups[0].members, ['local/c'])
  assert.equal(b.sessionMeta?.[solo], undefined)
  for (const rows of [b.sessions, b.needsYou, b.activeItems, b.unreadReplies, b.liveOnly, b.openChats])
    assert.equal(rows?.length ?? 0, 0)
  syncLocal(b, { ...snapshot, turns: x.turns }, t + 5)
  assert.deepEqual(b.bots.map((bot) => bot.id), ['local/c', peer.id])
  assert.equal(b.sessions.length + b.needsYou!.length + b.activeItems!.length, 0)
  assert.equal(statusBarSummary(b, t + 5, { host: 'local' }).total, 1)
  const { deflateRawSync } = await import('node:zlib')
  const restored = restore(deflateRawSync(JSON.stringify(persistable(b))).toString('base64'))
  assert.deepEqual(restored.bots.map((bot) => bot.id), ['local/c', peer.id])
  assert.deepEqual(restored.history, [span(t - 5000, t - 3000)])
  assert.deepEqual(restored.pauses, b.pauses)
  syncLocal(restored, { ...snapshot, turns: [], roster: [] }, t + 6)
  assert.deepEqual(restored.bots.map((bot) => bot.id), [peer.id])
})

test('absent, broken or partially readable roster documents do not certify deletion', async () => {
  await withProfile(async (db, _file, { source }) => {
    const put = db.prepare('INSERT OR REPLACE INTO profile_state_documents VALUES (?, ?)')
    const sample = { id: 'b', hostId: 'local', folderWorkspaceId: testId(1) }
    const read = source.localReader()
    assert.equal((await read(true)).rosterPartial, true)
    put.run('bots', JSON.stringify([sample]))
    assert.equal((await read(true)).rosterPartial, false)
    const invalid = ['{', '{}', '[null]', '[{}]', '[1]', '[{"hostId":12}]', '[{"hostId":"local","id":"bad"}]']
    for (const bad of invalid) {
      put.run('botsNewerAgents', bad)
      const partial = await read(true)
      assert.equal(partial.rosterPartial, true)
      assert.deepEqual(partial.roster?.map((b) => b.id), ['b'])
    }
    put.run('botsNewerAgents', '[]')
    put.run('bots', JSON.stringify([{ ...sample, hostId: 'remote' }]))
    const remoteOnly = await read(true)
    assert.equal(remoteOnly.rosterPartial, false)
    assert.deepEqual(remoteOnly.roster, [])
    put.run('bots', '[]')
    const empty = await read(true)
    assert.equal(empty.rosterPartial, false)
    assert.deepEqual(empty.roster, [])
  })
})

test('all local Bot workspaces retain their tabs but only the foreground selection is current', async () => {
  await withProfile(async (db, _file, { source }) => {
    const put = db.prepare('INSERT OR REPLACE INTO profile_state_documents VALUES (?, ?)')
    const workspace = 'folder:' + testId(1), other = 'folder:' + testId(2)
    put.run('bots', JSON.stringify([
      { id: 'b', name: 'A', hostId: 'local', folderWorkspaceId: testId(1), chatSessionId: solo },
      { id: 'c', name: 'B', hostId: 'local', folderWorkspaceId: testId(2) }
    ]))
    const tab = (id: string, worktreeId = workspace) => ({
      contentType: 'agent-session', worktreeId, executionHostId: 'local',
      id: 'structured-agent-session-' + id, entityId: id, label: 'Private tab', unrelated: 'ignored'
    })
    const selected = { ...tab(testId(7)), customLabel: 'Renamed   tab' }
    const ws = {
      activeWorkspaceKey: workspace,
      activeWorktreeId: other,
      activeTabIdByWorktree: { [workspace]: selected.id },
      unifiedTabs: {
        [workspace]: [
          { ...tab(solo), label: 'Home' }, tab(testId(8)), selected, tab(testId(7)),
          { ...tab(testId(4)), contentType: 'room' }, { ...tab(testId(5)), contentType: 'editor' },
          { ...tab(testId(3)), executionHostId: 'peer' }, tab(testId(2), other), tab('invalid')
        ],
        [other]: [tab(testId(9), other)]
      }
    }
    const set = (value: unknown) => put.run('workspaceSession', JSON.stringify(value))
    set(ws)
    const read = source.localReader()
    const data = await read(true)
    const front = [
      { bot: a.bot, sid: solo, homeChat: true },
      { bot: a.bot, sid: testId(8), homeChat: false, title: 'Private tab' },
      { bot: a.bot, sid: testId(7), homeChat: false, title: 'Renamed tab' }
    ]
    const back = { bot: 'local/c', sid: testId(9), homeChat: false, title: 'Private tab' }
    assert.deepEqual(data.openChats, [
      ...front.map((chat, i) => ({ ...chat, activeWorkspace: true, ...(i === 2 ? { current: true } : {}) })),
      back
    ])
    const b = empty()
    syncLocal(b, { ...data, turns: [] }, t)
    assert.deepEqual(b.openChats, data.openChats)
    const { deflateRawSync } = await import('node:zlib')
    assert.equal('openChats' in persistable(b), false)
    assert.equal('openChats' in restore(deflateRawSync(JSON.stringify(b)).toString('base64')), false)
    set({ ...ws, activeWorkspaceKey: undefined, activeTabId: tab(testId(9)).id })
    assert.deepEqual((await read(false, true)).openChats, [
      ...front,
      { ...back, activeWorkspace: true, current: true }
    ])
    for (const update of [
      { activeWorkspaceExecutionHostId: 'peer' }, { activeWorkspaceKey: 'project:elsewhere' }
    ]) {
      set({ ...ws, ...update })
      assert.deepEqual(await source.readOpenChats(data.roster!), [...front, back])
    }
    set({ ...ws, unifiedTabs: { ...ws.unifiedTabs, [workspace]: [] } })
    assert.deepEqual(await source.readOpenChats(data.roster!), [back])
    set(ws)
    const roster = data.roster!
    assert.deepEqual(await source.readOpenChats([...roster, { ...roster[0], id: 'ambiguous' }]), [back])
    set({ ...ws, unifiedTabs: {} })
    assert.deepEqual(await source.readOpenChats(roster), [])
    syncLocal(b, { ...data, turns: [], openChats: [] }, t + 1)
    assert.equal(b.openChats, undefined)
    put.run('workspaceSession', '{')
    const bad = await read(true)
    assert.equal(bad.openChats, null)
    assert.equal(bad.rosterPartial, false)
  })
})

test('open tabs use matching local conversation names and respect manual labels without storing titles', async () => {
  await withProfile(async (db, _file, { source }) => {
    const workspace = 'folder:' + testId(1)
    const bot = { id: 'b', workspace, home: testId(10) }
    const tab = (i: number, label: string, customLabel?: string) => ({
      id: 'tab-' + i, entityId: testId(i), contentType: 'agent-session', label, customLabel
    })
    const tabs = [
      tab(2, 'Codex Chat'), tab(3, 'Outdated title'), tab(4, 'Original', '   Chosen   label  '),
      tab(5, 'Local 5'), tab(6, 'Local 6'), tab(7, 'Codex Chat'), tab(8, 'Fallback')
    ]
    db.prepare("INSERT INTO profile_state_documents VALUES ('workspaceSession',?)").run(JSON.stringify({
      activeWorkspaceKey: workspace, activeTabId: tabs[0].id, unifiedTabs: { [workspace]: tabs }
    }))
    const records = new DatabaseSync(source.journalFile)
    try {
      records.exec('CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY, record_json TEXT)')
      const write = records.prepare('INSERT OR REPLACE INTO agent_session_records VALUES (?, ?)')
      const save = (i: number, title: string, ws = workspace, host = 'local') =>
        write.run(testId(i), JSON.stringify({
          conversationName: title, location: { workspaceId: ws, executionHostId: host },
          unrelated: 'never send this field'
        }))
      save(2, 'Current   conversation')
      save(3, 'Current   conversation')
      save(4, 'Automatic')
      save(5, 'Other workspace', 'folder:c')
      save(6, 'Other host', workspace, 'remote')
      save(9, 'Closed chat')
      write.run(testId(8), '{')
      const opened = await source.readOpenChats([bot])
      assert.deepEqual(opened.map((c) => c.title), [
        'Current conversation', 'Current conversation', 'Chosen label', 'Local 5', 'Local 6', undefined, 'Fallback'
      ])
      assert.equal(opened.filter((c) => c.current).length, 1)
      assert.equal(opened[0].sid, testId(2))
      const book = { ...empty(), openChats: opened }
      assert.ok(!/never send|Other host|Other workspace|Closed chat/.test(JSON.stringify(opened)))
      assert.equal('openChats' in persistable(book), false)
      save(2, 'Updated ' + 'z'.repeat(110))
      const renamed = await source.readOpenChats([bot])
      assert.equal(renamed[0].title, 'Updated ' + 'z'.repeat(72))
      assert.equal(renamed[1].title, 'Current conversation')
    } finally {
      records.close()
    }
  })
})

test('a conversation rename follows journal updates even when the open tab layout never changes', async () => {
  await withProfile(async (db, _file, { source }) => {
    const put = db.prepare('INSERT INTO profile_state_documents VALUES (?, ?)')
    const workspace = 'folder:' + testId(1), sid = testId(2)
    put.run('bots', JSON.stringify([
      { id: 'b', name: 'A', hostId: 'local', folderWorkspaceId: testId(1), chatSessionId: solo }
    ]))
    put.run('workspaceSession', JSON.stringify({
      activeWorkspaceKey: workspace,
      activeTabId: 't',
      unifiedTabs: { [workspace]: [{ id: 't', entityId: sid, contentType: 'agent-session', label: 'Codex Chat' }] }
    }))
    const groups = new DatabaseSync(source.dispatchFile)
    try {
      groups.exec('CREATE TABLE bot_groups(id TEXT PRIMARY KEY, record TEXT)')
    } finally {
      groups.close()
    }
    const records = new DatabaseSync(source.journalFile)
    try {
      records.exec('CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY, record_json TEXT)')
      const write = records.prepare('INSERT OR REPLACE INTO agent_session_records VALUES (?, ?)')
      const read = source.localReader()
      const initial = await read(true)
      assert.equal(initial.openChats?.length, 1)
      assert.equal(initial.openChats?.[0].title, undefined)
      for (const conversationName of ['First title', 'Renamed in place']) {
        write.run(sid, JSON.stringify({ conversationName, location: { workspaceId: workspace, executionHostId: 'local' } }))
        const next = await read()
        assert.equal(next.roster, initial.roster)
        assert.deepEqual(next.openChats, [{ ...initial.openChats![0], title: conversationName }])
      }
    } finally {
      records.close()
    }
  })
})

test('switching workspaces keeps all tabs of busy Bots, collapses idle sets and follows closures', () => {
  const b = empty()
  syncLocal(b, input(), t)
  const idle = row(b, t)
  const other = { ...idle, bot: { ...idle.bot, id: 'local/other', name: 'Other' } }
  const rows = [idle, other]
  const first = [solo, testId(2), testId(3), testId(4)].map((sid) => ({
    bot: a.bot, sid, homeChat: sid === solo, ...(sid !== solo ? { title: 'Repeated' } : {})
  }))
  const second = [testId(5), testId(7)].map((sid) => ({ bot: other.bot.id, sid, homeChat: sid === testId(5) }))
  const graph = () => buildGlobalTopology(rows, b, '', t, createI18n('zh-Hans'))
  b.openChats = [...first.map((c, i) => ({ ...c, current: i === 3 })), ...second]
  assert.deepEqual(graph().lanes.map((l) => l.execs.length), [4])
  assert.equal(graph().idle[0].openTabs?.length, 2)
  b.openChats = [...first, ...second.map((c, i) => ({ ...c, current: i === 1 }))]
  const running = { ...run().sessions[0], bot: a.bot, sid: testId(3), group: '' }
  const lane = () => graph().lanes.find((l) => l.bot.botId === a.bot)
  rows[0] = { ...idle, active: [running], state: 'working' }
  assert.equal(graph().execs, 1)
  assert.equal(lane()?.execs.length, 4)
  assert.equal(lane()?.execs.filter((s) => s.status === 'working').length, 1)
  assert.ok(lane()?.execs.every((s) => s.tab === 'open'))
  assert.equal(graph().lanes.flatMap((l) => l.execs).filter((s) => s.tab === 'current').length, 1)
  rows[0] = idle
  b.activeItems = [{ bot: a.bot, chatId: solo, group: '', status: 'needs_you', uid: 'i', number: 1 }]
  assert.equal(lane()?.execs.length, 4)
  assert.equal(lane()?.execs.find((s) => s.taskIds.length)?.name, '主聊天')
  b.activeItems = []
  b.unreadReplies = [{ bot: a.bot, group: '', sid: solo, key: 'a', end: t, ackAt: 0 }]
  assert.equal(lane()?.execs.length, 4)
  assert.equal(lane()?.execs.filter((e) => e.reply).length, 1)
  b.openChats = b.openChats.filter((c) => c.sid !== testId(4))
  assert.equal(lane()?.execs.length, 3)
  b.unreadReplies = []
  assert.equal(lane(), undefined)
  assert.equal(graph().idle[0].openTabs?.length, 3)
  assert.equal(graph().execs + graph().tasks, 0)
  b.openChats = first.map((c) => ({ ...c, activeWorkspace: true }))
  assert.equal(lane()?.execs.length, 4)
  assert.ok(lane()?.execs.every((e) => e.tab === 'open'))
  assert.equal(graph().idle[0].openTabs, undefined)
  assert.equal(buildGlobalTopology(rows, b, a.group, t).lanes.length, 0)
})

test('folded Bots line up with live lanes and only draw the requested open chats', () => {
  const book = empty()
  syncLocal(book, input(), t)
  const first = row(book, t)
  const other = { ...first, bot: { ...first.bot, id: 'local/second' } }
  const active = { ...first, bot: { ...first.bot, id: 'local/active' } }
  const many = Array.from({ length: 38 }, (_, i) => ({
    bot: first.bot.id, sid: 'chat-' + i, homeChat: i === 0
  }))
  book.openChats = [
    ...many,
    { bot: other.bot.id, sid: 'another', homeChat: true },
    { bot: active.bot.id, sid: 'selected', homeChat: true, current: true }
  ]
  for (const tasks of [false, true]) {
    book.activeItems = tasks
      ? [{ bot: active.bot.id, chatId: 'selected', group: '', status: 'needs_you', uid: 'item', number: 1 }]
      : []
    const graph = buildGlobalTopology([first, other, active], book, '', t)
    assert.equal(graph.idle.length, 2)
    const live = layoutGlobalTopology(graph)
    const layout = (...ids: string[]) =>
      layoutGlobalTopology(graph, { group: 'idle', expanded: new Set(ids) })
    const closed = layout()
    assert.equal(closed.nodes.length, 2)
    assert.equal(closed.edges.length, 0)
    const [a, b] = closed.nodes
    assert.equal(a.x, b.x)
    assert.ok(b.y > a.y + a.h)
    const opened = layout(first.bot.id)
    const [root, ...rest] = opened.nodes
    assert.equal(live.width, tasks ? 736 : 524)
    assert.equal(opened.width, live.width)
    assert.ok(root.x + root.w < rest[0].x)
    assert.equal(root.y, rest[0].y)
    assert.equal(root.x, live.nodes[0].x)
    assert.equal(root.y, a.y)
    assert.equal(rest.length, 39)
    assert.equal(opened.edges.length, 38)
    assert.ok(opened.edges.every((e, i) => e.from === root.id && e.to === rest[i].id &&
      e.kind === 'chat' && e.status === 'idle'))
    assert.ok(rest.slice(0, 38).every((n) => n.x === live.nodes[1].x &&
      n.x + n.w <= opened.width && n.y + n.h <= opened.height))
    assert.ok(rest.at(-1)!.y >= rest[37].y + rest[37].h)
    assert.equal(layout(first.bot.id, other.bot.id).edges.length, 39)
    assert.equal(layout(other.bot.id).edges.length, 1)
    const all = [...live.nodes, ...opened.nodes]
    assert.equal(new Set(all.map((n) => n.id)).size, all.length)
    assert.equal(graph.execs, 0)
  }
})

test('current split workspace tabs override a stale legacy snapshot and follow the selected tab group', async () => {
  await withProfile(async (db, _file, { source }) => {
    db.exec(`
      ALTER TABLE profile_state_documents ADD COLUMN revision INTEGER DEFAULT 0;
      CREATE TABLE profile_state_document_parts_meta(domain TEXT PRIMARY KEY, revision INTEGER, legacy_revision INTEGER);
      CREATE TABLE profile_state_document_parts(
        domain TEXT, part_key TEXT, payload TEXT, PRIMARY KEY (domain, part_key)
      );
    `)
    const ws = 'folder:' + testId(1), old = 'folder:' + testId(2)
    const bots = [{ id: 'b', workspace: ws, home: solo }, { id: 'c', workspace: old, home: testId(8) }]
    const tab = (entityId: string, groupId: string, worktreeId = ws) => ({
      id: 'structured-agent-session-' + entityId, entityId, groupId, worktreeId,
      executionHostId: 'local', contentType: 'agent-session', label: entityId === solo ? 'Home' : 'Review'
    })
    const home = tab(solo, 'left'), current = tab(testId(7), 'left'), stale = tab(testId(8), 'other', old)
    db.prepare("INSERT INTO profile_state_documents VALUES ('workspaceSession', ?, 5)").run(JSON.stringify({
      activeWorkspaceKey: old, unifiedTabs: { [old]: [stale] }, activeTabId: stale.id
    }))
    const read = () => source.readOpenChats(bots)
    assert.equal((await read())[0].sid, stale.entityId)
    db.exec("INSERT INTO profile_state_document_parts_meta VALUES ('workspaceSession', 20, 5)")
    const save = db.prepare("INSERT OR REPLACE INTO profile_state_document_parts VALUES ('workspaceSession', ?, ?)")
    const put = (key: string[], value: unknown) => save.run(JSON.stringify(key), JSON.stringify(value))
    put(['activeWorkspaceKey'], ws)
    put(['activeWorktreeId'], ws)
    put(['activeWorkspaceExecutionHostId'], null)
    put(['activeTabId'], null)
    put(['unifiedTabs', old], [stale])
    put(['unifiedTabs', ws], [home, current])
    put(['activeGroupIdByWorktree', ws], 'left')
    const group = { id: 'left', worktreeId: ws, activeTabId: current.id, tabOrder: [home.id, current.id] }
    put(['tabGroups', ws], [group])
    // Unrelated payloads are never parsed, even if the same document stores them.
    save.run(JSON.stringify(['unrelated', ws]), '{')
    const opened = await read()
    const background = { bot: 'local/c', sid: stale.entityId, homeChat: true, title: 'Review' }
    assert.deepEqual(opened, [
      { bot: a.bot, sid: solo, homeChat: true, activeWorkspace: true },
      { bot: a.bot, sid: current.entityId, homeChat: false, title: 'Review', activeWorkspace: true, current: true },
      background
    ])
    // A malformed background layout cannot erase otherwise valid open chats.
    save.run(JSON.stringify(['unifiedTabs', old]), '{')
    assert.deepEqual(await read(), opened.slice(0, 2))
    put(['unifiedTabs', old], [stale])
    const book = run()
    book.openChats = opened
    book.sessions = [{ ...book.sessions[0], sid: current.entityId, group: '' }]
    const graph = buildGlobalTopology([row(book, t)], book, '', t)
    assert.equal(graph.execs, 1)
    const chats = graph.lanes[0].execs
    assert.equal(chats.length, 2)
    assert.equal(chats.find((c) => c.tab === 'current')?.status, 'working')
    assert.deepEqual(chats.find((c) => c.status === 'idle')?.jump, { kind: 'chat', botId: a.bot, chatId: solo })
    put(['activeTabIdByWorktree', ws], current.id)
    put(['tabGroups', ws], [{ ...group, activeTabId: home.id }])
    assert.equal((await read()).find((c) => c.current)?.sid, solo)
    const secondary = tab(testId(9), 'right')
    put(['unifiedTabs', ws], [home, current, secondary, { ...stale, worktreeId: ws, executionHostId: 'peer' }])
    put(['tabGroups', ws], [group, { ...group, id: 'right', activeTabId: secondary.id, tabOrder: [secondary.id] }])
    put(['activeGroupIdByWorktree', ws], 'right')
    assert.deepEqual((await read()).filter((c) => c.current).map((c) => c.sid), [secondary.entityId])
    put(['activeWorkspaceExecutionHostId'], 'peer')
    const unfocused = await read()
    assert.equal(unfocused.length, 4)
    assert.ok(unfocused.every((c) => !c.current && !c.activeWorkspace))
    put(['activeWorkspaceExecutionHostId'], 'local')
    put(['unifiedTabs', ws], [])
    assert.deepEqual(await read(), [background])
    db.exec("DELETE FROM profile_state_document_parts WHERE domain='workspaceSession'")
    assert.deepEqual(await read(), [])
  })
})

test('opening, switching and closing Bot tabs updates the panel without refreshing or starting a turn', async () => {
  await withProfile(async (db, _file, { source, worker }) => {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    const workspace = 'folder:' + testId(1)
    const data = input()
    data.roster![0].workspace = workspace
    const put = db.prepare("INSERT OR REPLACE INTO profile_state_documents VALUES ('workspaceSession',?)")
    const save = (ids: string[], current?: string) => put.run(JSON.stringify({
      activeWorkspaceKey: workspace,
      activeTabIdByWorktree: { [workspace]: current },
      unifiedTabs: { [workspace]: ids.map((id) => ({ id, entityId: id, contentType: 'agent-session' })) }
    }))
    save([])
    const host = mockHost()
    let stop!: () => Promise<void>
    const mounted = await mountWorker({
      default(orca) {
        stop = worker.start(
          orca,
          async (force, changed) => ({
            ...data, openChats: force || changed ? await source.readOpenChats(data.roster!) : undefined
          }),
          () => t, 30_000, async () => data.page, undefined, source.readSidebarHost
        )
      },
      deactivate: () => stop()
    }, { host })
    try {
      const snapshot = () => mounted.request('attendance.read')
      assert.equal((await snapshot()).openChats, undefined)
      const ids = [solo, testId(8)]
      for (const current of [...ids, undefined]) {
        const posts = mounted.posts.length
        save(current ? ids : [], current)
        const deadline = Date.now() + 6000
        let next = await snapshot()
        while (Date.now() < deadline && next.openChats?.find((tab) => tab.current)?.sid !== current) {
          await delay(50)
          next = await snapshot()
        }
        assert.equal(next.openChats?.find((tab) => tab.current)?.sid, current)
        assert.equal(next.openChats?.length ?? 0, current ? 2 : 0)
        assert.equal(next.sessions.length + next.history.length, 0)
        assert.ok(mounted.posts.length > posts)
        assert.equal(restore(host.data().storage['attendance.v1']).openChats, undefined)
      }
    } finally {
      await mounted.deactivate()
    }
  })
})

test('standalone panes use the terminal title and live state, never shell labels or ledger time', async () => {
  await withProfile(async (db, _file, { source }) => {
    const x = input(), owner = x.roster![0], tab = testId(1), paneKey = tab + ':' + testId(2)
    const shell = { id: tab, entityId: tab, contentType: 'terminal', worktreeId: owner.workspace,
      label: 'excluded shell', aiVaultTitle: { title: 'Terminal   title', sessionId: 'excluded' } }
    const profile = (terminal = shell) => db.prepare("INSERT OR REPLACE INTO profile_state_documents VALUES ('workspaceSession',?)")
      .run(JSON.stringify({ activeWorkspaceKey: owner.workspace, activeTabId: tab,
        unifiedTabs: { [owner.workspace]: [
          { id: 'main', entityId: solo, contentType: 'agent-session' }, terminal,
          { ...terminal, executionHostId: 'paired', entityId: testId(8) },
          { ...terminal, worktreeId: 'folder:other', entityId: testId(9) }
        ] }
      }))
    profile()
    x.openChats = await source.readOpenChats(x.roster!)
    assert.equal(x.openChats.length, 2)
    assert.deepEqual(x.openChats[1], {
      bot: a.bot, sid: tab, homeChat: false, terminal: true, activeWorkspace: true, current: true, title: 'Terminal title'
    })
    const b = empty()
    syncLocal(b, x, t)
    const graph = (at = t + 50) => buildGlobalTopology([row(b, at)], b, '', at)
    const nodes = () => graph().lanes[0].execs.filter((e) => e.terminal)
    assert.equal(nodes()[0].status, 'unknown')
    assert.equal(nodes()[0].tab, 'current')
    const main = {
      paneKey, agentType: 'codex', hasLivePty: true, orcaSessionId: uid,
      mainAgent: { state: 'working', stateStartedAt: t - 80_000 },
      conversationName: 'Fallback', prompt: 'excluded', preview: 'excluded', toolInput: 'excluded', taskTitle: 'excluded'
    }
    const runtime = projectWorktreePage({ ok: true, result: {
      hostScope: { hostIds: ['local'], omittedHostIds: [] }, truncated: false, worktrees: [{
        hostId: 'local', botHome: true, bot: owner.name, worktreeId: owner.workspace,
        agents: [main, main, { ...main, paneKey: tab + ':bad' },
          { ...main, paneKey: tab + ':' + testId(4), hasLivePty: false }]
      }]
    } })
    assert.equal(JSON.stringify(runtime).includes('excluded'), false)
    syncPeers(b, runtime, t + 1)
    assert.equal(nodes().length, 1)
    assert.equal(nodes()[0].name, 'Terminal title')
    assert.equal(nodes()[0].since, t - 80_000)
    assert.equal(nodes()[0].status, 'working')
    assert.deepEqual(nodes()[0].jump, { kind: 'terminal', botId: a.bot, paneKey })
    assert.equal(row(b, t + 2).active.length, 1)
    assert.equal(row(b, t + 2, 'local/g').active.length, 0)
    assert.equal(row(b, t + 2).today, 0)
    assert.equal(row(b, t + 2).spans.length, 0)
    assert.equal(row(b, t + 70_000).active.length, 0)
    assert.equal(persistable(b).terminals, undefined)
    assert.equal(JSON.stringify(persistable(b)).includes('Fallback'), false)
    assert.equal(JSON.stringify(persistable(b)).includes('Terminal title'), false)
    const panes = runtime.rows[0].terminals!
    panes[1] = { ...panes[0], sid: tab + ':' + testId(5), at: t + 5000, state: 'blocked' }
    syncPeers(b, runtime, t + 3)
    assert.equal(nodes().length, 2)
    assert.equal(nodes().filter((e) => e.tab === 'current').length, 1)
    assert.equal(nodes().find((e) => e.status === 'blocked')!.since, 0)
    assert.equal(row(b, t + 4).waiting.length, 1)
    assert.equal(row(b, t + 4).pauses.length, 0)
    syncLocal(b, { ...x, openChats: [x.openChats[0]] }, t + 5)
    assert.equal(nodes().length, 0)
    assert.equal(row(b, t + 6).active.length, 0)
    assert.equal(b.history.length + b.sessions.length, 0)
  })
})

test('terminal jumps re-resolve a single local pane and never select an ambiguous tab', async () => {
  const workspace = 'folder:' + testId(1), tab = testId(2), key = tab + ':' + solo
  const target = { hostId: 'local', kind: 'terminal', paneKey: key, orcaSessionId: uid,
    worktreeId: workspace, terminalHandle: 'term_exact' }
  let agents = [target, { ...target, hostId: 'paired' }, { ...target, worktreeId: 'folder:other' },
    { ...target, kind: 'chat' }, { ...target, paneKey: tab + ':' + testId(8) }]
  const calls: string[][] = []
  let navigated = true, truncated = false, cancelled = false
  const exec: OrcaCliRunner = async (args, project) => {
    calls.push(args)
    return project({ ok: true, result: args[0] === 'agent' ? { agents, truncated } : { focus: { navigated } } })
  }
  const focus = (pane: string, id: string | undefined = uid) =>
    focusLocalTerminal(workspace, pane, id, () => cancelled, exec)
  assert.equal(await focus(key), true)
  assert.deepEqual(calls[1], ['terminal', 'switch', '--terminal', 'term_exact', '--environment', 'local', '--json'])
  assert.equal(await focus(tab), false)
  assert.equal(await focus(key, solo), false)
  agents = [target]
  truncated = true
  assert.equal(await focus(tab), false)
  cancelled = true
  assert.equal(await focus(key), false)
  cancelled = false
  agents = [{ ...target, terminalHandle: '--all' }]
  assert.equal(await focus(key), false)
  assert.equal(await focus('wrong'), false)
  assert.equal(calls.filter((args) => args[0] === 'terminal').length, 1)
  agents = [target]
  navigated = false
  assert.equal(await focus(key), false)
})

test('terminal jump authorizes the recorded local workspace, ignores client lookalikes and never reopens a chat', async () => {
  const x = input(), owner = x.roster![0]
  const workspace = owner.workspace = 'folder:' + testId(3)
  const paneKey = testId(1) + ':' + testId(2)
  const botId = 'local/' + owner.id
  const target = { kind: 'terminal' as const, botId, paneKey }
  x.page!.rows[0].id = workspace
  x.page!.rows[0].terminals = [{ workspace, sid: paneKey, sessionId: uid, state: 'working', at: t }]
  x.openChats = [{ bot: botId, sid: solo, homeChat: true }]
  const calls: unknown[] = []
  let stop!: () => Promise<void>
  const mounted = await mountWorker({
    default(orca) {
      stop = start(orca, async () => x, () => t, 0, async () => x.page, undefined, undefined, undefined,
        undefined, undefined, async () => { calls.push('unexpected reopen'); return { ok: true } }, undefined,
        async (ws, key, sessionId) => { calls.push({ ws, key, sessionId }); return true })
    }, deactivate: () => stop()
  }, { host: mockHost() })
  try {
    await mounted.request('attendance.refresh')
    assert.deepEqual(await mounted.request('attendance.jump', target), { ok: true })
    for (const forged of [{ botId: 'local/c' }, { paneKey: solo }, { paneKey: 'invalid' }]) {
      assert.equal((await mounted.request('attendance.jump', { ...target, ...forged })).ok, false)
    }
    x.page!.rows[0].terminals = []
    await mounted.request('attendance.refresh')
    assert.equal((await mounted.request('attendance.jump', target)).ok, false)
    assert.deepEqual(calls, [{ ws: workspace, key: paneKey, sessionId: uid }])
  } finally {
    await mounted.deactivate()
  }
})

test('project terminals honor an explicit Bot owner even across renames and host-local name collisions', () => {
  const x = input(), bot = testId(2), workspace = 'repo::project'
  x.roster![0].id = bot
  const project = {
    worktreeId: workspace, hostId: 'local', bot: x.roster![1].name, botOwner: { botId: bot },
    agents: [{ paneKey: testId(6) + ':' + testId(7), agentType: 'codex',
      mainAgent: { state: 'working', stateStartedAt: t }, orcaSessionId: uid }]
  }
  const page = projectWorktreePage({ ok: true, result: {
    hostScope: { hostIds: ['local'], omittedHostIds: [] }, truncated: false, worktrees: [project]
  } })
  const b = empty()
  syncLocal(b, x, t)
  syncPeers(b, page, t)
  assert.equal(b.terminals?.length, 1)
  assert.equal(b.terminals?.[0].bot, 'local/' + bot)
  assert.equal(b.terminals?.[0].workspace, workspace)
  assert.equal(row(b, t).active.length, 1)
  page.rows[0].ownerId = testId(3)
  syncPeers(b, page, t + 1)
  assert.equal(b.terminals, undefined)
})

test('paired cards reject stale jump requests without opening a local namesake or changing a tab', async () => {
  const ws = 'folder:' + testId(2), botId = remoteHost + '/' + ws
  const snapshot = peerWorktreeSample(remoteHost, ['Worker'])
  snapshot.rows[0].id = ws
  snapshot.rows[0].agents.push({ ...chat(testId(8), 'working', t), tabTitle: 'Duplicate' })
  const paneKey = testId(3) + ':' + testId(4)
  snapshot.rows[0].terminals = [{ workspace: ws, sid: paneKey, sessionId: uid, state: 'done', at: t }]
  const local = input()
  local.openChats = [{ bot: a.bot, sid: solo, homeChat: true }]
  const forbidden: string[] = []
  const host = mockHost({ results: {
    'workspace.open': () => { forbidden.push('open'); return { opened: true } },
    'agents.list': () => { forbidden.push('list'); return { agents: [] } },
    'terminal.focus': () => { forbidden.push('focus'); return { focused: true } }
  } })
  let stop!: () => Promise<void>
  const mounted = await mountWorker({
    default(orca) {
      stop = start(orca, async () => local, () => t + 2000, 0, async () => snapshot,
        undefined, undefined, undefined, undefined, undefined,
        async () => { forbidden.push('reopen'); return { ok: false } }, undefined,
        async () => { forbidden.push('terminal'); return false },
        async () => { forbidden.push('close'); return 'failed' })
    }, deactivate: () => stop()
  }, { host })
  try {
    await mounted.request('attendance.refresh')
    const req = { kind: 'chat' as const, botId, chatId: solo, exact: true }
    for (const target of [
      req,
      { ...req, chatId: testId(8) },
      { kind: 'chat' as const, botId, chatId: uid },
      { kind: 'terminal' as const, botId, paneKey },
      { kind: 'bot' as const, botId }
    ]) {
      assert.deepEqual(await mounted.request('attendance.jump', target), { ok: false, reason: 'remote' })
    }
    assert.equal(await mounted.request('attendance.closeChat', { botId, chatId: solo, confirmed: true }), 'changed')
    assert.deepEqual(forbidden, [])
  } finally {
    await mounted.deactivate()
  }
})

test('only the requested local chat can close, with strict checks on the host receipt', async () => {
  const bot = { id: testId(1), name: 'Local' }
  const calls: string[][] = []
  let reply: Record<string, unknown> = { chatId: 'chat:' + solo, status: 'closed', title: 'excluded' }
  const exec: OrcaCliRunner = async (args, project) => {
    calls.push(args)
    return project({ ok: true, result: { bot: bot.name, chats: [reply] } })
  }
  const close = () => closeLocalBotChat(bot, solo, exec)
  assert.equal(await closeLocalBotChat(bot, '--all', exec), 'changed')
  assert.equal(await closeLocalBotChat({ ...bot, id: 'other' }, solo, exec), 'changed')
  assert.equal(calls.length, 0)
  assert.equal(await close(), 'closed')
  assert.deepEqual(calls[0], ['bot', 'chats', 'close', solo, '--bot=' + bot.id, '--environment', 'local', '--json'])
  reply = { chatId: uid, status: 'closed' }
  assert.equal(await close(), 'failed')
  reply = { chatId: solo, status: 'already-closed' }
  assert.equal(await close(), 'already')
  for (const [reason, decision] of [
    ['Someone is looking at it.', 'viewed'], ['It has open items.', 'items'],
    ['An automation runs in it.', 'linked'], ['It is working, has a message waiting, or waits for an answer.', 'busy'],
    ['It is a Home Chat.', 'protected'], ['It changed while it was being closed. Try again.', 'changed']
  ]) {
    reply = { chatId: solo, status: 'refused', reason }
    assert.equal(await close(), decision)
  }
  assert.equal(await closeLocalBotChat(bot, solo, async () => { throw Error('unavailable') }), 'failed')
})

test('only a superseded zero-length completion with a later settlement can be skipped', () => {
  const settled = { ...native(t - 2000, t - 2000), sid: solo, current: 0, at: t - 1000 }
  const b = empty()
  local(b, [settled], t)
  assert.equal(b.bots[0].ok, true)
  assert.deepEqual(b.warnings, [])
  assert.deepEqual(b.history, [])
  assert.deepEqual(b.sessions, [])

  for (const change of [
    { current: 1 }, { last: 'open' }, { at: settled.end }, { at: t + 1 },
    { phase: 'running' }, { result: 'unconfirmed' }, { end: settled.start - 1 }, { uid: '' }
  ]) {
    const invalid = empty()
    local(invalid, [{ ...settled, ...change }], t)
    assert.equal(invalid.bots[0].ok, false)
    assert.deepEqual(invalid.history, [])
  }
})

test('close handler rechecks a full snapshot and refuses stale, remote, busy and incomplete targets', async () => {
  const owner = testId(1), bot = 'local/' + owner, home = testId(2), work = testId(3)
  const workspace = 'folder:' + testId(4)
  const idle = { bot, sid: solo, title: 'Same title', homeChat: false }
  const request = { botId: bot, chatId: solo, confirmed: true as const }
  const data: Inputs = {
    roster: [{ id: owner, name: 'Local', agent: 'codex', workspace, home }],
    members: [], page: { hosts: ['local'], omitted: [], partial: false, rows: [] },
    turns: [
      { ...native(t - 2000, t - 2000), workspace, sid: testId(8), current: 0, at: t - 1000 },
      { ...native(t - 1500, t - 1000, '2/1'), workspace, sid: testId(8) }
    ],
    activeItems: [{ botId: owner, uid: '123', number: 1, chatId: work, status: 'needs_you' }],
    openChats: [
      { ...idle, sid: home, homeChat: true }, { ...idle, sid: uid, current: true },
      { ...idle, sid: testId(5), terminal: true }, { ...idle, sid: work }, idle
    ]
  }
  let stop!: () => Promise<void>
  const calls: string[] = []
  let next: CloseChatStatus = 'viewed'
  const mounted = await mountWorker({
    default(orca) {
      stop = start(orca, async () => structuredClone(data), () => t, 0, async () => data.page,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        async (target, id) => { calls.push(target.id + '/' + id); return next })
    }, deactivate: () => stop()
  }, { host: mockHost() })
  try {
    const close = (fields: Partial<typeof request> = {}) =>
      mounted.request('attendance.closeChat', { ...request, ...fields })
    const first = await mounted.request('attendance.read')
    const lane = buildGlobalTopology([row(first, t)], first, '', t).lanes[0]
    assert.deepEqual(first.history.map((h) => h.uid), ['2/1'])
    assert.deepEqual(lane.execs.filter((e) => e.closable).map((e) => e.jump), [
      { kind: 'chat', botId: bot, chatId: solo }
    ])
    assert.equal(await close({ confirmed: false as true }), 'changed')
    assert.equal(await close({ botId: remoteHost + '/' + owner }), 'changed')
    for (const chatId of [home, uid, work, testId(5), testId(9)]) assert.equal(await close({ chatId }), 'changed')
    data.rosterPartial = true
    assert.equal(await close(), 'changed')
    data.rosterPartial = false
    data.openChats![4] = { ...idle, current: true }
    assert.equal(await close(), 'changed')
    data.openChats![4] = idle
    await mounted.request('attendance.refresh')
    data.activeItems = null
    assert.equal(await close(), 'changed')
    data.activeItems = []
    assert.deepEqual(calls, [])
    assert.equal(await close(), 'viewed')
    assert.equal((await mounted.request('attendance.read')).openChats?.length, 5)
    next = 'closed'
    const results = await Promise.all([close(), close()])
    assert.deepEqual(results.sort(), ['busy', 'closed'])
    assert.deepEqual(calls, [owner + '/' + solo, owner + '/' + solo])
    const after = await mounted.request('attendance.read')
    assert.equal(after.openChats?.length, 4)
    assert.equal(after.openChats?.some((c) => c.sid === solo), false)
    assert.equal(after.openChats?.some((c) => c.sid === uid && c.current), true)
    assert.equal(await close(), 'changed')
  } finally {
    await mounted.deactivate()
  }
})

test('tabs, items, unread badges and running turns share one session without changing totals', () => {
  const b = empty()
  syncLocal(b, input(), t)
  const opened = [solo, testId(7), testId(8)].map((id) => ({
    bot: a.bot, sid: id, homeChat: id === solo, current: id === testId(7), title: 'Same name'
  }))
  b.openChats = opened
  const graph = () => buildGlobalTopology([row(b, t)], b, '', t)
  const idle = graph()
  assert.equal(idle.idle.length, 0)
  assert.equal(idle.lanes[0].execs.length, 3)
  assert.equal(idle.lanes[0].execs.filter((node) => node.tab === 'current').length, 1)
  assert.equal(idle.execs + idle.tasks + row(b, t).elapsed + row(b, t).today, 0)
  assert.equal(buildGlobalTopology([row(b, t)], b, a.group, t).lanes.length, 0)
  b.unreadReplies = [{ bot: a.bot, sid: solo, group: '', key: 'unread', end: t, ackAt: 0 }]
  b.activeItems = [{ bot: a.bot, group: '', status: 'needs_you', uid: 'item', number: 1, chatId: solo }]
  b.sessions = [{ ...run().sessions[0], group: '', sid: testId(7) }]
  const mixed = graph()
  assert.equal(mixed.execs, 1)
  const lane = mixed.lanes[0]
  assert.equal(lane.execs.length, 3)
  const owner = lane.execs.find((node) => node.reply)!
  assert.deepEqual(owner.jump, lane.tasks[0].jump)
  assert.deepEqual(owner.taskIds, [lane.tasks[0].id])
  assert.equal(owner.status, 'unread')
  assert.equal(lane.execs.find((node) => node.tab === 'current')?.status, 'working')
  b.openChats = []
  assert.equal(graph().lanes[0].execs.length, 2)
  b.activeItems = []
  b.unreadReplies = []
  b.sessions = []
  assert.equal(graph().idle.length, 1)
})

test('roster merges bots and botsNewerAgents, deduplicates with newer precedence, and ignores malformed or unreadable domains', async () => {
  await withProfile(async (db, _file, { source }) => {
    const put = db.prepare('INSERT OR REPLACE INTO profile_state_documents VALUES (?, ?)')
    const ws1 = testId(1)
    const ws2 = testId(2)
    const ws3 = testId(3)
    const s1 = testId(4)
    const s2 = testId(5)
    const s3 = testId(6)

    // Case 1: Orca 1.4.319+ profile where `bots` is empty and all bots live in `botsNewerAgents`.
    put.run('bots', JSON.stringify([]))
    put.run(
      'botsNewerAgents',
      JSON.stringify([
        {
          id: 'new-1',
          name: 'Gemini Bot',
          folderWorkspaceId: ws1,
          chatSessionId: s1,
          hostId: 'local',
          agent: 'gemini',
          paused: false,
          launch: { model: 'gemini-2.5-pro', options: { effort: 'high' } }
        },
        {
          id: 'remote-new',
          name: 'Remote Newer',
          folderWorkspaceId: ws2,
          chatSessionId: s2,
          hostId: 'remote',
          agent: 'gemini'
        }
      ])
    )
    put.run(
      'botsUnreadable',
      JSON.stringify([
        {
          id: 'unreadable-1',
          name: 'Broken Bot',
          folderWorkspaceId: ws3,
          chatSessionId: s3,
          hostId: 'local',
          agent: 'gemini'
        }
      ])
    )
    const onlyNewer = await source.roster()
    assert.deepEqual(onlyNewer, [
      {
        id: 'new-1',
        name: 'Gemini Bot',
        workspace: 'folder:' + ws1,
        home: s1,
        agent: 'gemini',
        model: 'gemini-2.5-pro',
        effort: 'high',
        paused: false
      }
    ])
    // Verify group membership completes cleanly when roster comes from botsNewerAgents.
    const assembledOnlyNewer = assemble(
      {
        roster: onlyNewer,
        members: [
          {
            gid: 'grp-1',
            name: 'Newer Team',
            workspace: 'folder:' + ws3,
            bot: 'new-1',
            sid: 'bot-group-member-' + s1,
            foreignCount: 0,
            former: 0
          }
        ],
        turns: [],
        page: { hosts: ['local'], omitted: [], partial: false, rows: [] }
      },
      t
    )
    assert.equal(assembledOnlyNewer.groups.length, 1)
    assert.equal(assembledOnlyNewer.groups[0].complete, true)
    assert.deepEqual(assembledOnlyNewer.groups[0].members, ['local/new-1'])

    // Case 2: Mixed `bots` + `botsNewerAgents` with duplicate id (botsNewerAgents must win)
    // plus non-object elements and missing-id entries safely ignored.
    put.run(
      'bots',
      JSON.stringify([
        null,
        'not-an-object',
        { hostId: 'local', name: 'Missing Id', folderWorkspaceId: ws1, agent: 'codex' },
        {
          id: 'legacy-1',
          name: 'Codex Bot',
          folderWorkspaceId: ws1,
          chatSessionId: s1,
          hostId: 'local',
          agent: 'codex',
          paused: false
        },
        {
          id: 'shared-id',
          name: 'Stale Name',
          folderWorkspaceId: ws2,
          chatSessionId: s2,
          hostId: 'local',
          agent: 'codex',
          paused: true
        }
      ])
    )
    put.run(
      'botsNewerAgents',
      JSON.stringify([
        {
          id: 'shared-id',
          name: 'Fresh Name',
          folderWorkspaceId: ws2,
          chatSessionId: s2,
          hostId: 'local',
          agent: 'cursor',
          paused: false
        },
        {
          id: 'new-2',
          name: 'Kimi Bot',
          folderWorkspaceId: ws3,
          chatSessionId: s3,
          hostId: 'local',
          agent: 'kimi'
        }
      ])
    )
    const merged = await source.roster()
    assert.deepEqual(
      merged.map((b) => ({ id: b.id, name: b.name, agent: b.agent, paused: b.paused })),
      [
        { id: 'legacy-1', name: 'Codex Bot', agent: 'codex', paused: false },
        { id: 'shared-id', name: 'Fresh Name', agent: 'cursor', paused: false },
        { id: 'new-2', name: 'Kimi Bot', agent: 'kimi', paused: undefined }
      ]
    )
    const assembledMixed = assemble(
      {
        roster: merged,
        members: [
          {
            gid: 'grp-mix',
            name: 'Mixed Team',
            bot: 'legacy-1',
            sid: 'bot-group-member-' + s1,
            foreignCount: 0,
            former: 0
          },
          {
            gid: 'grp-mix',
            name: 'Mixed Team',
            bot: 'new-2',
            sid: 'bot-group-member-' + s3,
            foreignCount: 0,
            former: 0
          }
        ],
        turns: [],
        page: { hosts: ['local'], omitted: [], partial: false, rows: [] }
      },
      t
    )
    assert.equal(assembledMixed.groups[0].complete, true)
    assert.deepEqual(assembledMixed.groups[0].members, ['local/legacy-1', 'local/new-2'])

    // Case 3: Malformed / non-array payload in one domain does not break reading the other domain.
    put.run('bots', 'not-valid-json')
    put.run(
      'botsNewerAgents',
      JSON.stringify([
        {
          id: 'resilient-1',
          name: 'Resilient Bot',
          folderWorkspaceId: ws1,
          chatSessionId: s1,
          hostId: 'local',
          agent: 'gemini'
        }
      ])
    )
    const resilient = await source.roster()
    assert.deepEqual(
      resilient.map((b) => b.id),
      ['resilient-1']
    )

    put.run('bots', JSON.stringify([{ id: 'only-legacy', name: 'Legacy', folderWorkspaceId: ws1, chatSessionId: s1, hostId: 'local', agent: 'claude' }]))
    put.run('botsNewerAgents', 'null')
    const fallbackLegacy = await source.roster()
    assert.deepEqual(
      fallbackLegacy.map((b) => b.id),
      ['only-legacy']
    )

    // Case 4: Malformed JSON in botsNewerAgents does not break valid legacy `bots`.
    put.run('botsNewerAgents', '{broken-json')
    const fallbackBrokenNewer = await source.roster()
    assert.deepEqual(
      fallbackBrokenNewer.map((b) => b.id),
      ['only-legacy']
    )

    // Case 5: Invalid/missing folderWorkspaceId or non-string id is dropped (cannot poison turns()
    // or overwrite a valid legacy entry with the same id), and missing/non-string name/agent/home
    // normalize cleanly to empty strings.
    put.run(
      'bots',
      JSON.stringify([
        {
          id: 'keep-valid',
          name: 'Valid Legacy',
          folderWorkspaceId: ws1,
          chatSessionId: s1,
          hostId: 'local',
          agent: 'codex'
        }
      ])
    )
    put.run(
      'botsNewerAgents',
      JSON.stringify([
        { id: 'keep-valid', name: 'Broken Newer', folderWorkspaceId: 'not-a-uuid', hostId: 'local', agent: 'gemini' },
        { id: 'missing-ws', name: 'No WS', hostId: 'local', agent: 'gemini' },
        { id: {}, name: 'Obj Id', folderWorkspaceId: ws2, hostId: 'local', agent: 'gemini' },
        { id: ['arr'], name: 'Arr Id', folderWorkspaceId: ws2, hostId: 'local', agent: 'gemini' },
        { id: 'minimal-new', name: 42, folderWorkspaceId: ws3, chatSessionId: null, hostId: 'local', agent: null }
      ])
    )
    const guarded = await source.roster()
    assert.deepEqual(guarded, [
      {
        id: 'keep-valid',
        name: 'Valid Legacy',
        workspace: 'folder:' + ws1,
        home: s1,
        agent: 'codex',
        model: undefined,
        effort: undefined,
        paused: undefined
      },
      {
        id: 'minimal-new',
        name: '',
        workspace: 'folder:' + ws3,
        home: '',
        agent: '',
        model: undefined,
        effort: undefined,
        paused: undefined
      }
    ])
  })
})

const profiles = [
  { id: 'b', name: 'Renamed', server: '', agent: 'codex', specialty: 'Reviewer', paused: true },
  { id: 'other', name: 'B', server: '', agent: 'codex', specialty: 'Wrong name match', paused: true },
  { id: 'p', name: 'Peer', server: 'Lab', agent: 'claude', specialty: 'Writer', paused: true },
  { id: 'c', name: 'Peer', server: 'Other', agent: 'claude', specialty: 'Wrong server', paused: false }
]
test('local profiles use exact local ids and survive partial reads without masking fresh settings', () => {
  const data = input()
  Object.assign(data.roster![0], { model: 'gemini', effort: 'high', paused: false })
  const sample = assemble({ ...data, directory: profiles }, t)
  assert.equal(sample.bots[0].specialty, 'Reviewer')
  assert.equal(sample.bots[0].paused, false)
  assert.equal(sample.bots[1].specialty, undefined)
  const book = empty()
  syncLocal(book, { ...data, directory: profiles }, t)
  syncLocal(book, { ...input(), directory: null }, t + 1)
  const bot = book.bots[0]
  assert.deepEqual([bot.specialty, bot.model, bot.effort, bot.paused], ['Reviewer', 'gemini', 'high', false])
  Object.assign(data.roster![0], { paused: true, effort: 'low' })
  syncLocal(book, data, t + 2)
  assert.equal(book.bots[0].paused, true)
  assert.equal(book.bots[0].effort, 'low')
})

test('folder membership expands groups but prioritizes direct matches in sidebar order', () => {
  const book = run()
  const [first, second] = book.bots
  const other = { ...second, id: 'local/other' }
  book.bots.push(other)
  assert.equal(primaryFolderId(book, first), '')
  const group = { id: 'group', name: 'Group', keys: [a.group] }
  const both = { id: 'both', name: 'Both', keys: [a.bot, a.group] }
  const direct = { id: 'direct', name: 'Direct', keys: [a.bot] }
  book.folders = [group, both, direct]
  assert.equal(botFolderKey({ ...first, botId: 'ignored' }), a.bot)
  assert.deepEqual([...folderMemberIds(book, group)], [first.id, second.id])
  assert.deepEqual([...folderMemberIds(book, both)], [first.id, second.id])
  assert.deepEqual([...folderMemberIds(book, direct)], [first.id])
  assert.deepEqual(botFoldersFor(book, first), [both, direct, group])
  assert.deepEqual(botFoldersFor(book, second), [group, both])
  assert.deepEqual(botFoldersFor(book, other), [])
  assert.equal(primaryFolderId(book, first), 'both')
  assert.equal(primaryFolderId(book, second), 'group')
  assert.equal(primaryFolderId(book, other), '')
})

test('paired folder keys resolve directory ids only for unique remote matches', () => {
  const sample = assemble({ ...input(), page: peerPage() }, t)
  const peer = sample.bots.find((b) => b.host === remoteHost)!
  const names = { [remoteHost]: 'Lab' }
  const folder = { id: 'paired', name: 'Paired', keys: [remoteHost + '/p'] }
  sample.folders = [folder]
  assert.equal(botFolderKey(peer), peer.id)
  assert.equal(primaryFolderId(sample, peer), '')
  applyDirectory(sample.bots, names, profiles)
  assert.equal(peer.botId, 'p')
  assert.equal(botFolderKey(peer), remoteHost + '/p')
  assert.deepEqual([...folderMemberIds(sample, folder)], [peer.id])
  assert.deepEqual([...folderMemberIds(sample, { ...folder, keys: [peer.id] })], [peer.id])
  assert.equal(primaryFolderId(sample, peer), folder.id)
  assert.deepEqual(botFoldersFor(sample, peer), [folder])
  applyDirectory(sample.bots, names, [...profiles, { ...profiles[2], id: 'duplicate' }])
  assert.equal(peer.botId, undefined)
  assert.equal(primaryFolderId(sample, peer), '')
})

test('paired profiles require unique directory and workspace names on the exact server', () => {
  const page = peerPage()
  const unnamed = assemble({ ...input(), page, directory: profiles }, t)
  assert.equal(unnamed.bots.find((b) => b.host === remoteHost)?.specialty, undefined)
  page.hostNames = { [remoteHost]: 'Lab' }
  page.rows[0].agents = []
  const sample = assemble({ ...input(), page, directory: profiles }, t)
  const peer = sample.bots.find((b) => b.host === remoteHost)!
  assert.equal(peer.specialty, 'Writer')
  assert.equal(peer.agent, 'claude')
  const book = empty()
  syncPeers(book, page, t, t, profiles)
  assert.equal(book.bots[0].paused, true)
  Object.assign(book.bots[0], { model: 'cached', effort: 'medium' })
  syncPeers(book, peerPage(), t + 1)
  const bot = book.bots[0]
  assert.equal(bot.botId, 'p')
  assert.deepEqual([bot.specialty, bot.model, bot.effort, bot.paused], ['Writer', 'cached', 'medium', true])
  syncPeers(book, page, t + 2, t + 2, [...profiles, { ...profiles[2], id: 'duplicate' }])
  assert.equal(book.bots[0].specialty, undefined)
  assert.equal(book.bots[0].botId, undefined)
  assert.equal(book.bots[0].paused, undefined)
  syncPeers(book, page, t + 3, t + 3, profiles)
  assert.equal(book.bots[0].specialty, 'Writer')
  page.rows.push({ ...page.rows[0], id: 'folder:second' })
  syncPeers(book, page, t + 4, t + 4, profiles)
  assert.equal(book.bots.length, 2)
  assert.ok(book.bots.every((b) => b.specialty === undefined && b.paused === undefined && !b.botId))
})

test('directory reads never delay a local settlement and profile-only changes notify the panel', async () => {
  let now = t + 100
  let calls = 0
  let resolve!: (entries: typeof profiles) => void
  const pending = new Promise<typeof profiles>((done) => (resolve = done))
  let turns = [native()]
  let stop!: () => Promise<void>
  const worker = await mountWorker({
    default(orca) {
      stop = start(
        orca,
        async () => ({ ...input(), turns, page: null }),
        () => now,
        0,
        async () => ({ ...peerPage(), hostNames: { [remoteHost]: 'Lab' } }),
        undefined,
        undefined,
        undefined,
        undefined,
        async () => {
          calls++
          if (calls === 1) return pending
          throw Error('directory offline')
        }
      )
    }
  })
  try {
    const first = await worker.request('attendance.read')
    assert.equal(row(first, now).state, 'working')
    await new Promise<void>((done) => setImmediate(done))
    turns = [native(t, t + 150)]
    now = t + 200
    const settled = await worker.request('attendance.refresh')
    assert.equal(row(settled, now).today, 150)
    assert.equal(calls, 1)
    const posts = worker.posts.length
    resolve(profiles)
    await delay(0)
    const latest = await worker.request('attendance.read')
    assert.equal(latest.bots.find((bot) => bot.id === 'local/b')?.specialty, 'Reviewer')
    assert.equal(latest.bots.find((bot) => bot.host === remoteHost)?.specialty, 'Writer')
    assert.equal(worker.posts.length, posts + 1)
    await worker.request('attendance.refresh')
    await new Promise<void>((done) => setImmediate(done))
    assert.equal(calls, 2)
    assert.equal((await worker.request('attendance.read')).bots[0].specialty, 'Reviewer')
  } finally {
    resolve(profiles)
    await stop()
    await worker.deactivate()
  }
})

test('projectPairedHosts extracts valid environment peers and fails closed on invalid envelopes', () => {
  const peerA = testId(8)
  const peerB = testId(9)
  const peers = projectPairedHosts({
    ok: true,
    result: {
      hosts: [
        { kind: 'environment', id: peerA, name: 'Studio Peer' },
        { kind: 'environment', id: peerB, name: 123 },
        { kind: 'local', id: testId(1), name: 'Local' },
        { kind: 'environment', id: 'not-a-uuid', name: 'Bad' },
        null
      ]
    }
  })
  assert.deepEqual(peers, [
    { id: peerA, name: 'Studio Peer' },
    { id: peerB, name: '' }
  ])
  for (const bad of [
    { ok: false, result: { hosts: [] } },
    { ok: true, result: { hosts: null } }
  ]) {
    assert.throws(() => projectPairedHosts(bad), /invalid metadata/)
  }
})

test('profileStateFile and readSidebarHost resolve Windows/POSIX paths and read WAL profile DB', async () => {
  await withTempDir(async (tmp) => {
    const profileId = 'profile_alpha_1'
    const profileDir = path.join(tmp, 'profiles', profileId)
    fs.mkdirSync(profileDir, { recursive: true })
    fs.writeFileSync(
      path.join(tmp, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: profileId }),
      'utf8'
    )
    const dbPath = path.join(profileDir, 'profile-state.db')
    const resolved = await profileStateFile(tmp)
    assert.equal(resolved, dbPath)

    const { DatabaseSync } = await import('node:sqlite')
    const writer = new DatabaseSync(dbPath)
    try {
      writer.exec('PRAGMA journal_mode = WAL;')
      writer.exec('CREATE TABLE profile_state_documents (domain TEXT, payload TEXT);')
      writer
        .prepare('INSERT INTO profile_state_documents (domain, payload) VALUES (?, ?)')
        .run('ui', JSON.stringify({ botsVisibleHostIds: [solo] }))
    } finally {
      writer.close()
    }
    assert.equal(await readSidebarHost(tmp), 'runtime:' + solo)

    const writer2 = new DatabaseSync(dbPath)
    try {
      writer2
        .prepare("UPDATE profile_state_documents SET payload = ? WHERE domain = 'ui'")
        .run(JSON.stringify({ botsVisibleHostIds: null }))
    } finally {
      writer2.close()
    }
    assert.equal(await readSidebarHost(tmp), '')

    // Invalid activeProfileId fails closed to null.
    fs.writeFileSync(
      path.join(tmp, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: '../escape' }),
      'utf8'
    )
    assert.equal(await profileStateFile(tmp), null)
    assert.equal(await readSidebarHost(tmp), null)
  })
})

test('buildTurnsQuery materializes bounded turns and pre-aggregates submitted/retries without correlated O(N^2) scans', async () => {
  await withTempDir(async (tmp) => {
    const dbPath = path.join(tmp, 'agent-session-domain.db')
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath)
    const wsBot = 'folder:11111111-1111-4111-8111-111111111111'
    const wsWorker = 'worktree:worker-1'
    const sidBot = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const sidWorker = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    try {
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec(`
        CREATE TABLE journal_chat_state (
          session_id TEXT PRIMARY KEY,
          workspace_id TEXT,
          epoch INTEGER,
          highest_fence INTEGER,
          last_activity_at INTEGER
        );
        CREATE TABLE agent_session_records (
          session_id TEXT PRIMARY KEY,
          record_json TEXT
        );
        CREATE TABLE journal_items (
          session_id TEXT,
          epoch INTEGER,
          ordinal INTEGER,
          item_id TEXT,
          opener_item_id TEXT,
          turn_item_id TEXT,
          owner_fence INTEGER,
          turn_marker INTEGER,
          hidden INTEGER,
          subagent_row INTEGER,
          kind TEXT,
          turn_scope_kind TEXT,
          unverified_end INTEGER,
          lifecycle_state TEXT,
          turn_completed_at INTEGER,
          payload_json TEXT
        );
        CREATE INDEX journal_items_turn_marker ON journal_items(session_id, epoch, ordinal) WHERE turn_marker=1;
        CREATE INDEX journal_items_kind ON journal_items(session_id, epoch, kind, ordinal);
        CREATE INDEX journal_items_status_pending ON journal_items(session_id, epoch, ordinal) WHERE lifecycle_state='pending';
        CREATE TABLE journal_submission_attempts (
          session_id TEXT,
          epoch INTEGER,
          item_id TEXT,
          dispatch_state TEXT,
          dispatch_fence INTEGER,
          submitted_at INTEGER,
          admitted_personal INTEGER DEFAULT 0
        );
        CREATE INDEX journal_submission_acceptance ON journal_submission_attempts(session_id, epoch, dispatch_state);
      `)
      db.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)').run(sidBot, wsBot, 1, 2, 5000)
      db.prepare('INSERT INTO journal_chat_state VALUES (?, ?, ?, ?, ?)').run(sidWorker, wsWorker, 1, 1, 4500)
      db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        sidBot,
        JSON.stringify({
          location: { executionHostId: 'local', workspaceId: wsBot },
          lastTurn: { state: 'open', at: 5000 },
          conversationName: 'Home',
          botContextKeys: { personTurns: 3 }
        })
      )
      db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
        sidWorker,
        JSON.stringify({
          location: { executionHostId: 'local', workspaceId: wsWorker },
          lastTurn: { state: 'settled', at: 4200 },
          botContextKeys: {}
        })
      )
      const insItem = db.prepare('INSERT INTO journal_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      // Completed bot turn with 2 retries and 2 accepted attempts (max submitted_at = 1950).
      insItem.run(
        sidBot, 1, 1, 'turn-1', 'open-1', null, 1, 1, 0, 0, 'turn', 'thread', 0, 'completed', 3000,
        JSON.stringify({ body: { startedAt: 2000, requestedAt: 1900, outcome: 'success' } })
      )
      insItem.run(sidBot, 1, 2, 'st-1', null, 'turn-1', 1, 0, 0, 0, 'status', null, 0, null, null, JSON.stringify({ body: { failure: { kind: 'providerRetrying' } } }))
      insItem.run(sidBot, 1, 3, 'st-2', null, 'turn-1', 1, 0, 0, 0, 'status', null, 0, null, null, JSON.stringify({ body: { failure: { kind: 'providerRetrying' } } }))
      // Ignored hidden/other-kind status rows.
      insItem.run(sidBot, 1, 4, 'st-3', null, 'turn-1', 1, 0, 1, 0, 'status', null, 0, null, null, JSON.stringify({ body: { failure: { kind: 'providerRetrying' } } }))
      insItem.run(sidBot, 1, 5, 'st-4', null, 'turn-1', 1, 0, 0, 0, 'status', null, 0, null, null, JSON.stringify({ body: { failure: { kind: 'otherError' } } }))
      // Running bot turn with pending approval and 0 retries.
      insItem.run(
        sidBot, 1, 6, 'turn-2', 'open-2', null, 2, 1, 0, 0, 'turn', 'thread', 0, 'running', null,
        JSON.stringify({ body: { startedAt: 4000, requestedAt: 3950 } })
      )
      insItem.run(sidBot, 1, 7, 'apr-1', null, 'turn-2', 2, 0, 0, 0, 'approval', null, 0, 'pending', null, JSON.stringify({ observedAt: 4100 }))
      // Bound worker turn inside [3500, 4500].
      insItem.run(
        sidWorker, 1, 1, 'wturn-1', 'wopen-1', null, 1, 1, 0, 0, 'turn', 'thread', 0, 'completed', 4200,
        JSON.stringify({ body: { startedAt: 3600, outcome: 'success' } })
      )
      const insSub = db.prepare('INSERT INTO journal_submission_attempts VALUES (?, ?, ?, ?, ?, ?, ?)')
      insSub.run(sidBot, 1, 'open-1', 'accepted', 1, 1920, 0)
      insSub.run(sidBot, 1, 'open-1', 'accepted', 1, 1950, 1)
      insSub.run(sidBot, 1, 'open-1', 'rejected', 1, 1999, 0)
      insSub.run(sidBot, 1, 'open-1', 'accepted', 99, 2500, 0)
      insSub.run(sidBot, 1, 'open-2', 'accepted', 2, 3960, 0)
    } finally {
      db.close()
    }

    // Direct (unbound) query: omits `parent`, preserves running-first order, matches submitted/retries/pending.
    const unbound = buildTurnsQuery([wsBot], [], 1000)
    const rows = await querySqlite<Record<string, unknown>>(dbPath, unbound.query, unbound.params)
    assert.equal(rows.length, 2)
    assert.equal('parent' in rows[0], false)
    assert.equal(rows[0].uid, '1/6')
    assert.equal(rows[0].submitted, 3960)
    assert.equal(rows[0].personal, 0)
    assert.equal(rows[0].pending, 'approval')
    assert.equal(rows[0].pendingAt, 4100)
    assert.equal(rows[0].retries, 0)
    assert.equal(rows[0].personTurns, 3)
    assert.equal(rows[0].convName, 'Home')
    assert.equal(rows[1].uid, '1/1')
    assert.equal(rows[1].submitted, 1950)
    assert.equal(rows[1].personal, 1)
    assert.equal(rows[1].pending, null)
    assert.equal(rows[1].retries, 2)
    assert.equal(rows[1].personTurns, 3)
    assert.equal(rows[1].convName, 'Home')

    // Verify query plan materializes top_turns, sessions, sub_agg, retry_agg via CROSS JOIN.
    const plan = await querySqlite<{ detail: string }>(dbPath, 'EXPLAIN QUERY PLAN ' + unbound.query, unbound.params)
    const details = plan.map((r) => r.detail)
    assert.ok(details.some((d) => d.includes('MATERIALIZE top_turns')))
    assert.ok(details.some((d) => d.includes('MATERIALIZE sessions')))
    assert.ok(details.some((d) => d.includes('MATERIALIZE sub_agg')))
    assert.ok(details.some((d) => d.includes('MATERIALIZE retry_agg')))
    assert.ok(details.some((d) => d.includes('SCAN s')))
    assert.ok(details.some((d) => d.includes('SEARCH st USING INDEX journal_items_kind')))
    assert.ok(interpolateFallbackSql(unbound.query, unbound.params).includes(wsBot))

    // Bound worker query: attributes worker turn to parent bot workspace and includes `parent`.
    const bound = buildTurnsQuery([wsBot], [{ parent: sidBot, sid: sidWorker, workspace: wsWorker, from: 3500 }], 1000)
    assert.ok(interpolateFallbackSql(bound.query, bound.params).includes(sidWorker))
    const boundRows = await querySqlite<Record<string, unknown>>(dbPath, bound.query, bound.params)
    assert.equal(boundRows.length, 3)
    const workerRow = boundRows.find((r) => r.sid === sidWorker)
    assert.equal(workerRow?.workspace, wsBot)
    assert.equal(workerRow?.parent, sidBot)
    assert.equal(workerRow?.personTurns, null)
    assert.equal(workerRow?.convName, null)
    assert.equal(workerRow?.retries, 0)
    assert.equal(workerRow?.submitted, null)
    const writer = new DatabaseSync(dbPath)
    try {
      writer.exec(`
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<3602)
        INSERT INTO journal_items
        SELECT session_id, epoch, n+10, 'extra-'||n, NULL, NULL, 1, 1, 0, 0, 'turn', 'thread', 0,
          'completed', 5000+n, payload_json FROM journal_items CROSS JOIN seq WHERE item_id='turn-1'
      `)
    } finally {
      writer.close()
    }
    const window = await querySqlite<LocalTurn>(dbPath, unbound.query, unbound.params)
    assert.equal(window.length, 3601)
    assert.equal(window[0].phase, 'running')
    assert.equal(window[1].end, 8602)
    assert.equal(window.at(-1)?.end, 5003)
  })
})

import { type InstalledPlugin, pluginRoot } from './entry.ts'
import {
  VERSION,
  compareVersion,
  isSafeGitRef,
  isSafeHttpsUrl,
  latestSemverTag,
  parseGithubRepo,
  parseGitTags,
  parseSmartHttpTags,
  resolveGit,
  type UpdateState,
  updater
} from './update.ts'

test('the release manifest matches Marketplace searches by name with or without a space and by id', () => {
  const manifest = JSON.parse(fs.readFileSync(join(pluginRoot, 'orca-plugin.json'), 'utf8'))
  assert.equal(manifest.version, VERSION)
  const fields = [manifest.name, manifest.id, manifest.description]
  for (const query of ['Bot工作面板', 'Bot 工作面板', '工作面板', 'bot-attendance']) {
    assert.ok(fields.some((s) => s.toLowerCase().includes(query.toLowerCase())), query)
  }
})

test('the fallback version, footer and update dialog agree before the worker responds', () => {
  const html = fs.readFileSync(join(pluginRoot, 'src', 'panel.html'), 'utf8')
  assert.equal(VERSION, '1.7.2')
  assert.equal(html.match(/id="version"[^>]*>([^<]*)</)?.[1], 'v' + VERSION)
  assert.ok(html.includes('id="currentVersion"'))
  assert.equal(updater().request('status').current, VERSION)
  assert.equal(html.includes('data-view="list"'), false)
  assert.equal(html.includes('id="list"'), false)
  assert.equal(html.includes('id="blocked"'), false)
  assert.equal(html.includes('value="waiting"'), false)
  assert.equal(html.includes('受阻'), false)
})

test('strict stable tags compare numerically, independently of ordering or integer precision', () => {
  assert.equal(compareVersion('1.4.2', '1.4.2'), 0)
  assert.equal(compareVersion('1.10.1', '1.9.9'), 1)
  assert.equal(compareVersion('1.10.100', '2.0.0'), -1)
  assert.equal(compareVersion('1.4.9007199254740993', '1.4.9007199254740992'), 1)
  const invalid = [
    'V2.0.0',
    '2.0.0',
    'v01.2.3',
    'v1.02.3',
    'v1.2.03',
    'v2.0.0-rc.1',
    'v2.0.0+build',
    'v2.0',
    ' v3.0.0'
  ]
  assert.equal(latestSemverTag(invalid), null)
  assert.equal(
    latestSemverTag([...invalid, { name: 'v0.0.0' }, { name: 'v1.4.11' }, 'v1.4.9', null]),
    '1.4.11'
  )
  const output = [
    'a1b2\trefs/tags/v1.0.0',
    'abcdef\trefs/tags/v1.0.0^{}',
    '1234\trefs/heads/v5.0.0',
    'a1b2\trefs/tags/v1.1.0',
    ...invalid.map((tag) => 'c0de\trefs/tags/' + tag)
  ].join('\r\n')
  assert.deepEqual(parseGitTags(output), ['v1.0.0', 'v1.1.0'])
})

const packet = (data: string) => (Buffer.byteLength(data) + 4).toString(16).padStart(4, '0') + data
const oid = '0123456789abcdef0123456789abcdef01234567'
const tagPacket = (tag: string) => packet(oid + ' refs/tags/' + tag + '\n')

test('Smart HTTP parses byte-counted packets, flushes and capabilities, ignoring peeled and invalid refs', () => {
  const body = [
    '001e# service=git-upload-pack\n0000',
    packet(oid + ' HEAD\0multi_ack thin-pack side-band\n'),
    packet(oid + ' refs/heads/测试\n'),
    '0000',
    packet(oid + ' refs/tags/v1.5.1\0object-format=sha1 agent=git/2.40.0\n'),
    tagPacket('v1.5.1^{}'),
    tagPacket('v1.7.2-rc.1'),
    tagPacket('v02.0.0'),
    tagPacket('stable'),
    packet('not-a-hash refs/tags/v6.0.0\n'),
    'oops' + oid + ' refs/tags/v4.0.0\n',
    packet(oid + ' refs/tags/v1.4.0'),
    tagPacket('v2.0.0'),
    '0000'
  ].join('')
  assert.deepEqual(parseSmartHttpTags(body), ['v1.5.1', 'v1.4.0', 'v2.0.0'])
  assert.deepEqual(parseSmartHttpTags('0000' + tagPacket('v0.0.1')), ['v0.0.1'])
  assert.deepEqual(parseSmartHttpTags('ffff' + oid + ' refs/tags/v9.0.0\n0000'), [])
  assert.deepEqual(parseSmartHttpTags('0003'), [])
})

test('GitHub repository validation rejects credentials, lookalike hosts and normalized traversal', () => {
  assert.equal(parseGithubRepo('https://github.com/Fork-Dev/board_1.2.git'), 'Fork-Dev/board_1.2')
  assert.equal(
    parseGithubRepo('https://github.com/OtherWow/orca-bot-attendance/'),
    'OtherWow/orca-bot-attendance'
  )
  for (const value of [
    null,
    'org/repo',
    'http://github.com/a/b',
    'https://github.com.evil.example/a/b',
    'https://user:pass@github.com/a/b',
    'https://@github.com/a/b',
    'https://github.com:8443/a/b',
    'https://github.com/a/b#v2',
    'https://github.com/a/b?ref=x',
    'https://github.com/a/../x/y',
    'https://github.com/a/%2e%2e',
    'https://github.com/a/..',
    'https://github.com/a/b/c',
    'https://github.com/bad_org/name',
    'https://github.com/-org/b',
    'https://github.com/a/b c'
  ])
    assert.equal(parseGithubRepo(value), null)
})

test('catalog references are HTTPS URLs and refs cannot be options or traversal paths', () => {
  assert.equal(isSafeHttpsUrl('https://catalog.example/org/index.git'), true)
  for (const url of [
    null,
    '-x',
    'http://example.com',
    'https://',
    'https://a@b.org',
    'https://@b.org',
    'https://a.org/a b',
    'https://a.org/\nx'
  ])
    assert.equal(isSafeHttpsUrl(url), false)
  for (const ref of ['main', 'release/1.4.x', 'ref_2-dev']) assert.equal(isSafeGitRef(ref), true)
  for (const ref of ['', '-x', '../main', 'a..b', 'two words', 'main;echo', 'a:b', 'a\\b'])
    assert.equal(isSafeGitRef(ref), false)
})

test('Git discovery considers only absolute directories and uses Windows executables on Windows', () => {
  const win = { ProgramFiles: 'D:\\Apps', LOCALAPPDATA: 'D:\\Local', Path: 'relative;"D:\\Tools"' }
  const dirs: string[] = []
  const git = resolveGit(win, 'win32', (file) => {
    dirs.push(file)
    return file === 'D:\\Tools\\git.exe'
  })
  assert.equal(git, 'D:\\Tools\\git.exe')
  assert.deepEqual(dirs, [
    'D:\\Apps\\Git\\cmd\\git.exe',
    'D:\\Apps\\Git\\bin\\git.exe',
    'D:\\Local\\Programs\\Git\\cmd\\git.exe',
    'D:\\Tools\\git.exe'
  ])
  assert.equal(
    resolveGit({}, 'darwin', () => true),
    '/usr/bin/git'
  )
  assert.equal(
    resolveGit({}, 'darwin', (file) => file.startsWith('/opt/')),
    '/opt/homebrew/bin/git'
  )
  assert.equal(
    resolveGit({ PATH: 'relative:/custom' }, 'darwin', (file) => file === '/custom/git'),
    '/custom/git'
  )
  assert.equal(
    resolveGit({}, 'win32', () => false),
    undefined
  )
})

const releaseKey = 'Fork.bot-attendance'
const defaultRepo = 'OtherWow/orca-bot-attendance'
const tagUrls = (repo: string) => [
  'https://api.github.com/repos/' + repo + '/tags?per_page=100',
  'https://github.com/' + repo + '.git/info/refs?service=git-upload-pack'
]
const catalog = { reference: 'https://github.com/example/catalog.git', ref: 'release/main' }
const marketPlugin: InstalledPlugin = {
  pluginKey: releaseKey,
  version: VERSION,
  repository: 'https://github.com/example/secondary',
  source: {
    kind: 'marketplace',
    authorRepository: 'https://github.com/' + defaultRepo,
    url: 'https://github.com/example/mirror.git',
    marketplace: catalog
  }
}
const localArgs = ['--environment', 'local', '--json']
const listArgs = ['plugin', 'list', ...localArgs]
const installArgs = ['plugin', 'update', releaseKey, ...localArgs]
const catalogArgs = ['plugin', 'catalog', 'add', catalog.reference, '--ref', catalog.ref, ...localArgs]

function releaseFixture(
  options: {
    plugin?: InstalledPlugin
    tags?: string[]
    api?: (url: string) => Promise<Response>
    smart?: (url: string) => Promise<Response>
    listing?: Promise<void>
    onChange?: (state: UpdateState) => void
    git?: () => string | undefined
    gitOutput?: string
    after?: string | null
    retryAfter?: string
    catalogError?: 'unavailable' | 'refused'
    updateError?: string
    errorOn?: 1 | 2
    exit?: number
  } = {}
) {
  const plugin = options.plugin ?? marketPlugin
  const commands: { file: string; args: string[]; timeout: number; hidden: boolean }[] = []
  const requests: { url: string; headers?: HeadersInit; signal?: AbortSignal | null }[] = []
  const changes: UpdateState[] = []
  let gitEnv: NodeJS.ProcessEnv = {}
  let updates = 0
  let tick = t
  const engine = updater({
    now: () => tick++,
    onChange(next) {
      changes.push(next)
      options.onChange?.(next)
    },
    cli: () => 'orca',
    git: options.git ?? (() => 'git'),
    async fetch(url, init) {
      requests.push({ url: String(url), headers: init?.headers, signal: init?.signal })
      if (String(url).includes('/info/refs?')) return options.smart?.(String(url)) ?? new Response('0000')
      if (options.api) return options.api(String(url))
      return Response.json((options.tags ?? ['v1.8.0']).map((name) => ({ name })))
    },
    async exec(file, args, opts) {
      commands.push({ file, args, timeout: opts.timeout, hidden: opts.windowsHide })
      if (file === 'git') {
        gitEnv = opts.env
        if (options.gitOutput == null) throw Error('offline')
        return { stdout: options.gitOutput }
      }
      if (args[1] === 'list') {
        if (options.listing) await options.listing
        if (updates && options.after === null) throw Error('worker reloading')
        const after = updates > 1 ? (options.retryAfter ?? options.after) : options.after
        const version = updates ? (after ?? '1.8.0') : plugin.version
        const plugins = [{ pluginKey: 'other.plugin' }, { ...plugin, version }]
        return { stdout: JSON.stringify({ ok: true, result: { plugins } }) }
      }
      if (args[1] === 'catalog' && options.catalogError) {
        if (options.catalogError === 'unavailable') throw Error('catalog unavailable')
        return { stdout: '{"ok":false,"error":{"code":"approval_required"}}' }
      }
      if (args[1] === 'update') updates++
      if (args[1] === 'update' && updates === (options.errorOn ?? 1) && options.updateError) {
        const stdout = JSON.stringify({ ok: false, error: { code: options.updateError } })
        if (options.exit) throw Object.assign(Error('command failed'), { code: options.exit, stdout })
        return { stdout }
      }
      return { stdout: '{"ok":true}' }
    }
  })
  async function settle() {
    // All I/O here is mocked. Let pending promise callbacks finish before checking status.
    await delay(0)
    const result = engine.request('status')
    assert.ok(result.stage !== 'checking' && result.stage !== 'installing')
    if (result.stage !== 'updated') {
      for (const key of ['phase', 'progress', 'step', 'startedAt']) assert.equal(key in result, false)
    }
    return result
  }
  return {
    engine,
    changes,
    urls: () => requests.map((r) => r.url),
    args: () => commands.map((c) => c.args),
    requests,
    commands,
    settle,
    gitEnv: () => gitEnv,
    async check() {
      assert.equal(engine.request('check').stage, 'checking')
      return settle()
    },
    async install() {
      assert.equal(engine.request('install').stage, 'installing')
      return settle()
    }
  }
}

const zh = createI18n('zh-Hans')
function milestones(states: UpdateState[]) {
  return states.map(({ phase, progress, step, startedAt }) => [phase, progress, step && zh.format(step), startedAt])
}

test('on-demand checks overlap the plugin list, reuse the default lookup and skip a fresh catalog', async () => {
  let finish!: () => void
  const listing = new Promise<void>((resolve) => (finish = resolve))
  const f = releaseFixture({ listing })
  assert.equal(f.engine.request('status').stage, 'idle')
  assert.equal(f.engine.request('install').stage, 'idle')
  assert.equal(f.commands.length, 0)
  assert.equal(f.requests.length, 0)
  const checking = f.engine.request('check')
  assert.equal(checking.stage, 'checking')
  assert.equal(f.engine.request('check'), checking)
  assert.equal(f.engine.request('install'), checking)
  assert.deepEqual(f.args(), [listArgs])
  assert.deepEqual(f.urls(), tagUrls(defaultRepo))
  finish()
  const available = await f.settle()
  assert.equal(available.stage, 'available')
  assert.equal(available.version, '1.8.0')
  assert.equal(zh.format(available.message), '发现新版本 v1.8.0')
  assert.deepEqual(f.args(), [listArgs])
  assert.deepEqual(f.urls(), tagUrls(defaultRepo))
  assert.deepEqual(f.requests[1].headers, { 'User-Agent': 'git/2.40.0' })
  assert.deepEqual(f.requests[0].headers, {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'orca-bot-attendance/' + VERSION
  })
  assert.ok(f.requests[0].signal instanceof AbortSignal)
  const installing = f.engine.request('install')
  assert.equal(zh.format(installing.message), '正在通过 Orca 安装更新…')
  assert.equal(f.engine.request('check'), installing)
  assert.equal(f.engine.request('install'), installing)
  const updated = await f.settle()
  assert.equal(updated.stage, 'updated')
  assert.equal(updated.current, '1.8.0')
  assert.equal(updated.version, '1.8.0')
  assert.equal(zh.format(updated.notes), '')
  assert.equal(f.engine.request('install'), updated)
  assert.deepEqual(
    f.changes.map((s) => s.stage),
    ['checking', 'available', 'installing', 'installing', 'updated']
  )
  assert.deepEqual(milestones(f.changes.slice(2)), [
    ['install-update', 25, '阶段 1 · 正在调用 Orca 拉取并安装更新', t + 1],
    ['install-verify', 45, '阶段 1 · 正在核验当前已安装版本', t + 1],
    ['done', 100, '更新已完成，等待 Orca 重载面板', t + 1]
  ])
  assert.deepEqual(f.args(), [listArgs, installArgs, listArgs])
  assert.deepEqual(
    f.commands.map((c) => c.timeout),
    [6500, 120_000, 6500]
  )
  assert.ok(f.commands.every((c) => c.file === 'orca' && c.hidden))
})

const pendingFetch = () => new Promise<Response>(() => {})

test('the first stable HTTP result wins and cancels an outstanding request without starting Git', async () => {
  const apiWins = releaseFixture({ smart: pendingFetch })
  assert.equal((await apiWins.check()).version, '1.8.0')
  assert.equal(apiWins.requests[1].signal?.aborted, true)
  assert.deepEqual(apiWins.args(), [listArgs])
  for (const api of [
    pendingFetch,
    async () => new Response('', { status: 403 }),
    async () => Response.json([{ name: 'v2.0.0-beta' }])
  ]) {
    const f = releaseFixture({
      api,
      smart: async () => new Response('0000' + tagPacket('v1.8.2') + tagPacket('v1.5.1') + '0000')
    })
    assert.equal((await f.check()).version, '1.8.2')
    assert.equal(f.requests[0].signal?.aborted, true)
    assert.deepEqual(f.args(), [listArgs])
  }
})

test('a fork cancels the default lookup and uses only the author repository for version decisions', async () => {
  const f = releaseFixture({
    plugin: {
      ...marketPlugin,
      source: { ...marketPlugin.source, authorRepository: 'https://github.com/Fork/board.git' }
    },
    api: async (url) => (url.includes('Fork/board') ? Response.json([{ name: 'v2.0.0' }]) : pendingFetch()),
    smart: pendingFetch
  })
  assert.equal((await f.check()).version, '2.0.0')
  assert.deepEqual(f.urls(), [...tagUrls(defaultRepo), ...tagUrls('Fork/board')])
  assert.ok(f.requests.slice(0, 2).every((r) => r.signal?.aborted))
  assert.deepEqual(f.args(), [listArgs])
})

test('equal and older tags never offer installation, even after a previously available release', async () => {
  const tags = ['v1.8.0']
  const f = releaseFixture({ tags })
  assert.equal((await f.check()).stage, 'available')
  tags[0] = 'v' + VERSION
  const equal = await f.check()
  assert.equal(equal.stage, 'latest')
  assert.equal(zh.format(equal.message), '当前已是最新版本')
  assert.equal(zh.format(equal.notes), '')
  tags[0] = 'v1.3.9'
  const older = await f.check()
  assert.equal(older.stage, 'latest')
  assert.equal(zh.format(older.notes), '当前本地版本高于远端标签 v1.3.9')
  assert.equal(f.engine.request('install'), older)
  assert.deepEqual(f.args(), [listArgs, listArgs, listArgs])
})

test('development, local directories and unknown sources only provide manual instructions', async () => {
  for (const plugin of [
    { ...marketPlugin, isDev: true },
    { pluginKey: releaseKey, source: { kind: 'local-path' } },
    { pluginKey: releaseKey }
  ]) {
    const f = releaseFixture({ plugin })
    const state = await f.check()
    assert.equal(state.stage, 'manual')
    assert.equal(
      zh.format(state.notes),
      plugin.source
        ? '当前为本地目录安装，请拉取最新代码后在 Orca 重载或执行 orca plugin update ' + releaseKey
        : '请在 Orca「设置 → 插件」中更新。'
    )
    assert.equal(f.engine.request('install'), state)
    assert.deepEqual(f.args(), [listArgs])
  }
})

test('only two failed HTTP lookups fall back to non-interactive Git', async () => {
  for (const api of [
    async () => {
      throw Error('timeout')
    },
    async () => new Response('', { status: 403 }),
    async () => Response.json([{ name: 'v9.0.0-beta' }])
  ]) {
    const f = releaseFixture({ api, gitOutput: 'a1b2\trefs/tags/v1.8.1\n' })
    const state = await f.check()
    assert.deepEqual(f.urls(), tagUrls(defaultRepo))
    assert.equal(state.stage, 'available')
    assert.equal(state.version, '1.8.1')
    assert.deepEqual(milestones(f.changes.slice(0, -1)), [
      ['check-source', 35, '正在读取本机插件信息并查询 GitHub 版本标签', t],
      ['check-git', 68, '网络接口受限，正在通过 Git 查询版本标签', t]
    ])
    assert.deepEqual(f.commands[1], {
      file: 'git',
      args: ['ls-remote', '--tags', '--refs', 'https://github.com/' + defaultRepo + '.git'],
      timeout: 25_000,
      hidden: true
    })
    assert.equal(f.gitEnv().GIT_TERMINAL_PROMPT, '0')
    assert.equal(f.gitEnv().GITHUB_TOKEN, undefined)
  }
  const noGit = releaseFixture({ tags: [], git: () => undefined })
  assert.equal((await noGit.check()).stage, 'failed')
  assert.deepEqual(noGit.changes.map((s) => s.phase), ['check-source', undefined])
  assert.deepEqual(noGit.args(), [listArgs])
  const f = releaseFixture({
    api: async () => {
      throw Error('offline')
    }
  })
  assert.equal((await f.check()).stage, 'failed')
  assert.equal(f.engine.request('install').stage, 'failed')
  const bad = releaseFixture({
    plugin: { ...marketPlugin, source: { kind: 'git', authorRepository: 'https://example.com/org/repo' } }
  })
  assert.equal((await bad.check()).stage, 'failed')
  assert.deepEqual(bad.urls(), tagUrls(defaultRepo))
  assert.deepEqual(bad.args(), [listArgs])
})

test('an outdated marketplace install refreshes once, retries and verifies the new version', async () => {
  const f = releaseFixture({ after: VERSION, retryAfter: '1.8.0' })
  await f.check()
  const result = await f.install()
  assert.equal(result.stage, 'updated')
  assert.equal(result.current, '1.8.0')
  assert.equal(zh.format(result.message), '已更新至 v1.8.0，等待面板重新加载')
  assert.deepEqual(milestones(f.changes.slice(2)), [
    ['install-update', 25, '阶段 1 · 正在调用 Orca 拉取并安装更新', t + 1],
    ['install-verify', 45, '阶段 1 · 正在核验当前已安装版本', t + 1],
    ['refresh-catalog', 60, '阶段 2 · 正在刷新 Orca 社区目录（约 30–60 秒）', t + 1],
    ['retry-update', 80, '阶段 3 · 目录已刷新，正在重新安装更新', t + 1],
    ['install-verify', 92, '阶段 3 · 正在核验更新后的版本', t + 1],
    ['done', 100, '更新已完成，等待 Orca 重载面板', t + 1]
  ])
  assert.deepEqual(f.args(), [listArgs, installArgs, listArgs, catalogArgs, installArgs, listArgs])
  assert.deepEqual(
    f.commands.map((c) => c.timeout),
    [6500, 120_000, 6500, 120_000, 120_000, 6500]
  )
  assert.deepEqual(
    f.changes.filter((s) => s.stage === 'installing').map((s) => zh.format(s.message)),
    [
      '正在通过 Orca 安装更新…',
      '正在通过 Orca 安装更新…',
      '本地市场目录较旧，正在自动刷新社区目录（约 30–60 秒）…',
      '目录已刷新，正在通过 Orca 安装更新…',
      '目录已刷新，正在通过 Orca 安装更新…'
    ]
  )
})

test('catalog refresh errors are distinguished from index lag and preserve a partial install', async () => {
  for (const catalogError of ['unavailable', 'refused'] as const) {
    for (const after of [VERSION, '1.7.3']) {
      const f = releaseFixture({ catalogError, after })
      await f.check()
      const result = await f.install()
      assert.equal(result.current, after)
      assert.equal(f.changes.at(-2)?.current, after)
      assert.equal(result.stage, after === VERSION ? 'failed' : 'manual')
      assert.equal(zh.format(result.message), after === VERSION ? '刷新 Orca 社区目录失败或超时' : '已更新至 v1.7.3')
      assert.match(zh.format(result.notes), after === VERSION ? /检查网络或代理/ : /刷新 Orca 社区目录超时或失败/)
      assert.deepEqual(f.args(), [listArgs, installArgs, listArgs, catalogArgs])
    }
  }
})

test('missing or unsafe catalog arguments skip refresh, and a safe reference can omit the ref', async () => {
  for (const marketplace of [undefined, { ...catalog, ref: '-bad' }, { reference: 'https://a@b.example' }]) {
    const f = releaseFixture({
      plugin: { ...marketPlugin, source: { kind: 'marketplace', marketplace } },
      after: VERSION
    })
    await f.check()
    const result = await f.install()
    assert.equal(result.stage, 'manual')
    assert.equal(zh.format(result.message), '社区市场暂未同步至 v1.8.0')
    assert.deepEqual(f.args(), [listArgs, installArgs, listArgs])
  }
  const f = releaseFixture({
    plugin: {
      ...marketPlugin,
      source: { kind: 'marketplace', marketplace: { reference: catalog.reference } }
    },
    after: VERSION,
    retryAfter: '1.8.1'
  })
  await f.check()
  assert.equal((await f.install()).stage, 'updated')
  assert.deepEqual(f.commands[3].args, ['plugin', 'catalog', 'add', catalog.reference, ...localArgs])
})

test('an unavailable post-update list cannot confirm success or trigger a refresh', async () => {
  const f = releaseFixture({
    plugin: {
      ...marketPlugin,
      source: { kind: 'marketplace', marketplace: { reference: catalog.reference } }
    },
    after: null
  })
  await f.check()
  assert.deepEqual(f.urls(), [...tagUrls(defaultRepo), ...tagUrls('example/secondary')])
  const result = await f.install()
  assert.equal(result.stage, 'manual')
  assert.equal(result.current, VERSION)
  assert.equal(zh.format(result.message), '无法确认更新后的版本')
  assert.deepEqual(f.args(), [listArgs, installArgs, listArgs])
})

test('post-install list distinguishes a partial update from an unchanged catalog version', async () => {
  const partial = releaseFixture({ after: '1.7.3' })
  await partial.check()
  const result = await partial.install()
  assert.equal(result.stage, 'manual')
  assert.equal(result.current, '1.7.3')
  assert.equal(result.version, '1.8.0')
  assert.equal(zh.format(result.message), '已更新至 v1.7.3')
  assert.match(zh.format(result.notes), /30 分钟/)
  const lag = releaseFixture({ after: VERSION })
  await lag.check()
  const unchanged = await lag.install()
  assert.equal(unchanged.stage, 'manual')
  assert.equal(zh.format(unchanged.message), '社区市场暂未同步至 v1.8.0')
  assert.equal(unchanged.version, '1.8.0')
  assert.match(zh.format(unchanged.notes), /从 Git URL 添加/)
  assert.deepEqual(lag.args(), [listArgs, installArgs, listArgs, catalogArgs, installArgs, listArgs])
})

test('Git updates bypass the catalog and verify the installed version even for a pinned branch', async () => {
  const plugin = { pluginKey: releaseKey, source: { kind: 'git', url: 'https://github.com/Fork/direct.git' } }
  for (const after of [VERSION, '1.8.1']) {
    const f = releaseFixture({ plugin, after })
    assert.equal((await f.check()).stage, 'available')
    assert.deepEqual(f.urls(), [...tagUrls(defaultRepo), ...tagUrls('Fork/direct')])
    const result = await f.install()
    assert.deepEqual(f.args(), [listArgs, installArgs, listArgs])
    assert.equal(result.current, after)
    if (after === VERSION) {
      assert.equal(result.stage, 'manual')
      assert.match(zh.format(result.notes), /固定在特定提交或分支/)
    } else {
      assert.equal(result.stage, 'updated')
      assert.equal(result.version, after)
    }
  }
})

test('Orca errors on nonzero exits and JSON failures never trigger an automatic retry or consent', async () => {
  for (const [code, exit, stage, message] of [
    ['approval_required', 3, 'manual', '新版本需要重新授权'],
    ['approval_stale', 3, 'manual', '新版本需要重新授权'],
    ['git_auth_failed', 1, 'failed', 'Git 凭据不可用，无法拉取更新'],
    ['other', 0, 'failed', '更新失败，请稍后重试或在 Orca 插件页手动更新']
  ] as const) {
    for (const errorOn of [1, 2] as const) {
      const f = releaseFixture({ updateError: code, exit, errorOn, after: VERSION })
      await f.check()
      const result = await f.install()
      assert.equal(result.stage, stage)
      assert.equal(zh.format(result.message), message)
      if (stage === 'manual') assert.ok(zh.format(result.notes).endsWith('orca plugin update ' + releaseKey))
      assert.equal(f.engine.request('install'), result)
      assert.deepEqual(
        f.args(),
        errorOn === 1 ? [listArgs, installArgs] : [listArgs, installArgs, listArgs, catalogArgs, installArgs]
      )
    }
  }
})

test('status can recover an update even if the panel event cannot be delivered', async () => {
  const f = releaseFixture({
    onChange() {
      throw Error('disconnected')
    }
  })
  assert.equal((await f.check()).stage, 'available')
  assert.equal((await f.install()).stage, 'updated')
  assert.equal(f.engine.request('status').current, '1.8.0')
})

test('worker broadcasts release transitions immediately and stops delivering events after shutdown', async () => {
  let stop!: () => Promise<void>
  let f!: ReturnType<typeof releaseFixture>
  const worker = await mountWorker({
    default(orca) {
      stop = start(
        orca,
        async () => input(),
        () => t,
        0,
        undefined,
        undefined,
        undefined,
        (deps) => {
          f = releaseFixture({ onChange: deps?.onChange })
          return f.engine
        }
      )
    }
  })
  const events = () =>
    worker.posts.filter((p) => p.event === 'attendance.release.changed').map((p) => p.payload)
  try {
    assert.deepEqual(events(), [])
    const checking = await worker.request('attendance.release', { action: 'check' })
    const available = await f.settle()
    assert.deepEqual(events(), [checking, available])
    await worker.request('attendance.release', { action: 'status' })
    assert.equal(events().length, 2)
  } finally {
    await stop()
    await worker.deactivate()
  }
  await f.check()
  assert.equal(events().length, 2)
})

test('worker release requests stay idle during snapshots and ticks and are disposed on stop', async () => {
  const f = releaseFixture()
  let stop!: () => Promise<void>
  const worker = await mountWorker({
    default(orca) {
      stop = start(
        orca,
        async () => input(),
        () => t,
        10,
        undefined,
        undefined,
        undefined,
        f.engine
      )
    }
  })
  try {
    await worker.request('attendance.snapshot', { refresh: false, open: true })
    await delay(35)
    assert.equal((await worker.request('attendance.release', { action: 'status' })).stage, 'idle')
    assert.equal(f.commands.length, 0)
    assert.equal(f.requests.length, 0)
    assert.equal((await worker.request('attendance.release', { action: 'check' })).stage, 'checking')
    await f.settle()
    assert.equal((await worker.request('attendance.release', { action: 'status' })).stage, 'available')
  } finally {
    await stop()
  }
  try {
    await assert.rejects(worker.request('attendance.release', { action: 'status' }))
  } finally {
    await worker.deactivate()
  }
})

test('buildNeedIntervals reconstructs historical, active and snoozed needs_you windows with bounded titles', () => {
  const now = t + 3600_000
  const cutoff = t - 86400_000
  const rows = [
    // Multiple transitions + currently open
    {
      uid: 'u1',
      number: 101,
      botId: 'b',
      chatId: sid,
      title: '  核对   发布清单  ' + 'A'.repeat(150),
      status: 'needs_you',
      snoozedUntil: null,
      createdAt: t - 5000,
      updatedAt: t + 1200_000,
      closedAt: null,
      evAt: t,
      evFrom: 'working',
      evTo: 'needs_you'
    },
    {
      uid: 'u1',
      number: 101,
      botId: 'b',
      chatId: sid,
      status: 'needs_you',
      snoozedUntil: null,
      createdAt: t - 5000,
      updatedAt: t + 1200_000,
      closedAt: null,
      evAt: t + 600_000,
      evFrom: 'needs_you',
      evTo: 'working'
    },
    {
      uid: 'u1',
      number: 101,
      botId: 'b',
      chatId: sid,
      status: 'needs_you',
      snoozedUntil: null,
      createdAt: t - 5000,
      updatedAt: t + 1200_000,
      closedAt: null,
      evAt: t + 1200_000,
      evFrom: 'working',
      evTo: 'needs_you'
    },
    // Snoozed item retains snoozedUntil when in the future
    {
      uid: 'u2',
      number: 102,
      botId: 'b',
      chatId: solo,
      status: 'needs_you',
      snoozedUntil: now + 3600_000,
      createdAt: t,
      updatedAt: t + 100_000,
      closedAt: null,
      evAt: null,
      evFrom: null,
      evTo: null
    },
    // Closed item whose first event leaves needs_you falls back to createdAt
    {
      uid: 'u3',
      number: 103,
      botId: 'b',
      chatId: solo,
      status: 'done',
      snoozedUntil: null,
      createdAt: t + 10_000,
      updatedAt: t + 90_000,
      closedAt: t + 90_000,
      evAt: t + 50_000,
      evFrom: 'needs_you',
      evTo: 'done'
    }
  ]
  const intervals = buildNeedIntervals(rows, now, cutoff)
  assert.equal(intervals.length, 4)
  const u1Closed = intervals.find((x) => x.uid === 'u1' && x.end > 0)
  const u1Open = intervals.find((x) => x.uid === 'u1' && x.end === 0)
  const u2 = intervals.find((x) => x.uid === 'u2')
  const u3 = intervals.find((x) => x.uid === 'u3')
  assert.deepEqual([u1Closed?.start, u1Closed?.end], [t, t + 600_000])
  assert.deepEqual([u1Open?.start, u1Open?.end], [t + 1200_000, 0])
  assert.equal(u1Open?.title?.length, 120)
  assert.ok(u1Open?.title?.startsWith('核对 发布清单 A'))
  assert.equal(u2?.snoozedUntil, now + 3600_000)
  assert.deepEqual([u3?.start, u3?.end], [t + 10_000, t + 50_000])
})

test('parseSessionAcks extracts max timestamp per valid session pane and ignores malformed values', () => {
  const acks = parseSessionAcks(
    JSON.stringify({
      ['structured-agent-session-' + solo + ':p1']: 1000,
      ['structured-agent-session-' + solo + ':p2']: 2500,
      ['structured-agent-session-' + sid + ':p3']: 3200,
      'terminal:not-a-session': 9999,
      ['structured-agent-session-' + other + ':p4']: 'bad'
    })
  )
  assert.deepEqual(acks, { [solo]: 2500, [sid]: 3200 })
  assert.deepEqual(parseSessionAcks('{bad-json'), {})
})

test('computeUnreadReplies keeps only human-triggered unread replies and merges incrementally', () => {
  const now = t + 3600_000
  const wsA = 'folder:' + testId(1)
  const bots = [
    { id: 'local/b', host: 'local', name: 'A', workspace: wsA, agent: 'codex', ok: true }
  ]
  const links = new Map([[sid, { gid: 'g', bot: 'b', former: 0 }]])
  const directHuman = {
    workspace: wsA,
    sid: solo,
    start: t + 1000,
    end: t + 60_000,
    phase: 'completed',
    result: 'success',
    last: 'settled',
    at: t + 60_000,
    personal: 1,
    personTurns: 2,
    convName: 'Home'
  }
  const directAutomationRun = {
    workspace: wsA,
    sid: testId(8),
    start: t + 1500,
    end: t + 65_000,
    phase: 'completed',
    result: 'success',
    last: 'settled',
    at: t + 65_000,
    personal: 1,
    personTurns: 0,
    convName: 'Scheduled job run 2'
  }
  const directBotMail = {
    workspace: wsA,
    sid: testId(7),
    start: t + 2000,
    end: t + 70_000,
    phase: 'completed',
    result: 'success',
    last: 'settled',
    at: t + 70_000,
    personal: 0
  }
  const groupHuman = {
    workspace: wsA,
    sid,
    start: t + 105_000,
    end: t + 180_000,
    phase: 'completed',
    result: 'success',
    last: 'settled',
    at: t + 180_000,
    personal: 0
  }
  const groupBotChatter = {
    workspace: wsA,
    sid: other,
    start: t + 200_000,
    end: t + 240_000,
    phase: 'completed',
    result: 'success',
    last: 'settled',
    at: t + 240_000,
    personal: 0
  }
  const ownerGroupTurns = [{ gid: 'g', sid, at: t + 100_000 }]
  const first = computeUnreadReplies(
    [directHuman, directAutomationRun, directBotMail, groupHuman, groupBotChatter],
    bots,
    links,
    ownerGroupTurns,
    { [solo]: t + 10_000 },
    new Set(),
    now
  )
  assert.deepEqual(
    first.map((r) => [r.sid, r.group, r.end, r.title]),
    [
      [sid, 'local/g', t + 180_000, undefined],
      [solo, '', t + 60_000, 'Home']
    ]
  )
  // Incremental refresh clears acked chat and running chat while preserving still-unread chat.
  const second = computeUnreadReplies(
    [],
    bots,
    links,
    ownerGroupTurns,
    { [solo]: t + 60_000 },
    new Set([sid]),
    now + 5000,
    first
  )
  assert.deepEqual(second, [])
})

test('scopedNeeds, activeNeeds, needDuration and layoutNeeds handle ignoring, snoozing and 3-level intensity', () => {
  const now = t + 3600_000
  const needs: NeedRecord[] = [
    { uid: 'n1', number: 1, bot: 'local/b', group: 'local/g', chatId: sid, start: t, end: 0 },
    { uid: 'n2', number: 2, bot: 'local/b', group: '', chatId: solo, start: t + 600_000, end: t + 1800_000 },
    { uid: 'n3', number: 3, bot: 'local/c', group: 'local/g', chatId: other, start: t + 900_000, end: 0 },
    {
      uid: 'n4',
      number: 4,
      bot: 'local/b',
      group: '',
      chatId: solo,
      start: t + 1000,
      end: 0,
      snoozedUntil: now + 60_000
    }
  ]
  const b: Book = { ...empty(), needsYou: needs }
  const ignored = new Set(['n1'])
  assert.deepEqual(
    activeNeeds(b, ignored, now).map((x) => x.uid),
    ['n3']
  )
  assert.deepEqual(
    ignoredActiveNeeds(b, ignored, now).map((x) => x.uid),
    ['n1']
  )
  assert.deepEqual(
    scopedNeeds(b, ignored, now, { host: 'peer' }),
    []
  )
  // Deduplicated duration of n2 [600s..1800s] union n3 [900s..3600s] = 3000s.
  assert.equal(needDuration(scopedNeeds(b, ignored, now), t, now, now), 3_000_000)
  // 3 concurrent items with none ignored produce level 1 -> 2 -> 3 -> 2 segments.
  const segs = layoutNeeds(scopedNeeds(b, new Set(), now), { from: t, to: now }, 360, now)
  assert.deepEqual(
    segs.map((s) => s.level),
    [1, 2, 3, 2]
  )
  // Unread reply filtering honors local dismiss timestamps and host scope.
  const b2: Book = {
    ...empty(),
    unreadReplies: [
      { key: 'local/b|' + solo, bot: 'local/b', group: '', sid: solo, end: t + 5000, ackAt: 0 },
      { key: 'local/b|' + sid, bot: 'local/b', group: 'local/g', sid, end: t + 9000, ackAt: 0 }
    ]
  }
  assert.deepEqual(
    scopedUnreadReplies(b2, { ['local/b|' + solo]: t + 5000 }).map((r) => r.sid),
    [sid]
  )
  assert.deepEqual(scopedUnreadReplies(b2, {}, { host: 'runtime:123' }), [])
})

test('attendance.jump validates local allowlists, focuses live chat panes and falls back to workspace.open', async () => {
  const botWs = 'folder:' + testId(1)
  const grpWs = 'folder:' + testId(2)
  const hostCalls: { method: string; params: unknown }[] = []
  let focusResult = true
  let failCode = ''
  const host = mockHost({
    results: {
      'agents.list': (params: unknown) => {
        hostCalls.push({ method: 'agents.list', params })
        return {
          agents: [
            {
              terminalId: 'term-exact-1',
              title: null,
              agent: 'codex',
              state: 'done',
              stateStartedAt: t,
              sessionId: solo
            }
          ]
        }
      },
      'terminal.focus': (params: unknown) => {
        hostCalls.push({ method: 'terminal.focus', params })
        return { focused: focusResult }
      },
      'workspace.open': (params: unknown) => {
        hostCalls.push({ method: 'workspace.open', params })
        if (failCode) throw hostError(failCode, 'denied')
        return { opened: true }
      }
    }
  })
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: 'b', name: 'A', workspace: botWs, home: solo, agent: 'codex' }],
            members: [{ gid: 'g', name: '开发', workspace: grpWs, bot: 'b', sid, foreignCount: 0, former: 0 }],
            turns: [],
            page: {
              hosts: ['local', 'runtime:' + testId(9)],
              omitted: [],
              partial: false,
              rows: [
                { host: 'local', id: botWs, bot: 'A', home: true, group: '', agents: [] },
                { host: 'runtime:' + testId(9), id: 'folder:' + testId(8), bot: 'Remote', home: true, group: '', agents: [] }
              ]
            }
          }),
          () => t,
          0
        )
      }
    },
    { host }
  )
  try {
    // 1. Direct chat jump focuses exact terminal when open
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'chat', botId: 'local/b', chatId: solo }),
      { ok: true }
    )
    assert.deepEqual(host.refusals, [])
    assert.deepEqual(host.calls.filter((c) => c.method !== 'statusBar.update' && !c.method.startsWith('storage.')), [
      { method: 'agents.list', params: { workspaceId: botWs } },
      { method: 'terminal.focus', params: { terminalId: 'term-exact-1' } }
    ])
    // 2. Falls back to workspace.open when terminal.focus returns false
    focusResult = false
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'chat', botId: 'local/b', chatId: solo }),
      { ok: true, fallback: 'workspace' }
    )
    assert.deepEqual(hostCalls.at(-1), { method: 'workspace.open', params: { workspaceId: botWs } })
    // 3. Group jump opens group folder workspace
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'group', groupId: 'local/g' }),
      { ok: true }
    )
    assert.deepEqual(hostCalls.at(-1), { method: 'workspace.open', params: { workspaceId: grpWs } })
    // 4. Rejects unknown IDs and remote targets without calling workspace.open
    const before = hostCalls.length
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'bot', botId: 'local/missing' }),
      { ok: false, reason: 'not_found' }
    )
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'bot',
        botId: 'runtime:' + testId(9) + '/folder:' + testId(8)
      }),
      { ok: false, reason: 'remote' }
    )
    assert.equal(hostCalls.length, before)
    // 5. Surfaces permission denial cleanly
    failCode = 'capability_denied'
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'bot', botId: 'local/b' }),
      { ok: false, reason: 'permission' }
    )
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('needsYou and unreadReplies titles are delivered in memory snapshot but stripped before persisting to storage', async () => {
  const botWs = 'folder:' + testId(1)
  const secretTitle = '仅内存展示的待确认事项标题'
  const secretChat = '仅内存展示的会话标题'
  const host = mockHost()
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: 'b', name: 'A', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [
              {
                workspace: botWs,
                sid: solo,
                uid: '1/1',
                start: t - 50_000,
                end: t - 10_000,
                phase: 'completed',
                result: 'success',
                last: 'settled',
                at: t - 10_000,
                personal: 1,
                personTurns: 3,
                convName: secretChat
              }
            ],
            page: null,
            sessionAcks: {},
            needsYou: [
              {
                uid: 'ny-mem-only',
                number: 404,
                botId: 'b',
                chatId: solo,
                title: secretTitle,
                start: t - 60_000,
                end: 0
              }
            ]
          }),
          () => t,
          0,
          async () => ({ hosts: ['local'], omitted: [], partial: false, rows: [] })
        )
      }
    },
    { host }
  )
  try {
    const live = await worker.request('attendance.read')
    assert.equal(live.needsYou?.length, 1)
    assert.equal(live.needsYou?.[0].title, secretTitle)
    assert.equal(live.unreadReplies?.length, 1)
    assert.equal(live.unreadReplies?.[0].title, secretChat)
    const packed = await worker.request('attendance.snapshot', { refresh: false })
    const unpacked = restore(packed)
    assert.equal(unpacked.needsYou?.[0].title, secretTitle)
    assert.equal(unpacked.unreadReplies?.[0].title, secretChat)
    const storedRaw = host.data().storage['attendance.v1']
    assert.equal(typeof storedRaw, 'string')
    const saved = restore(storedRaw)
    assert.equal(saved.needsYou?.length, 1)
    assert.equal(saved.needsYou?.[0].uid, 'ny-mem-only')
    assert.equal(saved.needsYou?.[0].title, undefined)
    assert.equal(saved.unreadReplies?.length, 1)
    assert.equal(saved.unreadReplies?.[0].title, undefined)
    assert.equal(JSON.stringify(saved).includes(secretTitle), false)
    assert.equal(JSON.stringify(saved).includes(secretChat), false)
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('activity reports total concurrent tasks and layout emits 2/3+ depth bands without duplicating work hours', () => {
  const now = t + 3600_000
  const b: Book = {
    ...empty(),
    at: now,
    bots: [{ id: 'local/b', host: 'local', name: 'A', workspace: 'folder:' + testId(1), agent: 'codex', ok: true }],
    sessions: [
      { bot: 'local/b', sid: solo, group: '', state: 'working', at: t, since: t, seen: now, lost: false, outcome: '' },
      { bot: 'local/b', sid, group: 'local/g', state: 'working', at: t + 600_000, since: t + 600_000, seen: now, lost: false, outcome: '' },
      { bot: 'local/b', sid: other, group: 'local/g', state: 'working', at: t + 1200_000, since: t + 1200_000, seen: now, lost: false, outcome: '' }
    ]
  }
  const r = describe(b, b.bots[0], '', now)
  assert.equal(r.active.length, 3)
  assert.equal(r.today, 3_600_000)
  const summary = activity(b, [r], now)
  assert.equal(summary.active, 1)
  assert.equal(summary.tasks, 3)
  assert.equal(summary.label, '1 active · 3 parallel')
  assert.equal(summary.short, '1 active · 3 parallel')
  const { items, depths } = layout(r, { from: t, to: now }, 360)
  assert.equal(items.length, 1)
  assert.deepEqual(
    depths.map((d) => [d.kind, d.level, d.a - t, d.b - t]),
    [
      ['working', 2, 600_000, 1_200_000],
      ['working', 3, 1_200_000, 3_600_000]
    ]
  )
})

test('restore strips legacy unreadHistory field from persisted v1.5.3 snapshots', async () => {
  const { deflateRawSync } = await import('node:zlib')
  const legacy = {
    ...empty(),
    unreadHistory: [{ uid: 'legacy', bot: 'local/b', group: '', sid: solo, start: t, end: t + 5000 }]
  }
  const encoded = deflateRawSync(JSON.stringify(legacy)).toString('base64')
  const restored = restore(encoded) as Record<string, unknown>
  assert.equal('unreadHistory' in restored, false)
})

test('collectPage retries omitted paired hosts directly and clears omitted when fallback succeeds', async () => {
  const slowId = testId(7)
  const slowHost = 'runtime:' + slowId
  const localPage = input().page!
  localPage.omitted.push(slowHost)
  const envPage = input().page!
  const reads: string[] = []
  const merged = await collectPage(
    async () => localPage,
    async () => [{ id: slowId, name: 'Remote Cloud' }],
    async (id) => {
      reads.push(id)
      return envPage
    }
  )
  assert.deepEqual(reads, [slowId])
  assert.deepEqual(merged.hosts, ['local', slowHost])
  assert.deepEqual(merged.omitted, [])
  assert.equal(merged.hostNames?.[slowHost], 'Remote Cloud')
  assert.ok(merged.rows.some((r) => r.host === slowHost && r.home))
})

test('collectPage replaces truncated local paired rows and syncPeers keeps recovered peers healthy', async () => {
  const localPage = peerPage('working')
  localPage.partial = true
  const freshEnv = input().page!
  freshEnv.rows[0].agents = [chat(uid, 'working', t + 50)]
  const merged = await collectPage(
    async () => localPage,
    async () => [{ id: solo, name: 'Remote Server' }],
    async () => freshEnv
  )
  assert.equal(merged.partial, false)
  assert.deepEqual(merged.partialHosts, ['local'])
  assert.equal(merged.hosts.filter((h) => h === remoteHost).length, 1)
  const remoteRows = merged.rows.filter((r) => r.host === remoteHost)
  assert.equal(remoteRows.length, 2)
  assert.equal(remoteRows[0].agents[0].sid, uid)

  const b = empty()
  local(b, [], t + 100)
  syncPeers(b, merged, t + 100)
  const remoteBot = b.bots.find((bot) => bot.host === remoteHost && bot.workspace === 'folder:b')!
  assert.equal(remoteBot.ok, true)
  assert.equal(b.remoteAt, t + 100)
  assert.equal(b.peerSeenAt?.[remoteHost], t + 100)
  assert.deepEqual(b.remoteWarnings, [])
  assert.equal(describe(b, remoteBot, '', t + 150).state, 'working')
})

test('transient host omission and consecutive partial polls recover continuous work within PEER_TTL but fail closed on state change', () => {
  const b = empty()
  local(b, [], t)
  syncPeers(b, peerPage('working', t), t + 20_000)
  // Transient 500ms omission drops remoteHost for one poll.
  syncPeers(b, { ...input().page!, omitted: [remoteHost] }, t + 45_000)
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 45_000).state, 'unknown')
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 45_000).today, 20_000)
  // A consecutive partial poll missing this bot still preserves recheck within PEER_TTL.
  syncPeers(
    b,
    { ...input().page!, hosts: ['local', remoteHost], partialHosts: [remoteHost] },
    t + 55_000
  )
  assert.equal(b.sessions[0].recheck, true)
  // Host returns cleanly within PEER_TTL with identical state & start: continuous work preserved.
  syncPeers(b, peerPage('working', t), t + 65_000)
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 65_000).state, 'working')
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 65_000).today, 65_000)
  assert.equal(b.history.length, 0)
  // Another transient omission followed by a different turn end still fails closed.
  syncPeers(b, { ...input().page!, omitted: [remoteHost] }, t + 85_000)
  syncPeers(b, peerPage('done', t + 90_000), t + 95_000)
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 95_000).state, 'idle')
  assert.equal(describe(b, b.bots.at(-1)!, '', t + 95_000).today, 65_000)
  assert.equal(b.history[0].result, 'lost')
  assert.equal(b.history[0].until, t + 65_000)
})

test('checkPulse detects active or newly finished terminal workers and forces authoritative read on working updates', () => {
  const b = empty()
  local(b, [], t)
  syncPeers(b, peerPage('working', t), t + 1000)
  const quietChat = { workspace: 'folder:peer', sid: solo, state: 'working', updated: t + 1000, kind: 'chat' as const }
  const oldTerminal = { workspace: 'work/repo', sid: uid, state: 'done', updated: t + 500, kind: 'terminal' as const }
  // Quiet working row (updated <= remoteAt) + old idle terminal passes without mutating s.seen.
  assert.equal(checkPulse(b, remoteHost, [quietChat, oldTerminal], t + 25_000), true)
  assert.equal(b.sessions[0].seen, t + 1000)
  // Fresh working activity (updated > remoteAt) forces authoritative worktree ps read (never fabricates seen).
  assert.equal(
    checkPulse(b, remoteHost, [{ ...quietChat, updated: t + 30_000 }, oldTerminal], t + 35_000),
    false
  )
  assert.equal(b.sessions[0].seen, t + 1000)
  // Newly finished terminal worker (updated > remoteAt) forces fullRead immediately.
  assert.equal(
    checkPulse(b, remoteHost, [quietChat, { ...oldTerminal, updated: t + 30_000 }], t + 35_000),
    false
  )
  // Active terminal worker forces fullRead immediately even if updated <= remoteAt.
  assert.equal(
    checkPulse(b, remoteHost, [quietChat, { ...oldTerminal, state: 'working', updated: t + 500 }], t + 35_000),
    false
  )
  assert.equal(b.sessions[0].seen, t + 1000)
})

test('pollPeers queues rerun during in-flight remote reads and handles remote group/child events', async () => {
  let now = t
  let full = 0
  let pulses = 0
  let releaseSecond!: () => void
  let secondGate: Promise<void> | null = null
  const groupWs = 'folder:' + testId(9)
  const remoteGroupSid = 'bot-group-member-' + testId(9)
  let state: Signal['state'] = 'done'
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => input(),
          () => now,
          0,
          async () => {
            full++
            if (full === 2 && secondGate) await secondGate
            const p = peerPage(state, now)
            p.rows.push({
              host: remoteHost,
              id: groupWs,
              home: false,
              bot: '',
              group: '远端群',
              agents: []
            })
            return p
          },
          async () => {
            pulses++
            return [{ workspace: 'folder:peer', sid: solo, state, updated: now, kind: 'chat' as const }]
          }
        )
      },
      deactivate() {
        return stop()
      }
    },
    { host: mockHost() }
  )
  try {
    await worker.request('attendance.read')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(full, 1)
    assert.equal(pulses, 0)

    // Remote group workspace event triggers forced fullRead (bypassing pulse).
    secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    now += 5000
    state = 'working'
    await worker.emit('agent.status.changed', {
      workspaceId: groupWs,
      paneKey: 'structured-agent-session-' + remoteGroupSid + ':1',
      state: 'working',
      receivedAt: now,
      mainAgent: { state: 'working', stateStartedAt: now }
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(full, 2)
    assert.equal(pulses, 0)

    // Another remote event arriving while poll #2 is in-flight queues rerun #3 instead of dropping.
    now += 1000
    state = 'done'
    await worker.emit('agent.status.changed', {
      workspaceId: 'runtime:' + solo + '/child-wt',
      paneKey: 'structured-agent-session-' + uid + ':1',
      state: 'done',
      receivedAt: now,
      mainAgent: { state: 'done', stateStartedAt: now }
    })
    releaseSecond()
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(full, 3)
    assert.equal(pulses, 0)

    // Throttled remote event within 2.5s schedules a follow-up fullRead instead of dropping.
    now += 2450
    state = 'working'
    await worker.emit('agent.status.changed', {
      workspaceId: 'folder:peer',
      paneKey: 'structured-agent-session-' + solo + ':1',
      state: 'working',
      receivedAt: now,
      mainAgent: { state: 'working', stateStartedAt: now }
    })
    assert.equal(full, 3)
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(full, 4)
    assert.equal(pulses, 0)

    // Unrelated local workspace event must NOT trigger remote poll.
    now += 5000
    await worker.emit('agent.status.changed', {
      workspaceId: 'local-unrelated-repo',
      paneKey: 'structured-agent-session-' + testId(8) + ':1',
      state: 'working',
      receivedAt: now,
      mainAgent: { state: 'working', stateStartedAt: now }
    })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(full, 4)
  } finally {
    await worker.deactivate()
  }
})

test('reopenLocalBotChat validates inputs, verifies bot/chat identity, and distinguishes opened vs focused', async () => {
  const calls: string[][] = []
  const stableBotId = testId(3)
  let rawResponse: unknown = { ok: true, result: { bot: 'Alpha Bot', chatId: solo, opened: true, focused: true } }
  let shouldThrow = false
  const execCli = async <T>(args: string[], project: (raw: unknown) => T): Promise<T> => {
    calls.push(args)
    if (shouldThrow) throw new Error('raw stderr should never leak')
    return project(rawResponse)
  }

  // Valid local bot name and UUID
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli), { ok: true, focused: true })
  assert.deepEqual(calls, [
    ['bot', 'chats', 'open', solo, '--bot=Alpha Bot', '--environment', 'local', '--focus', '--json']
  ])

  // Stable Bot UUID selector takes precedence over display name and tolerates renamed bot when botId matches
  rawResponse = {
    ok: true,
    result: { botId: stableBotId, bot: 'Renamed Alpha', chatId: 'chat:orca_session_id:' + solo, focused: true }
  }
  assert.deepEqual(await reopenLocalBotChat({ botId: stableBotId, botName: 'Alpha Bot' }, solo, execCli), {
    ok: true,
    focused: true
  })
  assert.deepEqual(calls.at(-1), [
    'bot',
    'chats',
    'open',
    solo,
    '--bot=' + stableBotId,
    '--environment',
    'local',
    '--focus',
    '--json'
  ])

  // Explicitly unfocused response does NOT silently claim full focus
  rawResponse = { ok: true, result: { botId: stableBotId, chatId: solo, opened: true, focused: false } }
  assert.deepEqual(await reopenLocalBotChat({ botId: stableBotId, botName: 'Alpha Bot' }, solo, execCli), {
    ok: true,
    focused: false,
    reason: 'unfocused'
  })

  // Mismatched chatId, sessionId, botId, bot name, or opened:false are treated as failed
  for (const bad of [
    { ok: true, result: { bot: 'Alpha Bot', chatId: testId(7), focused: true } },
    { ok: true, result: { bot: 'Alpha Bot', sessionId: testId(7), focused: true } },
    { ok: true, result: { bot: 'Wrong Bot', chatId: solo, focused: true } },
    { ok: true, result: { bot: 'Alpha Bot', chatId: solo, opened: false } }
  ]) {
    rawResponse = bad
    assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli), { ok: false, reason: 'failed' })
  }
  for (const bad of [
    { ok: true, result: { botId: testId(8), chatId: solo, focused: true } },
    { ok: true, result: { botId: testId(8), bot: 'Alpha Bot', chatId: solo, focused: true } }
  ]) {
    rawResponse = bad
    assert.deepEqual(await reopenLocalBotChat({ botId: stableBotId, botName: 'Alpha Bot' }, solo, execCli), {
      ok: false,
      reason: 'failed'
    })
  }

  // Non-ok JSON envelope fails cleanly without leaking details
  rawResponse = { ok: false, error: { code: 'invalid_argument', message: 'private detail' } }
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli), { ok: false, reason: 'failed' })

  // Thrown CLI error fails cleanly
  shouldThrow = true
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli), { ok: false, reason: 'failed' })
  shouldThrow = false
  rawResponse = { ok: true }

  // Invalid inputs are rejected before invoking CLI
  const before = calls.length
  for (const [botName, chatId] of [
    ['Alpha', sid], // bot-group-member-<uuid> is not a Bot home chat
    ['Alpha', '--help'],
    ['Alpha', '-' + solo.slice(1)],
    ['Alpha', '------------------------------------'],
    ['Alpha', ' ' + solo],
    ['Alpha', solo + '\n'],
    ['Alpha', 'not-a-uuid'],
    ['', solo],
    ['   ', solo],
    ['--help', solo],
    ['-dash', solo],
    ['Alpha\0Bot', solo],
    ['Alpha\nBot', solo],
    ['a'.repeat(201), solo]
  ]) {
    assert.deepEqual(await reopenLocalBotChat(botName, chatId, execCli), { ok: false, reason: 'invalid' })
  }
  assert.equal(calls.length, before)
})

test('attendance.jump reopens closed local bot chats and falls back honestly when unavailable', async () => {
  const stableBotId = testId(3)
  const botWs = 'folder:' + testId(1)
  const dashBotWs = 'folder:' + testId(2)
  const closedChat = testId(7)
  const hostCalls: { method: string; params: unknown }[] = []
  const reopenCalls: { bot: unknown; chatId: string }[] = []
  let activeAgents: {
    terminalId: string
    title: string | null
    agent: string
    state: string
    stateStartedAt: number
    sessionId: string
  }[] = [
    {
      terminalId: 'term-live-1',
      title: null,
      agent: 'codex',
      state: 'done',
      stateStartedAt: t,
      sessionId: solo
    }
  ]
  let reopenOutcome:
    | { ok: boolean; focused?: boolean; reason?: 'invalid' | 'failed' | 'unfocused' }
    | 'throw' = { ok: true, focused: true }
  let openFailCode = ''
  const host = mockHost({
    results: {
      'agents.list': (params: unknown) => {
        hostCalls.push({ method: 'agents.list', params })
        return { agents: activeAgents }
      },
      'terminal.focus': (params: unknown) => {
        hostCalls.push({ method: 'terminal.focus', params })
        return { focused: true }
      },
      'workspace.open': (params: unknown) => {
        hostCalls.push({ method: 'workspace.open', params })
        if (openFailCode) throw hostError(openFailCode, 'denied')
        return { opened: true }
      }
    }
  })
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [
              { id: stableBotId, name: 'Alpha', workspace: botWs, home: solo, agent: 'codex' },
              { id: 'd', name: '-DashBot', workspace: dashBotWs, home: '', agent: 'codex' }
            ],
            members: [],
            turns: [],
            page: {
              hosts: ['local', 'runtime:' + testId(9)],
              omitted: [],
              partial: false,
              rows: [
                { host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] },
                { host: 'local', id: dashBotWs, bot: '-DashBot', home: true, group: '', agents: [] },
                { host: 'runtime:' + testId(9), id: 'folder:' + testId(8), bot: 'Remote', home: true, group: '', agents: [] }
              ]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (bot, chatId) => {
            reopenCalls.push({ bot, chatId })
            if (reopenOutcome === 'throw') throw new Error('boom')
            return reopenOutcome
          }
        )
      }
    },
    { host }
  )
  try {
    // 1. Active tab hit -> terminal.focus succeeds, reopen is NOT called
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'chat', botId: 'local/' + stableBotId, chatId: solo }),
      { ok: true }
    )
    assert.deepEqual(reopenCalls, [])
    assert.equal(hostCalls.some((c) => c.method === 'workspace.open'), false)

    // 2. Closed local Bot chat -> agents.list misses -> reopen passes stable botId + name and succeeds
    activeAgents = []
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: closedChat
      }),
      { ok: true }
    )
    assert.deepEqual(reopenCalls, [{ bot: { botId: stableBotId, botName: 'Alpha' }, chatId: closedChat }])
    assert.equal(hostCalls.some((c) => c.method === 'workspace.open'), false)

    // 3. Reopen returns focused: false -> does NOT silently claim focus; opens workspace with fallback hint
    reopenOutcome = { ok: true, focused: false, reason: 'unfocused' }
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: closedChat
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(reopenCalls.length, 2)
    assert.deepEqual(hostCalls.at(-1), { method: 'workspace.open', params: { workspaceId: botWs } })

    // 4. Reopen fails -> falls back to workspace.open and flags fallback: 'workspace'
    reopenOutcome = { ok: false, reason: 'failed' }
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: closedChat
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(reopenCalls.length, 3)
    assert.deepEqual(hostCalls.at(-1), { method: 'workspace.open', params: { workspaceId: botWs } })

    // 5. Reopen throws -> still falls back cleanly to workspace.open
    reopenOutcome = 'throw'
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: closedChat
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(reopenCalls.length, 4)

    // 6. Group member chat, invalid/leading-dash chatId, leading-dash non-UUID bot, and remote Bot never invoke reopen
    reopenOutcome = { ok: true, focused: true }
    const beforeReopen = reopenCalls.length
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'chat', botId: 'local/' + stableBotId, chatId: sid }),
      { ok: true, fallback: 'workspace' }
    )
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'chat', botId: 'local/' + stableBotId, chatId: '--help' }),
      { ok: true, fallback: 'workspace' }
    )
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'chat', botId: 'local/d', chatId: closedChat }),
      { ok: true, fallback: 'workspace' }
    )
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'runtime:' + testId(9) + '/folder:' + testId(8),
        chatId: closedChat
      }),
      { ok: false, reason: 'remote' }
    )
    // Omitted chatId opens workspace without misleading fallback flag
    assert.deepEqual(
      await worker.request('attendance.jump', { kind: 'chat', botId: 'local/' + stableBotId }),
      { ok: true }
    )
    assert.equal(reopenCalls.length, beforeReopen)

    // 7. Workspace fallback preserves permission denial error
    reopenOutcome = { ok: false, reason: 'failed' }
    openFailCode = 'capability_denied'
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: closedChat
      }),
      { ok: false, reason: 'permission' }
    )
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('attendance.jump never reopens or opens workspace after host denial, cancellation, rate-limit, or missing workspace:write', async () => {
  const botWs = 'folder:' + testId(1)
  const closedChat = testId(7)
  let listErrorCode = ''
  let focusErrorCode = ''
  const reopenCalls: unknown[] = []
  const openCalls: unknown[] = []
  const host = mockHost({
    results: {
      'agents.list': () => {
        if (listErrorCode) throw hostError(listErrorCode, listErrorCode)
        return {
          agents: [
            {
              terminalId: 'term-live-1',
              title: null,
              agent: 'codex',
              state: 'done',
              stateStartedAt: t,
              sessionId: solo
            }
          ]
        }
      },
      'terminal.focus': () => {
        if (focusErrorCode) throw hostError(focusErrorCode, focusErrorCode)
        return { focused: true }
      },
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: testId(3), name: 'Alpha', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (bot, chatId) => {
            reopenCalls.push({ bot, chatId })
            return { ok: true, focused: true }
          }
        )
      }
    },
    { host }
  )
  try {
    const cases: [string, string][] = [
      ['capability_denied', 'permission'],
      ['consent_required', 'permission'],
      ['not_permitted', 'permission'],
      ['cancelled', 'cancelled'],
      ['rate_limited', 'rate_limited']
    ]
    for (const [code, expectedReason] of cases) {
      listErrorCode = ''
      focusErrorCode = code
      assert.deepEqual(
        await worker.request('attendance.jump', {
          kind: 'chat',
          botId: 'local/' + testId(3),
          chatId: solo
        }),
        { ok: false, reason: expectedReason }
      )
      focusErrorCode = ''
      listErrorCode = code
      assert.deepEqual(
        await worker.request('attendance.jump', {
          kind: 'chat',
          botId: 'local/' + testId(3),
          chatId: solo
        }),
        { ok: false, reason: expectedReason }
      )
    }
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(openCalls, [])
  } finally {
    await stop()
    await worker.deactivate()
  }

  // Missing workspace:write capability blocks CLI reopen even when agents.list misses (closed chat)
  const limitedReopenCalls: unknown[] = []
  const limitedOpenCalls: unknown[] = []
  const limitedHost = mockHost({
    capabilities: ['agent:read', 'storage:own'],
    results: {
      'agents.list': () => ({ agents: [] }),
      'workspace.open': (params: unknown) => {
        limitedOpenCalls.push(params)
        return { opened: true }
      }
    }
  })
  let stopLimited!: () => Promise<void>
  const limitedWorker = await mountWorker(
    {
      default(orca) {
        stopLimited = start(
          orca,
          async () => ({
            roster: [{ id: testId(3), name: 'Alpha', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (bot, chatId) => {
            limitedReopenCalls.push({ bot, chatId })
            return { ok: true, focused: true }
          }
        )
      }
    },
    { host: limitedHost }
  )
  try {
    assert.deepEqual(
      await limitedWorker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + testId(3),
        chatId: closedChat
      }),
      { ok: false, reason: 'permission' }
    )
    assert.deepEqual(limitedReopenCalls, [])
    assert.deepEqual(limitedOpenCalls, [])
  } finally {
    await stopLimited()
    await limitedWorker.deactivate()
  }
})

test('attendance.jump prevents stale requests from stealing focus and coalesces duplicate in-flight clicks', async () => {
  const botWs = 'folder:' + testId(1)
  const chatA = testId(4)
  const chatB = testId(5)
  const closedChat = testId(7)
  let releaseFocusA!: (res: { focused: boolean }) => void
  let focusAGate: Promise<{ focused: boolean }> | null = null
  let releaseReopen!: (res: { ok: boolean; focused?: boolean; reason?: 'failed' }) => void
  let reopenGate: Promise<{ ok: boolean; focused?: boolean; reason?: 'failed' }> | null = null
  const reopenCalls: string[] = []
  const openCalls: unknown[] = []
  const host = mockHost({
    results: {
      'agents.list': () => ({
        agents: [
          {
            terminalId: 'term-A',
            title: null,
            agent: 'codex',
            state: 'done',
            stateStartedAt: t,
            sessionId: chatA
          },
          {
            terminalId: 'term-B',
            title: null,
            agent: 'codex',
            state: 'done',
            stateStartedAt: t,
            sessionId: chatB
          }
        ]
      }),
      'terminal.focus': () => ({ focused: true }),
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        const wrappedOrca = {
          ...orca,
          host: {
            ...orca.host,
            call: ((method: string, ...args: unknown[]) => {
              if (
                method === 'terminal.focus' &&
                (args[0] as { terminalId?: string } | undefined)?.terminalId === 'term-A' &&
                focusAGate
              ) {
                return focusAGate
              }
              return (orca.host.call as (...a: unknown[]) => Promise<unknown>)(method, ...args)
            }) as typeof orca.host.call
          }
        }
        stop = start(
          wrappedOrca,
          async () => ({
            roster: [{ id: testId(3), name: 'Alpha', workspace: botWs, home: chatA, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (_bot, chatId) => {
            reopenCalls.push(chatId)
            if (reopenGate) return reopenGate
            return { ok: true, focused: true }
          }
        )
      }
    },
    { host }
  )
  const withTimeout = <T>(label: string, p: Promise<T>, ms = 1500): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout at: ' + label)), ms).unref?.()
      )
    ])
  try {
    // 1. Click A (blocked in terminal.focus), then click B (queued until A settles); A subsequently resolves focused:false -> 0 reopen & 0 workspace.open, then B focuses
    focusAGate = new Promise((resolve) => {
      releaseFocusA = resolve
    })
    const jumpA = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + testId(3),
      chatId: chatA
    })
    await new Promise((r) => setTimeout(r, 10))
    const jumpB1 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + testId(3),
      chatId: chatB
    })
    releaseFocusA({ focused: false })
    assert.deepEqual(await withTimeout('step1-jumpA', jumpA), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('step1-jumpB', jumpB1), { ok: true })
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(openCalls, [])
    focusAGate = null

    // 2. Click closed chat (blocked in reopenChat), then click B (queued); stale reopen fails -> 0 workspace.open, then B focuses
    reopenGate = new Promise((resolve) => {
      releaseReopen = resolve
    })
    const staleReopen = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + testId(3),
      chatId: closedChat
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(reopenCalls.length, 1)
    const jumpB2 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + testId(3),
      chatId: chatB
    })
    releaseReopen({ ok: false, reason: 'failed' })
    assert.deepEqual(await withTimeout('step2-staleReopen', staleReopen), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('step2-jumpB', jumpB2), { ok: true })
    assert.deepEqual(openCalls, [])

    // 3. Double-click same target while reopen is pending -> reopenChat called ONCE, both callers get { ok: true }
    reopenCalls.length = 0
    reopenGate = new Promise((resolve) => {
      releaseReopen = resolve
    })
    const first = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + testId(3),
      chatId: closedChat
    })
    await new Promise((r) => setTimeout(r, 10))
    const second = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + testId(3),
      chatId: closedChat
    })
    releaseReopen({ ok: true, focused: true })
    assert.deepEqual(await withTimeout('step3-both', Promise.all([first, second])), [{ ok: true }, { ok: true }])
    assert.deepEqual(reopenCalls, [closedChat])
    assert.deepEqual(openCalls, [])

    // 4. After in-flight slot settles, a fresh click runs normally
    reopenGate = null
    assert.deepEqual(
      await withTimeout(
        'step4-fresh',
        worker.request('attendance.jump', {
          kind: 'chat',
          botId: 'local/' + testId(3),
          chatId: closedChat
        })
      ),
      { ok: true }
    )
    assert.deepEqual(reopenCalls, [closedChat, closedChat])
  } finally {
    releaseFocusA?.({ focused: false })
    releaseReopen?.({ ok: false, reason: 'failed' })
    await stop()
    await worker.deactivate()
  }
})

test('attendance.jump serializes focus-changing operations so late-succeeding CLI reopen never overwrites newer target B', async () => {
  const stableBotId = testId(3)
  const botWs = 'folder:' + testId(1)
  const closedA = testId(4)
  const onlineB = testId(5)
  const closedB = testId(6)
  const closedSkipped = testId(7)
  const focusOrder: string[] = []
  const cliInvocations: string[][] = []
  let pauseNextCli = false
  let cliPaused!: () => void
  let cliPausedReady = new Promise<void>((resolve) => {
    cliPaused = resolve
  })
  let releaseCli!: () => void
  let cliGate: Promise<void> | null = null

  const cliStub = async <T>(args: string[], project: (raw: unknown) => T): Promise<T> => {
    cliInvocations.push(args)
    assert.ok(args.includes('--focus'), 'CLI stub must receive --focus')
    const chatArg = args[3]
    if (pauseNextCli) {
      pauseNextCli = false
      cliGate = new Promise<void>((resolve) => {
        releaseCli = resolve
      })
      cliPaused()
      await cliGate
      cliGate = null
    }
    // Simulate Orca CLI actually focusing chatArg right before returning success
    focusOrder.push('cli:' + chatArg)
    return project({
      ok: true,
      result: { botId: stableBotId, bot: 'Alpha', chatId: chatArg, sessionId: chatArg, focused: true }
    })
  }

  const host = mockHost({
    results: {
      'agents.list': () => ({
        agents: [
          {
            terminalId: 'term-B',
            title: null,
            agent: 'codex',
            state: 'done',
            stateStartedAt: t,
            sessionId: onlineB
          }
        ]
      }),
      'terminal.focus': (params: unknown) => {
        const terminalId = (params as { terminalId: string }).terminalId
        focusOrder.push('terminal:' + terminalId)
        return { focused: true }
      },
      'workspace.open': (params: unknown) => {
        focusOrder.push('workspace:' + (params as { workspaceId: string }).workspaceId)
        return { opened: true }
      }
    }
  })

  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Alpha', workspace: botWs, home: onlineB, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (bot, chatId) => reopenLocalBotChat(bot, chatId, cliStub)
        )
      }
    },
    { host }
  )

  const withTimeout = <T>(label: string, p: Promise<T>, ms = 1500): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout at: ' + label)), ms).unref?.()
      )
    ])

  try {
    // 1. Closed A pauses on CLI --focus -> online B is clicked -> A completes and SUCCEEDS late -> final focused target is B
    pauseNextCli = true
    const jumpA1 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    await withTimeout('case1-cli-paused', cliPausedReady)
    const jumpOnlineB = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: onlineB
    })
    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(focusOrder, [], 'B must wait while A is still in-flight')
    releaseCli()
    assert.deepEqual(await withTimeout('case1-A', jumpA1), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('case1-B', jumpOnlineB), { ok: true })
    assert.deepEqual(focusOrder, ['cli:' + closedA, 'terminal:term-B'])

    // 2. Closed A pauses on CLI --focus -> closed B (also needing reopen) is clicked -> A SUCCEEDS late -> final focused target is B
    focusOrder.length = 0
    cliInvocations.length = 0
    cliPausedReady = new Promise<void>((resolve) => {
      cliPaused = resolve
    })
    pauseNextCli = true
    const jumpA2 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    await withTimeout('case2-cli-paused', cliPausedReady)
    const jumpClosedB = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedB
    })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(cliInvocations.length, 1, 'B reopen CLI must not start while A is in-flight')
    releaseCli()
    assert.deepEqual(await withTimeout('case2-A', jumpA2), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('case2-B', jumpClosedB), { ok: true })
    assert.deepEqual(focusOrder, ['cli:' + closedA, 'cli:' + closedB])

    // 3. Intermediate superseded target is skipped without firing CLI or focus; duplicate clicks on latest pending coalesce
    focusOrder.length = 0
    cliInvocations.length = 0
    cliPausedReady = new Promise<void>((resolve) => {
      cliPaused = resolve
    })
    pauseNextCli = true
    const jumpA3 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    await withTimeout('case3-cli-paused', cliPausedReady)
    const jumpSkipped = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedSkipped
    })
    const jumpFinal1 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedB
    })
    const jumpFinal2 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedB
    })
    assert.deepEqual(await withTimeout('case3-skipped', jumpSkipped), { ok: false, reason: 'superseded' })
    releaseCli()
    assert.deepEqual(await withTimeout('case3-A', jumpA3), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('case3-final', Promise.all([jumpFinal1, jumpFinal2])), [
      { ok: true },
      { ok: true }
    ])
    assert.deepEqual(focusOrder, ['cli:' + closedA, 'cli:' + closedB])
    assert.equal(
      cliInvocations.some((args) => args.includes(closedSkipped)),
      false,
      'intermediate superseded jump must never invoke CLI'
    )
  } finally {
    releaseCli?.()
    await stop()
    await worker.deactivate()
  }
})

test('attendance.jump avoids forced CLI reopen when an online tab returns focused:false unless recheck confirms it closed', async () => {
  const stableBotId = testId(3)
  const botWs = 'folder:' + testId(1)
  let listCount = 0
  let closeAfterFirstList = false
  let secondListErrorCode = ''
  const reopenCalls: string[] = []
  const openCalls: unknown[] = []
  const host = mockHost({
    results: {
      'agents.list': () => {
        listCount++
        if (listCount >= 2 && secondListErrorCode) throw hostError(secondListErrorCode, secondListErrorCode)
        if (closeAfterFirstList && listCount >= 2) return { agents: [] }
        return {
          agents: [
            {
              terminalId: 'term-online-1',
              title: null,
              agent: 'codex',
              state: 'done',
              stateStartedAt: t,
              sessionId: solo
            }
          ]
        }
      },
      'terminal.focus': () => ({ focused: false }),
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })

  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Alpha', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (_bot, chatId) => {
            reopenCalls.push(chatId)
            return { ok: true, focused: true }
          }
        )
      }
    },
    { host }
  )

  try {
    // 1. Tab stays online on recheck -> MUST NOT call CLI reopen, falls back cleanly to workspace.open
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(listCount, 2)
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(openCalls, [{ workspaceId: botWs }])

    // 2. Tab actually disappears between initial agents.list and terminal.focus -> recheck confirms closed -> reopens cleanly
    listCount = 0
    openCalls.length = 0
    closeAfterFirstList = true
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true }
    )
    assert.equal(listCount, 2)
    assert.deepEqual(reopenCalls, [solo])
    assert.deepEqual(openCalls, [])

    // 3. Host denies recheck -> stops immediately without CLI reopen or workspace.open
    listCount = 0
    reopenCalls.length = 0
    closeAfterFirstList = false
    secondListErrorCode = 'capability_denied'
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: false, reason: 'permission' }
    )
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(openCalls, [])
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('reopenLocalBotChat handles /clear rotated sessionId, renamed bot verified via latest roster, and rejects empty result or missing focused', async () => {
  const stableBotId = testId(3)
  const rotatedSessionId = testId(9)
  const wrongChatId = testId(7)
  let rawResponse: unknown
  let rosterLookupCalls = 0
  let latestRoster: { id: string; name: string }[] | null = [{ id: stableBotId, name: 'Renamed Alpha' }]
  const execCli = async <T>(_args: string[], project: (raw: unknown) => T): Promise<T> => project(rawResponse)
  const readRoster = async () => {
    rosterLookupCalls++
    return latestRoster
  }

  // 1. /clear rotates sessionId while keeping chatId stable -> still recognized as focused
  rawResponse = {
    ok: true,
    result: {
      bot: 'Alpha Bot',
      chatId: 'chat:orca_session_id:' + solo,
      sessionId: 'orca_session_id:' + rotatedSessionId,
      focused: true
    }
  }
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli, readRoster), { ok: true, focused: true })

  // Nested chat object with matching id + rotated sessionId also succeeds
  rawResponse = {
    ok: true,
    result: {
      bot: 'Alpha Bot',
      chat: { id: solo, sessionId: rotatedSessionId },
      focused: true
    }
  }
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli, readRoster), { ok: true, focused: true })

  // Mismatched chatId is NOT rescued by a matching sessionId
  rawResponse = {
    ok: true,
    result: {
      bot: 'Alpha Bot',
      chatId: wrongChatId,
      sessionId: solo,
      focused: true
    }
  }
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli, readRoster), { ok: false, reason: 'failed' })

  // When chatId is absent, sessionId alone is still verified against expected chatId
  rawResponse = {
    ok: true,
    result: { bot: 'Alpha Bot', sessionId: solo, focused: true }
  }
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli, readRoster), { ok: true, focused: true })
  rawResponse = {
    ok: true,
    result: { bot: 'Alpha Bot', sessionId: rotatedSessionId, focused: true }
  }
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli, readRoster), { ok: false, reason: 'failed' })

  // 2. Bot renamed after opening by UUID: response returns new display name without botId -> verified via latest roster by UUID
  rosterLookupCalls = 0
  rawResponse = {
    ok: true,
    result: { bot: 'Renamed Alpha', chatId: solo, sessionId: rotatedSessionId, focused: true }
  }
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Stale Cached Name' }, solo, execCli, readRoster),
    { ok: true, focused: true }
  )
  assert.equal(rosterLookupCalls, 1)

  // Stale or mismatched latest roster fails closed
  latestRoster = [{ id: stableBotId, name: 'Different Name' }]
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Stale Cached Name' }, solo, execCli, readRoster),
    { ok: false, reason: 'failed' }
  )
  latestRoster = null
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Stale Cached Name' }, solo, execCli, readRoster),
    { ok: false, reason: 'failed' }
  )
  // Opened by name only (no UUID) never trusts an unexpected display name or queries roster
  latestRoster = [{ id: stableBotId, name: 'Renamed Alpha' }]
  const beforeNameOnly = rosterLookupCalls
  assert.deepEqual(await reopenLocalBotChat('Stale Cached Name', solo, execCli, readRoster), {
    ok: false,
    reason: 'failed'
  })
  assert.equal(rosterLookupCalls, beforeNameOnly)

  // 3. Empty/missing result or missing identity never reports success
  for (const emptyOrPartial of [
    { ok: true },
    { ok: true, result: null },
    { ok: true, result: {} },
    { ok: true, result: { focused: true } },
    { ok: true, result: { bot: 'Alpha Bot', focused: true } },
    { ok: true, result: { chatId: solo, focused: true } },
    { ok: true, result: { bot: 'Alpha Bot', chatId: solo, focused: 'true' } }
  ]) {
    rawResponse = emptyOrPartial
    assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli, readRoster), {
      ok: false,
      reason: 'failed'
    })
  }

  // 4. Omitted focused does NOT report focused:true (must only report focused when identity matches AND focused === true)
  for (const missingFocused of [
    { ok: true, result: { botId: stableBotId, bot: 'Alpha Bot', chatId: solo } },
    { ok: true, result: { botId: stableBotId, bot: 'Alpha Bot', chatId: solo, opened: true } },
    { ok: true, result: { bot: 'Renamed Alpha', chatId: solo } }
  ]) {
    rawResponse = missingFocused
    assert.deepEqual(
      await reopenLocalBotChat({ botId: stableBotId, botName: 'Alpha Bot' }, solo, execCli, readRoster),
      { ok: true, focused: false, reason: 'unfocused' }
    )
  }
  rawResponse = { ok: true, result: { bot: 'Alpha Bot', chatId: solo } }
  assert.deepEqual(await reopenLocalBotChat('Alpha Bot', solo, execCli, readRoster), {
    ok: true,
    focused: false,
    reason: 'unfocused'
  })

  // End-to-end attendance.jump verification: /clear + renamed bot avoid workspace fallback, while empty result / missing focused fall back honestly
  const botWs = 'folder:' + testId(1)
  const openCalls: unknown[] = []
  const host = mockHost({
    results: {
      'agents.list': () => ({ agents: [] }),
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Stale Cached Name', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Stale Cached Name', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (bot, chatId) => reopenLocalBotChat(bot, chatId, execCli, readRoster)
        )
      }
    },
    { host }
  )
  try {
    // /clear rotated sessionId + renamed bot without botId -> succeeds directly, 0 workspace.open fallback
    rawResponse = {
      ok: true,
      result: { bot: 'Renamed Alpha', chatId: solo, sessionId: rotatedSessionId, focused: true }
    }
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true }
    )
    assert.deepEqual(openCalls, [])

    // Empty result -> does NOT report false success, falls back honestly to workspace
    rawResponse = { ok: true, result: {} }
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(openCalls.length, 1)

    // Omitted focused -> does NOT report false success, falls back honestly to workspace
    rawResponse = { ok: true, result: { bot: 'Renamed Alpha', chatId: solo, opened: true } }
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(openCalls.length, 2)
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('attendance.jump treats online working sessions with null terminalId as still online and never invokes CLI reopen', async () => {
  const stableBotId = testId(3)
  const botWs = 'folder:' + testId(1)
  let listCount = 0
  let mode: 'initial-null' | 'recheck-null' = 'initial-null'
  const reopenCalls: string[] = []
  const openCalls: unknown[] = []
  const host = mockHost({
    results: {
      'agents.list': () => {
        listCount++
        if (mode === 'initial-null') {
          return {
            agents: [
              {
                terminalId: null,
                title: null,
                agent: 'codex',
                state: 'working',
                stateStartedAt: t,
                sessionId: solo
              }
            ]
          }
        }
        return {
          agents: [
            {
              terminalId: listCount === 1 ? 'term-online-1' : null,
              title: null,
              agent: 'codex',
              state: 'working',
              stateStartedAt: t,
              sessionId: solo
            }
          ]
        }
      },
      'terminal.focus': () => ({ focused: false }),
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })

  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Alpha', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (_bot, chatId) => {
            reopenCalls.push(chatId)
            return { ok: true, focused: true }
          }
        )
      }
    },
    { host }
  )

  try {
    // 1. Initial agents.list has sessionId working with terminalId: null -> NOT closed, 0 CLI reopen calls
    mode = 'initial-null'
    listCount = 0
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(listCount, 1)
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(openCalls, [{ workspaceId: botWs }])

    // 2. Post-focused:false recheck still has sessionId working with terminalId: null -> NOT closed, 0 CLI reopen calls
    mode = 'recheck-null'
    listCount = 0
    openCalls.length = 0
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(listCount, 2)
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(openCalls, [{ workspaceId: botWs }])
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('attendance.jump enforces workspace:write inside openWorkspace so missing permission makes zero workspace.open and CLI calls across all fallback paths', async () => {
  const stableBotId = testId(3)
  const botWs = 'folder:' + testId(1)
  const grpWs = 'folder:' + testId(2)
  let terminalId: string | null = 'term-online-1'
  const reopenCalls: unknown[] = []
  const openCalls: unknown[] = []
  const limitedHost = mockHost({
    capabilities: ['agent:read', 'storage:own'],
    results: {
      'agents.list': () => ({
        agents: [
          {
            terminalId,
            title: null,
            agent: 'codex',
            state: 'working',
            stateStartedAt: t,
            sessionId: solo
          }
        ]
      }),
      'terminal.focus': () => ({ focused: false }),
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })

  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Alpha', workspace: botWs, home: solo, agent: 'codex' }],
            members: [
              { gid: 'g', name: '开发', workspace: grpWs, bot: stableBotId, sid, foreignCount: 0, former: 0 }
            ],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (bot, chatId) => {
            reopenCalls.push({ bot, chatId })
            return { ok: true, focused: true }
          }
        )
      }
    },
    { host: limitedHost }
  )

  try {
    // 1. Online focus denied by host without workspace:write -> 0 workspace.open & 0 CLI calls
    terminalId = 'term-online-1'
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: false, reason: 'permission' }
    )

    // 2. Online working session with terminalId: null -> reaches openWorkspace fallback -> 0 workspace.open & 0 CLI calls
    terminalId = null
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: false, reason: 'permission' }
    )

    // 3. Direct bot and group jumps also respect missing workspace:write without invoking workspace.open
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'bot',
        botId: 'local/' + stableBotId
      }),
      { ok: false, reason: 'permission' }
    )
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'group',
        groupId: 'local/g'
      }),
      { ok: false, reason: 'permission' }
    )

    assert.deepEqual(openCalls, [])
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(
      limitedHost.refusals.filter((r) => r.method === 'workspace.open'),
      []
    )
  } finally {
    await stop()
    await worker.deactivate()
  }

  // 4. Online focus returns focused:false while session stays online and workspace:write is missing -> 0 workspace.open & 0 CLI calls
  let focusCalls = 0
  const fallbackOpenCalls: unknown[] = []
  const fallbackReopenCalls: unknown[] = []
  const fallbackHost = mockHost({
    results: {
      'agents.list': () => ({
        agents: [
          {
            terminalId: 'term-online-1',
            title: null,
            agent: 'codex',
            state: 'working',
            stateStartedAt: t,
            sessionId: solo
          }
        ]
      }),
      'terminal.focus': () => {
        focusCalls++
        return { focused: false }
      },
      'workspace.open': (params: unknown) => {
        fallbackOpenCalls.push(params)
        return { opened: true }
      }
    }
  })
  let stopFallback!: () => Promise<void>
  const fallbackWorker = await mountWorker(
    {
      default(orca) {
        const restrictedOrca = {
          ...orca,
          grantedCapabilities: ['agent:read', 'storage:own']
        }
        stopFallback = start(
          restrictedOrca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Alpha', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (bot, chatId) => {
            fallbackReopenCalls.push({ bot, chatId })
            return { ok: true, focused: true }
          }
        )
      }
    },
    { host: fallbackHost }
  )
  try {
    assert.deepEqual(
      await fallbackWorker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: false, reason: 'permission' }
    )
    assert.equal(focusCalls, 1)
    assert.deepEqual(fallbackOpenCalls, [])
    assert.deepEqual(fallbackReopenCalls, [])
  } finally {
    await stopFallback()
    await fallbackWorker.deactivate()
  }
})

test('reopenLocalBotChat always verifies display-name-only UUID responses against the latest roster', async () => {
  const stableBotId = testId(3)
  const otherBotId = testId(8)
  const botWs = 'folder:' + testId(1)
  let rawResponse: unknown
  let rosterReads = 0
  let latestRoster: { id: string; name: string }[] | null = []
  const execCli = async <T>(_args: string[], project: (raw: unknown) => T): Promise<T> => project(rawResponse)
  const readRoster = async () => {
    rosterReads++
    return latestRoster
  }

  // (a) UUID missing from latest roster + stale cached name returned without botId -> must fail (and must query roster)
  latestRoster = []
  rosterReads = 0
  rawResponse = { ok: true, result: { bot: 'Stale Cached Name', chatId: solo, focused: true } }
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Stale Cached Name' }, solo, execCli, readRoster),
    { ok: false, reason: 'failed' }
  )
  assert.equal(rosterReads, 1)

  // Even if another UUID now uses the stale cached name, the target UUID is missing -> must still fail
  latestRoster = [{ id: otherBotId, name: 'Stale Cached Name' }]
  rosterReads = 0
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Stale Cached Name' }, solo, execCli, readRoster),
    { ok: false, reason: 'failed' }
  )
  assert.equal(rosterReads, 1)

  // (b) UUID renamed in latest roster + stale cached old name returned without botId -> must fail (and must query roster)
  latestRoster = [{ id: stableBotId, name: 'Renamed Alpha' }]
  rosterReads = 0
  rawResponse = { ok: true, result: { bot: 'Stale Cached Name', chatId: solo, focused: true } }
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Stale Cached Name' }, solo, execCli, readRoster),
    { ok: false, reason: 'failed' }
  )
  assert.equal(rosterReads, 1)

  // (c) UUID renamed in latest roster + new name returned without botId -> succeeds after verifying latest roster
  rosterReads = 0
  rawResponse = { ok: true, result: { bot: 'Renamed Alpha', chatId: solo, focused: true } }
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Stale Cached Name' }, solo, execCli, readRoster),
    { ok: true, focused: true }
  )
  assert.equal(rosterReads, 1)

  // Unchanged bot in latest roster + matching name returned without botId -> succeeds after verifying latest roster
  latestRoster = [{ id: stableBotId, name: 'Stale Cached Name' }]
  rosterReads = 0
  rawResponse = { ok: true, result: { bot: 'Stale Cached Name', chatId: solo, focused: true } }
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Stale Cached Name' }, solo, execCli, readRoster),
    { ok: true, focused: true }
  )
  assert.equal(rosterReads, 1)

  // End-to-end attendance.jump: stale cached name without botId when UUID was removed/renamed falls back to workspace
  const openCalls: unknown[] = []
  const host = mockHost({
    results: {
      'agents.list': () => ({ agents: [] }),
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Stale Cached Name', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Stale Cached Name', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (bot, chatId) => reopenLocalBotChat(bot, chatId, execCli, readRoster)
        )
      }
    },
    { host }
  )
  try {
    latestRoster = [{ id: stableBotId, name: 'Renamed Alpha' }]
    rosterReads = 0
    rawResponse = { ok: true, result: { bot: 'Stale Cached Name', chatId: solo, focused: true } }
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(rosterReads, 1)
    assert.equal(openCalls.length, 1)
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('attendance.jump skips aborted queued targets and preserves remaining waiters when only one waiter aborts', async () => {
  const stableBotId = testId(3)
  const botWs = 'folder:' + testId(1)
  const closedA = testId(4)
  const onlineB = testId(5)
  const closedB = testId(6)
  const focusCalls: string[] = []
  const openCalls: unknown[] = []
  const cliChats: string[] = []
  let pauseNextCli = false
  let cliPaused!: () => void
  let cliPausedReady = new Promise<void>((resolve) => {
    cliPaused = resolve
  })
  let releaseCli!: () => void
  let pauseNextList = false
  let listPaused!: () => void
  let listPausedReady = new Promise<void>((resolve) => {
    listPaused = resolve
  })
  let releaseList!: () => void

  const cliStub = async <T>(args: string[], project: (raw: unknown) => T): Promise<T> => {
    const chatArg = args[3]
    cliChats.push(chatArg)
    if (pauseNextCli) {
      pauseNextCli = false
      const gate = new Promise<void>((resolve) => {
        releaseCli = resolve
      })
      cliPaused()
      await gate
    }
    return project({
      ok: true,
      result: { botId: stableBotId, bot: 'Alpha', chatId: chatArg, sessionId: chatArg, focused: true }
    })
  }

  const host = mockHost({
    results: {
      'agents.list': () => ({
        agents: [
          {
            terminalId: 'term-online-B',
            title: null,
            agent: 'codex',
            state: 'done',
            stateStartedAt: t,
            sessionId: onlineB
          }
        ]
      }),
      'terminal.focus': (params: unknown) => {
        focusCalls.push((params as { terminalId: string }).terminalId)
        return { focused: true }
      },
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })

  type JumpHandler = (
    req: { kind: 'bot' | 'group' | 'chat'; botId?: string; groupId?: string; chatId?: string },
    ctx: { panel: { id: string; surface: 'panel'; contributionId: string }; signal: AbortSignal }
  ) => Promise<{ ok: boolean; reason?: string; fallback?: 'workspace' }>
  let jumpHandler!: JumpHandler
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        const wrappedOrca = {
          ...orca,
          host: {
            ...orca.host,
            call: (async (method: string, ...args: unknown[]) => {
              if (method === 'agents.list' && pauseNextList) {
                pauseNextList = false
                const gate = new Promise<void>((resolve) => {
                  releaseList = resolve
                })
                listPaused()
                await gate
              }
              return (orca.host.call as (...a: unknown[]) => Promise<unknown>)(method, ...args)
            }) as typeof orca.host.call
          },
          panels: {
            ...orca.panels,
            handle: ((name: string, handler: unknown) => {
              if (name === 'attendance.jump') jumpHandler = handler as JumpHandler
              return (orca.panels.handle as (n: string, h: unknown) => { dispose(): void })(name, handler)
            }) as typeof orca.panels.handle
          }
        }
        stop = start(
          wrappedOrca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Alpha', workspace: botWs, home: onlineB, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (bot, chatId) => reopenLocalBotChat(bot, chatId, cliStub)
        )
      }
    },
    { host }
  )

  const makeCtx = (signal: AbortSignal) => ({
    panel: { id: 'panel-1', surface: 'panel' as const, contributionId: 'attendance-board' },
    signal
  })
  const withTimeout = <T>(label: string, p: Promise<T>, ms = 1500): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout at: ' + label)), ms).unref?.()
      )
    ])

  try {
    // (i) Queued online B aborted before A finishes -> 0 terminal.focus, 0 workspace.open
    pauseNextCli = true
    const ctrlA1 = new AbortController()
    const ctrlOnlineB = new AbortController()
    const jumpA1 = jumpHandler(
      { kind: 'chat', botId: 'local/' + stableBotId, chatId: closedA },
      makeCtx(ctrlA1.signal)
    )
    await withTimeout('abort-i-paused', cliPausedReady)
    const jumpOnlineB = jumpHandler(
      { kind: 'chat', botId: 'local/' + stableBotId, chatId: onlineB },
      makeCtx(ctrlOnlineB.signal)
    )
    ctrlOnlineB.abort()
    assert.deepEqual(await withTimeout('abort-i-B', jumpOnlineB), { ok: false, reason: 'cancelled' })
    releaseCli()
    assert.deepEqual(await withTimeout('abort-i-A', jumpA1), { ok: false, reason: 'superseded' })
    assert.deepEqual(focusCalls, [])
    assert.deepEqual(cliChats, [closedA])
    assert.deepEqual(openCalls, [])

    // (ii) Queued offline B aborted before A finishes -> 0 CLI calls for B, 0 workspace.open
    cliChats.length = 0
    cliPausedReady = new Promise<void>((resolve) => {
      cliPaused = resolve
    })
    pauseNextCli = true
    const ctrlA2 = new AbortController()
    const ctrlOfflineB = new AbortController()
    const jumpA2 = jumpHandler(
      { kind: 'chat', botId: 'local/' + stableBotId, chatId: closedA },
      makeCtx(ctrlA2.signal)
    )
    await withTimeout('abort-ii-paused', cliPausedReady)
    const jumpOfflineB = jumpHandler(
      { kind: 'chat', botId: 'local/' + stableBotId, chatId: closedB },
      makeCtx(ctrlOfflineB.signal)
    )
    ctrlOfflineB.abort()
    assert.deepEqual(await withTimeout('abort-ii-B', jumpOfflineB), { ok: false, reason: 'cancelled' })
    releaseCli()
    assert.deepEqual(await withTimeout('abort-ii-A', jumpA2), { ok: false, reason: 'superseded' })
    assert.deepEqual(cliChats, [closedA])
    assert.deepEqual(focusCalls, [])
    assert.deepEqual(openCalls, [])

    // (iii) 2 waiters on queued B, abort 1 -> still runs ONCE for remaining active waiter
    cliChats.length = 0
    cliPausedReady = new Promise<void>((resolve) => {
      cliPaused = resolve
    })
    pauseNextCli = true
    const ctrlA3 = new AbortController()
    const ctrlB1 = new AbortController()
    const ctrlB2 = new AbortController()
    const jumpA3 = jumpHandler(
      { kind: 'chat', botId: 'local/' + stableBotId, chatId: closedA },
      makeCtx(ctrlA3.signal)
    )
    await withTimeout('abort-iii-paused', cliPausedReady)
    const jumpB1 = jumpHandler(
      { kind: 'chat', botId: 'local/' + stableBotId, chatId: onlineB },
      makeCtx(ctrlB1.signal)
    )
    const jumpB2 = jumpHandler(
      { kind: 'chat', botId: 'local/' + stableBotId, chatId: onlineB },
      makeCtx(ctrlB2.signal)
    )
    ctrlB1.abort()
    assert.deepEqual(await withTimeout('abort-iii-B1', jumpB1), { ok: false, reason: 'cancelled' })
    releaseCli()
    assert.deepEqual(await withTimeout('abort-iii-A', jumpA3), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('abort-iii-B2', jumpB2), { ok: true })
    assert.deepEqual(focusCalls, ['term-online-B'])
    assert.deepEqual(cliChats, [closedA])
    assert.deepEqual(openCalls, [])

    // (iv) In-flight target aborted while awaiting agents.list -> stops before terminal.focus / CLI / workspace.open
    focusCalls.length = 0
    cliChats.length = 0
    pauseNextList = true
    const ctrlSolo = new AbortController()
    const jumpAbortedInFlight = jumpHandler(
      { kind: 'chat', botId: 'local/' + stableBotId, chatId: onlineB },
      makeCtx(ctrlSolo.signal)
    )
    await withTimeout('abort-iv-list-paused', listPausedReady)
    ctrlSolo.abort()
    assert.deepEqual(await withTimeout('abort-iv-res', jumpAbortedInFlight), {
      ok: false,
      reason: 'cancelled'
    })
    releaseList()
    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(focusCalls, [])
    assert.deepEqual(cliChats, [])
    assert.deepEqual(openCalls, [])

    // (v) Already-aborted signal returns cancelled immediately without invoking host or CLI
    const preAborted = new AbortController()
    preAborted.abort()
    assert.deepEqual(
      await jumpHandler(
        { kind: 'chat', botId: 'local/' + stableBotId, chatId: onlineB },
        makeCtx(preAborted.signal)
      ),
      { ok: false, reason: 'cancelled' }
    )
    assert.deepEqual(focusCalls, [])
    assert.deepEqual(cliChats, [])
    assert.deepEqual(openCalls, [])
  } finally {
    releaseCli?.()
    releaseList?.()
    await stop()
    await worker.deactivate()
  }
})

test('attendance.jump reuses first A focus success on rapid A -> B -> A without rerunning A, B, or workspace fallback', async () => {
  const stableBotId = testId(3)
  const botWs = 'folder:' + testId(1)
  const closedA = testId(4)
  const onlineB = testId(5)
  const cliChats: string[] = []
  const focusCalls: string[] = []
  const openCalls: unknown[] = []
  let showNullTerminalA = false
  let failNextCli = false
  let pauseNextCli = false
  let cliPaused!: () => void
  let cliPausedReady = new Promise<void>((resolve) => {
    cliPaused = resolve
  })
  let releaseCli!: () => void

  const cliStub = async <T>(args: string[], project: (raw: unknown) => T): Promise<T> => {
    const chatArg = args[3]
    cliChats.push(chatArg)
    if (pauseNextCli) {
      pauseNextCli = false
      const gate = new Promise<void>((resolve) => {
        releaseCli = resolve
      })
      cliPaused()
      await gate
    }
    if (failNextCli) {
      failNextCli = false
      return project({ ok: false })
    }
    return project({
      ok: true,
      result: { botId: stableBotId, bot: 'Alpha', chatId: chatArg, sessionId: chatArg, focused: true }
    })
  }

  const host = mockHost({
    results: {
      'agents.list': () => ({
        agents: [
          {
            terminalId: 'term-online-B',
            title: null,
            agent: 'codex',
            state: 'done',
            stateStartedAt: t,
            sessionId: onlineB
          },
          ...(showNullTerminalA
            ? [
                {
                  terminalId: null,
                  title: null,
                  agent: 'codex',
                  state: 'working',
                  stateStartedAt: t,
                  sessionId: closedA
                }
              ]
            : [])
        ]
      }),
      'terminal.focus': (params: unknown) => {
        focusCalls.push((params as { terminalId: string }).terminalId)
        return { focused: true }
      },
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })

  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Alpha', workspace: botWs, home: onlineB, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (bot, chatId) => reopenLocalBotChat(bot, chatId, cliStub)
        )
      }
    },
    { host }
  )

  const withTimeout = <T>(label: string, p: Promise<T>, ms = 1500): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout at: ' + label)), ms).unref?.()
      )
    ])

  try {
    // 1. List unrefreshed: A (pauses on --focus) -> B -> A -> A succeeds -> A runs ONCE, B 0 times, 0 workspace.open
    showNullTerminalA = false
    pauseNextCli = true
    const firstA1 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    await withTimeout('aba1-paused', cliPausedReady)
    const midB1 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: onlineB
    })
    const secondA1 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    const thirdA1 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    assert.deepEqual(await withTimeout('aba1-B', midB1), { ok: false, reason: 'superseded' })
    releaseCli()
    assert.deepEqual(await withTimeout('aba1-firstA', firstA1), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('aba1-reused', Promise.all([secondA1, thirdA1])), [
      { ok: true },
      { ok: true }
    ])
    assert.deepEqual(cliChats, [closedA])
    assert.deepEqual(focusCalls, [])
    assert.deepEqual(openCalls, [])

    // 2. List refreshed showing A with terminalId: null -> A -> B -> A still reuses first A success, 0 workspace.open fallback
    cliChats.length = 0
    cliPausedReady = new Promise<void>((resolve) => {
      cliPaused = resolve
    })
    pauseNextCli = true
    const firstA2 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    await withTimeout('aba2-paused', cliPausedReady)
    showNullTerminalA = true
    const midB2 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: onlineB
    })
    const secondA2 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    assert.deepEqual(await withTimeout('aba2-B', midB2), { ok: false, reason: 'superseded' })
    releaseCli()
    assert.deepEqual(await withTimeout('aba2-firstA', firstA2), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('aba2-secondA', secondA2), { ok: true })
    assert.deepEqual(cliChats, [closedA])
    assert.deepEqual(focusCalls, [])
    assert.deepEqual(openCalls, [])

    // 3. When first A fails on A -> B -> A, queued A proceeds normally and succeeds
    showNullTerminalA = false
    cliChats.length = 0
    cliPausedReady = new Promise<void>((resolve) => {
      cliPaused = resolve
    })
    pauseNextCli = true
    failNextCli = true
    const firstA3 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    await withTimeout('aba3-paused', cliPausedReady)
    const midB3 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: onlineB
    })
    const secondA3 = worker.request('attendance.jump', {
      kind: 'chat',
      botId: 'local/' + stableBotId,
      chatId: closedA
    })
    assert.deepEqual(await withTimeout('aba3-B', midB3), { ok: false, reason: 'superseded' })
    releaseCli()
    assert.deepEqual(await withTimeout('aba3-firstA', firstA3), { ok: false, reason: 'superseded' })
    assert.deepEqual(await withTimeout('aba3-secondA', secondA3), { ok: true })
    assert.deepEqual(cliChats, [closedA, closedA])
    assert.deepEqual(focusCalls, [])
    assert.deepEqual(openCalls, [])
  } finally {
    releaseCli?.()
    await stop()
    await worker.deactivate()
  }
})

test('attendance.jump refuses to force CLI reopen when agents.list returns a truncated 50-item page missing target', async () => {
  const stableBotId = testId(3)
  const botWs = 'folder:' + testId(1)
  const fiftyOtherAgents = Array.from({ length: 50 }, (_, i) => ({
    terminalId: 'term-other-' + i,
    title: null,
    agent: 'codex',
    state: 'done' as const,
    stateStartedAt: t,
    sessionId: `00000000-1111-2222-3333-${String(i + 100).padStart(12, '0')}`
  }))
  let mode: 'recheck-full-page' | 'initial-full-page' | 'recheck-49-items' = 'recheck-full-page'
  let listCount = 0
  const reopenCalls: string[] = []
  const openCalls: unknown[] = []
  const host = mockHost({
    results: {
      'agents.list': () => {
        listCount++
        if (mode === 'recheck-full-page') {
          if (listCount === 1) {
            return {
              agents: [
                {
                  terminalId: 'term-A',
                  title: null,
                  agent: 'codex',
                  state: 'done',
                  stateStartedAt: t,
                  sessionId: solo
                }
              ]
            }
          }
          return { agents: fiftyOtherAgents }
        }
        if (mode === 'initial-full-page') {
          return { agents: fiftyOtherAgents }
        }
        if (listCount === 1) {
          return {
            agents: [
              {
                terminalId: 'term-A',
                title: null,
                agent: 'codex',
                state: 'done',
                stateStartedAt: t,
                sessionId: solo
              }
            ]
          }
        }
        return { agents: fiftyOtherAgents.slice(0, 49) }
      },
      'terminal.focus': () => ({ focused: false }),
      'workspace.open': (params: unknown) => {
        openCalls.push(params)
        return { opened: true }
      }
    }
  })

  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => ({
            roster: [{ id: stableBotId, name: 'Alpha', workspace: botWs, home: solo, agent: 'codex' }],
            members: [],
            turns: [],
            page: {
              hosts: ['local'],
              omitted: [],
              partial: false,
              rows: [{ host: 'local', id: botWs, bot: 'Alpha', home: true, group: '', agents: [] }]
            }
          }),
          () => t,
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (_bot, chatId) => {
            reopenCalls.push(chatId)
            return { ok: true, focused: true }
          }
        )
      }
    },
    { host }
  )

  try {
    // 1. First list matches A -> focus returns false -> recheck returns full 50-item page of others -> CLI calls === 0
    mode = 'recheck-full-page'
    listCount = 0
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(listCount, 2)
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(openCalls, [{ workspaceId: botWs }])

    // 2. Initial list returns full 50-item page of others -> cannot confirm closed -> CLI calls === 0
    mode = 'initial-full-page'
    listCount = 0
    openCalls.length = 0
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true, fallback: 'workspace' }
    )
    assert.equal(listCount, 1)
    assert.deepEqual(reopenCalls, [])
    assert.deepEqual(openCalls, [{ workspaceId: botWs }])

    // 3. Non-truncated 49-item recheck missing A proves closed -> reopens cleanly
    mode = 'recheck-49-items'
    listCount = 0
    openCalls.length = 0
    assert.deepEqual(
      await worker.request('attendance.jump', {
        kind: 'chat',
        botId: 'local/' + stableBotId,
        chatId: solo
      }),
      { ok: true }
    )
    assert.equal(listCount, 2)
    assert.deepEqual(reopenCalls, [solo])
    assert.deepEqual(openCalls, [])
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('reopenLocalBotChat verifies display-name-only UUID responses against latest roster even when the display name equals the target UUID', async () => {
  const stableBotId = testId(3)
  let rawResponse: unknown = { ok: true, result: { bot: stableBotId, chatId: solo, focused: true } }
  let rosterReads = 0
  let latestRoster: { id: string; name: string }[] | null = []
  const execCli = async <T>(_args: string[], project: (raw: unknown) => T): Promise<T> => project(rawResponse)
  const readRoster = async () => {
    rosterReads++
    return latestRoster
  }

  // Missing in latest roster -> MUST check roster and fail closed (never shortcut-accept display name === UUID)
  latestRoster = []
  rosterReads = 0
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Alpha' }, solo, execCli, readRoster),
    { ok: false, reason: 'failed' }
  )
  assert.equal(rosterReads, 1)

  // Present in latest roster with a different display name -> MUST check roster and fail closed
  latestRoster = [{ id: stableBotId, name: 'Alpha' }]
  rosterReads = 0
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Alpha' }, solo, execCli, readRoster),
    { ok: false, reason: 'failed' }
  )
  assert.equal(rosterReads, 1)

  // Present in latest roster literally named with that UUID -> verified via latest roster and accepted
  latestRoster = [{ id: stableBotId, name: stableBotId }]
  rosterReads = 0
  assert.deepEqual(
    await reopenLocalBotChat({ botId: stableBotId, botName: 'Alpha' }, solo, execCli, readRoster),
    { ok: true, focused: true }
  )
  assert.equal(rosterReads, 1)
})

import {
  associate,
  buildWorkflowCatalog,
  workflowSessions,
  workflowColumns,
  workflowOrigin,
  workflowKind,
  lineDiff,
  simulate,
  snapshot,
  validChecks,
  type Candidate,
  type Evidence
} from './workflow-model.ts'
import { focusedChat, indexTurns, windowWorkflow, workflowData } from './workflow-data.ts'
import { commandEvidence, letter, parseReceipt, receipts, redact, reported } from './workflow-evidence.ts'

const wfRound = (number: number, start: number, end: number): Candidate => ({
  number,
  start,
  end,
  uid: 'u' + number,
  id: 'u' + number,
  sid: 'chat',
  bot: 'local/test',
  owner: 'A',
  version: 1,
  title: 'Shared title',
  status: 'done'
})
test('workflow catalog keeps history beyond 60 rows and ranks active local work first', () => {
  const bots = ['Zulu', 'Busy', 'Empty', 'Done', 'Also', 'Test', 'Idle'].map((name) => ({
    name,
    id: name.toLowerCase(),
    host: 'local'
  }))
  bots.push({ id: 'remote', name: 'Remote', host: 'paired' })
  const history = Array.from({ length: 64 }, (_, i) => wfRound(i, i, i + 1))
  const { bots: result } = buildWorkflowCatalog(bots, [
    ...history,
    { ...wfRound(80, 3, 0), status: 'waiting' },
    { ...wfRound(81, 2, 0), status: 'needs_you' },
    { ...wfRound(82, 1, 0), status: 'working' },
    { ...wfRound(83, 4, 0), status: 'working' },
    { ...wfRound(84, 400, 0), dispatch: 'child', status: 'working' },
    { ...wfRound(85, 500, 0), bot: 'local/remote' },
    { ...wfRound(86, 65, 0), bot: 'local/busy', status: 'waiting' },
    { ...wfRound(87, 100, 101), bot: 'local/done' },
    { ...wfRound(88, 100, 101), bot: 'local/also' }
  ])
  assert.deepEqual(
    result.map((b) => b.name),
    ['Busy', 'Test', 'Also', 'Done', 'Empty', 'Idle', 'Zulu']
  )
  const group = result[1]
  assert.equal(group.id, 'local/test')
  assert.equal(group.total, 68)
  assert.equal(group.latest, 63)
  assert.equal(group.active, 4)
  assert.equal(group.items.length, 68)
  assert.deepEqual(
    group.items.slice(0, 6).map((item) => item.number),
    [83, 82, 81, 80, 63, 62]
  )
  assert.equal(group.items.at(-1)?.number, 0)
  assert.deepEqual(result[4], { id: 'local/empty', name: 'Empty', total: 0, active: 0, latest: 0, items: [] })
})

test('workflow windows bind by Bot and session, with aliases, idle tabs and separate terminal IDs', () => {
  const [bot] = buildWorkflowCatalog([{ id: 'test', name: 'Demo', host: 'local' }], []).bots
  const rows = [
    wfRound(1, 1, 2),
    { ...wfRound(2, 2, 0), kind: 'chat' as const, sid: 'orca_session_id:second' },
    { ...wfRound(3, 3, 0), sid: 'terminal' },
    { ...wfRound(4, 4, 0), sid: '' },
    { ...wfRound(5, 5, 0), sid: 'closed' },
    { ...wfRound(6, 6, 0), bot: 'local/other' },
    { ...wfRound(7, 7, 0), dispatch: 'child' }
  ]
  const { groups, other } = workflowSessions({
    ...bot,
    windows: [
      { sid: 'chat', homeChat: true, current: true },
      { sid: 'orca_session_id:chat', homeChat: true },
      { sid: 'second', homeChat: false, title: 'Same' },
      { sid: 'third', homeChat: false, title: 'Same' },
      { sid: 'terminal', homeChat: false, terminal: true },
      { sid: 'chat', homeChat: false, terminal: true },
      { sid: '', homeChat: false }
    ],
    items: rows
  })
  assert.deepEqual(groups.map(({ items }) => items.map((i) => i.number)), [[1], [2], [], [], []])
  assert.deepEqual(other.map((i) => i.number), [3, 4, 5])
  assert.equal(groups[0].tab.current, true)
  assert.equal(groups[4].tab.terminal, true)
})

test('workflow directory keeps chat roots and items but excludes workers of either kind', () => {
  const item = wfRound(1, 10, 12)
  const chat: Candidate = {
    ...wfRound(0, 15, 0),
    id: 'chat_a',
    uid: '',
    kind: 'chat',
    role: 'chat',
    purpose: 'dispatch',
    status: 'waiting'
  }
  const [group] = buildWorkflowCatalog(
    [{ id: 'test', name: 'A', host: 'local' }],
    [item, chat, { ...chat, dispatch: 'worker' }, { ...item, dispatch: 'other' }]
  ).bots
  assert.deepEqual(group.items.map(workflowKind), ['chat', 'item'])
  assert.equal(workflowKind({ ...item, kind: 'chat' }), 'item')
  assert.equal(group.active, 1)
  assert.equal(group.total, 2)
})

test('workflow chains retain pruned hops, local replies and workers, with item and peer deduplication', async () => {
  await withProfile(async (profile, file) => {
    const root = join(path.dirname(file), '..', '..')
    profile.prepare("INSERT INTO profile_state_documents VALUES ('bots', ?)").run(
      JSON.stringify([
        { id: 'a', name: 'Studio', hostId: 'local', folderWorkspaceId: 'one' },
        { id: 'b', name: 'Review', hostId: 'local', folderWorkspaceId: 'two' },
        { id: 'c', name: 'Archive', hostId: 'paired' }
      ])
    )
    const bot = new DatabaseSync(join(root, 'bot-items.sqlite'))
    const agent = new DatabaseSync(join(root, 'agent-session-domain.db'))
    const orch = new DatabaseSync(join(root, 'orchestration.db'))
    try {
      bot.exec(`CREATE TABLE items(uid,number,title,owner_bot_id,chat_id,created_at,closed_at,status,version,description,done_means,close_note);
        INSERT INTO items VALUES ('one',1,'Plan','a','origin',1,2,'done',1,'','','');
        CREATE TABLE item_events(item_uid,id,kind,data);`)
      agent.exec(`CREATE TABLE agent_session_records(session_id,record_json);
        INSERT INTO agent_session_records VALUES ('standalone','{"location":{"workspaceId":"folder:two","executionHostId":"local"}}'),
          ('solo','{"location":{"workspaceId":"folder:one","executionHostId":"local"}}');`)
      orch.exec(`CREATE TABLE dispatch_contexts(id,task_id,run_id,assignee_orca_session_id,origin_ref,creator_dispatch_id,
          retry_of_dispatch_id,follow_up_of_dispatch_id,status,dispatched_at,completed_at,host_scope,creator_orca_session_id,for_message_id);
        CREATE TABLE tasks(id,task_title,spec,deps,result);
        INSERT INTO tasks VALUES ('job','Render','Brief','','Result');
        CREATE TABLE runs(id,coordinator_orca_session_id);
        INSERT INTO runs VALUES ('r2','standalone');
        CREATE TABLE messages(id,run_id,from_handle,to_handle,subject,body,type,reply_to,payload,created_at,delivered_at,sequence);
        CREATE TABLE bot_requests(message_id,root_key,from_bot_id,to_bot_id,purpose,depth,record,created_at,awaiting);
        CREATE TABLE bot_request_outcomes(message_id,outcome,ended_at);
        CREATE TABLE peer_mail_messages(message_id);
        INSERT INTO peer_mail_messages VALUES ('msg_peer'),('msg_private');
        INSERT INTO messages VALUES
          ('msg_q','r','start','target','Question','Bearer sample-secret','question',NULL,'{}','2026-01-01','yes',1),
          ('msg_a','r','target','start','Answer','OK','reply','msg_q','{}','2026-01-02','yes',2),
          ('msg_private','r','target','start','Hidden','','reply','msg_q','{}','2026-01-02','yes',3),
          ('msg_assign','r2','standalone','worker','Task','','dispatch',NULL,'{}','2026-01-02','yes',6),
          ('msg_done','r2','worker','standalone','Result','','worker_done',NULL,'{"dispatchId":"d2"}','2026-01-03','yes',4),
          ('msg_item','r','other','origin','Check','','question',NULL,'{}','2026-01-02','yes',5);
        INSERT INTO bot_requests VALUES
          ('msg_q','start:first','a','b','question',0,'{"request":"Bearer sample-secret","group":{"sourceSessionId":"orca_session_id:start","targetSessionId":"target"}}','2026-01-01',0),
          ('msg_h','start:first','b','a','handoff',1,'{}','2026-01-02',0),
          ('msg_old','start:second','a','b','question',0,'{"request":"  \\nSecond line token=sample-secret"}','2026-02-01',0),
          ('msg_live','start:third','a','b','question',0,'{}','2026-03-01',1),
          ('msg_peer','start:mail','a','b','question',0,'{}','2026-03-01',0),
          ('msg_before','start:item','a','b','handoff',0,'{}','2026-01-01',0),
          ('msg_item','start:item','b','a','question',1,'{"item":"one"}','2026-01-02',0),
          ('msg_link','start:linked','a','b','question',0,'{}','2026-01-02',0),
          ('msg_remote','start:remote','c','c','question',0,'{}','2026-01-02',0);
        INSERT INTO bot_request_outcomes VALUES ('msg_q','answered','2026-01-02'),('msg_h','posted','2026-01-03'),
          ('msg_old','unanswered','2026-02-02');
        INSERT INTO dispatch_contexts VALUES
          ('d0','job','r','child','bot-item:one',NULL,NULL,NULL,'completed','2026-01-02','2026-01-03',NULL,'origin','msg_link'),
          ('d1','job','r','linked',NULL,NULL,NULL,NULL,'completed','2026-01-02','2026-01-03',NULL,'target','msg_q'),
          ('d2','job','r2','worker',NULL,NULL,NULL,NULL,'completed','2026-01-02','2026-01-03',NULL,NULL,'msg_assign'),
          ('d3','job','r2','nested',NULL,'d2',NULL,NULL,'working','2026-01-03',NULL,NULL,'worker',NULL),
          ('d4','job','r3','other',NULL,NULL,NULL,NULL,'working','2026-01-03',NULL,'{"kind":"remote"}','standalone',NULL),
          ('d5','job','r4','window',NULL,NULL,NULL,NULL,'completed','2026-01-02','2026-01-03',NULL,'start',NULL);`)
      let now = Date.parse('2026-02-03T00:00:00Z')
      const data = workflowData(root, undefined, () => now)
      const directory = (await data.list()).bots.flatMap((b) => b.items)
      assert.equal(directory.length, 5)
      const chain = directory.find((i) => i.purpose === 'handoff')!
      assert.match(chain.id, /^chain_[a-f0-9]{20}$/)
      assert.equal(chain.status, 'done')
      assert.equal(chain.end, Date.parse('2026-01-03'))
      assert.equal(chain.title, 'Question')
      const old = directory.find((i) => i.status === 'unanswered')!
      assert.equal(old.title, 'Second line token=[REDACTED]')
      assert.equal(old.end, Date.parse('2026-02-02'))
      assert.equal((await data.list()).bots.reduce((n, b) => n + b.active, 0), 2)
      now--
      const recent = (await data.list()).bots.flatMap((b) => b.items).find((i) => i.id === old.id)!
      assert.equal(recent.status, 'waiting')
      assert.equal(recent.end, 0)
      now = Date.parse('2026-04-01')
      const pruned = await data.graph(old.id)
      assert.equal(pruned.edges[0].at, Date.parse('2026-02-01'))
      assert.equal(pruned.edges[0].summary, 'Second line token=[REDACTED]')
      assert.equal(pruned.edges[0].outcome, 'unanswered')
      assert.equal(pruned.edges[0].mail, undefined)
      assert.ok(pruned.nodes.every((n) => n.status === 'unanswered'))
      assert.equal((await data.list()).bots.reduce((n, b) => n + b.active, 0), 2)
      assert.equal(directory.filter((i) => i.status === 'working').length, 2)
      const [time, peer, solo, turn] = await data.match([
        { sid: 'start', start: Date.parse('2026-01-01'), end: Date.parse('2026-01-02') },
        { sid: 'target' },
        { sid: 'solo' },
        { sid: 'start', turn: 'first' }
      ])
      assert.deepEqual(time, { basis: 'time', choices: [chain] })
      assert.deepEqual(turn, { basis: 'turn', choices: [chain] })
      assert.deepEqual(peer.choices, [chain])
      assert.deepEqual(solo.choices, [])
      const g = await data.graph(chain.id)
      assert.deepEqual(g.nodes.map((n) => n.role).sort(), ['chat', 'peer', 'worker', 'worker'])
      assert.deepEqual(g.edges.map((e) => e.kind).sort(), [
        'dispatch',
        'dispatch',
        'handoff',
        'question',
        'reply'
      ])
      assert.equal(g.edges.find((e) => e.to === 'd1')?.from, chain.id + '_b_b')
      assert.equal(g.edges.find((e) => e.id === 'msg_q')?.outcome, 'answered')
      assert.equal(g.edges.find((e) => e.id === 'msg_a')?.at, Date.parse('2026-01-02'))
      assert.equal(g.edges.find((e) => e.id === 'd1')?.at, Date.parse('2026-01-02'))
      const assigned=g.trace!.entries.find(e=>e.edge==='d1')!
      assert.equal(assigned.from,'Review')
      assert.equal((await traceReaders(g)!.get(assigned.prompt!)!()).body,'Brief')
      assert.equal((await traceReaders(g)!.get(assigned.reply!)!()).body,'Result')
      assert.deepEqual(
        g.messages.map((m) => m.id),
        ['msg_q', 'msg_a']
      )
      assert.ok(!JSON.stringify(g).includes('sample-secret'))
      assert.equal((await data.message('msg_q')).body, '[REDACTED]')
      orch.prepare("UPDATE bot_requests SET record=json_set(record,'$.request',?) WHERE message_id='msg_q'")
        .run('Question\nCheck the mix\nBearer sample-secret')
      const named = await data.graph(chain.id)
      assert.equal(named.nodes[0].title, 'Question')
      assert.equal(named.nodes.find(n => n.role === 'peer')?.title, 'Check the mix')
      assert.ok(!JSON.stringify(named).includes('sample-secret'))
      const item = await data.graph('one')
      assert.ok(item.edges.some((e) => e.kind === 'question'))
      assert.equal(item.nodes.find((n) => n.id === 'd0')?.role, 'worker')
      const dispatch = directory.find((i) => i.purpose === 'dispatch')!
      assert.match(dispatch.id, /^chat_[a-f0-9]{20}$/)
      assert.equal(dispatch.bot, 'local/b')
      assert.equal(dispatch.sid, 'standalone')
      assert.equal(dispatch.title, 'Render')
      agent.exec(`CREATE TABLE journal_items(session_id,item_id,epoch,ordinal,kind,turn_item_id,hidden,payload_json);`)
      const recordTool = agent.prepare("INSERT INTO journal_items VALUES ('worker',?,1,?,'tool-call','demo',0,?)")
      for (const [index, date, command] of [
        [1, '2026-01-01', 'pytest'],
        [2, '2026-01-02', 'node render.js'],
        [3, '2026-01-04', 'eslint .']
      ] as const) {
        recordTool.run('tool' + index, index, JSON.stringify({
          observedAt: Date.parse(date), body: { name: 'execute', input: { command }, exitCode: 0 }
        }))
      }
      const workers = await data.graph(dispatch.id)
      assert.deepEqual(
        workers.nodes.map((n) => n.id),
        [dispatch.id, 'd2', 'd3']
      )
      assert.ok(workers.nodes.every((n) => !n.uid))
      assert.equal(workers.nodes[1].request, 'Brief')
      assert.equal(workers.nodes[2].parent, 'd2')
      const workerSteps = workers.trace!.entries.filter((e) => e.kind === 'dispatch')
      assert.equal(workerSteps.length, 2)
      assert.deepEqual(workerSteps[0].steps.map((s) => s.name), ['render.js'])
      assert.equal(workerSteps[1].parentWorker, workerSteps[0].worker)
      assert.equal((await traceReaders(workers)!.get(workerSteps[0].prompt!)!()).body, 'Brief')
      assert.deepEqual(
        workers.messages.map((m) => m.from),
        [dispatch.id, 'd2']
      )
      assert.equal(workers.edges.find((e) => e.to === 'd2')?.mail, 'msg_assign')
      assert.equal((await data.graph('d3')).line, dispatch.id)
      orch.exec(`INSERT INTO dispatch_contexts VALUES
        ('d6','job','r2','sibling',NULL,NULL,NULL,NULL,'working','2026-01-03',NULL,NULL,'standalone',NULL);
        DROP TABLE bot_request_outcomes; DROP TABLE peer_mail_messages; DROP TABLE messages`)
      assert.ok((await data.graph(dispatch.id)).edges.some((e) => e.from === dispatch.id && e.to === 'd6'))
      const historical = await data.graph(chain.id)
      assert.ok(historical.edges.some((e) => e.kind === 'question' && !e.mail))
      assert.equal(historical.nodes[0].status, 'inactive')
      assert.equal(historical.nodes[0].end, Date.parse('2026-01-02'))
      now = Date.parse('2026-01-02T12:00:00Z')
      assert.equal((await data.graph(chain.id)).nodes[0].status, 'working')
    } finally {
      bot.close()
      agent.close()
      orch.close()
    }
  })
})

test('workflow columns follow callers through shortcuts, joins, cycles and returned messages', () => {
  const ids = new Set(['middle', 'last', 'first', 'peer', 'worker'])
  const edges: Graph['edges'] = [
    { id: 'shortcut', from: 'first', to: 'last', kind: 'question', at: 2 },
    { id: 'reply', from: 'middle', to: 'first', kind: 'reply', at: 9 },
    { id: 'handoff', from: 'first', to: 'middle', kind: 'handoff', at: 1 },
    { id: 'ask', from: 'middle', to: 'peer', kind: 'question', at: 3 },
    { id: 'again', from: 'middle', to: 'peer', kind: 'question', at: 4 },
    { id: 'continue', from: 'peer', to: 'last', kind: 'handoff', at: 5 },
    { id: 'loop', from: 'last', to: 'first', kind: 'question', at: 6 },
    { id: 'task', from: 'last', to: 'worker', kind: 'dispatch', at: 7 }
  ]
  const graph: Graph = {
    selected: 'middle',
    line: 'middle',
    edges,
    nodes: [],
    messages: [],
    gaps: [],
    receiptDir: ''
  }
  const root = workflowOrigin(graph, ['first'])
  assert.equal(root, 'first')
  for (const order of [edges, [...edges].reverse()]) {
    const levels = workflowColumns(ids, order, root)
    assert.deepEqual(
      ['first', 'middle', 'peer', 'last', 'worker'].map((id) => levels.get(id)),
      [0, 1, 2, 3, 4]
    )
    const filtered = workflowColumns(new Set(['middle', 'peer']), order, root)
    assert.deepEqual(
      [...filtered],
      [
        ['middle', 0],
        ['peer', 1]
      ]
    )
  }
})

test('only the initiating session occupies the first column with parallel callers and return calls', () => {
  const ids = new Set(['picked', 'parallel', 'replyOnly', 'first', 'relay', 'orphan', 'child'])
  const edges: Graph['edges'] = [
    { id: 'request', from: 'first', to: 'relay', kind: 'handoff', at: 1 },
    { id: 'return', from: 'relay', to: 'first', kind: 'question', at: 2 },
    { id: 'forward', from: 'relay', to: 'picked', kind: 'handoff', at: 3 },
    { id: 'second', from: 'parallel', to: 'picked', kind: 'handoff', at: 4 },
    { id: 'answer', from: 'replyOnly', to: 'picked', kind: 'reply', at: 5 },
    { id: 'subtask', from: 'picked', to: 'child', kind: 'dispatch', at: 6 },
    { id: 'retry', from: 'child', to: 'relay', kind: 'question', at: 7 }
  ]
  const graph: Graph = {
    selected: 'picked',
    line: 'picked',
    edges,
    nodes: [],
    messages: [],
    gaps: [],
    receiptDir: ''
  }
  for (const order of [edges, [...edges].reverse()]) {
    const origin = workflowOrigin({ ...graph, edges: order }, ['first', 'parallel'])
    assert.equal(origin, 'first')
    const levels = workflowColumns(ids, order, origin)
    assert.deepEqual(
      [...ids].filter((id) => levels.get(id) === 0),
      ['first']
    )
    assert.deepEqual(
      ['parallel', 'relay', 'replyOnly', 'orphan', 'picked', 'child'].map((id) => levels.get(id)),
      [1, 1, 1, 1, 2, 3]
    )
    const filtered = workflowColumns(new Set(['picked', 'child']), order, origin)
    assert.equal(filtered.get('picked'), 0)
    assert.equal(filtered.get('child'), 1)
  }
})

test('opening a middle item traces its initiating session across pruned handoffs without merging chats', async () => {
  await withProfile(async (profile, file) => {
    const root = join(path.dirname(file), '..', '..')
    profile
      .prepare("INSERT INTO profile_state_documents VALUES ('bots', ?)")
      .run(
        JSON.stringify(
          ['a', 'b', 'c'].map((id) => ({ id, name: id, hostId: 'local', folderWorkspaceId: id }))
        )
      )
    const bot = new DatabaseSync(join(root, 'bot-items.sqlite'))
    const agent = new DatabaseSync(join(root, 'agent-session-domain.db'))
    const orch = new DatabaseSync(join(root, 'orchestration.db'))
    try {
      bot.exec(`CREATE TABLE items(uid,number,title,owner_bot_id,chat_id,created_at,closed_at,status,version,description,done_means,close_note);
        INSERT INTO items VALUES ('pick',1,'Pick','a','middle',100,0,'working',1,'','','');
        CREATE TABLE item_events(item_uid,id,kind,data,created_at);`)
      agent.exec(`CREATE TABLE journal_items(session_id,item_id,epoch,ordinal,kind,turn_item_id,hidden,payload_json);
        CREATE TABLE agent_session_records(session_id,record_json);
        INSERT INTO agent_session_records VALUES ('start','{"location":{"workspaceId":"folder:a"}}'),
          ('via','{"location":{"workspaceId":"folder:b"}}'),('middle','{"location":{"workspaceId":"folder:a"}}'),
          ('end','{"location":{"workspaceId":"folder:c"}}');`)
      orch.exec(`CREATE TABLE messages(id,type,subject,reply_to,created_at,from_handle,to_handle,run_id,payload,sequence);
        CREATE TABLE bot_requests(message_id,root_key,from_bot_id,to_bot_id,purpose,depth,record,created_at,awaiting);
        CREATE TABLE tasks(id,task_title,spec,deps,result);
        CREATE TABLE dispatch_contexts(id,task_id,run_id,assignee_orca_session_id,origin_ref,creator_dispatch_id,
          retry_of_dispatch_id,follow_up_of_dispatch_id,status,dispatched_at,completed_at,host_scope,creator_orca_session_id,for_message_id);
        INSERT INTO bot_requests VALUES
          ('msg_start','start:turn','a','b','handoff',1,'{"item":"upstream","group":{"targetSessionId":"via"}}','2026-01-01',0),
          ('msg_pick','start:turn','b','a','handoff',2,'{"item":"pick","answersRequest":"msg_start","group":{"sourceSessionId":"via","targetSessionId":"middle"}}','2026-01-02',0),
          ('msg_end','start:turn','a','c','question',3,'{"answersRequest":"msg_pick","group":{"targetSessionId":"end"}}','2026-01-03',0),
          ('msg_other','start:turn','a','c','handoff',1,'{"item":"unrelated","group":{"targetSessionId":"unrelated"}}','2026-01-02',0),
          ('msg_adjacent','start:other','a','c','handoff',1,'{"group":{"targetSessionId":"adjacent"}}','2026-01-01',0);`)
      const data = workflowData(root)
      const g = await data.graph('pick')
      assert.equal(g.selected, 'pick')
      assert.equal(g.line, 'pick')
      assert.equal(g.nodes.find((n) => n.id === g.origin)?.role, 'chat')
      const sid = (id?: string) => g.nodes.find((n) => n.id === id)?.sid
      assert.equal(sid(g.origin), 'start')
      assert.equal(sid(g.selected), 'middle')
      assert.deepEqual(
        g.edges.map((e) => [sid(e.from), sid(e.to)]),
        [
          ['start', 'via'],
          ['via', 'middle'],
          ['middle', 'end']
        ]
      )
      const columns = workflowColumns(new Set(g.nodes.map((n) => n.id)), g.edges, g.origin)
      assert.deepEqual(
        g.nodes
          .slice()
          .sort((a, b) => columns.get(a.id)! - columns.get(b.id)!)
          .map((n) => n.sid),
        ['start', 'via', 'middle', 'end']
      )
      assert.equal(traceReaders(g)?.size, 0)
      assert.ok(!/unrelated|adjacent|start:turn/.test(JSON.stringify(g)))
      orch.exec(`UPDATE bot_requests SET root_key='other:thread' WHERE message_id='msg_start'`)
      const lost = await data.graph('pick')
      assert.equal(
        lost.nodes.some((n) => n.sid === 'start'),
        false
      )
      assert.equal(lost.nodes.find((n) => n.id === lost.origin)?.sid, 'via')
      // The item was registered in the home chat, but its receiving turn is
      // in a group chat of the same Bot. Only IDs survive in the envelope.
      orch.exec(`UPDATE bot_requests SET root_key='start:turn' WHERE message_id='msg_start';
        UPDATE bot_requests SET record=json_remove(json_set(record,'$.group.targetSessionId','group'), '$.item')
          WHERE message_id='msg_pick'`)
      agent.exec(`INSERT INTO agent_session_records VALUES ('group','{"location":{"workspaceId":"folder:a"}}');
        INSERT INTO journal_items VALUES
        ('group','i',2,1,'message','',0,'{"body":{"from":{"orchestration":{"messages":[{"messageId":"msg_pick"}]}}}}'),
        ('group','t',2,2,'turn','',0,'{"body":{"userItemId":"i"}}'),
        ('group','n',2,3,'bot-item-note','t',0,'{"body":{"entries":[{"uid":"pick"}]}}');`)
      const group = await data.graph('pick')
      assert.equal(group.nodes.find((n) => n.id === group.origin)?.sid, 'start')
      assert.equal(group.nodes.find((n) => n.id === group.selected)?.sid, 'middle')
      assert.equal(group.edges.length, 3)
      assert.equal(group.edges[1].to, 'pick')
      assert.equal(group.edges[2].from, 'pick')
      assert.equal(traceReaders(group)?.size, 0)
      agent.exec(`CREATE TEMP TABLE original_turns AS SELECT * FROM journal_items;
        CREATE TEMP TABLE original_sessions AS SELECT * FROM agent_session_records`)
      for (const change of [
        "UPDATE journal_items SET hidden=1 WHERE item_id='n'",
        "UPDATE journal_items SET epoch=1 WHERE item_id='t'",
        "UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.entries[1].uid','sibling') WHERE item_id='n'",
        "UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.from.orchestration.messages[1].messageId','msg_else') WHERE item_id='i'",
        "UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.from.orchestration.messages[0].ownerSourced',1) WHERE item_id='i'",
        "UPDATE agent_session_records SET record_json=json_set(record_json,'$.hostId','paired') WHERE session_id='group'",
        "UPDATE agent_session_records SET record_json=json_set(record_json,'$.location.workspaceId','folder:b') WHERE session_id='group'"
      ]) {
        agent.exec(change)
        const unrelated = await data.graph('pick')
        assert.equal(unrelated.nodes.length, 1)
        assert.equal(unrelated.edges.length, 0)
        assert.equal(traceReaders(unrelated)?.size, 0)
        agent.exec(`DELETE FROM journal_items; INSERT INTO journal_items SELECT * FROM original_turns;
          DELETE FROM agent_session_records; INSERT INTO agent_session_records SELECT * FROM original_sessions`)
      }
    } finally {
      bot.close()
      agent.close()
      orch.close()
    }
  })
})

test('shared turns navigate to independently scoped workflows across a chat move', async () => {
  await withProfile(async (profile, file) => {
    const root = join(path.dirname(file), '..', '..')
    profile.prepare("INSERT INTO profile_state_documents VALUES ('bots',?)").run(
      JSON.stringify([
        { id: 'a', name: 'Studio', hostId: 'local', folderWorkspaceId: 'a' },
        { id: 'b', name: 'Review', hostId: 'local', folderWorkspaceId: 'b' },
        { id: 'remote', name: 'Paired', hostId: 'paired', folderWorkspaceId: 'remote' }
      ])
    )
    const bot = new DatabaseSync(join(root, 'bot-items.sqlite'))
    const agent = new DatabaseSync(join(root, 'agent-session-domain.db'))
    const orch = new DatabaseSync(join(root, 'orchestration.db'))
    let dispose = () => {}
    try {
      bot.exec(`CREATE TABLE items(uid,number,title,owner_bot_id,chat_id,created_at,closed_at,status,version,description,done_means,close_note);
        INSERT INTO items VALUES
          ('board',1,'Tracker','a','current',1,0,'working',2,'','',''),
          ('clip',2,'Edit subtitles','a','current',2,0,'working',1,'other detail','',''),
          ('foreign',3,'foreign item','b','elsewhere',3,0,'working',1,'','','');
        CREATE TABLE item_events(item_uid,id,kind,data,created_at);
        INSERT INTO item_events VALUES ('board',1,'reassigned','{"from":{"botId":"a"},"to":{"botId":"a"}}',50);`)
      agent.exec(`CREATE TABLE agent_session_records(session_id,record_json);
        INSERT INTO agent_session_records VALUES
          ('old','{"location":{"workspaceId":"folder:a"}}'),
          ('current','{"location":{"workspaceId":"folder:a"}}'),
          ('elsewhere','{"location":{"workspaceId":"folder:b"}}'),
          ('remote','{"location":{"workspaceId":"folder:a","executionHostId":"paired"}}');
        CREATE TABLE journal_items(session_id,item_id,epoch,ordinal,kind,turn_item_id,hidden,payload_json);
        INSERT INTO journal_items VALUES
          ('old','created',1,1,'bot-item-note','pruned',0,'{"body":{"entries":[{"uid":"board","event":"made"}]}}'),
          ('elsewhere','foreign',1,1,'bot-item-note','other',0,'{"body":{"entries":[{"uid":"board","event":"made"}]}}'),
          ('remote','paired',1,1,'bot-item-note','other',0,'{"body":{"entries":[{"uid":"board","event":"made"}]}}'),
          ('old','t',1,2,'turn',NULL,0,'{"body":{"startedAt":10,"completedAt":20,"userItemId":"in_old"}}'),
          ('old','n',1,3,'bot-item-note','t',0,'{"body":{"entries":[{"uid":"board","event":"edited"},{"uid":"clip"},{"uid":"clip"}]}}'),
          ('old','hidden',1,4,'turn',NULL,1,'{"body":{"startedAt":30}}'),
          ('old','h',1,5,'bot-item-note','hidden',0,'{"body":{"entries":[{"uid":"board","event":"status"}]}}'),
          ('current','in_now',1,1,'message',NULL,0,'{"body":{"from":{"orchestration":{"messages":[{"messageId":"msg_in"}]}}}}'),
          ('current','t',1,2,'turn',NULL,0,'{"body":{"startedAt":60,"completedAt":70,"userItemId":"in_now"}}'),
          ('current','n',1,3,'bot-item-note','t',0,'{"body":{"entries":[{"uid":"board","event":"commented"},{"uid":"clip"},{"uid":"foreign"}]}}');`)
      orch.exec(`CREATE TABLE messages(id,type,subject,reply_to,created_at,from_handle,to_handle,run_id,payload,sequence);
        CREATE TABLE bot_requests(message_id,root_key,from_bot_id,to_bot_id,purpose,depth,record,created_at,awaiting);
        CREATE TABLE tasks(id,task_title,spec,deps,result);
        CREATE TABLE dispatch_contexts(id,task_id,run_id,assignee_orca_session_id,origin_ref,creator_dispatch_id,
          retry_of_dispatch_id,follow_up_of_dispatch_id,status,dispatched_at,completed_at,host_scope,creator_orca_session_id,for_message_id);
        INSERT INTO bot_requests VALUES
          ('msg_old','old:in_old','a','b','question',1,'{"request":"Only in the other workflow"}','2026-01-01',0),
          ('msg_in','elsewhere:in','b','a','handoff',1,'{"group":{"targetSessionId":"current"}}','2026-01-02',0),
          ('msg_other','current:else','a','b','question',1,'{}','2026-01-03',0),
          ('msg_foreign','old:in_old','b','a','question',2,'{}','2026-01-04',0),
          ('msg_paired','current:in_now','a','remote','question',1,'{}','2026-01-05',0);`)
      const data = workflowData(root)
      const graph = await data.graph('board')
      assert.deepEqual(
        graph.turns?.map((t) => [t.sid, t.start, t.shared]),
        [
          ['old', 10, true],
          [undefined, 60, true]
        ]
      )
      assert.deepEqual(graph.activity?.previous, { sid: 'old', count: 1, missing: 1 })
      assert.deepEqual(graph.activity?.related, [
        { id: 'clip', number: 2, title: 'Edit subtitles', rounds: [1, 2] }
      ])
      assert.deepEqual(
        graph.activity?.calls.map((c) => [c.incoming, c.round, c.kind, c.name]),
        [
          [false, 1, 'question', 'Review'],
          [true, 2, 'handoff', 'Review']
        ]
      )
      assert.equal(graph.edges.length + graph.messages.length + traceReaders(graph)!.size, 0)
      assert.deepEqual(
        graph.log?.sessions.map((s) => [s.sid, s.creator, s.current, s.rounds.length]),
        [
          ['old', true, false, 2],
          ['current', false, true, 1]
        ]
      )
      assert.equal(graph.log?.sessions[0].rounds.filter((r) => r.missing).length, 1)
      assert.deepEqual(
        graph.log?.calls.map((c) => [c.scope, c.from, c.to]),
        [
          ['shared', 'Studio', 'Review'],
          ['shared', 'Review', 'Studio'],
          ['chat', 'Studio', 'Review']
        ]
      )
      assert.deepEqual(graph.log!.calls[0].sourceTurn, [0, 0])
      assert.deepEqual(graph.log!.calls[1].targetTurn, [1, 0])
      assert.equal(sessionReaders(graph)?.size, 3)
      assert.ok(
        !/msg_|old:in_old|other detail|foreign item|Only in the other workflow|Paired/.test(
          JSON.stringify(graph)
        )
      )
      const handlers = new Map<string, Function>()
      const hook = { dispose() {} }
      const host = {
        commands: { register: () => hook },
        panels: {
          handle: (k: string, fn: Function) => {
            handlers.set(k, fn)
            return hook
          },
          post: () => {}
        }
      } as unknown as Parameters<typeof workflowHandlers>[0]
      dispose = workflowHandlers(host, data, async () => true)
      const { inflateRawSync } = await import('node:zlib')
      const load = async (id: string): Promise<Graph> =>
        JSON.parse(
          inflateRawSync(
            Buffer.from(await handlers.get('attendance.workflowGraph')!({ id }), 'base64')
          ).toString()
        )
      const read = (id: string) =>
        handlers.get('attendance.workflowMessage')!({ id }, { panel: { contributionId: 'workflow-board' } })
      const open = handlers.get('attendance.workflowOpen')!
      assert.equal(await open({ id: 'board' }), true)
      const boardGraph = await load('board')
      const { workflow, ref } = boardGraph.activity!.calls[0]
      const sessionPrompt = boardGraph.log!.calls[0].prompt!
      const sessionRead = (id: string, contributionId = 'workflow-board') =>
        handlers.get('attendance.workflowMessage')!({ id, scope: 'session' }, { panel: { contributionId } })
      assert.equal((await read(sessionPrompt)).state, 'unavailable')
      assert.equal((await sessionRead(sessionPrompt, 'panel')).state, 'unavailable')
      assert.equal((await sessionRead('msg_old')).state, 'unavailable')
      assert.equal((await sessionRead(sessionPrompt)).body, 'Only in the other workflow')
      await assert.rejects(load('foreign'), /scope/)
      await assert.rejects(handlers.get('attendance.workflowDraft')!({ scope: 'task', id: 'clip' }), /scope/)
      assert.equal((await read('msg_old')).state, 'unavailable')
      const linked = await load(workflow)
      assert.equal((await sessionRead(sessionPrompt)).state, 'unavailable')
      assert.equal(linked.edges.find((e) => e.ref === ref)?.id, 'msg_old')
      const handle = linked.trace!.entries.find((e) => e.edge === 'msg_old')!.prompt!
      assert.equal((await read(handle)).body, 'Only in the other workflow')
      await load('board')
      assert.equal((await read(handle)).state, 'unavailable')
      assert.equal((await load('clip')).selected, 'clip')
      assert.equal(await open({ id: 'foreign' }), true)
      await assert.rejects(load(workflow), /scope/)
      agent.exec("UPDATE journal_items SET hidden=1 WHERE item_id='created'")
      const current = await data.graph('board')
      assert.equal(current.activity?.previous, undefined)
      assert.equal(current.turns?.length, 1)
      assert.deepEqual(
        current.activity?.calls.map((c) => c.incoming),
        [true]
      )
      agent.exec("UPDATE journal_items SET hidden=0 WHERE item_id='created'")
      bot.exec("UPDATE item_events SET data=json_set(data,'$.from.botId','b')")
      assert.equal((await data.graph('board')).activity?.previous, undefined)
    } finally {
      dispose()
      bot.close()
      agent.close()
      orch.close()
    }
  })
})

test('workflow exact IDs, overlapping ambiguity, same chat distinct rounds and stale links', () => {
  const a = wfRound(9002, 10, 15),
    b = wfRound(9003, 30, 50)
  const data = [a, b]
  assert.deepEqual(associate(data, { sid: 'orca_session_id:chat' }).choices, data)
  assert.deepEqual(associate(data, { sid: 'chat', uid: b.uid }).choices, [b])
  assert.deepEqual(associate(data, { sid: 'chat', number: a.number }).choices, [a])
  assert.deepEqual(associate(data, { sid: 'other', uid: b.uid }).choices, [])
  assert.deepEqual(associate(data, { sid: 'chat', start: 16, end: 20 }).choices, [])
  assert.deepEqual(associate(data, { sid: 'chat', start: 33, end: 46 }), { basis: 'time', choices: [b] })
  assert.deepEqual(associate(data, { start: 13, end: 35 }).choices, data)
  assert.deepEqual(
    associate(data, { sid: 'chat', turn: '1/9', start: 11, end: 12 }, [
      { id: a.id, turn: '1/9', start: 9, end: 15 }
    ]),
    { basis: 'turn', choices: [a] }
  )
  assert.deepEqual(associate(data, { run: 'run_unbound' }).choices, [])
  const workers = [
    { ...a, task: 'a', dispatch: 'd1', run: 'r' },
    { ...b, task: 'b', dispatch: 'd2', run: 'r' }
  ]
  assert.deepEqual(associate(workers, { run: 'r' }).choices, workers)
  assert.deepEqual(associate(workers, { task: 'a', dispatch: 'd2' }).choices, [])
  assert.deepEqual(associate(workers, { task: 'b' }).choices, [workers[1]])
})
test('workflow journal binds structured messages to one item per turn and ignores ambiguous tool output', () => {
  const a = wfRound(9002, 10, 15),
    b = wfRound(9003, 30, 50)
  const turns = [a, b].flatMap((n) => {
    const r = { sid: 'chat', turn: n.id, at: n.start, end: n.end, output: '', code: null, id: n.id }
    return [
      { ...r, kind: 'turn', value: JSON.stringify([{ messageId: 'msg_' + n.number }]) },
      { ...r, kind: 'bot-item-note', value: JSON.stringify([{ uid: n.uid }]) },
      { ...r, kind: 'tool-call', value: 'orca orchestration send', output: 'messageId=msg_out' + n.number },
      { ...r, kind: 'tool-call', value: 'echo message', output: 'messageId=msg_fake' }
    ]
  })
  const outgoing = [a, b].map((n) => ({
    id: 'msg_out' + n.number, root: 'chat:' + n.id, sender: n.bot.replace(/^local\//, ''), item: ''
  }))
  const indexed = indexTurns(turns, [a, b], undefined, outgoing)
  assert.equal(indexed.received.get('msg_9002'), a.id)
  assert.equal(indexed.received.get('msg_9003'), b.id)
  const notice = { ...turns[0], value: JSON.stringify([{ messageId: 'msg_notice', ownerSourced: true }]) }
  assert.equal(indexTurns([notice, turns[1]], [a]).received.size, 0)
  assert.equal(indexed.sent.get('msg_out9003'), b.id)
  assert.equal(indexTurns(turns, [a, b]).sent.size, 0)
  assert.equal(indexed.sent.has('msg_fake'), false)
  assert.equal(
    indexTurns([...turns, { ...turns[1], value: JSON.stringify([{ uid: b.uid }]) }], [a, b]).received.has(
      'msg_9002'
    ),
    false
  )
})
test('workflow turns keep per-item activity in shared turns without sharing messages or draft targets', () => {
  const a = wfRound(9002, 10, 15)
  const b = wfRound(9003, 30, 50)
  const base = { sid: 'chat', turn: 'same-id', code: null, output: '', epoch: 'new', ordinal: 1, id: 'new/1' }
  const turn = {
    ...base,
    at: 20,
    end: 25,
    kind: 'turn',
    state: 'interrupted',
    value: JSON.stringify([{ messageId: 'msg_shared' }])
  }
  const note = {
    ...turn,
    kind: 'bot-item-note',
    ordinal: 3,
    value: JSON.stringify([
      { uid: b.id, event: 'commented', text: 'OTHER_NOTE' },
      { uid: b.id, event: 'status', to: 'done' },
      { uid: a.id, event: 'edited' },
      { uid: a.id, event: 'status', to: 'waiting' }
    ])
  }
  const rows = [
    turn,
    note,
    {
      ...note,
      ordinal: 2,
      value: JSON.stringify([
        { uid: a.id, event: 'made' },
        { uid: a.id, event: 'edited' }
      ])
    },
    { ...note, kind: 'tool-call', value: 'orca orchestration send', output: 'messageId=msg_leaked' },
    { ...turn, epoch: 'old', at: 9, end: 10, state: 'completed', value: '[]', id: 'old/1' },
    { ...note, epoch: 'old', value: JSON.stringify([{ uid: a.id, event: 'commented' }]) },
    { ...turn, epoch: 'empty', at: 11 },
    { ...note, epoch: 'unrelated' },
    { ...turn, sid: 'other-chat' },
    { ...note, sid: 'other-chat' }
  ]
  const result = indexTurns(rows, [a, b], a.id)
  assert.deepEqual(result.history, [
    { start: 9, end: 10, state: 'completed', shared: false, events: ['commented'] },
    {
      start: 20,
      end: 25,
      state: 'interrupted',
      shared: true,
      events: ['made', 'edited', 'status'],
      status: 'waiting'
    }
  ])
  assert.equal(result.sent.size + result.received.size + result.commands.size, 0)
  assert.equal(result.periods.length, 1)
  assert.deepEqual(indexTurns(rows, [a, b], b.id).history, [
    {
      start: 20,
      end: 25,
      state: 'interrupted',
      shared: true,
      events: ['commented', 'status'],
      status: 'done'
    }
  ])
  assert.deepEqual(indexTurns(rows, [a, b]).history, [])
  const chat = windowWorkflow({ id: a.bot, name: a.owner }, { sid: 'chat', homeChat: true })!
  const session = indexTurns(rows, [chat], chat.id)
  assert.equal(session.timeline.length, 4)
  assert.deepEqual(session.timeline[0].round.events, ['made', 'edited', 'commented', 'status'])
  assert.equal(session.timeline.filter((t) => t.missing).length, 1)
  assert.equal(session.history.length + session.bindings.length + session.commands.size, 0)
  assert.ok(!JSON.stringify(session.timeline).includes('OTHER_NOTE'))
})
test('workflow batches reuse the catalog and journal until a WAL commit or expiry', async () => {
  await withProfile(async (profile, file) => {
    const root = join(path.dirname(file), '..', '..')
    profile
      .prepare("INSERT INTO profile_state_documents VALUES ('bots', ?)")
      .run(JSON.stringify([
        { id: 'bot', folderWorkspaceId: 'w', hostId: 'local', name: 'Editor' },
        { id: 'empty', hostId: 'local', name: 'Archive' },
        { id: 'remote', folderWorkspaceId: 'r', hostId: 'paired', name: 'Remote' }
      ]))
    const items = join(root, 'bot-items.sqlite')
    const bot = new DatabaseSync(items)
    const agent = new DatabaseSync(join(root, 'agent-session-domain.db'))
    const orch = new DatabaseSync(join(root, 'orchestration.db'))
    try {
      bot.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE items(uid,number,title,owner_bot_id,chat_id,created_at,closed_at,status,version);
        INSERT INTO items VALUES ('a',1,'Draft','bot','chat',1,0,'working',1);`)
      agent.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE journal_items(session_id,item_id,epoch,ordinal,kind,turn_item_id,hidden,payload_json);`)
      orch.exec(`
        CREATE TABLE dispatch_contexts(id,task_id,run_id,assignee_orca_session_id,origin_ref,creator_dispatch_id,
          retry_of_dispatch_id,follow_up_of_dispatch_id,status,dispatched_at,completed_at,host_scope);
        CREATE TABLE tasks(id, task_title);`)
      let now = 1000
      const reads: string[] = []
      const read = <T>(...args: Parameters<typeof querySqlite>) => {
        reads.push(path.basename(args[0]))
        return querySqlite<T>(...args)
      }
      const data = workflowData(root, read, () => now)
      const targets = Array.from({ length: 257 }, (_, i) => ({ sid: 'chat', start: i + 1, end: i + 2 }))
      for (let i = 0; i < targets.length; i += 16) {
        const batch = targets.slice(i, i + 16)
        const matches = await data.match(batch)
        assert.deepEqual(matches.map((m) => m.choices[0]?.id), batch.map(() => 'a'))
      }
      const directory = await data.list()
      assert.deepEqual(directory.bots.map((b) => b.id), ['local/bot', 'local/empty'])
      assert.equal(directory.bots[0].items[0].id, 'a')
      assert.deepEqual(reads.sort(), [
        'agent-session-domain.db', 'bot-items.sqlite', 'orchestration.db', 'profile-state.db'
      ])
      const before = await stat(items)
      bot.exec("INSERT INTO items VALUES ('b',2,'Cut','bot','new',1,0,'working',1)")
      assert.equal((await stat(items)).mtimeMs, before.mtimeMs)
      assert.equal((await data.list()).bots[0].total, 2)
      assert.equal(reads.length, 7)
      const next = [{ sid: 'new', start: 3, end: 4, turn: '8/7' }]
      assert.equal((await data.match(next))[0].choices[0]?.id, 'b')
      assert.equal(reads.length, 8)
      agent.exec(`
        INSERT INTO journal_items VALUES
          ('new','t',8,7,'turn',NULL,0,'{"body":{"startedAt":3}}'),
          ('new','n',8,8,'bot-item-note','t',0,'{"body":{"entries":[{"uid":"b"}]}}');`)
      assert.equal((await data.match(next))[0].basis, 'turn')
      assert.deepEqual(reads.slice(8), ['agent-session-domain.db'])
      now += 2000
      assert.equal((await data.match(next))[0].choices[0]?.id, 'b')
      assert.equal(reads.length, 13)
    } finally {
      bot.close()
      agent.close()
      orch.close()
    }
  })
})

test('workflow turn without a time range resolves the right item and preserves contact message IDs', async () => {
  await withProfile(async (profile, file) => {
    const root = join(path.dirname(file), '..', '..')
    const seed = (name: string, sql: string) => {
      const db = new DatabaseSync(join(root, name))
      try {
        db.exec(sql)
      } finally {
        db.close()
      }
    }
    profile
      .prepare("INSERT INTO profile_state_documents VALUES ('bots', ?)")
      .run(JSON.stringify([{ id: 'bot', folderWorkspaceId: 'w', hostId: 'local', name: 'Editor' }]))
    seed(
      'bot-items.sqlite',
      `
      CREATE TABLE items(uid,number,title,owner_bot_id,chat_id,created_at,closed_at,status,version,description,done_means,close_note);
      INSERT INTO items VALUES ('a',1,'Draft','bot','chat',1,2,'done',1,'','',''), ('b',2,'Edit','bot','chat',3,4,'done',1,'','','');
      CREATE TABLE item_events(item_uid,id,kind,data);`
    )
    seed(
      'agent-session-domain.db',
      `
      CREATE TABLE journal_items(session_id,item_id,epoch,ordinal,kind,turn_item_id,hidden,payload_json);
      INSERT INTO journal_items VALUES
        ('chat','input',7,2,'message',NULL,0,'{"body":{"from":{"orchestration":{"messages":[{"messageId":"msg_notice"},{"messageId":"msg_old"}]}}}}'),
        ('chat','t',7,3,'turn',NULL,0,'{"body":{"startedAt":3,"userItemId":"input"}}'),
        ('chat','n',7,4,'bot-item-note','t',0,'{"body":{"entries":[{"uid":"b"}]}}');`
    )
    seed(
      'orchestration.db',
      `
      CREATE TABLE messages(id,type,subject,reply_to,created_at,from_handle,to_handle,run_id,payload,sequence);
      CREATE TABLE bot_requests(message_id,root_key,from_bot_id,to_bot_id,record);
      CREATE TABLE message_dispatch_provenance(message_id,dispatch_id,task_id);
      CREATE TABLE dispatch_contexts(id,assignee_handle,assignee_orca_session_id);
      CREATE TABLE runs(id,coordinator_orca_session_id);
      CREATE TABLE peer_mail_messages(message_id);
      INSERT INTO messages VALUES ('msg_notice','status','Item updated',NULL,'2025-12-31','orca:items','chat','r','{}',0),
        ('msg_old','status','Item updated',NULL,'2025-12-31','orca_session_id:orca:items','chat','r','{}',0),
        ('msg_full-id-42','handoff','Review',NULL,'2026-01-01','other-chat','chat','r','{}',1);
      INSERT INTO bot_requests VALUES ('msg_full-id-42','root',NULL,'bot','{"item":"b"}');`
    )
    const data = workflowData(root)
    const [match] = await data.match([{ sid: 'chat', turn: '7/3' }])
    assert.equal(match.basis, 'turn')
    assert.deepEqual(
      match.choices.map((item) => item.id),
      ['b']
    )
    const graph = await data.graph('b')
    assert.equal(graph.nodes.find((n) => n.sid === 'other-chat')?.source, 'messages · msg_full-id-42')
    assert.equal(graph.nodes.find((n) => n.id === graph.origin)?.sid, 'other-chat')
    assert.equal(graph.nodes.some((n) => n.sid === 'orca:items'), false)
    assert.deepEqual(graph.messages.map((m) => m.id), ['msg_full-id-42'])
    assert.equal(graph.edges.length, 1)
    assert.deepEqual(graph.turns, [{ start: 3, end: 0, state: 'unknown', events: [], shared: false }])
    seed(
      'agent-session-domain.db',
      `
      INSERT INTO journal_items VALUES
        ('chat','t',8,1,'turn',NULL,0,'{"body":{"startedAt":4,"completedAt":8,"state":"completed"}}'),
        ('chat','n',8,2,'bot-item-note','t',0,'{"body":{"entries":[{"uid":"a","event":"made"},{"uid":"b","event":"commented","text":"NOTE_BODY"}]}}'),
        ('chat','m',8,3,'bot-item-note','t',0,'{"body":{"entries":[{"uid":"b","event":"linked","refs":["automation:private-id"]},{"uid":"b","event":"status","to":"needs_you"}]}}'),
        ('chat','other',8,4,'turn',NULL,0,'{"body":{"startedAt":9,"state":"running"}}'),
        ('chat','hidden',8,5,'bot-item-note','other',1,'{"body":{"entries":[{"uid":"b","event":"made"}]}}'),
        ('chat','different',8,6,'bot-item-note','other',0,'{"body":{"entries":[{"uid":"a","event":"edited"}]}}'),
        ('chat','removed',8,7,'turn',NULL,1,'{"body":{"startedAt":11}}'),
        ('chat','orphan',8,8,'bot-item-note','removed',0,'{"body":{"entries":[{"uid":"b","event":"made"}]}}');`
    )
    const updated = await data.graph('b')
    assert.equal(updated.turns?.length, 2)
    assert.deepEqual(updated.turns?.[1], {
      start: 4,
      end: 8,
      state: 'completed',
      events: ['commented', 'automation', 'status'],
      status: 'needs_you',
      shared: true
    })
    assert.ok(!/NOTE_BODY|private-id/.test(JSON.stringify(updated)))
    assert.deepEqual((await data.graph('a')).turns, [
      { start: 4, end: 8, state: 'completed', events: ['made'], shared: true },
      { start: 9, end: 0, state: 'running', events: ['edited'], shared: false }
    ])
  })
})
test('workflow active local tab wins and ambiguous or paired focus is refused', async () => {
  const bots = [{ id: 'test', workspace: 'w', name: 'B', host: 'local' }]
  const tabs = [
    { id: 'a', entityId: 'chat-a' },
    { id: 'b', entityId: 'chat-b' },
    { id: 'c', entityId: 'chat-c', executionHostId: 'remote' }
  ]
  const get = (id: string) =>
    focusedChat(
      { activeWorktreeId: 'w', activeTabIdByWorktree: { w: id }, unifiedTabs: { w: tabs } },
      null,
      bots,
      async () => ['chat-b']
    )
  assert.equal(await get('a'), 'chat-a')
  assert.equal(await get('b'), 'chat-b')
  assert.equal(await get('c'), '')
  assert.equal(await get('missing'), '')
  assert.equal(
    await focusedChat({ activeWorktreeId: 'w' }, { hostId: 'ssh:test' }, bots, async () => ['x']),
    ''
  )
})
test('workflow evidence never infers a successful check from a claim, silence or a missing exit', () => {
  assert.equal(reported('PASS', 'note').source, 'reported')
  assert.equal(reported('PASS', 'note').result, 'unknown')
  assert.equal(reported('not run', 'note').result, 'notRun')
  assert.equal(commandEvidence('python lint.py --secret hidden', null, 'row')?.result, 'unknown')
  assert.equal(commandEvidence('python lint.py', 1, 'row')?.result, 'failed')
  assert.equal(commandEvidence('python lint.py ; exit 0', 0, 'row'), undefined)
  const r = { node: 'abc', script: 'lint.py' }
  assert.equal(parseReceipt(r, 'r')?.evidence.result, 'unknown')
  assert.equal(
    parseReceipt({ ...r, exit: 0, rules: [{ name: 'r', result: 'failed' }] }, 'r')?.evidence.result,
    'failed'
  )
  assert.equal(parseReceipt({ ...r, exit: 0, extra: true }, 'r'), undefined)
  assert.equal(parseReceipt({ ...r, exit: '0' }, 'r'), undefined)
  assert.equal(parseReceipt({ ...r, script: 'ghp_foo' }, 'r'), undefined)
  assert.equal(parseReceipt({ ...r, result: 'notRun', exit: 0 }, 'r'), undefined)
})
test('workflow local receipts validate JSON and JSONL independently and mask argument values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'attendance-receipts-'))
  try {
    const raw = JSON.stringify({
      node: 'item',
      revision: 'v2',
      script: 'test.py',
      args: ['--key', 'raw-secret'],
      exit: 0
    })
    await writeFile(join(dir, 'one.json'), raw)
    await writeFile(join(dir, 'two.jsonl'), raw + '\nnot-json\n{}')
    await writeFile(join(dir, 'ignore.txt'), raw)
    const r = await receipts(dir)
    assert.equal(r.records.length, 2)
    assert.equal(r.rejected, 2)
    assert.equal(r.records[0].evidence.result, 'passed')
    assert.equal(JSON.stringify(r).includes('raw-secret'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('workflow rejects subjective gates, versions can revert without mutating records, simulation is read-only', () => {
  for (const name of ['审美', '風格', '美感', '主觀觀感', 'Style check', 'AESTHETIC appeal', 'subjective']) {
    assert.equal(validChecks([{ name, mode: 'block' }]), false)
    assert.throws(() => snapshot([], [{ name, mode: 'block' }], 0))
    assert.equal(validChecks([{ name, mode: 'warn' }]), true)
  }
  const v1 = snapshot([], [{ name: 'lint', mode: 'block' }], 1)
  const v2 = snapshot(
    [v1],
    [
      { name: 'lint', mode: 'warn' },
      { name: '审美', mode: 'warn' }
    ],
    2
  )
  const v3 = snapshot([v1, v2], v1.checks, 3)
  assert.equal(v3.v, 3)
  assert.equal(v3.removed, 1)
  assert.equal(v2.changed, 1)
  const evidence: Evidence[] = [
    { source: 'machine', result: 'failed', ref: 'local', rules: [{ name: 'lint', result: 'failed' }] }
  ]
  const frozen = JSON.stringify(evidence)
  assert.equal(simulate(v1.checks, evidence)[0].simulated, 'block')
  assert.equal(simulate(v2.checks, evidence)[0].simulated, 'warn')
  assert.equal(simulate(v1.checks, [])[0].simulated, 'unknown')
  assert.equal(simulate(v1.checks, [{ ...evidence[0], source: 'reported' }])[0].actual, 'unknown')
  assert.equal(JSON.stringify(evidence), frozen)
})
test('workflow reader keeps literal text, masks credentials, compares lines and never reconstructs missing bodies', () => {
  const secret = [
    'Bearer token1',
    'OAuth token2',
    'ghp_token3',
    'github_pat_token4',
    'sk-token5',
    'AIzatoken6',
    '-----BEGIN PRIVATE KEY-----\ntoken7\n-----END PRIVATE KEY-----',
    '?password=token8',
    'X-Api-Key: token9',
    'authorization: Bearer token10',
    '"password":"token11"',
    'access_token=token12'
  ].join('\n')
  const masked = redact(secret)
  assert.equal(masked.redacted, 12)
  assert.equal(redact('--task-id task_123').body, '--task-id task_123')
  assert.ok(!/token\d/.test(masked.body))
  const body = 'line\n<script>alert(1)</script>\n' + 'x'.repeat(32000)
  assert.equal(letter({ body, delivered: 'now' }).body, body)
  assert.equal(letter().state, 'unavailable')
  assert.equal(letter({ payload: '{"summary":"missing"}' }).body, '')
  assert.equal(letter({ body: 'summary', payload: '{"summaryOnly":true}' }).state, 'summary')
  assert.equal(letter({ body, delivered: 'yes', payload: '{"truncated":true}' }).state, 'partial')
  assert.deepEqual(letter({ body, delivered: 'yes', payload: '{"images":["/tmp/a.png"]}' }).attachments, [
    'a.png'
  ])
  assert.deepEqual(
    lineDiff('one\ntwo', 'one\nthree').map((x) => x.sign),
    [' ', '-', '+']
  )
})

test('workflow redaction skips long hyphen runs quickly and masks hyphenated keys and flags', () => {
  const run = '-'.repeat(20000)
  const start = performance.now()
  const result = redact(run)
  assert.ok(performance.now() - start < 500, 'hyphens triggered excessive backtracking')
  assert.deepEqual(result, { body: run, redacted: 0 })
  for (const key of ['api-key', '--token'])
    assert.deepEqual(redact(key + '=secret123'), { body: key + '=[REDACTED]', redacted: 1 })
})

import { newerWorkflowTarget, previousRound, threadFor, type Graph, type Mail } from './workflow-model.ts'
import { workflowHandlers } from './workflow-worker.ts'
test('workflow chronological prompt navigation follows exact chains and skips same-chat different items for diffs', () => {
  const nodes = [wfRound(9002, 1, 4), wfRound(9003, 10, 20), { ...wfRound(9001, 0, 30), sid: 'other' }].map(
    (n) => ({ ...n, source: 'items', request: '', output: '', input: '', evidence: [] })
  )
  const first: Mail = {
    id: 'msg_1',
    from: 'u9001',
    to: 'u9003',
    subject: '',
    at: 10,
    reply: '',
    run: 'unbound',
    root: 'chain',
    type: 'handoff',
    task: '',
    dispatch: ''
  }
  const second = { ...first, id: 'msg_2', at: 18 }
  const reply = {
    ...first,
    id: 'msg_reply',
    at: 13,
    from: first.to,
    to: first.from,
    reply: first.id,
    root: '',
    type: 'status'
  }
  const unrelated = { ...first, id: 'msg_other', to: 'u9002', at: 16 }
  const g: Graph = {
    nodes,
    messages: [second, reply, unrelated, first],
    edges: [],
    selected: first.to,
    line: first.from,
    gaps: [],
    receiptDir: ''
  }
  assert.deepEqual(
    threadFor(g, first).map((m) => m.id),
    [first.id, reply.id, second.id]
  )
  assert.equal(previousRound(g, second)?.id, first.id)
  assert.equal(previousRound(g, reply), undefined)
  assert.equal(previousRound(g, first), undefined)
})
test('workflow accepts seq 1 after restart and falls back to a unique tab when agents.list fails', async () => {
  const handlers = new Map<string, Function>()
  const hook = { dispose() {} }
  let calls = 0
  const api = {
    host: {
      call: async (name: string) => {
        if (name === 'workspace.readContext') return { workspaceId: 'w' }
        if (++calls === 1) throw Error('agents.list unavailable')
        return { agents: {} }
      }
    },
    commands: { register: () => hook },
    panels: {
      post() {},
      handle(name: string, fn: Function) {
        handlers.set(name, fn)
        return hook
      }
    }
  } as unknown as Parameters<typeof workflowHandlers>[0]
  const start = () =>
    workflowHandlers(
      api,
      {
        focus: (context, agents) =>
          focusedChat(
            { unifiedTabs: { w: [{ id: 'tab', entityId: 'chat' }] } },
            context,
            [{ id: 'test', workspace: 'w', name: 'Editor', host: 'local' }],
            agents
          ),
        match: async (targets) => targets.map((t) => associate([wfRound(1, 1, 2)], t)),
        graph: async () => {
          throw Error('unexpected graph request')
        },
        message: async () => letter()
      },
      async () => true
    )
  const open = async () => {
    assert.equal(await handlers.get('attendance.workflowOpen')!({}), true)
    const result = await handlers.get('attendance.workflowTarget')!()
    assert.equal(result.choices[0]?.sid, 'chat')
    return result
  }
  let stop = start()
  const first = await open()
  const last = await open()
  assert.equal(last.seq, 2)
  assert.equal(newerWorkflowTarget(last, first), true)
  assert.equal(newerWorkflowTarget(first, last), false)
  assert.equal(newerWorkflowTarget(last, last), false)
  stop()
  stop = start()
  const restarted = await open()
  assert.equal(restarted.seq, 1)
  assert.equal(newerWorkflowTarget(restarted, last), true)
  assert.equal(calls, 3)
  stop()
})
test('workflow bridge retargets one editor, gates lazy bodies, and rejects stale writes and subjective gates', async () => {
  const handlers = new Map<string, Function>()
  const posted: string[] = []
  const stored = new Map<string, unknown>()
  const hook = { dispose() {} }
  let calls = 0,
    launches = 0
  const item = wfRound(9003, 10, 50)
  const host = {
    storage: {
      get: (key: string) => structuredClone(stored.get(key)),
      set: (key: string, v: unknown) => stored.set(key, structuredClone(v))
    },
    commands: { register: () => hook },
    panels: {
      handle: (key: string, handler: Function) => {
        handlers.set(key, handler)
        return hook
      },
      post: (key: string) => posted.push(key)
    }
  } as unknown as Parameters<typeof workflowHandlers>[0]
  const dispose = workflowHandlers(
    host,
    {
      focus: async () => item.sid,
      match: async () => [{ basis: 'session', choices: [item] }],
      graph: async () => ({ nodes: [item], messages: [{ id: 'msg_a' }] }) as unknown as Graph,
      message: async () => {
        calls++
        return letter({ body: 'private mail', delivered: 'yes' })
      }
    },
    async () => {
      launches++
      return true
    }
  )
  const req = (method: string, body: unknown, contributionId = 'workflow-board') =>
    handlers.get('attendance.workflow' + method)!(body, { panel: { contributionId } })
  await Promise.all([req('Open', { sid: item.sid }), req('Open', { sid: item.sid })])
  assert.equal(launches, 1)
  assert.deepEqual(posted, ['attendance.workflowChanged'])
  await req('Graph', { id: item.id })
  assert.equal((await req('Message', { id: 'msg_other' })).state, 'unavailable')
  assert.equal((await req('Message', { id: 'msg_a' }, 'attendance-board')).state, 'unavailable')
  assert.equal(calls, 0)
  assert.equal((await req('Message', { id: 'msg_a' })).body, 'private mail')
  const request = { id: item.id, scope: 'task', base: 0, checks: [{ name: 'style', mode: 'block' }] }
  await assert.rejects(req('Draft', request))
  const safe = { ...request, checks: [{ name: 'lint', mode: 'block' }] }
  await req('Draft', safe)
  await assert.rejects(req('Draft', safe))
  assert.equal((await req('Draft', { scope: 'task', id: item.id })).length, 1)
  assert.equal(JSON.stringify([...stored]).includes('private mail'), false)
  dispose()
})

test('idle item chats get only their own local workspace title and never persist it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'attendance-item-chat-'))
  const items = new DatabaseSync(join(root, 'bot-items.sqlite'))
  const db = new DatabaseSync(join(root, 'agent-session-domain.db'))
  try {
    items.exec(`CREATE TABLE items(uid, number, owner_bot_id, chat_id, title, status, snoozed_until, updated_at);
      CREATE TABLE item_links(item_uid, kind, ref)`)
    db.exec('CREATE TABLE agent_session_records(session_id PRIMARY KEY, record_json)')
    const data = input()
    for (const [index, chat] of [solo, testId(2), testId(3), testId(4), sid].entries()) {
      items.prepare("INSERT INTO items VALUES(?,?,'b',?,'Item','needs_you',NULL,?)").run(chat, index, chat, index)
      const location = {
        workspaceId: index === 2 ? 'folder:c' : 'folder:b',
        executionHostId: index === 3 ? 'remote' : 'local'
      }
      const conversationName = index === 1 ? 'Follow   up ' + 'x'.repeat(90) : 'Wrong title'
      db.prepare('INSERT INTO agent_session_records VALUES(?,?)').run(chat, JSON.stringify({ location, conversationName }))
    }
    data.activeItems = await readActiveItems(root, t, data.roster)
    const named = data.activeItems.filter((item) => item.chatTitle)
    assert.equal(named.length, 1)
    assert.equal(named[0].chatId, testId(2))
    assert.equal(named[0].chatTitle?.startsWith('Follow up '), true)
    assert.ok(named[0].chatTitle!.length <= 80)
    assert.equal(data.activeItems.find((i) => i.chatId === solo)?.homeChat, true)
    const b = empty()
    syncLocal(b, data, t)
    const lane = buildBotTopology(row(b, t), b, '', t, createI18n('zh-CN'))!
    assert.equal(lane.execs.length, 5)
    assert.equal(lane.execs.filter((e) => e.name === '主聊天').length, 1)
    assert.equal(lane.execs.filter((e) => e.name === named[0].chatTitle).length, 1)
    assert.equal(lane.execs.some((e) => e.name === 'Wrong title'), false)
    assert.equal(JSON.stringify(persistable(b)).includes('Follow up'), false)
    db.exec('DROP TABLE agent_session_records')
    assert.equal((await readActiveItems(root, t, data.roster)).length, 5)
  } finally {
    items.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('active items and worker contexts read only linked metadata and keep dispatch ordering', async () => {
  const root = await mkdtemp(join(tmpdir(), 'attendance-topology-'))
  try {
    assert.deepEqual(await readWorkerContexts(root, []), [])
    const items = new DatabaseSync(join(root, 'bot-items.sqlite'))
    try {
      items.exec(`
        CREATE TABLE items(uid, number, owner_bot_id, chat_id, title, status, snoozed_until, updated_at);
        CREATE TABLE item_links(item_uid, kind, ref);
        INSERT INTO items VALUES
          ('a', 1, 'b', 's', 'Test    run', 'working', NULL, 1),
          ('b', 2, 'b', NULL, 'Review', 'needs_you', NULL, 3),
          ('c', 3, 'b', 's', 'Later', 'waiting', NULL, 4),
          ('d', 4, 'b', 's', 'Closed', 'done', NULL, 5),
          ('e', 5, 'b', 's', 'Snoozed', 'needs_you', 101, 6),
          ('f', 6, 'b', 's', 'Due', 'needs_you', 100, 7);
        INSERT INTO item_links VALUES
          ('a', 'dispatch', 'ctx_2'), ('a', 'dispatch', 'ctx_1'), ('a', 'dispatch', 'ctx_1'),
          ('b', 'other', 'ctx_bad');`)
      items.prepare('UPDATE items SET title=? WHERE uid=?').run('a'.repeat(100), 'c')
      const rows = await readActiveItems(root, 100)
      assert.deepEqual(
        rows.map((i) => i.uid),
        ['a', 'f', 'b', 'c']
      )
      assert.deepEqual(rows[0].dispatches, ['ctx_1', 'ctx_2'])
      assert.equal(rows[0].title, 'Test run')
      assert.equal(rows[2].dispatches, undefined)
      assert.equal(rows[2].chatId, '')
      assert.equal(rows[3].title, 'a'.repeat(80))
      const raw = { uid: 'x', botId: 'b', chatId: '', number: 2, status: 'working', title: ' \nA\tB  ' }
      assert.deepEqual(buildActiveItems([raw, { ...raw, status: 'done', uid: 'y' }]), [
        { ...raw, title: 'A B' }
      ])
      items.exec(`WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<130)
        INSERT INTO items SELECT 'extra'||n,n,'b','s','old','waiting',NULL,n FROM nums`)
      assert.equal((await readActiveItems(root, 100)).length, 120)
    } finally {
      items.close()
    }
    const db = new DatabaseSync(join(root, 'orchestration.db'))
    try {
      db.exec(`
        CREATE TABLE dispatch_contexts(id, assignee_orca_session_id, creator_orca_session_id, origin_ref, task_id, dispatched_at);
        CREATE TABLE tasks(id, task_title, display_name);
        INSERT INTO tasks VALUES ('one', '', 'Fallback   name'), ('two', 'New task', 'Unused');
        INSERT INTO dispatch_contexts VALUES
          ('old', 'w', 'parent', 'bot-item:../unsafe', 'one', 1),
          ('current', 'w', 'parent', 'bot-item:good-id', 'two', 2),
          ('ignored', 'other', 'p', 'bot-item:x', 'one', 3);`)
      db.prepare('UPDATE tasks SET task_title=? WHERE id=?').run('T'.repeat(200), 'two')
      const rows = await readWorkerContexts(root, ['w', "x' OR 1=1 --"])
      assert.deepEqual(rows, [
        {
          dispatchId: 'current',
          sid: 'w',
          parentSid: 'parent',
          taskTitle: 'T'.repeat(80),
          itemUid: 'good-id'
        },
        { dispatchId: 'old', sid: 'w', parentSid: 'parent', taskTitle: 'Fallback name' }
      ])
      const meta = buildSessionMeta({ ...a, sid: 'w', worker: true }, undefined, {
        workerContexts: rows,
        workerBindings: [{ sid: 'w', dispatch: 'old', from: t, workspace: 'project', parent: 'parent' }]
      })
      assert.equal(meta?.itemUid, undefined)
      assert.equal(meta?.title, 'Fallback name')
    } finally {
      db.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function dispatchedInput(): Inputs {
  const data = input()
  const workspace = 'folder:' + testId(1)
  data.roster![0].workspace = workspace
  data.turns = [
    { ...native(), workspace, sid: solo, convName: ' Direct\n   chat ' },
    { ...native(), workspace, convName: 'Ignored group name' },
    { ...native(), workspace, sid: testId(7), parent: solo }
  ]
  data.activeItems = [
    {
      uid: 'one',
      botId: 'b',
      chatId: sid,
      status: 'working',
      number: 5,
      title: 'Private item',
      dispatches: ['ctx_live']
    },
    { uid: 'two', botId: 'b', chatId: other, status: 'waiting', number: 7 },
    { uid: 'unknown', botId: 'unknown', chatId: solo, status: 'working', number: 1 }
  ]
  data.workerBindings = [
    { sid: testId(7), parent: solo, workspace: 'project:worktree', dispatch: 'ctx_live', from: t }
  ]
  data.workerContexts = [
    { sid: testId(7), dispatchId: 'ctx_live', itemUid: 'one', taskTitle: 'Private worker' }
  ]
  return data
}

test('syncLocal retains only active topology metadata across incremental reads and rejects stored copies', async () => {
  const b = empty()
  const data = dispatchedInput()
  syncLocal(b, data, t)
  assert.deepEqual(
    b.activeItems?.map((i) => [i.uid, i.bot, i.group]),
    [
      ['one', 'local/b', 'local/g'],
      ['two', 'local/b', '?']
    ]
  )
  assert.deepEqual(b.sessionMeta, {
    [solo]: { title: 'Direct chat' },
    [testId(7)]: {
      title: 'Private worker',
      dispatch: 'ctx_live',
      itemUid: 'one',
      parentSid: solo,
      workspace: 'project:worktree'
    }
  })
  const previous = b.sessionMeta
  syncLocal(b, { ...data, turns: [], workerBindings: [], workerContexts: null, incremental: true }, t + 1000)
  assert.deepEqual(b.sessionMeta, previous)
  const older = { ...native(t - 2000, t - 1000, '1/2'), workspace: data.roster![0].workspace, sid: solo }
  syncLocal(b, { ...data, turns: [older], incremental: true }, t + 1500)
  assert.deepEqual(b.sessionMeta, previous)
  assert.equal(b.sessions[0].seen, t)
  const { deflateRawSync } = await import('node:zlib')
  const frozen = persistable(b)
  const restored = restore(deflateRawSync(JSON.stringify(b)).toString('base64'))
  for (const value of [frozen, restored]) {
    assert.equal('sessionMeta' in value || 'activeItems' in value, false)
    assert.equal(JSON.stringify(value).includes('Private'), false)
    assert.equal(JSON.stringify(value).includes('ctx_live'), false)
  }
  assert.equal(b.activeItems?.length, 2)
  syncLocal(b, { ...data, turns: [], activeItems: [] }, t + 2000)
  assert.equal(b.sessionMeta, undefined)
  assert.deepEqual(b.activeItems, [])
})

test('topology clicks focus one exact tab or reopen its owner, never a different workspace', async () => {
  const data = input()
  const workspaceId = 'folder:' + testId(1)
  data.roster![0].workspace = workspaceId
  const first = { bot: a.bot, sid: solo, homeChat: true, title: 'Private name' }
  const second = { ...first, sid: testId(7), homeChat: false, current: true }
  data.openChats = [first, second]
  const item = { botId: 'b', chatId: second.sid, uid: 'issue', status: 'waiting', number: 15 } as const
  data.activeItems = [item]
  const focused: unknown[] = [], reopened: string[] = [], workspaces: unknown[] = []
  let focus = true, reopen = true, missingHandle = false
  const host = mockHost({
    results: {
      'agents.list': (p: unknown) => {
        workspaces.push(p)
        return { agents: data.openChats!.map((c) => ({
          sessionId: c.sid, terminalId: missingHandle && c.sid === second.sid ? null : 'pane-' + c.sid,
          title: c.title ?? null,
          agent: 'codex', state: 'done', stateStartedAt: t
        })) }
      },
      'terminal.list': (p: unknown) => {
        workspaces.push(p)
        missingHandle = false
        return { terminals: [], truncated: false }
      },
      'terminal.focus': (p: unknown) => {
        focused.push(p)
        return { focused: focus }
      },
      'workspace.open': (p: unknown) => {
        focused.push(p)
        return { opened: true }
      }
    }
  })
  let stop!: () => Promise<void>
  const worker = await mountWorker({
    default(orca) {
      stop = start(
        orca, async () => data, () => t, 0,
        async () => ({ hosts: ['local'], omitted: [], partial: false, rows: [] }),
        undefined, undefined, undefined, undefined, undefined,
        async (_ref, id) => {
          reopened.push(id)
          return { ok: reopen, focused: reopen }
        }
      )
    }
  }, { host })
  try {
    const req = { kind: 'chat' as const, botId: a.bot, chatId: second.sid, exact: true }
    const toItem = { ...req, itemUid: item.uid }
    const click = (r: typeof req & { itemUid?: string }) => worker.request('attendance.jump', r)
    const snap = await worker.request('attendance.read')
    assert.deepEqual(snap.openChats, data.openChats)
    assert.equal(restore(host.data().storage['attendance.v1']).openChats, undefined)
    assert.deepEqual(await click(req), { ok: true })
    assert.deepEqual(await click(toItem), { ok: true })
    assert.deepEqual(workspaces, [{ workspaceId }, { workspaceId }])
    assert.deepEqual(focused.splice(0), Array(2).fill({ terminalId: 'pane-' + second.sid }))
    assert.equal(reopened.length, 0)
    missingHandle = true
    assert.deepEqual(await click(req), { ok: true })
    assert.deepEqual(focused.splice(0), [{ terminalId: 'pane-' + second.sid }])
    focus = false
    assert.equal((await click(req)).ok, false)
    assert.deepEqual(focused.splice(0), [{ terminalId: 'pane-' + second.sid }])
    assert.equal(reopened.length, 0)
    data.openChats = [first]
    await worker.request('attendance.refresh')
    assert.deepEqual(await click(toItem), { ok: true })
    assert.deepEqual(reopened.splice(0), [second.sid])
    reopen = false
    assert.equal((await click(toItem)).ok, false)
    assert.deepEqual(reopened.splice(0), [second.sid])
    data.activeItems = [{ ...item, chatId: first.sid }]
    await worker.request('attendance.refresh')
    assert.equal((await click(toItem)).ok, false)
    assert.equal((await click({ ...req, chatId: '' })).ok, false)
    assert.equal(reopened.length + focused.length, 0)
    focus = true
    assert.deepEqual(await click({ ...toItem, chatId: first.sid }), { ok: true })
    assert.deepEqual(focused, [{ terminalId: 'pane-' + first.sid }])
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('live worker jumps focus the worktree, then prefer its workspace over Bot home', async () => {
  const calls: unknown[] = []
  let focus = true,
    fail = false
  const host = mockHost({
    results: {
      'agents.list': (params: unknown) => {
        calls.push(params)
        return {
          agents: [
            {
              sessionId: testId(7),
              terminalId: 'exact',
              title: null,
              agent: 'codex',
              state: 'working',
              stateStartedAt: t
            }
          ]
        }
      },
      'terminal.focus': (params: unknown) => {
        calls.push(params)
        return { focused: focus }
      },
      'workspace.open': (params: unknown) => {
        calls.push(params)
        if (fail && (params as { workspaceId: string }).workspaceId === 'project:worktree')
          throw hostError('not_found', 'gone')
        return { opened: true }
      }
    }
  })
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => dispatchedInput(),
          () => t,
          0,
          async () => ({ hosts: ['local'], omitted: [], partial: false, rows: [] })
        )
      }
    },
    { host }
  )
  try {
    const req = { kind: 'chat' as const, botId: a.bot, chatId: testId(7) }
    const worktree = { workspaceId: 'project:worktree' }
    const terminal = { terminalId: 'exact' }
    assert.deepEqual(await worker.request('attendance.jump', req), { ok: true })
    assert.deepEqual(calls.splice(0), [worktree, terminal])
    focus = false
    assert.deepEqual(await worker.request('attendance.jump', req), { ok: true, fallback: 'workspace' })
    assert.deepEqual(calls.splice(0), [worktree, terminal, worktree])
    fail = true
    assert.deepEqual(await worker.request('attendance.jump', req), { ok: true, fallback: 'workspace' })
    assert.deepEqual(calls, [worktree, terminal, worktree, { workspaceId: 'folder:' + testId(1) }])
    const { inflateRawSync } = await import('node:zlib')
    const unpack = (str: string) => JSON.parse(inflateRawSync(Buffer.from(str, 'base64')).toString())
    const panel = unpack(await worker.request('attendance.snapshot', { refresh: false }))
    assert.equal(panel.sessionMeta[testId(7)].workspace, 'project:worktree')
    assert.equal(panel.activeItems[0].title, 'Private item')
    const disk = unpack(host.data().storage['attendance.v1'] as string)
    assert.equal('sessionMeta' in disk || 'activeItems' in disk, false)
  } finally {
    await stop()
    await worker.deactivate()
  }
})

test('chat membership follows the item owner across working, idle and waiting turns', () => {
  const b = run()
  const working = { bot: a.bot, group: '', chatId: solo, uid: 'a', number: 89, status: 'working' } as const
  const waiting = { ...working, uid: 'b', number: 85, status: 'waiting' } as const
  const chat = { ...b.sessions[0], sid: solo, group: '' }
  b.sessions = [chat]
  const build = () => buildBotTopology(row(b, t), b, '', t)!
  b.activeItems = [waiting, working]
  assert.deepEqual(build().execs[0].taskIds, ['task-0', 'task-1'])
  b.activeItems = [working, { ...waiting, status: 'working' }]
  assert.deepEqual(build().execs[0].taskIds, ['task-0', 'task-1'])
  b.activeItems.push(
    ...Array.from({ length: 5 }, (_, i) => ({
      ...working,
      uid: 'other-' + i,
      number: 90 + i,
      chatId: 'other-' + i
    }))
  )
  assert.equal(build().overflowTasks, 1)
  assert.deepEqual(build().execs[0].taskIds, ['task-5'])
  b.activeItems = [waiting]
  for (const state of ['working', 'waiting', 'blocked'] as const) {
    b.sessions = [{ ...chat, state }]
    const lane = build()
    assert.equal(lane.execs.length, 1)
    assert.deepEqual(lane.execs[0].taskIds, [lane.tasks[0].id])
    assert.equal(lane.execs[0].status, state)
  }
  b.sessions = []
  assert.equal(build().execs[0].status, 'idle')
  b.sessions = [{ ...chat, worker: true }]
  assert.deepEqual(build().execs[0].taskIds, [])
  b.activeItems = [{ ...working, chatId: '' }]
  b.sessions = [{ ...chat, sid: '' }]
  assert.deepEqual(build().execs[0].taskIds, [])
  b.sessions = []
  const missing = build()
  assert.equal(missing.execs[0].status, 'unknown')
  assert.equal(missing.execs[0].jump, undefined)
  assert.equal(missing.tasks[0].jump, undefined)
  assert.deepEqual(missing.execs[0].taskIds, [missing.tasks[0].id])
  const graph = layoutGlobalTopology(buildGlobalTopology([row(b, t)], b, '', t))
  assert.ok(graph.edges.every((e) => e.kind !== 'owns' || !e.from.endsWith('-bot')))
})

test('six open items share one owner even after the turn ends or a reply is unread', () => {
  const b = run()
  const chat = { ...b.sessions[0], sid: solo, group: '' }
  b.activeItems = Array.from({ length: 6 }, (_, i) => ({
    bot: a.bot,
    group: '',
    chatId: solo,
    uid: 'item-' + i,
    number: i + 1,
    status: 'needs_you',
    chatTitle: 'Review'
  }))
  const reply = { key: 'key', bot: a.bot, group: '', sid: solo, end: t - 100, ackAt: 0, title: 'Review' }
  for (const status of ['working', 'idle', 'unread']) {
    b.sessions = status === 'working' ? [chat] : []
    b.unreadReplies = status === 'unread' ? [reply] : []
    const graph = buildGlobalTopology([row(b, t)], b, '', t)
    assert.equal(graph.execs, status === 'working' ? 1 : 0)
    assert.equal(graph.lanes[0].bot.activeCount, graph.execs)
    assert.equal(graph.lanes[0].bot.waitingCount, 0)
    const { headers, nodes, edges } = layoutGlobalTopology(graph)
    assert.deepEqual(headers.map((h) => h.tier), ['bot', 'exec', 'tasks'])
    const [root, owner, ...pending] = nodes
    assert.ok(owner.kind === 'chat')
    assert.equal(owner.status, status)
    if (status !== 'working') {
      assert.equal(owner.name, 'Review')
      assert.equal(owner.since, 0)
    }
    assert.deepEqual(owner.jump, { kind: 'chat', botId: a.bot, chatId: solo })
    assert.equal(pending.length, 6)
    assert.ok(pending.every((n) => n.kind === 'task' && edges.some((e) => e.from === owner.id && e.to === n.id)))
    assert.equal(edges.length, 7)
    assert.equal(edges[0].from, root.id)
    assert.equal(edges[0].to, owner.id)
    assert.equal(root.y, owner.y)
    assert.equal(owner.y, (pending[0].y + pending[5].y) / 2)
    assert.ok(root.x + root.w < owner.x && owner.x + owner.w < pending[0].x)
  }
  b.activeItems[0].chatId = testId(8)
  const reassigned = buildGlobalTopology([row(b, t)], b, '', t)
  assert.deepEqual(reassigned.lanes[0].execs.map((e) => e.taskIds.length), [5, 1])
})

test('unread chats follow the filtered badge and quiet bots remain separate from unverified bots', () => {
  const b = empty()
  syncLocal(b, input(), t)
  const idle = row(b, t)
  const peer = { ...idle, bot: { ...idle.bot, id: 'peer/b', host: 'peer' } }
  const unknown = { ...idle, state: 'unknown' as const, bot: { ...idle.bot, id: 'peer/offline' } }
  const reply = { key: 'a', bot: a.bot, group: '', sid: solo, end: t, ackAt: 0, title: 'Follow up' }
  b.unreadReplies = [reply, { ...reply, bot: peer.bot.id, key: 'peer' }]
  const rows = [idle, peer, unknown]
  const build = (end: number) =>
    buildGlobalTopology(rows, b, '', t, createI18n('en'), scopedUnreadReplies(b, { a: end }))
  const unread = build(t - 1)
  assert.equal(unread.lanes.length, 1)
  assert.equal(unread.lanes[0].execs[0].reply?.key, 'a')
  assert.equal(unread.tasks + unread.execs, 0)
  assert.deepEqual(unread.idle.map((n) => n.botId), [peer.bot.id])
  assert.deepEqual(unread.unknown.map((n) => n.botId), [unknown.bot.id])
  assert.equal(build(t).lanes.length, 0)
  assert.equal(build(t).idle.length, 2)
  assert.equal(buildGlobalTopology(rows, b, 'local/g', t).lanes.length, 0)
  assert.equal(buildGlobalTopology([peer], b, '', t).lanes.length, 0)
  const { nodes, edges } = layoutGlobalTopology(unread)
  assert.equal(nodes.length, 2)
  assert.equal(edges[0].status, 'unread')
  assert.equal(edges[0].kind, 'chat')
})

test('topology routes each live branch from its bot and converges on a shared item only once', () => {
  const b = empty()
  syncLocal(b, input(), t)
  assert.equal(buildBotTopology(row(b, t), b, '', t), null)
  syncLocal(b, dispatchedInput(), t)
  const build = (group = '') => buildBotTopology(row(b, t, group), b, group, t)!
  const layoutFor = (group = '') =>
    layoutGlobalTopology(buildGlobalTopology([row(b, t, group)], b, group, t))
  const topo = build()
  assert.deepEqual(
    topo.tasks.map((task) => task.number),
    [5, 7]
  )
  const workerNode = (graph = build()) => graph.execs.find((e) => e.kind === 'worker')!
  assert.deepEqual(workerNode(topo).taskIds, [topo.tasks[0].id])
  assert.equal(workerNode(topo).name, 'Private worker')
  assert.deepEqual(topo.execs.find((e) => e.kind === 'chat' && e.grouped)!.taskIds, [topo.tasks[0].id])
  assert.deepEqual(topo.execs.find((e) => e.name === 'Direct chat')!.taskIds, [])
  const scoped = build('local/g')
  assert.equal(scoped.tasks.length, 1)
  assert.deepEqual(
    scoped.execs.map((e) => e.name),
    ['开发']
  )
  const worker = b.sessionMeta![testId(7)]
  delete worker.itemUid
  assert.deepEqual(workerNode().taskIds, [topo.tasks[0].id])
  b.activeItems![1].dispatches = [worker.dispatch!]
  assert.deepEqual(workerNode().taskIds, [])
  delete worker.dispatch
  const orphan = workerNode()
  assert.deepEqual(orphan.taskIds, [])
  const direct = layoutFor().edges.find((e) => e.to === 'lane-0-' + orphan.id)!
  assert.equal(direct.kind, 'executes')
  assert.ok(direct.d.includes(' C ') && !direct.d.includes(' L '))
  worker.itemUid = 'one'
  const layout = layoutFor()
  assert.equal(layout.width, 736)
  assert.deepEqual(
    layout.headers.map((h) => h.tier),
    ['bot', 'exec', 'tasks']
  )
  const tasks = layout.nodes.filter((n) => n.kind === 'task')
  assert.equal(tasks.length, 2)
  const runs = layout.nodes.filter((n) => n.kind === 'chat' || n.kind === 'worker')
  assert.equal(runs.length, 4)
  assert.ok(runs.every((n) => n.x + n.w < tasks[0].x))
  assert.ok(runs.every((n) => layout.edges.some((e) => e.from === 'lane-0-bot' && e.to === n.id)))
  const linked = layout.edges.filter((e) => e.to === tasks[0].id)
  assert.equal(linked.length, 2)
  for (const edge of linked) {
    const source = runs.find((n) => n.id === edge.from)!
    assert.ok(source.kind === 'worker' || (source.kind === 'chat' && source.grouped))
    assert.equal(edge.kind, 'owns')
    assert.equal(edge.x1, source.x + source.w)
    assert.equal(edge.y1, source.y + source.h / 2)
    assert.ok(edge.d.endsWith(`, ${tasks[0].x} ${tasks[0].y + tasks[0].h / 2}`))
  }
  const pending = layout.edges.find((e) => e.to === tasks[1].id)!
  const inactive = runs.find((n) => n.id === pending.from)!
  assert.ok(inactive.kind === 'chat' && inactive.grouped && inactive.status === 'idle')
  assert.deepEqual(inactive.jump, { kind: 'chat', botId: a.bot, chatId: other })
  const tasksOnly = layoutFor('?')
  assert.deepEqual(tasksOnly.headers.map((h) => h.tier), ['bot', 'exec', 'tasks'])
  assert.equal(tasksOnly.width, 736)
  assert.deepEqual(tasksOnly.edges.map((e) => e.kind), ['chat', 'owns'])
  b.activeItems = []
  const compact = layoutFor()
  assert.equal(compact.width, 524)
  assert.deepEqual(
    compact.headers.map((h) => h.tier),
    ['bot', 'exec']
  )
  assert.equal(compact.edges.length, 3)
  for (const edge of compact.edges) {
    const node = compact.nodes.find((n) => n.id === edge.to)!
    assert.equal(edge.from, 'lane-0-bot')
    assert.equal(edge.kind, node.kind === 'chat' ? 'chat' : 'executes')
    assert.ok(edge.d.includes(' C ') && !edge.d.includes(' L '))
  }
})

test('topology caps, priority, session deduplication, unknown starts and paired host isolation', () => {
  const b = empty()
  syncLocal(b, dispatchedInput(), t)
  const item = b.activeItems![0]
  b.activeItems!.push(
    ...[1, 2, 3, 4, 8, 9].map((number) => ({
      ...item,
      uid: 'n' + number,
      number,
      status: 'needs_you' as const
    }))
  )
  const worker = b.sessions.find((s) => s.worker)!
  b.sessionMeta![worker.sid].title = testId(2)
  b.sessions.push({ ...worker, state: 'blocked' })
  for (let i = 1; i <= 6; i++) {
    const sid = 'w' + i
    b.sessions.push({ ...worker, sid, since: t - i * 1000 })
    b.sessionMeta![sid] = { itemUid: 'one' }
  }
  const topo = buildBotTopology(row(b, t), b, '', t, createI18n('zh-CN'))!
  assert.deepEqual(
    topo.tasks.map((task) => task.number),
    [5, 9, 8, 4, 3, 2]
  )
  assert.equal(topo.overflowTasks, 2)
  assert.equal(topo.overflowExecs, 1)
  assert.equal(topo.execs.length, 8)
  assert.equal(topo.execs[0].since, t - 6000)
  const { nodes, edges } = layoutGlobalTopology(buildGlobalTopology([row(b, t)], b, '', t))
  const parent = nodes.find((n) => n.id === 'lane-0-' + topo.tasks[0].id)!
  assert.equal(edges.filter((e) => e.to === parent.id).length, 8)
  assert.equal(edges.filter((e) => e.kind === 'owns').length, 13)
  assert.equal(nodes.filter((n) => n.kind === 'chat').length, 1)
  b.sessions = [worker]
  assert.equal(buildBotTopology(row(b, t), b, '', t, createI18n('zh-CN'))!.execs[0].name, '子任务')
  b.bots[0].host = 'peer'
  b.sessionMeta![worker.sid].title = 'Local only'
  b.liveOnly = [{ bot: a.bot, sid: 'signal', group: '', seen: t }]
  const paired = buildBotTopology(row(b, t), b, '', t)!
  assert.equal(paired.tasks.length, 0)
  assert.equal(paired.execs[0].name, 'Worker')
  assert.equal(paired.execs[1].since, 0)
  assert.ok(paired.execs.every((e) => !e.jump && !e.taskIds.length))
})

test('global topology sorts filtered swimlanes and isolates identical session IDs across bots', () => {
  const b = empty()
  syncLocal(b, input(), t)
  const idle = row(b, t)
  const none = buildGlobalTopology([idle], b, '', t)
  assert.equal(none.lanes.length, 0)
  assert.equal(layoutGlobalTopology(none).height, 0)
  syncLocal(b, dispatchedInput(), t)
  const local = row(b, t)
  const peer = { ...local, bot: { ...local.bot, host: 'peer', id: 'peer/b', name: 'Peer' } }
  const pending = { ...idle, bot: { ...idle.bot, id: 'local/pending', name: 'Awaiting' } }
  b.activeItems!.push({ ...b.activeItems![0], bot: pending.bot.id, status: 'waiting', group: 'local/other' })
  const graph = buildGlobalTopology([pending, peer, local], b, '', t)
  assert.deepEqual(
    graph.lanes.map((l) => l.bot.botId),
    [local.bot.id, peer.bot.id, pending.bot.id]
  )
  assert.equal(graph.tasks, 3)
  assert.equal(graph.execs, 6)
  assert.equal(buildGlobalTopology([pending], b, 'local/g', t).lanes.length, 0)
  const { nodes, edges, dividers, width } = layoutGlobalTopology(graph)
  assert.equal(new Set(nodes.map((n) => n.id)).size, nodes.length)
  assert.equal(dividers.length, 2)
  assert.ok(edges.every((e) => e.from.split('-')[1] === e.to.split('-')[1]))
  assert.ok(nodes.every((n) => n.x + n.w <= width && dividers.every((y) => n.y > y || n.y + n.h < y)))
  assert.equal(width, 736)
})

import { request as httpRequest } from 'node:http'
import * as nodeModule from 'node:module'
import { readFile } from 'node:fs/promises'
import { createStripTs, workflowServer } from './workflow-server.ts'

test('workflow TypeScript uses one lazy Bun transpiler, falls back to Node, and reports missing support', () => {
  let instances = 0
  class Transpiler {
    constructor(options: { loader: 'ts' }) {
      assert.deepEqual(options, { loader: 'ts' })
      instances++
    }
    transformSync(source: string) {
      return 'bun:' + source
    }
  }
  const source = 'export const count: number = 1'
  const bun = createStripTs({ Transpiler })
  assert.equal(instances, 0)
  assert.equal(bun(source), 'bun:' + source)
  assert.equal(bun('second'), 'bun:second')
  assert.equal(instances, 1)
  assert.equal(createStripTs({})(source), nodeModule.stripTypeScriptTypes(source))
  assert.throws(() => createStripTs({}, {})(source), /ts_transpiler_unavailable/)
})

async function enterWorkflow(url: string) {
  const { origin } = new URL(url)
  const entry = await fetch(url, { redirect: 'manual' })
  assert.equal(entry.status, 302)
  assert.equal(entry.headers.get('location'), '/')
  assert.equal(entry.headers.get('cache-control'), 'no-store')
  const value = entry.headers.get('set-cookie') || ''
  assert.match(value, /^orca_wf=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/$/)
  const cookie = value.split(';')[0]
  const headers = { cookie, origin, 'X-Orca-Workflow': '1', 'Content-Type': 'application/json' }
  const rpc = (name: string, input?: unknown) =>
    fetch(origin + '/api/rpc', { method: 'POST', headers, body: JSON.stringify({ name, input }) })
  return { origin, cookie, headers, rpc }
}

test('workflow server binds on demand, restricts hosts, consumes tickets and serves only the canvas', async () => {
  let now = 0
  const server = workflowServer(() => null, { port: 0, clock: () => now })
  assert.throws(() => server.issueEntryUrl())
  await Promise.all([server.ensureRunning(), server.ensureRunning()])
  const url = server.issueEntryUrl()
  const second = workflowServer(() => null, { port: Number(new URL(url).port) })
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?ticket=[\w-]{43}$/)
    const { origin, cookie } = await enterWorkflow(url)
    await second.ensureRunning()
    assert.notEqual(new URL(second.issueEntryUrl()).origin, origin)
    const get = (path: string) => fetch(origin + path, { headers: { cookie } })
    for (const path of [
      '/',
      '/workflow.ts',
      '/api/events',
      '/api/rpc',
      '/?ticket=invalid',
      new URL(url).search
    ])
      assert.equal(
        (await fetch(origin + path, { method: path === '/api/rpc' ? 'POST' : 'GET', redirect: 'manual' }))
          .status,
        403
      )
    assert.equal((await fetch(url, { redirect: 'manual', headers: { cookie } })).status, 302)
    const expired = server.issueEntryUrl()
    now += 60_000
    assert.equal((await fetch(expired, { redirect: 'manual' })).status, 403)
    const oldest = server.issueEntryUrl()
    for (let i = 0; i < 16; i++) server.issueEntryUrl()
    assert.equal((await fetch(oldest, { redirect: 'manual' })).status, 403)
    // Preserve the raw path and Host header, both of which fetch can rewrite.
    const status = (path: string, host = new URL(url).host) =>
      new Promise<number | undefined>((resolve, reject) => {
        httpRequest(origin, { path, headers: { host, cookie } }, (res) => {
          assert.equal(res.socket.remoteAddress, '127.0.0.1')
          res.resume()
          resolve(res.statusCode)
        })
          .on('error', reject)
          .end()
      })
    assert.equal(await status('/', 'other.invalid'), 403)
    for (const path of [
      '/worker.ts',
      '/../orca-plugin.json',
      '/%2e%2e/workflow.ts',
      '/src/workflow.ts',
      '/a/../workflow.ts'
    ])
      assert.equal(await status(path), 404)
    server.setAppearance('light', 'zh-Hant')
    const page = await get('/')
    assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(page.headers.get('cache-control'), 'no-store')
    assert.match(page.headers.get('content-security-policy') || '', /frame-ancestors 'none'/)
    const html = await page.text()
    assert.ok(html.includes('<html lang="zh-Hant" data-surface="browser" class="light">'))
    assert.match(html, /<script src="\/bridge.js"><\/script>\s*<script type="module" src=".\/workflow.ts">/)
    for (const file of ['workflow.ts', 'workflow-model.ts', 'i18n.ts', 'locales.ts']) {
      const js = await get('/' + file)
      assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8')
      assert.equal(js.headers.get('cache-control'), 'no-store')
      assert.equal(
        await js.text(),
        nodeModule.stripTypeScriptTypes(await readFile(new URL(file, import.meta.url), 'utf8'))
      )
    }
  } finally {
    second.dispose()
    server.dispose()
  }
})

test('disposing during a bind cannot leave an old workflow listener running after restart', async () => {
  const server = workflowServer(() => null, { port: 0 })
  try {
    const start = server.ensureRunning()
    server.dispose()
    await Promise.all([assert.rejects(start), server.ensureRunning()])
    await enterWorkflow(server.issueEntryUrl())
  } finally {
    server.dispose()
  }
})

test('workflow RPC enforces origin, custom header, JSON, method and byte limits and hides errors', async () => {
  let calls = 0
  const server = workflowServer(
    () => {
      calls++
      throw Error('private diagnostics')
    },
    { port: 0 }
  )
  try {
    await server.ensureRunning()
    const { rpc, origin, headers, cookie } = await enterWorkflow(server.issueEntryUrl())
    const post = (headers: Record<string, string>, body = '{"name":"attendance.workflowTarget"}') =>
      fetch(origin + '/api/rpc', { method: 'POST', headers, body })
    assert.equal((await post({ cookie, origin, 'Content-Type': 'application/json' })).status, 403)
    assert.equal((await post({ ...headers, origin: 'https://other.invalid' })).status, 403)
    assert.equal((await post({ ...headers, 'Content-Type': 'text/plain' })).status, 403)
    assert.equal((await post(headers, '{')).status, 400)
    assert.equal((await rpc('attendance.workflowOpen')).status, 404)
    assert.equal((await rpc('constructor')).status, 404)
    assert.equal((await rpc('attendance.workflowGraph', { id: '測'.repeat(90000) })).status, 413)
    assert.equal(calls, 0)
    const error = await rpc('attendance.workflowTarget')
    assert.equal(error.status, 500)
    assert.deepEqual(await error.json(), { ok: false, error: 'request_failed' })
    assert.equal(calls, 1)
  } finally {
    server.dispose()
  }
})

test('workflow idle shutdown waits for SSE disconnect, rotates sessions and disposes immediately', async () => {
  const server = workflowServer(() => null, { port: 0, idleMs: 120 })
  try {
    await server.ensureRunning()
    const { origin, cookie } = await enterWorkflow(server.issueEntryUrl())
    const events = await fetch(origin + '/api/events', { headers: { cookie } })
    assert.equal(events.headers.get('content-type'), 'text/event-stream; charset=utf-8')
    await delay(220)
    assert.equal((await fetch(origin, { headers: { cookie } })).status, 200)
    await events.body!.cancel()
    await delay(250)
    await assert.rejects(fetch(origin))
    await server.ensureRunning()
    const next = await enterWorkflow(server.issueEntryUrl())
    assert.notEqual(next.cookie, cookie)
    assert.equal((await fetch(next.origin, { headers: { cookie } })).status, 403)
    server.dispose()
    await assert.rejects(fetch(next.origin))
  } finally {
    server.dispose()
  }
})

test('large workflow catalogs preserve older entries across bounded chunks and reject mixed revisions', async () => {
  const { inflateRawSync } = await import('node:zlib')
  // Incompressible fixture so that the test exercises continuation requests too.
  let seed = 789
  const data = Buffer.alloc(1024 * 700)
  for (let i = 0; i < data.length; i++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    data[i] = seed & 255
  }
  const directory = buildWorkflowCatalog(
    [{ host: 'local', id: 'test', name: 'Studio' }],
    Array.from({ length: 1400 }, (_, i) => ({
      ...wfRound(i + 1, i, i + 1),
      title: data.subarray(512 * i, 512 * (i + 1)).toString('base64'),
      rootKey: 'private-index-key'
    }))
  )
  let dispose!: () => void
  const worker = await mountWorker({
    default(orca) {
      dispose = workflowHandlers(orca, {
        focus: async () => '',
        match: async () => [],
        list: async () => directory,
        graph: async () => { throw Error('not selected') },
        message: async () => letter()
      })
    }
  })
  try {
    const packed = await worker.request('attendance.workflowCatalog')
    assert.ok(!('bots' in packed) && packed.count > 1)
    const { revision, count } = packed
    const part = (index: number, key = revision) =>
      worker.request('attendance.workflowCatalogPart', { revision: key, index })
    for (const index of [0, 0.5, count, -1]) await assert.rejects(part(index))
    await assert.rejects(part(1, 'unknown'))
    let text = packed.data
    for (let index = 1; index < count; index++) text += await part(index)
    const json = inflateRawSync(Buffer.from(text, 'base64')).toString()
    assert.ok(!json.includes('private-index-key'))
    const [bot] = JSON.parse(json).bots
    assert.equal(bot.items.length, 1400)
    assert.equal(bot.items.at(-1).title, directory.bots[0].items.at(-1)?.title)
    await worker.request('attendance.workflowCatalog')
    await worker.request('attendance.workflowCatalog')
    await assert.rejects(part(1))
  } finally {
    dispose()
    await worker.deactivate()
  }
})

test('workflow catalog authorizes graph selection across both surfaces without granting message or draft access', async () => {
  const first = wfRound(1, 10, 20)
  const second = wfRound(2, 30, 40)
  const chat: Candidate = { ...wfRound(0, 10, 20), kind: 'chat', id: 'chain_a', uid: '' }
  const bots = [{ id: 'test', name: 'Studio', host: 'local' }]
  let directory = buildWorkflowCatalog(bots, [first])
  const reads: string[] = []
  let dispose!: () => void
  const worker = await mountWorker({
    default(orca) {
      dispose = workflowHandlers(
        orca,
        {
          focus: async () => '',
          match: async (targets) => targets.map((target) => associate([], target)),
          list: async () => directory,
          graph: async (id) =>
            ({
              nodes: [id === first.id ? first : id === chat.id ? chat : second],
              messages: [{ id: 'msg_' + id }]
            }) as unknown as Graph,
          message: async (id) => {
            reads.push(id)
            return letter({ body: id, delivered: 'yes' })
          }
        },
        undefined,
        undefined,
        (rpc) => workflowServer(rpc, { port: 0 })
      )
    }
  })
  try {
    const { url } = await worker.request('attendance.workflowBrowser', { sid: 'unlinked' })
    const { rpc } = await enterWorkflow(url)
    const graph = (id: string) => rpc('attendance.workflowGraph', { id })
    const message = async (id: string) =>
      (await rpc('attendance.workflowMessage', { id: 'msg_' + id })).json()
    const draft = (id: string) => rpc('attendance.workflowDraft', { scope: 'task', id })
    assert.equal((await graph(first.id)).status, 500)
    assert.deepEqual(await worker.request('attendance.workflowCatalog'), directory)
    assert.equal((await draft(first.id)).status, 500)
    assert.deepEqual(await message(first.id), { ok: true, output: letter() })
    assert.equal((await graph(first.id)).status, 200)
    await message(first.id)
    assert.equal((await draft(first.id)).status, 200)
    directory = buildWorkflowCatalog(bots, [second])
    assert.deepEqual(await (await rpc('attendance.workflowCatalog')).json(), { ok: true, output: directory })
    assert.equal((await graph('unknown')).status, 500)
    assert.equal((await draft(second.id)).status, 500)
    assert.deepEqual(await message(second.id), { ok: true, output: letter() })
    await worker.request('attendance.workflowGraph', { id: second.id })
    assert.deepEqual(await message(first.id), { ok: true, output: letter() })
    await message(second.id)
    assert.deepEqual(reads, ['msg_u1', 'msg_u2'])
    directory = buildWorkflowCatalog(bots, [chat])
    await worker.request('attendance.workflowCatalog')
    assert.equal((await graph(chat.id)).status, 200)
    assert.equal((await draft(chat.id)).status, 500)
    assert.deepEqual(await message(second.id), { ok: true, output: letter() })
    assert.equal((await message(chat.id)).output.body, 'msg_chain_a')
    assert.equal((await draft(first.id)).status, 500)
    assert.equal((await graph(first.id)).status, 500)
  } finally {
    dispose()
    await worker.deactivate()
  }
})

test('only a listed, still-open local chat can load a full session and it never grants draft access', async () => {
  const bot = { id: 'a', name: 'Studio', host: 'local' }
  const tab = { bot: 'local/a', sid: 'first', homeChat: true }
  const profile = { tabs: [tab], avatars: new Map<string, string>() }
  const session = windowWorkflow({ id: tab.bot, name: bot.name }, tab)!
  const loaded: string[] = []
  let dispose!: () => void
  const worker = await mountWorker({
    default(orca) {
      dispose = workflowHandlers(
        orca,
        {
          focus: async () => '',
          match: async (targets) => targets.map((target) => associate([], target)),
          list: async () => buildWorkflowCatalog([bot], []),
          graph: async (id, selected) => {
            assert.deepEqual(selected, session)
            loaded.push(id)
            return { selected: id, nodes: [selected], messages: [] } as unknown as Graph
          },
          message: async () => letter()
        },
        undefined, undefined, (rpc) => workflowServer(rpc, { port: 0 }),
        { snapshot: async () => profile, readAvatar: async () => null }
      )
    }
  })
  try {
    const { url } = await worker.request('attendance.workflowBrowser', { sid: 'unlinked' })
    const { rpc } = await enterWorkflow(url)
    const select = (id = session.id) => rpc('attendance.workflowGraph', { id })
    assert.equal((await select()).status, 500)
    const { output } = await (await rpc('attendance.workflowCatalog')).json()
    assert.equal(output.bots[0].windows[0].workflowId, session.id)
    assert.equal(output.bots[0].items.length, 0)
    assert.equal((await select('session:first')).status, 500)
    assert.equal((await select()).status, 200)
    assert.equal((await rpc('attendance.workflowDraft', { scope: 'task', id: session.id })).status, 500)
    await worker.request('attendance.workflowBrowser', { id: session.id, sid: tab.sid })
    assert.equal((await worker.request('attendance.workflowTarget')).choices[0].id, session.id)
    profile.tabs = [{ ...tab, bot: 'local/b' }]
    assert.equal((await select()).status, 500)
    profile.tabs = []
    await worker.request('attendance.workflowCatalog')
    assert.equal((await select()).status, 500)
    assert.deepEqual(loaded, [session.id])
  } finally {
    dispose()
    await worker.deactivate()
  }
})

test('browser RPC shares graph scope, draft versions and the live worktree jump executor', async () => {
  const host = mockHost({
    results: {
      'agents.list': {
        agents: [
          {
            sessionId: testId(7),
            terminalId: 'exact',
            agent: 'codex',
            state: 'working',
            title: null,
            stateStartedAt: t
          }
        ]
      },
      'terminal.focus': { focused: true }
    }
  })
  const item = { ...wfRound(9003, 10, 50), sid: testId(7), bot: a.bot }
  const next = { ...item, id: 'next', dispatch: 'next' }
  const reads: string[] = []
  let launches = 0
  let server!: ReturnType<typeof workflowServer>
  let stop!: () => Promise<void>
  const worker = await mountWorker(
    {
      default(orca) {
        stop = start(
          orca,
          async () => dispatchedInput(),
          () => t,
          0,
          async () => ({ hosts: ['local'], omitted: [], partial: false, rows: [] }),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (jump) =>
            workflowHandlers(
              orca,
              {
                focus: async () => item.sid,
                match: async (targets) => targets.map((target) => associate([item, next], target)),
                graph: async () =>
                  ({
                    nodes: [item],
                    messages: [{ id: 'msg_a' }],
                    receiptDir: join('profile', 'bot-attendance-receipts')
                  }) as unknown as Graph,
                message: async (id) => {
                  reads.push(id)
                  return letter({ body: 'private mail', delivered: 'yes' })
                }
              },
              async () => {
                launches++
                return true
              },
              jump,
              (rpc) => (server = workflowServer(rpc, { port: 0 }))
            )
        )
      }
    },
    { host }
  )
  try {
    assert.equal(await worker.command('openWorkflowBoard'), '✓')
    assert.throws(() => server.issueEntryUrl())
    const { url } = await worker.request('attendance.workflowBrowser', { uid: item.uid, id: item.id })
    assert.equal(launches, 1)
    const { rpc } = await enterWorkflow(url)
    assert.deepEqual(await worker.request('attendance.workflowCatalog'), { bots: [] })
    const target = await worker.request('attendance.workflowTarget')
    assert.deepEqual(target.choices, [item])
    assert.deepEqual(await (await rpc('attendance.workflowTarget')).json(), { ok: true, output: target })
    const message = async (id: string) => (await rpc('attendance.workflowMessage', { id })).json()
    assert.deepEqual(await message('msg_a'), { ok: true, output: letter() })
    assert.equal((await rpc('attendance.workflowGraph', { id: next.id })).status, 500)
    const response = await rpc('attendance.workflowGraph', { id: item.id })
    assert.equal(response.status, 200)
    const { output } = (await response.json()) as { output: string }
    const { inflateRawSync } = await import('node:zlib')
    const graph = JSON.parse(inflateRawSync(Buffer.from(output, 'base64')).toString())
    assert.equal(graph.receiptDir, 'bot-attendance-receipts')
    assert.deepEqual(await message('msg_other'), { ok: true, output: letter() })
    assert.deepEqual(await message('msg_a'), {
      ok: true,
      output: letter({ body: 'private mail', delivered: 'yes' })
    })
    assert.deepEqual(reads, ['msg_a'])
    const draft = {
      scope: 'task' as const,
      id: item.id,
      base: 0,
      checks: [{ name: 'lint', mode: 'block' as const }]
    }
    assert.equal((await rpc('attendance.workflowDraft', draft)).status, 200)
    await assert.rejects(worker.request('attendance.workflowDraft', draft))
    const req = { kind: 'chat', botId: item.bot, chatId: item.sid }
    assert.deepEqual(await (await rpc('attendance.jump', req)).json(), { ok: true, output: { ok: true } })
    assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId: 'project:worktree' }])
    assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'exact' }])
    await worker.request('attendance.workflowOpen', { sid: item.sid })
    assert.deepEqual(await message('msg_a'), { ok: true, output: letter() })
  } finally {
    await stop()
    await worker.deactivate()
  }
  assert.throws(() => server.issueEntryUrl())
})

import { extractFileWrite, extractSkill, traceStep, traceReceipt } from './workflow-evidence.ts'
import { sessionReaders, traceReaders } from './workflow-trace.ts'
import {
  callTiming,
  sessionDiagram,
  sessionLayout,
  type SessionCall,
  type SessionLog
} from './workflow-model.ts'

test('session resources expose safe labels and never hosts, secrets or arbitrary command fragments', () => {
  assert.equal(extractSkill('read_file', '/Users/private/skills/审查/SKILL.md', ''), '审查')
  assert.equal(extractSkill('read', 'C:\\private\\skills\\orca\\references\\api.md', ''), 'orca')
  assert.equal(extractSkill('view_file', '{"Path":"skills/foo/SKILL.md"}', ''), 'foo')
  assert.equal(extractSkill('shell', '', 'head -20 "/tmp/skills/sample/SKILL.md"'), 'sample')
  assert.equal(extractSkill('execute', '', '/bin/orca skills get "utils" --reference db'), 'utils/db')
  assert.equal(extractSkill('execute', '', 'orca.exe skills get orca-cli --json'), 'orca-cli')
  assert.equal(extractSkill('invoke_subagent', 'Reviewer', ''), 'subagent:Reviewer')
  assert.equal(extractSkill('invoke_subagent', '/home/name', ''), 'subagent')
  assert.equal(extractSkill('run_workflow', '', ''), 'run-workflow')
  assert.equal(extractSkill('Codegraph/search', '', ''), 'mcp:codegraph')
  assert.equal(extractSkill('codex_apps/git.run', '', ''), 'mcp:codex_apps')
  for (const name of ['sk-secret-value', 'ghp_secret', '..', 'invalid name', 'x'.repeat(66)]) {
    assert.equal(extractSkill('read', '/private/skills/' + name + '/SKILL.md', ''), undefined)
    assert.equal(extractFileWrite('diff', '', '/private/' + name + '.ts'), undefined)
  }
  assert.equal(extractSkill('shell', '', 'orca skills get /Users/private'), undefined)
  assert.equal(extractSkill('execute', '', "sed -n '1,8p' skills/code/SKILL.md"), 'code')
  assert.equal(extractSkill('execute', '', 'cat /home/private/skills/foo/SKILL.md'), 'foo')
  assert.equal(extractSkill('execute', '', 'orca skills get foo --reference ghp_private'), undefined)
  assert.equal(extractSkill('AKIAprivate/search', '', ''), undefined)
  assert.equal(extractSkill('shell', '', 'echo /private/skills/abc/SKILL.md'), undefined)
  assert.equal(extractFileWrite('tool-call', 'read_file', 'file.ts'), undefined)
  for (const [path, kind, target] of [
    ['/home/user/MEMORY.md', 'memory', 'MEMORY.md'],
    ['C:\\private\\memory\\topic.md', 'memory', 'memory/topic.md'],
    ['SOUL.md', 'context', 'SOUL.md'],
    ['/usr/AGENTS.md', 'context', 'AGENTS.md'],
    ['/Users/private/skills/qa/SKILL.md', 'context', 'skills/qa'],
    ['/home/private/workflow.ts?token=secret#x', 'file', 'workflow.ts']
  ]) {
    assert.deepEqual(extractFileWrite('tool-call', 'write_file', path), { kind, target })
    assert.deepEqual(extractFileWrite('diff', '', path), { kind, target })
  }
})

function cardSession(): SessionLog {
  const request: SessionCall = {
    kind: 'handoff',
    scope: 'item',
    item: 9,
    steps: [],
    at: 1000,
    from: 'Editor',
    to: 'Reviewer',
    sessions: [0],
    targetTurn: [0, 1],
    sourceSid: 'first',
    targetSid: 'review',
    sourceBot: 'local/editor'
  }
  const round: SessionLog['sessions'][number]['rounds'][number] = {
    start: 1110,
    end: 1190,
    received: 1,
    shared: false,
    state: 'completed',
    events: ['made'],
    items: [9]
  }
  const followUp: SessionCall = {
    kind: 'question',
    scope: 'turn',
    steps: [],
    from: 'Reviewer',
    to: 'Checker',
    sessions: [0],
    sourceSid: 'review',
    targetSid: 'verify',
    at: 1130,
    sourceTurn: [0, 1],
    reply: 'one',
    end: 1170
  }
  return {
    origin: { sid: 'first', bot: 'local/editor', owner: 'Editor', title: 'Start' },
    sessions: [
      {
        sid: 'review',
        bot: 'local/review',
        owner: 'Reviewer',
        title: 'Review',
        start: 20,
        creator: true,
        current: true,
        rounds: [
          { ...round, received: 0, events: [], items: [], start: 20, end: 100 },
          round,
          { ...round, start: 1200, end: 1300, events: ['commented'] }
        ]
      }
    ],
    calls: [request, followUp, { ...followUp, reply: 'two', at: 1140, end: 1160 }]
  }
}
const cardItem = { uid: 'item', number: 9, start: 1120 }
test('a session canvas keeps every occurrence and places its verified starting chat in a separate first column', () => {
  const log = cardSession()
  log.calls[1].replyTurn = [0, 2]
  log.calls[1].skills = ['review']
  log.calls[1].writes = [{ kind: 'context', target: 'SOUL.md' }]
  const g = sessionDiagram(log, cardItem, new Set([0, 1, 2]), true)
  assert.equal(g.root, 'origin')
  assert.equal(g.selected, 'made')
  const path = ['origin', 'call:0', 'chat:0', 'round:0:0', 'round:0:1', 'call:1']
  assert.equal(g.vertices.size, 9)
  assert.ok(![...g.vertices.keys()].some((id) => id.startsWith('answer:')))
  for (const [i, id] of path.entries()) assert.equal(g.vertices.get(id)?.parent, path[i - 1], id)
  assert.deepEqual(
    g.edges.filter((e) => e.relation === 'turn').map((e) => [e.from, e.to]),
    [
      ['chat:0', 'round:0:0'],
      ['round:0:0', 'round:0:1'],
      ['round:0:1', 'round:0:2']
    ]
  )
  assert.deepEqual(
    g.edges.filter((e) => e.relation === 'reply').map((e) => [e.from, e.to, e.callIndex]),
    [['call:1', 'round:0:2', 1]]
  )
  assert.equal(g.edges.find((e) => e.to === 'call:2')?.pairedReply, true)
  assert.equal(g.edges.find((e) => e.to === 'call:1')?.pairedReply, false)
  const boxes = sessionLayout(
    g,
    new Map([
      ['call:1', 225],
      ['call:2', 182]
    ]),
    g.selected
  )
  assert.equal(boxes.size, g.vertices.size)
  for (const [i, key] of path.entries()) assert.equal(boxes.get(key)?.column, i)
  assert.ok(boxes.get('call:2')!.y - boxes.get('call:1')!.y > 204)
  assert.equal([...boxes.values()].filter((p) => p.column === 0).length, 1)
  for (const e of g.edges) assert.ok(boxes.get(e.from)!.column < boxes.get(e.to)!.column)
  for (const id of ['origin', 'chat:0', 'round:0:0', 'round:0:1', 'round:0:2'])
    assert.equal(boxes.get(id)?.y, 0)
  const modules = sessionDiagram(log, cardItem, new Set([0, 1, 2]), true, undefined, true)
  const positions = sessionLayout(modules, new Map(), modules.selected)
  const owner = positions.get('call:1')!
  for (const id of ['skills:call:1', 'writes:call:1']) assert.equal(positions.get(id)?.column, owner.column)
  assert.equal(positions.get('skills:call:1')!.y, owner.y - 142)
  assert.equal(positions.get('writes:call:1')!.y, owner.y + 142)
  assert.ok(positions.get('call:2')!.y > positions.get('writes:call:1')!.y + 120)
  const filtered = sessionDiagram(log, cardItem, new Set([1]), false)
  assert.equal(filtered.root, g.root)
  assert.equal(filtered.vertices.get('chat:0')?.relation, 'context')
  assert.deepEqual([...filtered.vertices.keys()].sort(), ['call:1', 'chat:0', 'made', 'origin'])
  assert.equal(filtered.edges.find((e) => e.to === 'call:1')?.pairedReply, true)
  delete log.origin
  assert.equal(sessionDiagram(log, cardItem, new Set([0, 1, 2]), true).upstream?.sid, 'first')
})

test('later or ambiguous handoffs cannot claim creation and missing ancestors cannot hide calls', () => {
  const log = cardSession()
  const visible = new Set([0, 1, 2])
  log.calls[0].targetTurn = [0, 2]
  log.calls[0].at = 1195
  const g = sessionDiagram(log, cardItem, visible, true)
  assert.equal(g.root, 'chat:0')
  assert.equal(g.vertices.get('made')?.parent, 'chat:0')
  assert.equal(g.vertices.get('round:0:2')?.parent, 'round:0:1')
  assert.ok(g.edges.some((e) => e.from === 'call:0' && e.to === 'round:0:2' && e.relation === 'received'))
  assert.equal(g.vertices.get('origin')?.relation, 'context')
  log.calls[0].targetTurn = [0, 1]
  log.sessions[0].rounds[1].received = 2
  assert.equal(sessionDiagram(log, cardItem, visible, true).root, 'chat:0')
  log.calls[1].replyTurn = [0, 0]
  assert.ok(!sessionDiagram(log, cardItem, visible, true).edges.some((e) => e.relation === 'reply'))
  delete log.calls[1].sourceTurn
  delete log.calls[2].sourceTurn
  log.calls[1].parentCall = 2
  log.calls[2].parentCall = 1
  const cyclic = sessionDiagram(log, cardItem, visible, true)
  const positions = sessionLayout(cyclic, new Map(), cyclic.selected)
  assert.equal(positions.size, cyclic.vertices.size)
  for (const v of cyclic.vertices.values())
    if (v.parent) assert.ok(positions.get(v.parent)!.column < positions.get(v.id)!.column)
  const single = sessionDiagram(
    { sessions: log.sessions, calls: [] },
    { uid: '', number: 0, start: 0 },
    new Set(),
    true
  )
  assert.equal(single.root, 'chat:0')
  assert.equal(single.selected, 'chat:0')
  assert.equal(single.vertices.size, 4)
})

test('a tall item anchor reserves space when a delivery pushes the first turn to the next column', () => {
  const log = cardSession()
  const c = log.calls[0]
  delete log.origin
  c.scope = 'chat'
  c.sourceSid = ''
  c.targetTurn = [0, 0]
  const g = sessionDiagram(log, cardItem, new Set([0]), true)
  const boxes = sessionLayout(g, new Map([['made', 350]]), g.selected)
  assert.equal(boxes.get('made')!.column, boxes.get('call:0')!.column)
  assert.ok(boxes.get('round:0:0')!.column > boxes.get('call:0')!.column)
  assert.ok(boxes.get('call:0')!.y >= 175 + 36 + 60)
})

test('call timing uses receiving turns, separates queueing and nesting, and never unions overlap chains', () => {
  const call = (at: number, end: number, start?: number, stop?: number): SessionCall => ({
    kind: 'question',
    scope: 'chat',
    from: 'A',
    to: 'B',
    sessions: [0],
    steps: [],
    at,
    end,
    processing: start && stop ? [{ start, end: stop }] : undefined
  })
  const result = callTiming([
    call(1000, 8000, 2000, 4000),
    call(1000, 7000, 3000, 5000),
    call(4000, 8000, 4000, 5500),
    call(7000, 9500, 8000, 9000),
    call(8000, 10000),
    call(8000, 0)
  ])
  assert.deepEqual(
    result.map((m) => m.parallel),
    [[1], [0, 2], [1], [], [], []]
  )
  assert.deepEqual(result[0].pending, [1, 2, 3])
  assert.deepEqual(result[1].ties, [0])
  assert.deepEqual(result[5].ties, [4])
  assert.deepEqual(result[5].pending, [])
  const nested = callTiming([
    { ...call(100, 900, 120, 800), targetSid: 'x' },
    { ...call(200, 800, 300, 700), targetSid: 'x' },
    { ...call(300, 700, 310, 600), targetSid: 'z', parentCall: 1 },
    { ...call(400, 500, 400, 500), targetSid: 'y', parentCall: 2 }
  ])
  assert.deepEqual(nested[1].parallel, [])
  assert.deepEqual(nested[1].nested, [0, 2, 3])
  assert.deepEqual(nested[0].parallel, [2, 3])
  const resumed = callTiming([
    {
      ...call(1, 90),
      processing: [
        { start: 10, end: 20 },
        { start: 40, end: 60 }
      ]
    },
    call(22, 34, 25, 30),
    call(40, 65, 42, 58)
  ])
  assert.deepEqual(resumed[0].parallel, [2])
  assert.deepEqual(resumed[0].pending, [1, 2])
})

test('execution classifies the invoked tool, keeps results separate and never exposes arguments', () => {
  const step = (text: string) => traceStep(text, 'execute', 0, 30)!
  assert.equal(step('npm run lint').kind, 'lint')
  assert.equal(step('pnpm exec eslint .').kind, 'lint')
  assert.equal(step('ruff check app').kind, 'lint')
  assert.equal(step('deno lint').kind, 'lint')
  assert.equal(step('eslint --version').kind, 'other')
  assert.equal(step('npx eslint --help').kind, 'other')
  assert.equal(step('python3 -m pytest').kind, 'test')
  assert.equal(step('npx tsc --noEmit').kind, 'check')
  assert.equal(step('gh pr checks 999').kind, 'lookup')
  assert.equal(step('git diff').kind, 'lookup')
  assert.equal(step('python3 -c "print(123)"').kind, 'inline')
  assert.equal(step("python3 - <<'PY'\nprint('lint')\nPY").kind, 'inline')
  assert.equal(step("node '/private/dir/tool.cjs' --token sample").name, 'tool.cjs')
  assert.equal(step("echo 'npm run lint'").kind, 'other')
  assert.equal(step('eslint . && echo ok').kind, 'other')
  assert.equal(step('gh pr view --json body | jq .body').kind, 'other')
  assert.equal(step('npm run lint && npm test').compound, true)
  assert.equal(step('python setup.py lint').kind, 'script')
  assert.equal(traceStep('orca bot item comment 1', 'execute', 0, 0), undefined)
  assert.equal(traceStep('pytest', 'execute', null, 2)?.result, 'unknown')
  assert.equal(traceStep('eslint', 'execute', 2, 3)?.result, 'failed')
  assert.equal(JSON.stringify(step('node /hidden/check.js --token sample')).includes('sample'), false)
  assert.equal(JSON.stringify(step('node /hidden/check.js --token sample')).includes('hidden'), false)
  assert.equal(traceStep('', 'write_file', null, 0)?.name, 'write_file')
  assert.equal(traceStep('', 'sensitive_tool_id', null, 0)?.name, '')
  assert.equal(
    traceReceipt({ source: 'machine', script: 'eslint', ref: 'receipt #1', rules: [], result: 'notRun' })
      .result,
    'notRun'
  )
})
test('execution follows exact delivery IDs after pruning, isolates shared chats and loads scoped Bot text on demand', async () => {
  await withProfile(async (profile, file) => {
    const root = join(path.dirname(file), '..', '..')
    const bot = new DatabaseSync(join(root, 'bot-items.sqlite'))
    const agent = new DatabaseSync(join(root, 'agent-session-domain.db'))
    const orch = new DatabaseSync(join(root, 'orchestration.db'))
    const { inflateRawSync } = await import('node:zlib')
    const handlers = new Map<string, Function>()
    const hook = { dispose() {} }
    const host = {
      commands: { register: () => hook },
      panels: {
        handle: (key: string, handler: Function) => {
          handlers.set(key, handler)
          return hook
        },
        post: () => {}
      }
    } as unknown as Parameters<typeof workflowHandlers>[0]
    let dispose = () => {}
    try {
      profile.prepare("INSERT INTO profile_state_documents VALUES ('bots',?)").run(
        JSON.stringify([
          { id: 'a', name: 'Editor', hostId: 'local', folderWorkspaceId: 'a' },
          { id: 'b', name: 'Reviewer', hostId: 'local', folderWorkspaceId: 'b' },
          { id: 'c', name: 'Scheduler', hostId: 'local', folderWorkspaceId: 'c' },
          { id: 'z', name: 'Paired', hostId: 'remote', folderWorkspaceId: 'z' }
        ])
      )
      bot.exec(`CREATE TABLE items(uid,number,title,owner_bot_id,chat_id,created_at,closed_at,status,version,description,done_means,close_note);
       INSERT INTO items VALUES ('one',1,'First','a','host',1,0,'working',2,'','',''), ('two',2,'Second','a','host',3,4,'done',3,'','','');
       CREATE TABLE item_events(item_uid,id,kind,data,created_at);
       INSERT INTO item_events VALUES ('one',1,'wait_ended','{}',45),('one',2,'commented','{"text":"Lint passed"}',88);`)
      agent.exec(`CREATE TABLE journal_items(session_id,item_id,epoch,ordinal,kind,turn_item_id,hidden,payload_json);
       CREATE TABLE agent_session_records(session_id,record_json);
       INSERT INTO agent_session_records VALUES ('host','{"location":{"workspaceId":"folder:a"}}'),
         ('peer','{"location":{"workspaceId":"folder:b"}}'),('peer2','{"location":{"workspaceId":"folder:c"}}'),
         ('remote','{"location":{"workspaceId":"folder:b","executionHostId":"remote"}}');`)
      orch.exec(`CREATE TABLE messages(id,type,subject,reply_to,created_at,from_handle,to_handle,run_id,payload,sequence);
       CREATE TABLE bot_requests(message_id,root_key,from_bot_id,to_bot_id,purpose,depth,record,created_at,awaiting);
       CREATE TABLE bot_request_outcomes(message_id,outcome,ended_at);
       CREATE TABLE peer_mail_messages(message_id);
       CREATE TABLE tasks(id,task_title,spec,deps,result);
       CREATE TABLE dispatch_contexts(id,task_id,run_id,assignee_orca_session_id,origin_ref,creator_dispatch_id,retry_of_dispatch_id,
         follow_up_of_dispatch_id,status,dispatched_at,completed_at,host_scope,creator_orca_session_id,for_message_id);
       INSERT INTO bot_requests VALUES
         ('msg_q','host:shared','a','b','question',1,'{"request":"summary fallback"}','2026-01-01',0),
         ('msg_h','host:shared','b','c','handoff',2,'{}','2026-01-02',0),
         ('msg_foreign','host:shared','a','c','question',1,'{"item":"two"}','2026-01-03',0),
         ('msg_peer','host:shared','a','b','question',1,'{}','2026-01-04',0),
         ('msg_z','host:shared','a','z','question',1,'{}','2026-01-05',0),
         ('msg_else','host:other','a','b','question',1,'{}','2026-01-06',0),
         ('msg_batch','host:batch','a','b','question',1,'{}','2026-01-07',0);
       INSERT INTO peer_mail_messages VALUES ('msg_peer');`)
      const insert = agent.prepare('INSERT INTO journal_items VALUES (?,?,?,?,?,?,?,?)')
      let ordinal = 0
      const record = (
        sid: string,
        id: string,
        kind: string,
        turn: string,
        body: object,
        epoch = 1,
        hidden = 0
      ) =>
        insert.run(
          sid,
          id,
          epoch,
          ++ordinal,
          kind,
          turn,
          hidden,
          JSON.stringify({ observedAt: ordinal, body })
        )
      const add = (
        sid: string,
        mid: string,
        from: string,
        meta: object,
        body: string,
        items: string[] = [],
        own = false
      ) => {
        const prefix = 'Review header\n'
        const payload = JSON.stringify(meta)
        const lo = prefix.length,
          hi = lo + body.length
        const tid = 'turn_' + mid
        record(sid, mid, 'message', '', {
          from: {
            senders: [{ bot: !own, party: { orcaSessionId: from } }],
            orchestration: {
              messages: [
                {
                  messageId: mid,
                  from: 'orca_session_id:' + from,
                  ownerSourced: own,
                  content: {
                    subject: [0, lo - 1],
                    body: [lo, hi],
                    payload: [hi + 1, hi + 1 + payload.length]
                  }
                }
              ]
            }
          },
          blocks: [{ text: prefix + body + '\n' + payload + '\nnot in scope' }]
        })
        record(sid, tid, 'turn', '', { startedAt: ordinal, completedAt: ordinal + 1, userItemId: mid })
        if (items.length)
          record(sid, 'note_' + mid, 'bot-item-note', tid, {
            entries: items.map((uid) => ({ uid, event: 'commented' }))
          })
        return tid
      }
      const review = add('peer', 'msg_q', 'host', { botRequest: {} }, 'Check the draft. token=private-value')
      const answer = add('host', 'msg_a', 'peer', { botAnswer: {}, requestId: 'msg_q' }, 'Review reply', [
        'one'
      ])
      add('peer2', 'msg_h', 'peer', { botRequest: {} }, 'Nested question')
      add('host', 'msg_owner', 'person', { botItems: [{ uid: 'one' }] }, 'never read this', ['one'], true)
      add('host', 'msg_second', 'peer', { botAnswer: {}, requestId: 'msg_else' }, 'unrelated', ['two'])
      add('host', 'msg_batch_a', 'peer', { botAnswer: {}, requestId: 'msg_batch' }, 'ambiguous', [
        'one',
        'two'
      ])
      add('remote', 'msg_q', 'host', { botRequest: {} }, 'paired copy')
      const exec = (
        sid: string,
        id: string,
        tid: string,
        command: string,
        code: number | null,
        epoch = 1,
        hidden = 0
      ) =>
        record(
          sid,
          id,
          'tool-call',
          tid,
          { name: 'execute', input: { command }, exitCode: code, output: { head: 'never expose' } },
          epoch,
          hidden
        )
      exec('peer', 's1', review, 'gh pr checks 99', 0)
      exec('peer', 's2', review, 'python3 -c "print(7890)"', null)
      exec('peer', 's3', review, 'npm run lint', 1)
      exec('peer', 's4', review, 'node /hidden/review.js --token private-value', 0)
      exec('peer', 's5', review, 'pytest', 0, 2)
      exec('peer', 's6', review, 'stylelint', 0, 1, 1)
      exec('peer', 's7', 'unrelated', 'eslint', 0)
      exec('host', 's8', answer, 'git diff', 0)
      exec('host', 's9', 'turn_msg_batch_a', 'cargo clippy', 0)
      const sql: string[] = []
      const { querySqlite } = await import('./source.ts')
      const data = workflowData(root, async (db, query, params) => {
        sql.push(query)
        return querySqlite(db, query, params)
      })
      const g = await data.graph('one')
      const entries = g.trace!.entries
      assert.equal(g.turns?.length, 3)
      assert.equal(g.messages.length, 0)
      assert.equal(g.trace!.reported, 1)
      assert.equal(entries.filter((e) => e.kind === 'feedback').length, 1)
      assert.equal(entries.filter((e) => e.kind === 'automation').length, 1)
      const calls = entries.filter((e) => e.kind === 'question' || e.kind === 'handoff')
      assert.equal(calls.length, 2)
      assert.equal(g.nodes.length, 3)
      assert.equal(g.edges.length, 3)
      assert.equal(calls[0].from, 'Editor')
      assert.equal(calls[0].to, 'Reviewer')
      assert.equal(calls[0].subject, 'Review header')
      assert.equal(calls[1].from, 'Reviewer')
      assert.equal(calls[1].to, 'Scheduler')
      assert.equal(calls[0].association, 'direct')
      assert.equal(calls[1].association, 'chain')
      assert.equal(calls[1].group, calls[0].group)
      assert.deepEqual(
        calls[0].steps.map((s) => s.kind),
        ['lookup', 'inline', 'lint', 'script']
      )
      assert.equal(calls[0].steps[2].result, 'failed')
      assert.equal(calls[0].steps[3].name, 'review.js')
      assert.deepEqual(
        entries.find((e) => e.kind === 'local')?.steps.map((s) => s.name),
        ['git diff']
      )
      assert.equal(
        /private-value|7890|Check the draft|Review reply|Nested question|never |not in scope|unrelated|summary fallback|paired copy|host:shared/.test(
          JSON.stringify(g)
        ),
        false
      )
      assert.equal(
        sql.some((s) => s.includes('$.body.output') || s.includes('$.body.patch') || s.includes(' content\n')),
        false
      )
      assert.deepEqual(g.log!.calls.find((c) => c.traceIndex === entries.indexOf(calls[0]))?.replyTurn, [0, 0])
      const readers = traceReaders(g)!
      assert.equal(readers.size, 3)
      const prompt = await readers.get(calls[0].prompt!)!()
      assert.equal(prompt.origin, 'delivery')
      assert.equal(prompt.state, 'complete')
      assert.equal(prompt.body, 'Check the draft. token=[REDACTED]')
      assert.equal((await readers.get(calls[0].reply!)!()).body, 'Review reply')
      assert.equal((await readers.get(calls[1].prompt!)!()).body, 'Nested question')
      dispose = workflowHandlers(host, data, async () => true)
      await handlers.get('attendance.workflowCatalog')!()
      const load = async (id: string): Promise<Graph> =>
        JSON.parse(
          inflateRawSync(
            Buffer.from(await handlers.get('attendance.workflowGraph')!({ id }), 'base64')
          ).toString()
        )
      const read = (id: string, panel = 'workflow-board') =>
        handlers.get('attendance.workflowMessage')!({ id }, { panel: { contributionId: panel } })
      const one = await load('one')
      const token = one.trace!.entries.find((e) => e.kind === 'question')!.prompt!
      assert.equal((await read(token)).body, prompt.body)
      assert.equal((await read(token, 'panel')).state, 'unavailable')
      assert.equal((await read('msg_q')).state, 'unavailable')
      const two = await load('two')
      assert.equal(
        two.trace!.entries.some((e) => e.to === 'Reviewer' && e.steps.length),
        false
      )
      assert.equal((await read(token)).state, 'unavailable')
      agent.exec("UPDATE journal_items SET hidden=1 WHERE session_id='peer' AND item_id='msg_q'")
      const partial = await readers.get(calls[0].prompt!)!()
      assert.equal(partial.state, 'summary')
      assert.equal(partial.body, 'summary fallback')
      const longSummary = 'Only retained as a summary. '.repeat(30).trim()
      orch
        .prepare("UPDATE bot_requests SET record=json_set(record,'$.request',?) WHERE message_id='msg_q'")
        .run(longSummary)
      const sessionCall = g.log!.calls.find((c) => c.traceIndex === entries.indexOf(calls[0]))!
      const summary = await sessionReaders(g)!.get(sessionCall.prompt!)!()
      assert.equal(summary.state, 'summary')
      assert.equal(summary.body, longSummary)
      agent.exec(
        "UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.from.orchestration.messages[0].content.body[0]',-1) WHERE item_id='msg_a'"
      )
      assert.equal((await readers.get(calls[0].reply!)!()).state, 'unavailable')
    } finally {
      dispose()
      bot.close()
      orch.close()
      agent.close()
    }
  })
})

test('session history follows the original chat, preserves every turn and repeated call, and times only single deliveries', async () => {
  await withProfile(async (profile, file) => {
    const root = join(path.dirname(file), '..', '..')
    const bot = new DatabaseSync(join(root, 'bot-items.sqlite'))
    const orch = new DatabaseSync(join(root, 'orchestration.db'))
    const agent = new DatabaseSync(join(root, 'agent-session-domain.db'))
    try {
      profile
        .prepare("INSERT INTO profile_state_documents VALUES ('bots',?)")
        .run(
          JSON.stringify(
            ['a', 'b', 'c'].map((id) => ({ id, name: 'Bot ' + id, hostId: 'local', folderWorkspaceId: id }))
          )
        )
      bot.exec(`CREATE TABLE items(uid,number,title,owner_bot_id,chat_id,created_at,closed_at,status,version,description,done_means,close_note);
        INSERT INTO items VALUES('chosen',1,'Review','a','now',100,0,'working',1,'','',''),
          ('other',2,'Audit','a','now',300,0,'done',1,'','','');
        CREATE TABLE item_events(item_uid,id,kind,data,created_at,actor);
        INSERT INTO item_events VALUES('chosen',1,'made','{}',100,'{"kind":"bot","botId":"a","chatId":"first"}'),
          ('chosen',2,'commented','{}',201,'{"kind":"bot","botId":"a","chatId":"remote"}'),
          ('chosen',3,'edited','{}',202,'{"kind":"bot","botId":"a","chatId":"unowned"}');`)
      const first = '2026-01-01 00:00:'
      orch.exec(`CREATE TABLE messages(id,type,subject,reply_to,created_at,from_handle,to_handle,run_id,payload,sequence,body,delivered_at);
        CREATE TABLE bot_requests(message_id,root_key,from_bot_id,to_bot_id,purpose,depth,record,created_at,awaiting);
        CREATE TABLE bot_request_outcomes(message_id,outcome,recorded_at,ended_at);
        CREATE TABLE peer_mail_messages(message_id);
        INSERT INTO peer_mail_messages VALUES('msg_paired');
        CREATE TABLE tasks(id,task_title,spec,deps,result);
        INSERT INTO tasks VALUES('task','Verify','Task description','[]','Verified');
        CREATE TABLE dispatch_contexts(id,task_id,run_id,assignee_orca_session_id,origin_ref,creator_dispatch_id,
          retry_of_dispatch_id,follow_up_of_dispatch_id,status,dispatched_at,completed_at,host_scope,creator_orca_session_id,for_message_id);
        INSERT INTO dispatch_contexts VALUES ('worker','task','run','runner','',NULL,NULL,NULL,'done','${first}10','${first}25',NULL,'first',NULL);
        INSERT INTO bot_requests VALUES
          ('msg_one','first:in','a','b','question',1,'{}','${first}01',0),
          ('msg_three','first:in','b','c','question',2,'{"answersRequest":"msg_one"}','${first}03',0),
          ('msg_two','first:in','a','b','question',1,'{}','${first}02',0),
          ('msg_again','first:later','a','b','question',1,'{}','${first}22',0),
          ('msg_paired','first:in','a','b','question',1,'{}','${first}04',0),
          ('msg_hidden','separate:in','a','b','question',1,'{}','${first}08',0),
          ('msg_now','now:last','a','b','question',1,'{"item":"other"}','${first}24',0);
        INSERT INTO bot_request_outcomes VALUES
          ('msg_one','answered','${first}16','${first}30'),('msg_two','answered','${first}11',NULL);
        INSERT INTO messages VALUES
          ('msg_one','question','Check A',NULL,'${first}01','first','review','r','{}',1,'first prompt','${first}02'),
          ('msg_two','question','Check B',NULL,'${first}02','first','review','r','{}',2,'second prompt','${first}03'),
          ('msg_answer','status','B done','msg_two','${first}10','review','first','r','{}',3,'second reply','${first}11');`)
      agent.exec(`CREATE TABLE journal_items(session_id,item_id,epoch,ordinal,kind,turn_item_id,hidden,payload_json);
        CREATE TABLE agent_session_records(session_id,record_json);
        INSERT INTO agent_session_records VALUES
          ('first','{"location":{"workspaceId":"folder:a"},"conversationName":"Planning"}'),
          ('now','{"location":{"workspaceId":"folder:a"},"conversationName":"Delivery"}'),
          ('separate','{"location":{"workspaceId":"folder:a"}}'),
          ('blank','{"location":{"workspaceId":"folder:a"}}'),
          ('review','{"location":{"workspaceId":"folder:b"}}'),
          ('runner','{"location":{"workspaceId":"folder:worker"}}'),
          ('unowned','{"location":{"workspaceId":"folder:b"}}'),
          ('remote','{"location":{"workspaceId":"folder:a","executionHostId":"remote"}}'),
          ('editor','{"location":{"workspaceId":"folder:c"}}');`)
      const item = agent.prepare('INSERT INTO journal_items VALUES (?,?,1,?,?,?,?,?)')
      let seq = 0
      const t0 = Date.parse('2026-01-01T00:00:00Z')
      function turn(
        sid: string,
        input: string,
        start: number,
        end: number,
        messages: string[] = [],
        hidden = 0
      ) {
        item.run(
          sid,
          input,
          ++seq,
          'message',
          '',
          hidden,
          JSON.stringify({
            body: {
              from: { orchestration: { messages: messages.map((messageId) => ({ messageId })) } },
              blocks: [{ text: 'do not read the input text' }]
            }
          })
        )
        item.run(
          sid,
          'turn_' + input,
          ++seq,
          'turn',
          '',
          hidden,
          JSON.stringify({
            body: {
              state: 'completed',
              userItemId: input,
              startedAt: t0 + start * 1000,
              completedAt: t0 + end * 1000
            }
          })
        )
      }
      turn('first', 'before', -4, -1)
      turn('first', 'in', 0, 8)
      const action = (sid: string, kind: string, tid: string | null, body: object) =>
        item.run(sid, 'action' + ++seq, seq, kind, tid, 0, JSON.stringify({ body }))
      action('first', 'status', '', {
        botMemoryUpdated: {
          added: ['private note', 'private note 2'],
          removed: ['private note 3'],
          topics: ['review', '../private']
        }
      })
      action('first', 'status', null, { botContext: { changed: ['SOUL.md', 'private note'] } })
      action('first', 'automation-saved', '', { change: 'updated' })
      action('first', 'diff', 'turn_in', { path: '/Users/private/workflow.ts', patch: 'private patch' })
      action('first', 'tool-call', 'turn_in', {
        name: 'execute',
        input: { command: 'orca skills get verify --token private' },
        output: 'private output'
      })
      action('first', 'tool-call', 'turn_in', {
        name: 'read_file',
        input: { Path: '/Users/private/skills/verify/SKILL.md' }
      })
      action('first', 'bot-item-note', 'turn_in', {
        entries: [{ uid: 'other', event: 'status', to: 'needs_you', text: 'private note' }]
      })
      agent.exec(`UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.contextUsage',
              json('{"window":{"tokens":100},"used":{"usage":{"inputTokens":20,"cacheReadInputTokens":10,"cacheCreationInputTokens":5,"outputTokens":3}}}'))
              WHERE item_id='turn_in'`)
      turn('first', 'later', 20, 24, ['msg_answer', 'msg_done'])
      orch.exec(`INSERT INTO messages VALUES ('msg_done','worker_done','Done',NULL,'${first}19',
              'runner','first','run','{"dispatchId":"worker"}',4,'private output','${first}20')`)
      turn('first', 'h', 33, 37, [], 1)
      turn('now', 'last', 23, 29)
      turn('review', 'request1', 2, 17, ['msg_one'])
      action('review', 'tool-call', '', { name: 'execute', input: { command: 'npm run lint' }, exitCode: 0 })
      action('review', 'diff', '', { path: '/Users/private/MEMORY.md' })
      action('review', 'tool-call', '', { name: 'invoke_subagent', input: { TypeName: 'Reviewer' } })
      turn('review', 'request2', 4, 11, ['msg_two'])
      turn('review', 'batch', 23, 26, ['msg_again', 'msg_other'])
      action('review', 'diff', '', { path: 'private.ts' })
      action('first', 'diff', 'turn_h', { path: 'private.ts' })
      turn('editor', 'third', 4, 13, ['msg_three'])
      turn('runner', 'run1', 18, 19)
      action('runner', 'tool-call', '', { name: 'Codegraph/search' })
      turn('runner', 'resume', 22, 27)
      action('runner', 'tool-call', '', { name: 'edit_file', input: { path: '/Users/private/AGENTS.md' } })
      turn('runner', 'after-dispatch', 40, 41)
      action('runner', 'diff', '', { path: 'private.ts' })
      const data = workflowData(root)
      const directory = await data.list()
      const studio = directory.bots.find((b) => b.id === 'local/a')!
      const home = windowWorkflow(studio, { sid: 'orca_session_id:first', homeChat: true })!
      assert.equal(home.id, windowWorkflow(studio, { sid: 'first', homeChat: true })!.id)
      assert.notEqual(home.id, windowWorkflow({ ...studio, id: 'local/b' }, { sid: 'first', homeChat: true })!.id)
      assert.equal(windowWorkflow(studio, { sid: 'first', terminal: true, homeChat: false }), undefined)
      assert.equal(windowWorkflow({ ...studio, id: 'peer/a' }, { sid: 'first', homeChat: true }), undefined)
      assert.ok(!studio.items.some((c) => c.id === home.id))
      const whole = await data.graph(home.id, home)
      assert.deepEqual(whole.nodes.map((n) => [n.sessionKind, n.sid, n.uid]), [['home', 'first', '']])
      assert.deepEqual(whole.log?.sessions.map((s) => [s.sid, s.rounds.length]), [['first', 3]])
      assert.deepEqual(whole.log?.calls.map((c) => c.at - t0), [1000, 2000, 3000, 10000, 22000])
      assert.equal(whole.log?.calls[2].parentCall, 0)
      assert.equal(whole.log?.calls[3].kind, 'dispatch')
      assert.ok(!/msg_|first prompt|second prompt|second reply|do not read|Task description|Verified/.test(JSON.stringify(whole)))
      assert.equal((await sessionReaders(whole)!.get(whole.log!.calls[1].reply!)!()).body, 'second reply')
      const [before, source, woken] = whole.log!.sessions[0].rounds
      assert.equal(before.wake, 'user')
      assert.equal(source.contextPct, 38)
      assert.deepEqual(source.skills, ['verify'])
      assert.deepEqual(source.writes, [
        { kind: 'memory', target: 'MEMORY.md', detail: '+2/-1' },
        { kind: 'memory', target: 'memory/review.md' },
        { kind: 'context', target: 'SOUL.md' },
        { kind: 'automation', target: 'automation', detail: 'updated' },
        { kind: 'file', target: 'workflow.ts' },
        { kind: 'item', target: '#2', detail: 'status:needs_you' }
      ])
      assert.equal(woken.wake, 'bot')
      const [single, second, , worker, batch] = whole.log!.calls
      assert.equal(single.replyTurn, undefined)
      assert.deepEqual(second.replyTurn, [0, 2])
      assert.deepEqual(worker.replyTurn, [0, 2])
      assert.deepEqual(single.skills, ['subagent:Reviewer'])
      assert.equal(single.steps[0].kind, 'lint')
      assert.deepEqual(single.writes, [{ kind: 'memory', target: 'MEMORY.md' }])
      assert.equal(batch.writes, undefined)
      assert.deepEqual(worker.skills, ['mcp:codegraph'])
      assert.deepEqual(worker.writes, [{ kind: 'context', target: 'AGENTS.md' }])
      assert.ok(!/private|Users|--token|orca skills/.test(JSON.stringify(whole)))
      agent.exec(
        "ALTER TABLE journal_items ADD COLUMN context_clear INTEGER DEFAULT 0; UPDATE journal_items SET context_clear=1 WHERE item_id='turn_in'"
      )
      const callsOnly = windowWorkflow(studio, { sid: 'separate', homeChat: false })!
      const partial = await data.graph(callsOnly.id, callsOnly)
      assert.deepEqual(partial.log?.calls.map((c) => c.at - t0), [8000])
      assert.equal(partial.log?.sessions[0].rounds.length, 0)
      const standalone = windowWorkflow(studio, { sid: 'blank', homeChat: false, title: 'Empty chat' })!
      const empty = await data.graph(standalone.id, standalone)
      assert.deepEqual(empty.log?.sessions.map((s) => [s.title, s.rounds.length]), [['Empty chat', 0]])
      assert.equal(empty.log?.calls.length, 0)
      for (const sid of ['unowned', 'remote', 'absent']) {
        const bad = windowWorkflow(studio, { sid, homeChat: false })!
        await assert.rejects(data.graph(bad.id, bad), /Unavailable/)
      }
      await assert.rejects(data.graph(home.id, standalone), /Unavailable/)
      const graph = await data.graph('chosen'),
        log = graph.log!
      assert.deepEqual(
        log.sessions.map((s) => [s.title, s.creator, s.current, s.rounds.length]),
        [
          ['Planning', true, false, 3],
          ['Delivery', false, true, 1]
        ]
      )
      assert.equal(graph.turns?.length, 0)
      assert.deepEqual(
        log.calls.map((c) => c.at - t0),
        [1000, 2000, 3000, 10000, 22000, 24000]
      )
      assert.equal(log.calls[0].end, t0 + 16000)
      assert.equal(log.calls[1].end, t0 + 10000)
      assert.equal(log.calls[2].parentCall, 0)
      assert.equal(log.calls[3].kind, 'dispatch')
      assert.deepEqual(log.calls[3].processing, [
        { start: t0 + 18000, end: t0 + 19000 },
        { start: t0 + 22000, end: t0 + 27000 }
      ])
      assert.equal(log.calls[4].batched, true)
      assert.equal(log.calls[4].processing, undefined)
      assert.equal(log.calls[5].scope, 'other')
      assert.equal(log.calls[5].item, 2)
      assert.deepEqual(log.calls[0].sourceTurn, [0, 1])
      assert.equal(log.sessions[0].rounds[1].contextCleared, true)
      const times = callTiming(log.calls)
      assert.deepEqual(times[0].parallel, [])
      assert.deepEqual(times[0].nested, [1, 2])
      assert.deepEqual(times[1].parallel, [2])
      assert.ok(
        !/msg_|first prompt|second prompt|second reply|do not read|Task description|Verified/.test(
          JSON.stringify(log)
        )
      )
      const read = (i: number, side: 'prompt' | 'reply') => sessionReaders(graph)!.get(log.calls[i][side]!)!()
      assert.equal((await read(0, 'prompt')).body, 'first prompt')
      assert.equal((await read(1, 'prompt')).body, 'second prompt')
      assert.equal((await read(1, 'reply')).body, 'second reply')
      assert.equal((await read(3, 'prompt')).body, 'Task description')
      assert.equal((await read(3, 'reply')).body, 'Verified')
      assert.equal((await read(4, 'prompt')).state, 'unavailable')
      // A retained message ID in two different rounds is not enough to
      // identify which turn the answer woke. Epoch transitions also clear context.
      agent.exec(`UPDATE journal_items SET epoch=2 WHERE item_id IN ('later','turn_later');
        UPDATE journal_items SET payload_json=json_set(payload_json,
          '$.body.from.orchestration.messages',json('[{"messageId":"msg_answer"}]')) WHERE item_id='before';
        UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.contextUsage',
          json('{"window":{"tokens":1000},"used":{"usage":{"inputTokens":1}}}')) WHERE item_id='turn_before';
        UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.contextUsage',
          json('{"window":{"tokens":10},"used":{"usage":{"inputTokens":11}}}')) WHERE item_id='turn_later'`)
      const more = agent.prepare('INSERT INTO journal_items VALUES (?,?,?,?,?,?,0,?,0)')
      const appendAction = (kind: string, body: object) =>
        more.run('first', 'extra' + ++seq, 2, seq, kind, '', JSON.stringify({ body }))
      appendAction('status', { automationResult: { text: 'private result' } })
      for (let i = 0; i < 20; i++) {
        appendAction('tool-call', { name: 'Tool' + i + '/run' })
        appendAction('diff', { path: '/private/' + i + '.ts' })
      }
      const extra = await data.graph(home.id, home)
      const turns = extra.log!.sessions[0].rounds
      assert.equal(extra.log!.calls[1].replyTurn, undefined)
      assert.equal(turns[0].contextPct, 1)
      assert.equal(turns[2].contextPct, 100)
      assert.equal(turns[2].contextCleared, true)
      assert.equal(turns[2].wake, 'automation')
      assert.equal(turns[2].writes?.length, 12)
      assert.equal(turns[2].skills?.length, 12)
      assert.equal(turns[2].steps?.length, 16)
      assert.ok(!JSON.stringify(extra).includes('private'))
    } finally {
      agent.close()
      orch.close()
      bot.close()
    }
  })
})

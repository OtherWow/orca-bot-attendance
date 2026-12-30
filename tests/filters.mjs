import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { deflateRawSync } from 'node:zlib'
import { findChrome, refreshPanel } from './chrome.mjs'
import { chromium } from '../.dev/node_modules/playwright-core/index.mjs'
import { empty } from '../src/model.ts'

// Synthetic snapshots only. The mock storage belongs to this browser context.
const now = Date.parse('2026-12-16T14:00:00+08:00')
const bot = (host, name) => ({
  id: host + '/' + name,
  host,
  name,
  workspace: 'test',
  agent: 'codex',
  ok: true
})
const local = bot('local', 'Dev Local')
const peer = ['Dev Z', 'Dev A', 'Other', 'Dev Idle', 'Dev Outside'].map((name) => bot('peer', name))
const session = (bot, group, state, minutes) => ({
  bot: bot.id,
  sid: bot.name,
  group,
  state,
  at: now - minutes * 60000,
  since: now - minutes * 60000,
  seen: now,
  lost: false,
  outcome: ''
})
const pending = {
  ...empty(),
  at: now,
  peerPending: true,
  bots: [local],
  groups: [{ id: 'home', name: '本机组', host: 'local', members: [local.id], complete: true }],
  sessions: [session(local, 'home', 'waiting', 5)]
}
const book = {
  ...pending,
  peerPending: false,
  native: true,
  hostNames: { peer: 'Orchid' },
  localAt: now,
  remoteAt: now,
  localWarnings: ['本机群成员名册未同步', '共同提示'],
  remoteWarnings: ['配对主机未覆盖', '共同提示'],
  warnings: ['本机群成员名册未同步', '配对主机未覆盖', '共同提示', '同步异常，等待重试'],
  bots: [local, ...peer],
  groups: [
    ...pending.groups,
    { id: 'team', name: '配对组', host: 'peer', members: peer.slice(0, 4).map((b) => b.id), complete: true },
    { id: 'partial', name: '这是一个非常非常长的多成员协作群组名称测试', host: 'peer', members: [], complete: false }
  ],
  sessions: [
    ...pending.sessions,
    session(peer[0], 'team', 'working', 30),
    session(peer[1], 'team', 'working', 10),
    session(peer[2], 'team', 'working', 20),
    session(peer[4], '', 'working', 15)
  ]
}
const pack = (data) => deflateRawSync(JSON.stringify(data)).toString('base64')
const defaults = { search: '', folder: '', group: '', host: '', state: 'all', sort: 'state' }
const team = { search: 'dev', folder: '', group: 'team', host: 'peer', state: 'working', sort: 'name' }
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--disable-background-networking', '--disable-component-update']
})
try {
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.clock.setFixedTime(new Date(now))
  page.setDefaultTimeout(3500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await context.route('**/*', async (route) => {
    const f = new URL(route.request().url()).pathname.slice(1)
    if (!['panel.html', 'panel.css', 'panel.ts', 'model.ts', 'timeline.ts', 'topology.ts', 'i18n.ts', 'locales.ts'].includes(f))
      return route.abort()
    const text = await readFile('src/' + f, 'utf8')
    return route.fulfill({
      contentType: f.endsWith('.ts') ? 'text/javascript' : f.endsWith('css') ? 'text/css' : 'text/html',
      body: f.endsWith('.ts') ? stripTypeScriptTypes(text) : text
    })
  })
  await context.addInitScript(
    ({ full, pending }) => {
      const mode = sessionStorage.getItem('mode')
      sessionStorage.removeItem('mode')
      const mock = {
        writes: [],
        rangeWrites: [],
        jumpCalls: [],
        releases: [],
        releaseCalls: [],
        releaseState(next) {
          return { current: '1.7.1', version: '1.7.2', notes: '', ...next }
        },
        partial: mode === 'pending',
        hold(action) {
          mock[action] = new Promise((resolve) => (mock.resume = resolve))
        },
        change(value) {
          localStorage.setItem('panel.filters', JSON.stringify(value))
          mock.notify({ key: 'panel.filters' })
        }
      }
      window.mock = mock
      if (['read', 'snapshot', 'rangeRead', 'panel.showOverviewBoard', 'panel.showTimeline'].includes(mode))
        mock.hold(mode)
      window.orca = {
        locale: sessionStorage.getItem('initialLocale') ?? 'zh-Hans',
        document: location.search === '?editor' ? { onDidChange: (listener) => listener() } : undefined,
        storage: {
          async get(key) {
            const value = JSON.parse(localStorage.getItem(key))
            if (mode === key) await mock[mode]
            if (key === 'panel.filters' && mock.read) await mock.read
            if (key === 'timeline.range' && mock.rangeRead) await mock.rangeRead
            return value
          },
          async set(key, value) {
            if (key === 'timeline.range') mock.rangeWrites.push(value)
            if (key === 'panel.filters') mock.writes.push(value)
            if (mock.write) await mock.write
            if (key === 'panel.filters' && mock.failSearch === value.search)
              throw Error('storage unavailable')
            if (key === 'timeline.range' && mock.failRange === value) throw Error('storage unavailable')
            localStorage.setItem(key, JSON.stringify(value))
            if (!mock.silent) mock.notify({ key })
          },
          onDidChange(listener) {
            mock.notify = listener
            window.addEventListener('storage', ({ key }) => listener({ key }))
          }
        },
        plugin: {
          on(name, listener) {
            if (name === 'attendance.update') mock.update = listener
            if (name === 'attendance.release.changed') mock.releaseChanged = listener
          },
          async request(name, opts) {
            if (name === 'attendance.jump') {
              // Ensure payload is strict JSON (no undefined property values) as Orca host requires.
              for (const [k, v] of Object.entries(opts || {})) {
                if (v === undefined) throw Object.assign(Error('invalid_params: ' + k), { code: 'invalid_params' })
              }
              mock.jumpCalls.push(opts)
              return mock.jumpResult ?? { ok: true }
            }
            if (name === 'attendance.release') {
              mock.releaseCalls.push(opts.action)
              const next = mock.releases.shift()
              if (!next) throw Error('unexpected update request')
              if (mock.release) await mock.release
              return mock.releaseState(next)
            }
            if (name !== 'attendance.snapshot') throw Error('unexpected request')
            if (mock.snapshot) await mock.snapshot
            if ('payload' in mock) return mock.payload
            return mock.partial ? pending : full
          }
        }
      }
      sessionStorage.removeItem('initialLocale')
    },
    { full: pack(book), pending: pack(pending) }
  )

  const rows = page.locator('.member[data-bot]')
  const ready = () => page.locator('#host option[value="peer"]').waitFor({ state: 'attached' })
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('panel.filters')))
  const change = (value) => page.evaluate((v) => window.mock.change(v), value)
  const resume = () => page.evaluate(() => window.mock.resume())
  async function check(expected) {
    const controls = await page
      .locator('#filters input, #filters select')
      .evaluateAll((els) => Object.fromEntries(els.map((el) => [el.id, el.value])))
    assert.deepEqual(controls, expected)
    const selected = Object.keys(defaults).some((key) => expected[key] !== defaults[key])
    assert.equal(await page.locator('#filter.selected').count(), selected ? 1 : 0)
    assert.equal(await page.isVisible('#clearFilters'), selected)
  }
  async function checkTeam() {
    await page.locator('#board[aria-label="配对组 · 今日工作时段"]').waitFor()
    await check(team)
    assert.deepEqual(await rows.evaluateAll((els) => els.map((e) => e.dataset.bot)), [peer[1].id, peer[0].id])
    assert.deepEqual(await saved(), team)
  }
  async function reload(mode = '') {
    await page.evaluate((value) => sessionStorage.setItem('mode', value), mode)
    await page.reload()
    assert.equal(await page.isHidden('#filters'), true)
    if (mode !== 'snapshot' && mode !== 'pending') await ready()
  }
  async function checkRanges() {
    const click = (value) => page.click('[data-range="' + value + '"]')
    const savedRange = () => page.evaluate(() => JSON.parse(localStorage.getItem('timeline.range')))
    const writes = () => page.evaluate(() => window.mock.rangeWrites)
    const selected = async (expected) => {
      const pressed = await page
        .locator('[data-range][aria-pressed="true"]')
        .evaluateAll((buttons) => buttons.map((b) => b.dataset.range))
      assert.deepEqual(pressed, [expected])
    }
    const notify = (value) =>
      page.evaluate((next) => {
        localStorage.setItem('timeline.range', JSON.stringify(next))
        window.mock.notify({ key: 'timeline.range' })
      }, value)

    await selected('day')
    for (const value of ['work', '3', '6', 'day']) {
      await click(value)
      await selected(value)
      assert.equal(await savedRange(), value)
      await reload()
      await selected(value)
      assert.deepEqual(await writes(), [], 'restoring the range must not write it back')
    }

    await notify('3')
    await selected('3')
    await page.click('#zoom')
    const offset = await page.locator('#viewport').evaluate((v) => {
      v.scrollLeft = 120
      return v.scrollLeft
    })
    assert.ok(offset > 0)
    await notify('3')
    assert.equal(await page.innerText('#zoom'), '2×')
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await selected('3')
    assert.equal(await page.innerText('#zoom'), '2×')
    assert.equal(await page.locator('#viewport').evaluate((v) => v.scrollLeft), offset)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true })
      localStorage.setItem('timeline.range', JSON.stringify('6'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await selected('3')
    await page.evaluate(() => {
      delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await selected('6')
    assert.equal(await page.innerText('#zoom'), '1×')
    for (const bad of [null, 42, ['work'], 'invalid', '__proto__']) {
      await notify('work')
      await selected('work')
      await notify(bad)
      await selected('day')
    }
    assert.deepEqual(await writes(), [], 'external changes must not echo back to storage')

    // Hold a stale startup read, then let the user choose a new range.
    await notify('work')
    await reload('rangeRead')
    await selected('day')
    await page.evaluate(() => (window.mock.silent = true))
    await click('6')
    await resume()
    await selected('6')
    assert.equal(await savedRange(), '6')

    await page.evaluate(() => {
      window.mock.silent = false
      window.mock.hold('write')
    })
    for (const value of ['work', 'day', '3']) await click(value)
    await selected('3')
    assert.deepEqual(await writes(), ['6', 'work'])
    await resume()
    assert.deepEqual(await writes(), ['6', 'work', '3'])
    assert.equal(await savedRange(), '3')
    await selected('3')

    // The previous successful write's notification must not revert a failed edit.
    await page.evaluate(() => {
      window.mock.hold('write')
      window.mock.failRange = '6'
    })
    await click('work')
    await click('6')
    await resume()
    await page.locator('#toast').waitFor()
    assert.equal(await page.innerText('#toast'), '本次已切换，时间范围未能保存')
    assert.equal(await savedRange(), 'work')
    await selected('6')
    await click('day')
    assert.equal(await savedRange(), 'day')
    await reload()
    console.log('PASS range persistence, sync, zoom preservation, validation, races and write recovery')
  }
  await page.goto('https://attendance.invalid/panel.html')
  assert.equal(await page.innerText('footer #version'), 'v1.7.1')
  assert.equal(await page.locator('[data-view], #list, #blocked, #state option[value="waiting"]').count(), 0)
  assert.ok(await page.isHidden('#upgrade'))
  assert.deepEqual(await page.evaluate(() => window.mock.releaseCalls), [])
  await ready()
  await check(defaults)
  await checkRanges()
  async function refreshSnapshot(payload) {
    await page.evaluate((value) => {
      window.mock.payload = value
    }, payload)
    await refreshPanel(page)
  }
  async function checkSync(expectedLate) {
    assert.equal(await page.locator('#notice').count(), 0)
    const wasOpen = await page.isVisible('#filters')
    if (!wasOpen) await page.click('#filter')
    const late = await page.locator('#localSync:visible, #peerSync:visible').evaluateAll((stamps) =>
      Object.fromEntries(stamps.map((el) => [el.id, el.classList.contains('late')]))
    )
    assert.deepEqual(late, expectedLate)
    if (!wasOpen) await page.click('#filter')
    const { space, gap } = await page.evaluate(() => {
      const rect = (s) => document.querySelector(s).getBoundingClientRect()
      return {
        space: rect('#board').top - rect('#overviewBoard').bottom,
        gap: parseFloat(getComputedStyle(document.querySelector('main')).rowGap)
      }
    })
    assert.equal(space, gap)
  }
  async function checkFolders() {
    const member = bot('local', 'Amber')
    const outside = bot('local', 'Blue')
    const remote = { ...bot('runtime:env', 'Cyan'), id: 'runtime:env/folder:cyan', botId: 'c' }
    const review = { id: 'local/review', name: 'Review', host: 'local', members: [member.id], complete: true }
    const first = {
      id: 'first',
      name: 'Delta <QA> & "Ops"',
      color: '#3b82f6',
      folded: true,
      keys: [local.id, review.id]
    }
    const second = { id: 'second', name: 'Atlas', color: '#AbC', keys: [member.id, 'runtime:env/c'] }
    const blank = { id: 'blank', name: 'Empty', keys: [] }
    const data = {
      ...empty(),
      at: now,
      bots: [local, member, outside, remote],
      groups: [review],
      sessions: [session(local, '', 'working', 10)],
      folders: [first, blank, second],
      needsYou: [
        { uid: 'test', number: 1, bot: local.id, group: '', chatId: 'c', start: now - 60000, end: 0 }
      ],
      unreadReplies: [{ key: 'reply', bot: local.id, group: '', sid: 'c', end: now - 60000, ackAt: 0 }]
    }
    const ids = () => rows.evaluateAll((els) => els.map((b) => b.dataset.bot))
    const sections = () =>
      page.locator('.folder-track button').evaluateAll((els) => els.map((b) => b.dataset.folderToggle))
    const savedGrouping = () => page.evaluate(() => JSON.parse(localStorage.getItem('panel.groupByFolder')))
    const select = (id) => page.selectOption('#folder', id)
    const expectHidden = async () => {
      assert.ok(await page.isVisible('#filters'))
      assert.ok(await page.isHidden('#folderFilter'))
      assert.ok(await page.isHidden('#groupByFolder'))
      assert.equal(await page.locator('.folder-track').count(), 0)
    }
    await page.click('#filter')
    await expectHidden()
    await refreshSnapshot(pack({ ...data, folders: [] }))
    await expectHidden()
    await refreshSnapshot(pack(data))
    assert.ok(await page.isVisible('#folderFilter'))
    assert.ok(await page.isVisible('#groupByFolder'))
    assert.equal(await page.getAttribute('#groupByFolder', 'aria-checked'), 'false')
    assert.deepEqual(
      await page.locator('#folder option').evaluateAll((opts) => opts.map((o) => [o.value, o.text])),
      [
        ['', '全部'],
        ['first', first.name + ' · 2 个 Bot'],
        ['blank', 'Empty · 0 个 Bot'],
        ['second', 'Atlas · 2 个 Bot'],
        ['__ungrouped__', '未分组 · 1 个 Bot']
      ]
    )
    await select('first')
    await check({ ...defaults, folder: 'first' })
    assert.deepEqual(await ids(), [local.id, member.id])
    assert.equal(await page.getAttribute('#board', 'aria-label'), first.name + ' · 今日工作时段')
    assert.ok(await page.isVisible('#needsPill'))
    assert.ok(await page.isVisible('#unreadPill'))
    await page.selectOption('#group', review.id)
    assert.deepEqual(await ids(), [member.id])
    assert.equal(await page.getAttribute('#board', 'aria-label'), 'Review · 今日工作时段')
    await page.selectOption('#group', '')
    await page.selectOption('#host', 'local')
    assert.equal(await page.textContent('#folder option[value="second"]'), 'Atlas · 1 个 Bot')
    await page.selectOption('#host', remote.host)
    assert.equal(await page.locator('#folder option[value="__ungrouped__"]').count(), 0)
    assert.equal(await page.textContent('#folder option[value="first"]'), first.name + ' · 0 个 Bot')
    assert.deepEqual(await ids(), [])
    await select('second')
    assert.deepEqual(await ids(), [remote.id])
    await page.selectOption('#host', '')
    await select('__ungrouped__')
    assert.deepEqual(await ids(), [outside.id])
    assert.equal(await page.getAttribute('#board', 'aria-label'), '未分组 · 今日工作时段')
    await select('blank')
    assert.deepEqual(await ids(), [])
    assert.ok(await page.isVisible('#empty'))
    assert.equal(await page.innerText('#needsPill'), '等我确认 0')
    assert.equal(await page.innerText('#unreadPill'), '已答复待看 0')
    assert.equal(await page.locator('.needs-you-track').count(), 0)
    await page.click('#reset')
    assert.deepEqual(await saved(), defaults)
    await page.fill('#search', 'delta')
    assert.deepEqual(await ids(), [local.id, member.id])
    await rows.last().click()
    assert.equal(await page.locator('dialog[open]').count(), 0)
    assert.deepEqual(await ids(), [local.id, member.id])
    await page.click('#clearFilters')
    await select('first')
    await page.click('#groupByFolder')
    assert.equal(await savedGrouping(), true)
    assert.deepEqual(await sections(), [], 'a single selected folder stays flat')
    assert.deepEqual(await saved(), { ...defaults, folder: 'first' })
    await reload()
    await refreshSnapshot(pack(data))
    await page.click('#filter')
    await check({ ...defaults, folder: 'first' })
    assert.equal(await page.getAttribute('#groupByFolder', 'aria-checked'), 'true')
    assert.deepEqual(await ids(), [local.id, member.id])
    await page.click('#clearFilters')
    assert.deepEqual(await saved(), defaults)
    assert.deepEqual(await sections(), ['first', 'second', '__ungrouped__'])
    assert.deepEqual(await ids(), [local.id, member.id, remote.id, outside.id])
    const firstButton = page.locator('[data-folder-toggle="first"]')
    assert.equal(await firstButton.getAttribute('aria-expanded'), 'true')
    assert.equal(await firstButton.locator('span').innerText(), first.name)
    assert.equal(
      await firstButton.locator('.folder-dot').evaluate((e) => e.style.getPropertyValue('--folder-color')),
      first.color
    )
    await firstButton.click()
    assert.equal(await firstButton.getAttribute('aria-expanded'), 'false')
    assert.deepEqual(await ids(), [member.id, remote.id, outside.id])
    await firstButton.press('Enter')
    assert.equal(await firstButton.getAttribute('aria-expanded'), 'true')
    await page.locator('[data-folder-toggle="second"]').click()
    assert.deepEqual(await ids(), [local.id, outside.id])
    await page.locator('[data-folder-toggle="second"]').click()
    await page.selectOption('#state', 'working')
    assert.deepEqual(await sections(), ['first'])
    await page.selectOption('#state', 'all')
    await page.fill('#search', 'atlas')
    assert.deepEqual(await sections(), ['second'])
    await page.click('#clearFilters')

    const renamed = { ...first, name: 'Long folder '.repeat(8), color: 'red;background:url(test)' }
    await refreshSnapshot(pack({ ...data, folders: [second, renamed] }))
    assert.deepEqual(await sections(), ['second', 'first', '__ungrouped__'])
    assert.equal(await firstButton.locator('.folder-dot').count(), 0)
    assert.equal(await firstButton.locator('span').textContent(), renamed.name)
    for (const [locale, light, switchLabel, rest] of [
      ['en', false, 'Group by folder', 'Ungrouped'],
      ['zh-Hant', true, '依資料夾分組', '未分組'],
      ['zh-Hans', false, '按文件夹分组', '未分组']
    ]) {
      await page.evaluate(
        ({ locale, light }) => {
          window.orca.locale = locale
          document.documentElement.classList.toggle('light', light)
          document.dispatchEvent(new Event('visibilitychange'))
        },
        { locale, light }
      )
      assert.equal(await page.innerText('#groupByFolder'), switchLabel)
      assert.equal(await page.innerText('[data-folder-toggle="__ungrouped__"] span'), rest)
      for (const width of [320, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        // The fixed clock can run animation frames before Chromium delivers the resize.
        // Wait for the 1× ruler to use the new viewport, then check overflow independently.
        await page.waitForFunction((expectedWidth) => {
          const view = document.getElementById('viewport')
          const chart = document.getElementById('chart')
          const gutter = view.clientWidth < 510 ? 9 : 16
          return innerWidth === expectedWidth && chart.offsetWidth === view.clientWidth - gutter
        }, width)
        const problems = await page.evaluate(() => {
          const selectors =
            'html, header, #filters, #folderFilter, .switches, #viewport, .folder-member, .folder-row-btn'
          return [...document.querySelectorAll(selectors)]
            .filter((el) => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth)
            .map((el) => el.id || el.className || el.tagName)
        })
        assert.deepEqual(problems, [], locale + ' folder layout at ' + width)
        const aligned = await page.evaluate(() => {
          const x = (el) => el.getBoundingClientRect().left
          const tracks = [...document.querySelectorAll('.folder-track')]
          const ticks = (track) => [...track.querySelectorAll('.grid')].map(x).join(',')
          const bot = document.querySelector('.member[data-bot]').parentElement
          return tracks.every(
            (track) =>
              x(track.querySelector('.needle')) === x(bot.querySelector('.needle')) &&
              ticks(track) === ticks(bot)
          )
        })
        assert.ok(aligned)
      }
    }
    await page.locator('[data-folder-toggle="__ungrouped__"]').click()
    await page.locator('.folder-track .rail').last().hover()
    assert.ok(await page.isVisible('#probe time'))
    assert.ok(
      await page.evaluate(() => {
        const bottom = (s) => document.querySelector(s).getBoundingClientRect().bottom
        return Math.abs(bottom('#probe') - bottom('#chart .track:last-child')) < 1
      })
    )
    await page.click('#groupByFolder')
    assert.equal(await savedGrouping(), false)
    assert.deepEqual(await sections(), [])
    assert.deepEqual(await ids(), [local.id, member.id, outside.id, remote.id])
    await change({ ...defaults, folder: 'second' })
    assert.deepEqual(await ids(), [member.id, remote.id])
    await change(defaults)
    await page.evaluate(() => {
      localStorage.setItem('panel.groupByFolder', 'true')
      window.mock.notify({ key: 'panel.groupByFolder' })
    })
    assert.deepEqual(await sections(), ['second', 'first', '__ungrouped__'])
    await refreshSnapshot(pack({ ...data, folders: [] }))
    await expectHidden()
    assert.equal(await rows.count(), data.bots.length)
    await page.evaluate(() => localStorage.removeItem('panel.groupByFolder'))
    await reload()
    await check(defaults)
    console.log(
      'PASS folder scope, empty pills, search, badges, grouping, collapse, persistence, sync and layout'
    )
  }
  await checkFolders()
  const healthy = pack({ ...book, warnings: [], localWarnings: [], remoteWarnings: [] })
  await refreshSnapshot(healthy)
  await checkSync({ localSync: false, peerSync: false })
  const lastGoodRows = await rows.evaluateAll((els) => els.map((el) => el.dataset.bot))
  const oversized = pack({ ...pending, padding: '大'.repeat(700_000) })
  assert.ok(oversized.length < 10_000)
  await refreshSnapshot(oversized)
  await checkSync({ localSync: true, peerSync: true })
  assert.equal(await rows.count(), book.bots.length, 'oversized snapshot must preserve the last good view')
  assert.deepEqual(await rows.evaluateAll((els) => els.map((el) => el.dataset.bot)), lastGoodRows)
  assert.deepEqual(errors, [])

  // An offline panel can read a pre-upgrade snapshot directly, bypassing the worker.
  const cached = pack({
    ...book,
    localAt: now - 1000,
    history: Array.from({ length: 1800 }, (_, i) => {
      const end = now - i * 60000
      return { bot: local.id, sid: 'h' + i, group: '', start: end - 30000, end, until: end, result: 'done' }
    }),
    warnings: ['本机轮次记录已截断', '仅保留最近 1,800 条记录']
  })
  await page.evaluate((v) => localStorage.setItem('attendance.v1', JSON.stringify(v)), cached)
  await refreshSnapshot(oversized)
  await checkSync({ localSync: true, peerSync: true })
  assert.equal(await page.textContent('#updated'), '13:59:59', 'offline fallback must load the cached snapshot')
  assert.equal(await rows.count(), book.bots.length)
  await page.evaluate(() => localStorage.removeItem('attendance.v1'))

  const end = now - 600_000
  const unusual = {
    ...pending,
    sessions: [],
    history: [{ bot: local.id, sid: 'test', group: 'home', start: 0, end, until: end, result: 'constructor' }],
    padding: ''
  }
  unusual.padding = 'x'.repeat(2_000_000 - Buffer.byteLength(JSON.stringify(unusual)))
  await refreshSnapshot(pack(unusual))
  assert.equal(await rows.count(), 1, 'a snapshot exactly at the byte limit must load')
  await checkSync({ localSync: false })
  assert.equal(await page.innerText('#count'), '1 个 Bot')
  await page.click('#incomplete')
  assert.equal(await page.locator('#detail .event-top').getByText('已结束', { exact: true }).count(), 1)
  assert.doesNotMatch(await page.innerText('#detail'), /function Object|native code/)
  await page.click('#close')
  for (const invalid of [
    pack(book) + ' '.repeat(3_000_001),
    pack({ ...book, folders: {} }),
    pack({ ...book, groups: null }),
    pack({ ...book, sessions: {} }),
    pack({ ...book, warnings: false })
  ]) {
    await refreshSnapshot(invalid)
    await checkSync({ localSync: true })
    assert.equal(await rows.count(), 1)
    assert.equal(await rows.first().getAttribute('data-bot'), local.id)
  }
  await refreshSnapshot(healthy)
  await checkSync({ localSync: false, peerSync: false })
  await refreshSnapshot(pack(book))
  await checkSync({ localSync: true, peerSync: true })
  assert.deepEqual(errors, [])
  assert.equal(await rows.count(), book.bots.length)
  assert.equal(await page.innerText('#count'), book.bots.length + ' 个 Bot')
  assert.ok(await page.isHidden('#empty'))
  console.log('PASS snapshot size and shape limits, recovery and safe record labels')
  assert.equal(await page.textContent('#host option[value="peer"]'), '配对 · Orchid')
  await page.click('#filter')
  await page.fill('#search', 'orchid')
  assert.equal(await rows.count(), peer.length)
  assert.equal(await page.locator('.member[data-bot^="local/"]').count(), 0)
  await page.click('#clearFilters')
  await check(defaults)
  assert.equal(await page.isVisible('#filters'), true)
  await page.selectOption('#sort', 'name')
  await check({ ...defaults, sort: 'name' })
  await page.click('#filter')

  async function checkContrast(locator, interactive = true) {
    for (const hover of interactive ? [false, true] : [false]) {
      if (hover) await locator.hover()
      else if (interactive) await page.mouse.move(0, 0)
      const ratio = await locator.evaluate((button) => {
        const luminance = (rgb) => {
          const [r, g, b] = rgb.match(/\d+/g).map((c) => {
            const v = Number(c) / 255
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        }
        const icon = button.querySelector('svg')
        const fg = luminance(icon ? getComputedStyle(icon).stroke : getComputedStyle(button).color)
        let surface = button
        while (surface.parentElement && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)')
          surface = surface.parentElement
        const bg = luminance(getComputedStyle(surface).backgroundColor)
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)
      })
      assert.ok(ratio >= 4.5, locator + ' contrast ' + ratio)
    }
  }

  async function checkUpdateDialog() {
    const dialog = page.getByRole('dialog', { name: '工作面板更新' })
    const bar = dialog.getByRole('progressbar', { name: '更新进度' })
    const elapsed = () => page.textContent('#updateElapsed')
    const shimmer = () =>
      page.locator('#updateFill').evaluate((el) => getComputedStyle(el, '::after').animationName)
    async function checkProgress(value, step, time, done = false) {
      const selector = done ? '#updateProgress.done:not(.busy)' : '#updateProgress.busy:not(.done)'
      assert.ok(await page.isVisible(selector))
      assert.equal(await bar.getAttribute('aria-valuenow'), String(value))
      assert.equal(await bar.getAttribute('aria-valuetext'), value + '% · ' + step)
      assert.equal(await page.locator('#updateFill').evaluate((el) => el.style.width), value + '%')
      assert.equal(await page.innerText('#updateStep'), step)
      assert.equal(await elapsed(), time)
      assert.equal(await shimmer(), done ? 'none' : 'updateShimmer')
    }
    async function checkHidden() {
      assert.ok(await page.isHidden('#updateProgress'))
      assert.equal(await page.locator('#updateProgress.busy, #updateProgress.done').count(), 0)
      assert.equal(await elapsed(), '')
    }
    async function checkLayout(showProgress) {
      for (const light of [false, true]) {
        await page.evaluate((on) => document.documentElement.classList.toggle('light', on), light)
        for (const width of widths) {
          await page.setViewportSize({ width, height: 800 })
          const overflow = await dialog.evaluate((el) => {
            const nodes = el.querySelectorAll(
              'section, #updateProgress, .update-progress-meta, #updateStep, #updateElapsed'
            )
            return [el, ...nodes]
              .filter((node) => {
                const r = node.getBoundingClientRect()
                return r.left < 0 || r.right > innerWidth || node.scrollWidth > node.clientWidth
              })
              .map((node) => node.id || node.className || node.tagName)
          })
          assert.deepEqual(overflow, [], 'dialog overflow at ' + width)
          if (showProgress) {
            assert.ok(await page.isVisible('#updateProgress'))
            await checkContrast(page.locator('#updateStep'), false)
            await checkContrast(page.locator('#updateElapsed'), false)
          }
        }
        if (showProgress) await checkContrast(page.locator('#getRelease'), false)
        else await checkContrast(page.locator('#applyRelease'))
      }
    }
    const calls = () => page.evaluate(() => window.mock.releaseCalls)
    const queue = (...states) => page.evaluate((values) => window.mock.releases.push(...values), states)
    const resumeRelease = () =>
      page.evaluate(() => {
        window.mock.resume()
        delete window.mock.release
      })
    const push = async (state) => {
      const message = await page.evaluate((value) => {
        window.mock.releaseChanged(window.mock.releaseState(value))
        return document.getElementById('updateMessage').textContent
      }, state)
      assert.equal(message, state.message, 'the panel must render the event synchronously')
    }
    assert.deepEqual(await calls(), [])
    await page.click('#filter')
    await page.clock.setSystemTime(new Date(now))
    await page.clock.pauseAt(new Date(now + 1000))
    await page.evaluate(() => window.mock.hold('release'))
    await queue(
      { stage: 'checking', message: '正在检查更新…' },
      { stage: 'installing', message: '正在通过 Orca 安装更新…' }
    )
    await page.click('#updates')
    await dialog.waitFor()
    assert.ok(await page.isHidden('#probe'))
    assert.equal(await page.innerText('#currentVersion'), '当前版本 v1.7.1')
    assert.equal(await page.innerText('#updateMessage'), '正在检查更新…')
    assert.ok(await page.isDisabled('#getRelease'))
    assert.ok(await page.isHidden('#applyRelease'))
    await checkProgress(35, '正在查询 GitHub 版本标签', '已用 0 秒')
    await push({ stage: 'checking', message: '正在检查更新…' })
    await page.clock.runFor(1000)
    await checkProgress(35, '正在查询 GitHub 版本标签', '已用 1 秒')
    const gitStep = '网络接口受限，正在通过 Git 查询版本标签'
    await push({
      stage: 'checking',
      message: '正在检查更新…',
      phase: 'check-git',
      progress: 68,
      step: gitStep
    })
    await checkProgress(68, gitStep, '已用 1 秒')
    await push({ stage: 'available', message: '发现新版本 v1.7.2', notes: '通过 Orca 更新' })
    await checkHidden()
    await resumeRelease()
    assert.equal(await page.innerText('#updateMessage'), '发现新版本 v1.7.2', 'ignore a stale check reply')
    await page.locator('#applyRelease').waitFor()
    assert.equal(await page.innerText('#applyRelease'), '更新至 v1.7.2')
    assert.equal(await page.innerText('#releaseNotes'), '通过 Orca 更新')
    assert.ok(await page.isEnabled('#getRelease'))
    await checkLayout(false)
    assert.deepEqual(await calls(), ['check'])
    await page.evaluate(() => window.mock.hold('release'))
    await page.click('#applyRelease')
    assert.ok(await page.isHidden('#applyRelease'))
    assert.ok(await page.isDisabled('#getRelease'))
    assert.equal(await page.innerText('#updateMessage'), '正在通过 Orca 安装更新…')
    await checkProgress(25, '正在等待 Orca 完成更新', '已用 0 秒')
    await resumeRelease()
    await checkProgress(25, '正在等待 Orca 完成更新', '已用 0 秒')
    const startedAt = await page.evaluate(() => Date.now() - 59_000)
    const install = '正在通过 Orca 安装更新…'
    const refresh = '本地市场目录较旧，正在自动刷新社区目录（约 30–60 秒）…'
    const retry = '目录已刷新，正在通过 Orca 安装更新…'
    for (const [phase, progress, step, message, time] of [
      ['install-update', 25, '阶段 1 · 正在调用 Orca 拉取并安装更新', install, '已用 59 秒'],
      ['install-verify', 45, '阶段 1 · 正在核验当前已安装版本', install, '已用 59 秒'],
      ['refresh-catalog', 60, '阶段 2 · 正在刷新 Orca 社区目录（约 30–60 秒）', refresh, '已用 59 秒'],
      ['retry-update', 80, '阶段 3 · 目录已刷新，正在重新安装更新', retry, '已用 1 分 00 秒'],
      ['install-verify', 92, '阶段 3 · 正在核验更新后的版本', retry, '已用 1 分 00 秒']
    ]) {
      await push({ stage: 'installing', message, phase, progress, step, startedAt })
      await checkProgress(progress, step, time)
      if (phase === 'refresh-catalog') {
        await page.clock.runFor(1000)
        await checkProgress(progress, step, '已用 1 分 00 秒')
        await checkLayout(true)
        await page.emulateMedia({ reducedMotion: 'reduce' })
        assert.equal(await shimmer(), 'none')
        await page.emulateMedia({ reducedMotion: 'no-preference' })
      }
    }
    assert.ok(await page.isDisabled('#getRelease'))
    await page.clock.runFor(1000)
    await push({ stage: 'updated', current: '1.7.2', message: '已更新至 v1.7.2，等待面板重新加载' })
    await checkProgress(100, '更新已完成，等待 Orca 重载面板', '已用 1 分 01 秒', true)
    await page.locator('#getRelease:enabled').waitFor()
    assert.deepEqual(await calls(), ['check', 'install'])
    assert.equal(await page.innerText('#version'), 'v1.7.2')
    assert.equal(await page.innerText('#currentVersion'), '当前版本 v1.7.2')
    assert.equal(await page.innerText('#updateMessage'), '已更新至 v1.7.2，等待面板重新加载')
    await page.clock.runFor(3000)
    assert.equal(await elapsed(), '已用 1 分 01 秒', 'completion freezes elapsed time')
    assert.deepEqual(await calls(), ['check', 'install'], 'settled events must stop polling')

    for (const [stage, message, notes] of [
      ['manual', '新版本需要重新授权', '请在 Orca 中审核。'],
      ['latest', '当前已是最新版本', ''],
      ['failed', '检查更新失败，请检查网络后重试', '']
    ]) {
      await queue({ stage, message, notes, current: '1.7.2' })
      await page.click('#getRelease')
      await checkHidden()
      assert.equal(await page.innerText('#updateMessage'), message)
      assert.equal(await page.textContent('#releaseNotes'), notes)
      assert.ok(await page.isHidden('#applyRelease'))
      assert.ok(await page.isEnabled('#getRelease'))
    }
    assert.deepEqual((await calls()).slice(2), ['check', 'check', 'check'])
    // An empty request queue simulates a disconnected worker.
    await page.click('#getRelease')
    assert.equal(await page.innerText('#updateMessage'), '未连接到工作面板，请稍后重试')
    assert.ok(await page.isEnabled('#getRelease'))
    assert.ok(await page.isHidden('#applyRelease'))
    await checkHidden()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.ok(await page.isVisible('#filters'))
    await queue({ stage: 'checking', message: '正在检查更新…' })
    await page.click('#updates')
    await checkProgress(35, '正在查询 GitHub 版本标签', '已用 0 秒')
    await page.mouse.click(2, 2)
    await dialog.waitFor({ state: 'hidden' })
    const before = await calls()
    await page.evaluate(() =>
      window.mock.releaseChanged(
        window.mock.releaseState({
          stage: 'checking',
          current: '2.0.0',
          message: '正在检查更新…'
        })
      )
    )
    assert.equal(await page.innerText('#version'), 'v1.7.1', 'ignore pushes while closed')
    await page.clock.runFor(3000)
    assert.equal(await elapsed(), '已用 0 秒', 'closed dialog must stop the elapsed timer')
    assert.deepEqual(await calls(), before, 'closed dialog must stop polling')
    await queue(
      { stage: 'checking', message: '正在检查更新…' },
      { stage: 'latest', message: '当前已是最新版本' }
    )
    await page.click('#updates')
    await page.clock.runFor(1000)
    assert.deepEqual(await calls(), [...before, 'check'], 'no fast polling while waiting for a push')
    await page.clock.runFor(1000)
    await page.locator('#getRelease:enabled').waitFor()
    assert.deepEqual(await calls(), [...before, 'check', 'status'], 'missing events use the safety poll')
    assert.equal(await page.innerText('#updateMessage'), '当前已是最新版本')
    await checkHidden()
    await page.click('#dismissUpgrade')
    await dialog.waitFor({ state: 'hidden' })
    await page.clock.resume()
    await page.clock.setFixedTime(new Date(now))
    await page.click('#filter')
    console.log(
      'PASS update stages, elapsed time, push and poll recovery, close, IPC failure and contrast in both themes'
    )
  }

  const clear = page.getByRole('button', { name: '清除筛选条件' })
  const widths = [
    280, 300, 304, 320, 335, 390, 450, 499, 625, 650, 651, 673, 700, 768, 790, 791, 880, 1080, 1440
  ]
  for (const light of [false, true]) {
    await page.evaluate((on) => document.documentElement.classList.toggle('light', on), light)
    for (const open of [true, false]) {
      await page.click('#filter')
      assert.equal(await page.isVisible('#filters'), open)
      if (open) await page.selectOption('#host', 'peer')
      for (const width of [820, ...widths]) {
        await page.setViewportSize({ width, height: 800 })
        const overflow = await page.evaluate(() =>
          [
            'html',
            '.tools-right',
            '.fresh',
            '.filter-group',
            '#filters',
            '#reset',
            'footer',
            '.footer-meta',
            '#updates',
            '#version'
          ].filter((selector) => {
            const el = document.querySelector(selector)
            return el.scrollWidth > el.clientWidth
          })
        )
        assert.deepEqual(overflow, [], 'overflow at ' + width + 'px')
        if (open) {
          const { group, host, reset, filters } = await page.evaluate(() => {
            const rect = (id) => document.getElementById(id).getBoundingClientRect().toJSON()
            return { group: rect('group'), host: rect('host'), reset: rect('reset'), filters: rect('filters') }
          })
          if (width > 790) {
            assert.ok(group.width <= 96, 'group expanded to ' + group.width + 'px at ' + width + 'px')
            assert.ok(host.width <= 100, 'host expanded to ' + host.width + 'px at ' + width + 'px')
          }
          if (width === 820) {
            const centers = await page.locator('#filters > label:visible, #reset').evaluateAll((controls) =>
              controls.map((control) => {
                const { top, height } = control.getBoundingClientRect()
                return top + height / 2
              })
            )
            assert.equal(centers.length, 6)
            assert.ok(Math.max(...centers) - Math.min(...centers) <= 2, 'filters wrapped at 820px')
            await checkContrast(page.locator('#group'), false)
            await checkContrast(page.locator('#reset'))
          }
          assert.ok(reset.width < filters.width / 2, 'reset stretched at ' + width + 'px')
          assert.ok(Math.abs(reset.right - filters.right) <= 2, 'reset misaligned at ' + width + 'px')
        }
        assert.ok((await page.isVisible('#version')) && (await page.isVisible('#updates')))
        assert.ok(await clear.locator('svg').isVisible())
      }
      if (open) await page.selectOption('#host', '')
    }
    await checkContrast(clear)
    await checkContrast(page.locator('#version'))
    await checkContrast(page.locator('#updates'))
  }
  await checkUpdateDialog()
  await clear.click()
  await check(defaults)
  assert.deepEqual(await saved(), defaults)
  assert.equal(await page.isHidden('#filters'), true)
  await change(team)
  await clear.click()
  assert.equal(await page.isHidden('#filters'), true)
  await check(defaults)
  assert.deepEqual(await saved(), defaults)
  await reload()
  await check(defaults)
  console.log('PASS one-click filter clear, host labels, responsive layout and contrast in both themes')
  await page.click('#filter')
  await page.fill('#search', team.search)
  await page.selectOption('#host', team.host)
  assert.equal(await page.getAttribute('#board', 'aria-label'), '配对 · Orchid · 今日工作时段')
  await checkSync({ peerSync: true })
  assert.equal(await page.innerText('#count'), '4 / 5 个 Bot')
  await page.selectOption('#group', team.group)
  await page.selectOption('#state', team.state)
  assert.deepEqual(await saved(), { ...team, sort: 'state' })
  await page.selectOption('#sort', team.sort)
  await checkTeam()

  // Let each side win the startup race without relying on timer delays.
  await reload('snapshot')
  await check({ ...team, host: '', group: '' })
  assert.equal(await rows.count(), 0)
  await resume()
  await checkTeam()
  await reload('read')
  await check(defaults)
  assert.equal(await rows.count(), book.bots.length)
  await resume()
  await checkTeam()
  await reload('pending')
  await page.locator('#host option[value="local"]').waitFor({ state: 'attached' })
  await check({ ...team, host: '', group: '' })
  assert.deepEqual(await saved(), team)
  assert.deepEqual(await page.evaluate(() => window.mock.writes), [])
  await page.click('#filter')
  await page.selectOption('#sort', 'start')
  assert.deepEqual(await saved(), { ...team, sort: 'start' })
  await page.selectOption('#sort', team.sort)
  await page.click('#filter')
  await page.evaluate(() => {
    window.mock.partial = false
    window.mock.update()
  })
  await checkTeam()
  assert.deepEqual(await page.evaluate(() => window.mock.writes.map((v) => v.sort)), ['start', 'name'])

  // An ordinary redraw must leave the native dropdowns alone, even with a selection.
  await page.evaluate(() => {
    const value = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')
    window.mock.assignments = []
    for (const el of document.querySelectorAll('#host, #group')) {
      Object.defineProperty(el, 'value', {
        get: value.get,
        set(next) {
          window.mock.assignments.push(this.id)
          value.set.call(this, next)
        }
      })
    }
  })
  await refreshPanel(page)
  assert.deepEqual(await page.evaluate(() => window.mock.assignments), [])

  // Legacy saved state:'waiting' normalizes cleanly back to 'all'.
  const legacyWaiting = { ...defaults, group: 'home', host: 'local', state: 'waiting' }
  const home = { ...defaults, group: 'home', host: 'local', state: 'all' }
  await change(legacyWaiting)
  await check(home)
  assert.equal(await rows.count(), 1)
  assert.equal(await rows.first().getAttribute('data-bot'), local.id)
  await page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    localStorage.setItem('panel.filters', JSON.stringify(value))
    localStorage.setItem('timeline.mergeAdjacent', 'false')
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }, team)
  await checkTeam()
  assert.equal(await page.getAttribute('#merge', 'aria-checked'), 'false')

  await page.click('#filter')
  await page.selectOption('#host', 'local')
  await checkSync({ localSync: true })
  assert.equal(await page.getAttribute('#board', 'aria-label'), '本机 · 今日工作时段')
  assert.equal(await page.innerText('#count'), '0 / 1 个 Bot')
  assert.equal(await page.innerText('#empty'), '没有符合筛选条件的 Bot')
  const switched = { ...team, host: 'local', group: '' }
  assert.deepEqual(await saved(), switched)
  await reload()
  await check(switched)
  await change({ ...defaults, host: 'missing', group: 'gone' })
  await check(defaults)
  assert.equal(await rows.count(), book.bots.length)
  await page.click('#filter')
  await page.selectOption('#group', 'home')
  await checkSync({ localSync: true })
  assert.equal(await page.getAttribute('#board', 'aria-label'), '本机组 · 今日工作时段')
  assert.equal(await page.innerText('#count'), '1 个 Bot')
  assert.ok(await page.isHidden('#empty'))
  assert.deepEqual(await saved(), { ...defaults, group: 'home' })
  await page.selectOption('#host', 'local')
  assert.deepEqual(await saved(), { ...defaults, group: 'home', host: 'local' })

  await change({ ...team, host: '', group: 'partial' })
  await checkSync({ peerSync: true })
  assert.equal(await page.innerText('#count'), '名册待核实')
  assert.match(await page.innerText('#empty'), /配对主机没有返回群成员名册。/)
  await page.locator('#empty').getByText('查看该主机全部 Bot').click()
  const allPeer = { ...defaults, host: 'peer', sort: 'name' }
  assert.deepEqual(await saved(), allPeer)
  await reload()
  await check(allPeer)
  assert.equal(await rows.count(), peer.length)
  await page.click('#filter')
  await page.selectOption('#host', '')
  await check({ ...defaults, sort: 'name' })
  await change(team)
  await page.click('#reset')
  await check(defaults)
  assert.deepEqual(await saved(), defaults)
  await reload()
  await check(defaults)
  assert.equal(await rows.count(), book.bots.length)

  for (const bad of [null, 42, ['team'], { search: 1, host: false, group: {}, state: 'bad', sort: 'bad' }]) {
    await change(team)
    await change(bad)
    await check(defaults)
  }
  await change({ search: 'x'.repeat(250), sort: 'today' })
  await check({ ...defaults, search: 'x'.repeat(200), sort: 'today' })
  await change(defaults)
  await page.click('#filter')
  const search = page.locator('#search')
  await search.dispatchEvent('compositionstart')
  await search.evaluate((el) => {
    el.value = 'pei'
    el.dispatchEvent(new InputEvent('input'))
  })
  await change(home)
  assert.equal(await search.inputValue(), 'pei')
  assert.deepEqual(await page.evaluate(() => window.mock.writes), [])
  await search.evaluate((el) => {
    el.value = '配对'
    el.dispatchEvent(new InputEvent('input', { isComposing: true }))
    el.dispatchEvent(new CompositionEvent('compositionend'))
  })
  assert.deepEqual(await saved(), { ...defaults, search: '配对' })
  assert.equal(await page.evaluate(() => window.mock.writes.length), 1)

  // A notification from the previous write must not undo a failed local edit.
  await page.evaluate(() => {
    window.mock.hold('write')
    window.mock.failSearch = 'failed'
  })
  await search.fill('before')
  await search.fill('failed')
  await resume()
  await page.locator('#toast').waitFor()
  assert.equal(await page.innerText('#toast'), '本次已切换，筛选未能保存')
  assert.deepEqual(await saved(), { ...defaults, search: 'before' })
  assert.equal(await search.inputValue(), 'failed')
  await search.fill('recovered')
  assert.deepEqual(await saved(), { ...defaults, search: 'recovered' })

  // A slow read cannot undo local edits. A slow write only queues the latest edit.
  await reload('read')
  await page.click('#filter')
  await page.evaluate(() => (window.mock.silent = true))
  await search.fill('new')
  await resume()
  assert.equal(await search.inputValue(), 'new')
  await page.evaluate(() => {
    window.mock.silent = false
    window.mock.hold('write')
  })
  for (const text of ['d', 'de', 'dev']) await search.fill(text)
  const written = () => page.evaluate(() => window.mock.writes.map((v) => v.search))
  assert.deepEqual(await written(), ['new', 'd'])
  await resume()
  assert.deepEqual(await written(), ['new', 'd', 'dev'])
  assert.deepEqual(await saved(), { ...defaults, search: 'dev' })
  await check({ ...defaults, search: 'dev' })

  // Verify needs-you pinned track, interactive hover-bridge popover, ignore/restore, unread replies and jump.
  await page.click('#clearFilters')
  const withSignals = {
    ...book,
    groups: [
      { ...book.groups[0], workspace: 'folder:00000000-1111-2222-3333-444444444441' },
      ...book.groups.slice(1)
    ],
    sessions: [
      ...book.sessions,
      { ...session(local, 'home', 'working', 25), sid: 'local-concur-1' },
      { ...session(local, '', 'working', 12), sid: 'local-concur-2' }
    ],
    needsYou: [
      { uid: 'ny-1', number: 201, bot: local.id, group: 'home', chatId: 'bot-group-member-00000000-1111-2222-3333-444444444441', title: '确认发布 v1.5.1 权限', start: now - 3600_000, end: 0 },
      { uid: 'ny-2', number: 202, bot: local.id, group: '', chatId: '00000000-1111-2222-3333-444444444444', title: '核对并发显示方案', start: now - 1800_000, end: 0 },
      { uid: 'ny-3', number: 203, bot: local.id, group: '', chatId: '00000000-1111-2222-3333-444444444443', title: '已处理历史事项', start: now - 7200_000, end: now - 5400_000 }
    ],
    unreadReplies: [
      { key: local.id + '|00000000-1111-2222-3333-444444444442', bot: local.id, group: '', sid: '00000000-1111-2222-3333-444444444442', title: '主聊天', end: now - 120_000, ackAt: 0 },
      { key: local.id + '|bot-group-member-00000000-1111-2222-3333-444444444441', bot: local.id, group: 'home', sid: 'bot-group-member-00000000-1111-2222-3333-444444444441', end: now - 60_000, ackAt: 0 }
    ]
  }
  await refreshSnapshot(pack(withSignals))
  assert.equal(await page.innerText('#needsPill'), '等我确认 2')
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 2')
  assert.match(await page.innerText('#active'), /进行中 ≥?5 · 6 并发/)
  assert.equal(await page.locator('.member[data-bot="local/Dev Local"].multi').getAttribute('data-concur'), '2')
  assert.ok((await page.locator('.depth.working.c2').count()) >= 1)
  // Concurrency depth toggle inside 「自定义」 (already open) persists, hides/restores depth shading, and syncs across panels
  if (await page.isHidden('#filters')) await page.click('#filter')
  await page.click('#toggleDepth')
  assert.equal(await page.getAttribute('#toggleDepth', 'aria-checked'), 'false')
  assert.ok(await page.locator('#chart.flat-depth').count())
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.showConcurrencyDepth'))), false)
  await page.evaluate(() => {
    localStorage.setItem('panel.showConcurrencyDepth', 'true')
    window.mock.notify({ key: 'panel.showConcurrencyDepth' })
  })
  await page.waitForFunction(() => document.getElementById('toggleDepth')?.getAttribute('aria-checked') === 'true')
  assert.equal(await page.locator('#chart.flat-depth').count(), 0)
  await page.click('#filter')
  // Smooth wheel zoom on scale rail, trackpad pinch (small ctrl+wheel deltas), Shift+wheel pan, and plain body wheel
  const railBox = await page.locator('.track:not(.scale) .rail').first().boundingBox()
  await page.mouse.move(railBox.x + railBox.width / 2, railBox.y + railBox.height / 2)
  await page.mouse.wheel(0, -120)
  assert.equal(await page.innerText('#zoom'), '1×', 'plain wheel on chart body must not zoom')
  // Small repeated trackpad pinch deltas (ctrlKey: true, deltaY: -3) must smoothly zoom past 1x
  await page.evaluate(
    ({ x, y }) => {
      const target = document.elementFromPoint(x, y) || document.getElementById('viewport')
      for (let i = 0; i < 8; i++) {
        target.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -3, clientX: x, clientY: y })
        )
      }
    },
    { x: railBox.x + railBox.width / 2, y: railBox.y + railBox.height / 2 }
  )
  assert.notEqual(await page.innerText('#zoom'), '1×', 'small ctrl+wheel pinch deltas must smoothly advance zoom')
  // Shift+wheel pans horizontally when zoomed in
  const scrollBeforePan = await page.evaluate(() => document.getElementById('viewport').scrollLeft)
  await page.evaluate(
    ({ x, y }) => {
      const target = document.elementFromPoint(x, y) || document.getElementById('viewport')
      target.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, cancelable: true, shiftKey: true, deltaY: 60, clientX: x, clientY: y })
      )
    },
    { x: railBox.x + railBox.width / 2, y: railBox.y + railBox.height / 2 }
  )
  const scrollAfterPan = await page.evaluate(() => document.getElementById('viewport').scrollLeft)
  assert.notEqual(scrollAfterPan, scrollBeforePan, 'Shift+wheel must pan horizontally when zoomed')
  // Pinch back out to 1x smoothly
  await page.evaluate(
    ({ x, y }) => {
      const target = document.elementFromPoint(x, y) || document.getElementById('viewport')
      for (let i = 0; i < 12; i++) {
        target.dispatchEvent(
          new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: 3, clientX: x, clientY: y })
        )
      }
    },
    { x: railBox.x + railBox.width / 2, y: railBox.y + railBox.height / 2 }
  )
  assert.equal(await page.innerText('#zoom'), '1×', 'pinching out must smoothly return to 1x')
  // Plain wheel on scale rail zooms in and click button resets cleanly
  const scaleBox = await page.locator('.scale .rail').boundingBox()
  await page.mouse.move(scaleBox.x + scaleBox.width / 2, scaleBox.y + scaleBox.height / 2)
  await page.mouse.wheel(0, -120)
  assert.notEqual(await page.innerText('#zoom'), '1×')
  await page.click('#zoom')
  await page.click('#zoom')
  if ((await page.innerText('#zoom')) !== '1×') await page.click('#zoom')
  assert.equal(await page.innerText('#zoom'), '1×')
  // Dropping concurrency from 2 to 1 removes stale data-concur attribute on patch()
  await refreshSnapshot(
    pack({
      ...withSignals,
      sessions: withSignals.sessions.filter((s) => s.sid !== 'local-concur-2')
    })
  )
  assert.equal(await page.locator('.member[data-bot="local/Dev Local"]').getAttribute('data-concur'), null)
  await refreshSnapshot(pack(withSignals))
  assert.equal(await page.locator('.needs-you-track').count(), 1)
  assert.ok((await page.locator('.ny-seg.lvl-2').count()) >= 1)
  // Hover-bridge: hover needsPill -> move pointer into #tip.interactive -> stays open past grace timer!
  const pillBox = await page.locator('#needsPill').boundingBox()
  await page.mouse.move(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2)
  await page.locator('#tip.interactive').waitFor()
  assert.match(await page.locator('#tip.interactive').innerText(), /确认发布 v1\.5\.1 权限/)
  const tipBox = await page.locator('#tip.interactive').boundingBox()
  await page.mouse.move(tipBox.x + tipBox.width / 2, tipBox.y + tipBox.height / 2)
  await page.waitForTimeout(320)
  assert.ok(await page.locator('#tip.interactive').isVisible(), 'interactive hovercard must stay open when pointer moves inside')
  // Ignore item ny-1 directly inside the popover
  await page.locator('#tip [data-ignore-need="ny-1"]').click()
  assert.equal(await page.innerText('#needsPill'), '等我确认 1')
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.ignoredNeedsYou'))), ['ny-1'])
  // Jump from needs-you popover dispatches attendance.jump
  await page.locator('#tip [data-jump-kind]').first().click()
  assert.equal((await page.evaluate(() => window.mock.jumpCalls.length)), 1)
  assert.equal((await page.evaluate(() => window.mock.jumpCalls[0].kind)), 'chat')
  // Workspace fallback displays honest hint toast
  await page.evaluate(() => {
    window.mock.jumpResult = { ok: true, fallback: 'workspace' }
  })
  await page.click('#needsPill')
  await page.locator('#tip.interactive').waitFor()
  await page.locator('#tip [data-jump-kind]').first().click()
  await page.locator('#toast').waitFor({ state: 'visible' })
  assert.equal(await page.innerText('#toast'), '未能定位到该会话，已打开 Bot 主页')
  // Superseded jump stays silent (no error toast)
  await page.evaluate(() => {
    const el = document.getElementById('toast')
    if (el) {
      el.hidden = true
      el.textContent = ''
    }
    window.mock.jumpResult = { ok: false, reason: 'superseded' }
  })
  await page.click('#needsPill')
  await page.locator('#tip.interactive').waitFor()
  await page.locator('#tip [data-jump-kind]').first().click()
  await page.waitForTimeout(40)
  assert.ok(await page.isHidden('#toast'))
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    window.mock.jumpResult = { ok: true }
  })
  // Open needs drawer via pinned row button and restore ignored item
  await page.click('#nyRowBtn')
  await page.getByRole('dialog', { name: '等我确认' }).waitFor()
  await page.locator('#detail [data-restore-need="ny-1"]').click()
  assert.equal(await page.innerText('#needsPill'), '等我确认 2')
  await page.click('#close')
  // Active .ny-target popover must stay pinned and update duration in-place across 1-second ticks
  const nySegBtn = page.locator('.ny-target').last()
  await nySegBtn.click()
  await page.locator('#tip.interactive').waitFor()
  const beforeDur = await page.locator('#tip .ny-seg-dur').innerText()
  await page.clock.setFixedTime(new Date(now + 2000))
  await page.evaluate(() => document.getElementById('refresh')?.dispatchEvent(new Event('click')))
  await page.locator('#refresh:enabled').waitFor({ state: 'attached' })
  assert.ok(await page.locator('#tip.interactive').isVisible(), 'pinned active .ny-target popover must survive time ticks')
  assert.notEqual(await page.locator('#tip .ny-seg-dur').innerText(), beforeDur)
  await page.clock.setFixedTime(new Date(now))
  await page.keyboard.press('Escape')
  assert.ok(await page.isHidden('#tip'))
  // Historical ignored item remains visible and restorable in the needs drawer
  const histSeg = page.locator('.ny-target').first()
  await histSeg.click()
  assert.equal(await page.locator('#tip .pop-status.done').innerText(), '已处理')
  assert.doesNotMatch(await page.locator('#tip .ny-seg-range').innerText(), /截至/)
  await page.locator('#tip [data-ignore-need="ny-3"]').click()
  await page.click('#nyRowBtn')
  await page.locator('#detail [data-restore-need="ny-3"]').click()
  await page.click('#close')
  // Toggle needs-you track off and back on (inside 「自定义」), and verify no unread-track exists
  assert.equal(await page.locator('.unread-track, #toggleUnread').count(), 0)
  await page.click('#filter')
  await page.click('#toggleNeeds')
  assert.equal(await page.locator('.needs-you-track').count(), 0)
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.showNeedsYou'))), false)
  await page.click('#toggleNeeds')
  assert.equal(await page.locator('.needs-you-track').count(), 1)
  await page.click('#filter')
  // Interactive popover default width is 440px, draggable via #tipResize, persists & syncs across panels, mid-drag Escape cleans up, dblclick resets
  await page.setViewportSize({ width: 1080, height: 800 })
  await page.click('#needsPill')
  await page.locator('#tip.interactive').waitFor()
  const initialPopBox = await page.locator('#tip.interactive').boundingBox()
  assert.equal(Math.round(initialPopBox.width), 440)
  // Mid-drag Escape cancels cleanly without leaking listeners or saving
  const escHandle = await page.locator('#tipResize').boundingBox()
  await page.mouse.move(escHandle.x + escHandle.width / 2, escHandle.y + escHandle.height / 2)
  await page.mouse.down()
  await page.mouse.move(escHandle.x + escHandle.width / 2 + 80, escHandle.y + escHandle.height / 2)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  assert.ok(await page.isHidden('#tip'))
  assert.equal(await page.evaluate(() => localStorage.getItem('panel.popoverWidth')), null)
  // Re-open (width reverted cleanly to 440 after Escape cancel), drag to 560px, verify persistence & narrow clamping
  await page.click('#needsPill')
  await page.locator('#tip.interactive').waitFor()
  const curWidth = Math.round((await page.locator('#tip.interactive').boundingBox()).width)
  assert.equal(curWidth, 440)
  const handleBox = await page.locator('#tipResize').boundingBox()
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(handleBox.x + handleBox.width / 2 + (560 - curWidth), handleBox.y + handleBox.height / 2)
  await page.mouse.up()
  assert.ok(await page.locator('#tip.interactive').isVisible(), 'popover stays visible after drag resize')
  assert.equal(Math.round((await page.locator('#tip.interactive').boundingBox()).width), 560)
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.popoverWidth'))), 560)
  // Narrow viewport clamps open popover cleanly inside viewport and single-clicking handle does not clobber saved width
  for (const narrow of [280, 320, 390]) {
    await page.setViewportSize({ width: narrow, height: 800 })
    await page.click('#needsPill')
    await page.click('#needsPill')
    await page.locator('#tip.interactive').waitFor()
    const narrowBox = await page.locator('#tip.interactive').boundingBox()
    assert.ok(narrowBox.x >= 5 && narrowBox.x + narrowBox.width <= narrow - 5, 'open popover fits within ' + narrow)
  }
  await page.locator('#tipResize').click()
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.popoverWidth'))), 560)
  await page.setViewportSize({ width: 1080, height: 800 })
  // Cross-panel storage sync updates popover width live
  await page.evaluate(() => {
    localStorage.setItem('panel.popoverWidth', '500')
    window.mock.notify({ key: 'panel.popoverWidth' })
  })
  await page.waitForFunction(() => Math.round(document.getElementById('tip').getBoundingClientRect().width) === 500)
  // Double-click resize handle resets back to default 440px
  await page.locator('#tipResize').dblclick()
  assert.equal(Math.round((await page.locator('#tip.interactive').boundingBox()).width), 440)
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.popoverWidth'))), 440)
  await page.keyboard.press('Escape')
  // Unread replies pill: shows in-memory chat title, jump marks read + dispatches group jump; dismiss button persists
  await page.click('#unreadPill')
  await page.locator('#tip.interactive').waitFor()
  assert.match(await page.locator('#tip.interactive').innerText(), /主聊天/)
  await page.locator('#tip [data-jump-kind="group"]').click()
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 1')
  assert.equal((await page.evaluate(() => window.mock.jumpCalls.at(-1).kind)), 'group')
  await page.click('#unreadPill')
  await page.locator('#tip [data-dismiss-reply]').last().click()
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 0')
  // Responsive check with anchored pill strip + pinned track visible across widths in dark & light themes
  await page.evaluate(() => {
    localStorage.setItem('panel.dismissedReplies', '{}')
    window.mock.notify({ key: 'panel.dismissedReplies' })
  })
  await page.waitForFunction(() => document.getElementById('unreadPill')?.textContent === '已答复待看 2')
  for (const light of [false, true]) {
    await page.evaluate((on) => document.documentElement.classList.toggle('light', on), light)
    for (const width of [280, 320, 390, 673, 1080, 1440]) {
      await page.setViewportSize({ width, height: 800 })
      const overflow = await page.evaluate(() =>
        ['html', '.tools-right', '#overviewBoard', '#tools', 'footer'].filter((s) => {
          const el = document.querySelector(s)
          return el.scrollWidth > el.clientWidth + 1
        })
      )
      assert.deepEqual(overflow, [], 'signal/needs overflow at ' + width)
    }
    await checkContrast(page.locator('#needsPill'))
    await checkContrast(page.locator('#unreadPill'))
  }
  console.log('PASS needs-you track, hover-bridge popover, ignore/restore, unread replies, jump and responsive contrast')

  // Verify anchored 3-column overview board (zero vertical jump, exact native pill text) & collapsible timeline toggle.
  await page.evaluate(() => document.documentElement.classList.remove('light'))
  await page.setViewportSize({ width: 1080, height: 800 })
  // Header never contains a duplicate .signal pill row; anchored #overviewBoard starts collapsed as slim pill strip
  assert.equal(await page.locator('header, #heading, #day, #topoSummary, #topoDirBtn').count(), 0)
  assert.equal(await page.locator('main > #overviewBoard:first-child').count(), 1)
  assert.ok(await page.isVisible('#overviewBoard.is-collapsed'))
  assert.ok(await page.isHidden('#ovWorkingList'))
  assert.ok(await page.isHidden('#ovNeedsList'))
  assert.ok(await page.isHidden('#ovUnreadList'))
  assert.ok(await page.isHidden('#timelineSummary'))
  assert.ok(await page.isVisible('#tools'))
  assert.ok(await page.isVisible('#viewport'))
  assert.equal(await page.getAttribute('#toggleOverview', 'aria-checked'), 'false')
  assert.equal(await page.getAttribute('#toggleTimeline', 'aria-checked'), 'true')
  assert.equal(await page.getAttribute('#toggleOverviewBar', 'aria-expanded'), 'false')
  assert.equal(await page.innerText('#toggleOverviewBar'), '展开')
  assert.equal(await page.getAttribute('#toggleTimelineBar', 'aria-expanded'), 'true')
  assert.equal(await page.innerText('#toggleTimelineBar'), '收起')
  // Right-aligned toggle buttons align vertically underneath each other
  const [ovRight, tlRight] = await page.evaluate(() => [
    document.getElementById('toggleOverviewBar').getBoundingClientRect().right,
    document.getElementById('toggleTimelineBar').getBoundingClientRect().right
  ])
  assert.ok(Math.abs(ovRight - tlRight) <= 1, 'toggle buttons must right-align: ' + ovRight + ' vs ' + tlRight)
  const collapsedActiveText = await page.innerText('#active')
  assert.match(collapsedActiveText, /进行中 ≥?5 · 6 并发/)
  assert.equal(await page.innerText('#needsPill'), '等我确认 2')
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 2')

  // Measure vertical position of the 3 pills before expanding to verify zero jump!
  const pillTopsBefore = await page.evaluate(() =>
    ['active', 'needsPill', 'unreadPill'].map((id) => document.getElementById(id).getBoundingClientRect().top)
  )

  // Expand via inline 「展开」 button: same 3 pills stay anchored in place with exact same text, lists expand straight downward
  await page.click('#toggleOverviewBar')
  assert.equal(await page.getAttribute('#toggleOverview', 'aria-checked'), 'true')
  assert.equal(await page.getAttribute('#toggleOverviewBar', 'aria-expanded'), 'true')
  assert.equal(await page.innerText('#toggleOverviewBar'), '收起')
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.showOverviewBoard'))), true)
  assert.ok(await page.isVisible('#overviewBoard:not(.is-collapsed)'))
  assert.ok(await page.isVisible('#ovWorkingList'))
  assert.ok(await page.isVisible('#ovNeedsList'))
  assert.ok(await page.isVisible('#ovUnreadList'))
  const pillTopsAfter = await page.evaluate(() =>
    ['active', 'needsPill', 'unreadPill'].map((id) => document.getElementById(id).getBoundingClientRect().top)
  )
  for (let i = 0; i < 3; i++) {
    assert.ok(
      Math.abs(pillTopsAfter[i] - pillTopsBefore[i]) <= 1,
      'pill ' + i + ' jumped vertically: ' + pillTopsBefore[i] + ' -> ' + pillTopsAfter[i]
    )
  }
  // Exact native pill wording & styling preserved unchanged when expanded (including · 6 并发)
  assert.equal(await page.innerText('#active'), collapsedActiveText)
  assert.equal(await page.innerText('#needsPill'), '等我确认 2')
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 2')
  assert.deepEqual(await page.locator('#ovBody .ov-subhead .ov-count').allTextContents(), ['5', '2', '2'])
  assert.equal(
    await page.locator('#overviewBoard > .ov-bar > #toggleOverviewBar').getAttribute('aria-controls'),
    'ovBody'
  )
  assert.equal(await page.locator('#board > #tools + #filters').count(), 1)
  assert.equal(await page.locator('#board #tools .tools-right #filter').count(), 1)

  const colWorking = page.locator('#overviewBoard .ov-col[data-col="working"]')
  const colNeeds = page.locator('#overviewBoard .ov-col[data-col="needs"]')
  const colUnread = page.locator('#overviewBoard .ov-col[data-col="unread"]')
  for (const id of ['active', 'needsPill', 'unreadPill']) {
    const hasDot = await page.locator('.ov-bar #' + id).evaluate((el) => {
      const before = getComputedStyle(el, '::before')
      const style = getComputedStyle(el)
      return before.width === '6px' && before.height === '6px' && parseFloat(style.borderTopWidth) >= 1
    })
    assert.ok(hasDot, 'overview bar pill must reuse native pill dot + border styling')
  }
  // Local active Bot shows concurrency badge ×2 and local jump button; remote Bots show host label and NO jump button
  const localWorkingRow = colWorking.locator('.pop-row', { hasText: 'Dev Local' })
  assert.equal(await localWorkingRow.locator('.ov-concur').innerText(), '×2')
  assert.equal(await localWorkingRow.locator('.tag', { hasText: '本机组' }).count(), 1)
  assert.equal(await localWorkingRow.locator('[data-jump-kind="bot"]').count(), 1)
  const remoteWorkingRow = colWorking.locator('.pop-row', { hasText: 'Dev Z' })
  assert.match(await remoteWorkingRow.locator('.ov-host').innerText(), /配对 · Orchid/)
  assert.equal(await remoteWorkingRow.locator('[data-jump-kind]').count(), 0, 'remote Bot must not show local jump button')
  // Only the explicit jump button should navigate. Bot names and avatars are labels.
  const jumpsBefore = await page.evaluate(() => window.mock.jumpCalls.length)
  await localWorkingRow.locator('[data-jump-kind="bot"]').click()
  assert.equal(await page.evaluate(() => window.mock.jumpCalls.length), jumpsBefore + 1)
  assert.deepEqual(await page.evaluate(() => window.mock.jumpCalls.at(-1)), { kind: 'bot', botId: local.id })
  for (const row of [localWorkingRow, remoteWorkingRow]) {
    const label = row.locator('.pop-bot')
    assert.equal(await label.evaluate((el) => el.tabIndex), -1)
    await label.locator('.avatar').click()
    await label.locator('span').click()
    assert.equal(await page.locator('dialog[open]').count(), 0)
    assert.equal(await page.evaluate(() => window.mock.jumpCalls.length), jumpsBefore + 1)
  }

  // Expanded pills are non-interactive (out of Tab order) and do not open redundant popovers on hover/click
  assert.equal(await page.locator('#needsPill').evaluate((el) => el.tabIndex), -1)
  assert.equal(await page.locator('#unreadPill').evaluate((el) => el.tabIndex), -1)
  assert.equal(await page.getAttribute('#needsPill', 'aria-disabled'), 'true')
  assert.equal(await page.getAttribute('#unreadPill', 'aria-disabled'), 'true')
  const needsPillBox = await page.locator('#needsPill').boundingBox()
  await page.mouse.move(needsPillBox.x + needsPillBox.width / 2, needsPillBox.y + needsPillBox.height / 2)
  assert.ok(await page.isHidden('#tip'))
  await page.mouse.click(needsPillBox.x + needsPillBox.width / 2, needsPillBox.y + needsPillBox.height / 2)
  assert.ok(await page.isHidden('#tip'))
  const unreadPillBox = await page.locator('#unreadPill').boundingBox()
  await page.mouse.click(unreadPillBox.x + unreadPillBox.width / 2, unreadPillBox.y + unreadPillBox.height / 2)
  assert.ok(await page.isHidden('#tip'))

  // Needs column inline actions: jump, ignore, and drawer restore
  await colNeeds.locator('[data-jump-kind]').first().click()
  assert.equal(await page.evaluate(() => window.mock.jumpCalls.length), jumpsBefore + 2)
  await colNeeds.locator('[data-ignore-need="ny-1"]').click()
  assert.equal(await page.innerText('#needsPill'), '等我确认 1')
  const needJump = colNeeds.locator('[data-jump-kind="chat"]')
  await needJump.click()
  assert.equal(await page.innerText('#toast'), '已忽略该条，可在「等我确认」抽屉随时恢复')
  assert.ok(await page.isVisible('#toast'), 'a successful jump must preserve unrelated notices')
  assert.match(await colNeeds.locator('[data-open-needs-drawer]').innerText(), /管理已忽略 \(1\)/)
  await colNeeds.locator('[data-open-needs-drawer]').click()
  await page.getByRole('dialog', { name: '等我确认' }).waitFor()
  await page.locator('#detail [data-restore-need="ny-1"]').click()
  await page.click('#close')
  assert.equal(await page.innerText('#needsPill'), '等我确认 2')

  // Unread column inline actions: jump (marks read + jumps), single dismiss, and mark all read
  await colUnread.locator('[data-jump-kind="group"]').click()
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 1')
  assert.equal(await page.evaluate(() => window.mock.jumpCalls.at(-1).kind), 'group')
  await colUnread.locator('[data-dismiss-reply]').first().click()
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 0')
  assert.match(await colUnread.locator('.ov-empty').innerText(), /暂无已答复待看会话/)
  await page.evaluate(() => {
    localStorage.setItem('panel.dismissedReplies', '{}')
    window.mock.notify({ key: 'panel.dismissedReplies' })
  })
  await colUnread.locator('[data-dismiss-all-replies]').waitFor()
  await colUnread.locator('[data-dismiss-all-replies]').click()
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 0')
  await page.evaluate(() => {
    localStorage.setItem('panel.dismissedReplies', '{}')
    window.mock.notify({ key: 'panel.dismissedReplies' })
  })
  await colUnread.locator('[data-dismiss-all-replies]').waitFor()

  // An unread chat falls back to home, then a different chat in Needs you gets focus.
  // Live focus and a successful CLI reopen both return { ok: true } to the panel.
  const jumpResult = (value) => page.evaluate((v) => { window.mock.jumpResult = v }, value)
  const fallback = { ok: true, fallback: 'workspace' }
  await jumpResult(fallback)
  await colUnread.locator('[data-jump-kind="chat"]').click()
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 1')
  assert.equal(await page.innerText('#toast'), '未能定位到该会话，已打开 Bot 主页')
  await setLocale('zh-Hant')
  assert.equal(await page.innerText('#toast'), '無法定位該對話，已開啟 Bot 主頁')
  await jumpResult({ ok: true })
  await needJump.click()
  assert.ok(await page.isHidden('#toast'), 'successful focus must clear the previous jump fallback')
  assert.equal(await page.textContent('#toast'), '')
  assert.ok(await needJump.evaluate((el) => document.activeElement === el))
  await setLocale('en')
  assert.ok(await page.isHidden('#toast'))

  // A late success cannot clear a newer fallback, nor can a late error overwrite it.
  for (const reject of [false, true]) {
    await page.evaluate(() => window.mock.hold('jumpResult'))
    await localWorkingRow.locator('[data-jump-kind="bot"]').click()
    await jumpResult(fallback)
    await needJump.click()
    await page.evaluate((fail) => window.mock.resume(fail ? Promise.reject(Error('late')) : { ok: true }), reject)
    assert.ok(await page.isVisible('#toast'))
    assert.equal(await page.innerText('#toast'), 'Could not locate that chat. Opened the bot home instead.')
  }
  await jumpResult({ ok: false, reason: 'failed' })
  await needJump.click()
  assert.equal(await page.innerText('#toast'), 'Could not open the window. Try again later.')
  await jumpResult({ ok: true })
  await needJump.click()
  assert.ok(await page.isHidden('#toast'))
  await setLocale('zh-Hans')
  await page.evaluate(() => {
    localStorage.setItem('panel.dismissedReplies', '{}')
    window.mock.notify({ key: 'panel.dismissedReplies' })
  })
  await colUnread.locator('[data-dismiss-all-replies]').waitFor()
  console.log('PASS latest jump owns its notice across overview columns, language changes and late replies')

  // Tab from Close to the fifth Go to. Locator.press would scroll the button
  // back into view and mask a jump notice pushing it below the drawer.
  const edgeNeeds = Array.from({ length: 22 }, (_, i) => ({
    ...withSignals.needsYou[1], uid: 'edge-' + i, number: i + 1, chatId: 'chat-' + i, title: 'Check ' + i
  }))
  await refreshSnapshot(pack({ ...withSignals, needsYou: edgeNeeds }))
  const fifth = page.locator('#detail [data-need="edge-4"]')
  const drawerEdge = () => fifth.evaluate((button) => {
    const drawer = button.closest('dialog')
    const r = button.getBoundingClientRect()
    const status = document.getElementById('drawerStatus')
    return {
      focused: document.activeElement === button,
      hit: button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
      gap: drawer.getBoundingClientRect().top + drawer.clientTop + drawer.clientHeight - r.bottom,
      height: r.height,
      scroll: drawer.scrollTop,
      notice: status.offsetHeight
    }
  })
  for (const locale of ['en', 'zh-Hant', 'zh-Hans']) {
    await page.setViewportSize({ width: 390, height: 600 })
    await setLocale(locale)
    await colNeeds.locator('[data-open-needs-drawer]').click()
    // Allow for different system font metrics while keeping the same edge case.
    const { gap } = await drawerEdge()
    if (gap < 0 || gap > 26) await page.setViewportSize({ width: 390, height: 606 - Math.round(gap) })
    for (let i = 0; i < 9; i++) await page.keyboard.press('Tab')
    const initial = await drawerEdge()
    assert.ok(initial.focused && initial.hit && initial.scroll === 0 && initial.gap >= 0, JSON.stringify(initial))
    // Shrink only after Tab. Test adjacent heights at the bottom edge and
    // both sides of the actual keyboard hit boundary at the button's center.
    const viewport = page.viewportSize()
    const bottom = viewport.height - initial.gap
    const clipped = Math.ceil(bottom) - 1
    const hidden = Math.floor(bottom - initial.height / 2)
    const expected = { kind: 'chat', botId: local.id, chatId: edgeNeeds[4].chatId }
    for (const height of [viewport.height, clipped + 1, clipped, clipped - 1, hidden + 1]) {
      await page.setViewportSize({ ...viewport, height })
      for (const result of [fallback, { ok: false, reason: 'rate_limited' }]) {
        await fifth.evaluate((button) => { button.closest('dialog').scrollTop = 0 })
        const before = await drawerEdge()
        assert.ok(before.focused && before.hit && before.scroll === 0, JSON.stringify(before))
        if (height === clipped) assert.ok(before.gap < 0 && before.gap >= -1, JSON.stringify(before))
        const count = await page.evaluate(() => window.mock.jumpCalls.length)
        await jumpResult(result)
        await page.keyboard.press('Enter')
        await page.locator('#drawerStatus:not(:empty)').waitFor()
        const during = await drawerEdge()
        assert.ok(during.focused && during.hit && during.gap >= 0 && during.gap < 1, locale + ' ' + JSON.stringify(during))
        assert.equal(during.scroll, Math.ceil(during.notice - before.gap))
        await jumpResult({ ok: true })
        await page.keyboard.press('Enter')
        assert.deepEqual(await page.evaluate((n) => window.mock.jumpCalls.slice(n), count), [expected, expected])
        const after = await drawerEdge()
        assert.ok(!after.notice && after.focused && after.hit && after.gap >= 0, JSON.stringify(after))
      }
    }
    const count = await page.evaluate(() => window.mock.jumpCalls.length)
    await page.setViewportSize({ ...viewport, height: hidden })
    await fifth.evaluate((button) => { button.closest('dialog').scrollTop = 0 })
    const outside = await drawerEdge()
    assert.ok(outside.focused && !outside.hit, JSON.stringify(outside))
    await page.keyboard.press('Enter')
    assert.equal(await page.evaluate(() => window.mock.jumpCalls.length), count)
    await page.setViewportSize(viewport)

    // Move focus to the sixth jump and wheel away before the pending reply.
    await page.evaluate(() => window.mock.hold('jumpResult'))
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await page.mouse.move(150, 300)
    await page.mouse.wheel(0, -1000)
    await page.waitForFunction(() => document.querySelector('dialog').scrollTop === 0)
    await page.evaluate((result) => window.mock.resume(result), { ok: false, reason: 'rate_limited' })
    await page.locator('#drawerStatus:not(:empty)').waitFor()
    assert.equal((await drawerEdge()).scroll, 0)
    assert.ok(await page.locator('#detail [data-need="edge-5"]:focus').count())
    await page.keyboard.press('Enter')
    assert.equal(await page.evaluate(() => window.mock.jumpCalls.length), count + 1)
    await page.click('#close')
  }
  await jumpResult({ ok: true })
  await page.setViewportSize({ width: 1080, height: 800 })
  console.log('PASS drawer notices keep visible keyboard jumps reachable and respect manual scrolling in three languages')

  // Escaping check: HTML payloads in Bot name, remote host, group name, need title and unread title never inject DOM
  const xss = '<img src=x onerror=alert(1)> & "test"'
  const xssBook = {
    ...withSignals,
    hostNames: { peer: 'Host ' + xss },
    bots: [
      { ...local, name: 'Local ' + xss },
      { ...peer[0], name: 'Peer ' + xss }
    ],
    groups: [
      { id: 'home', name: 'Grp ' + xss, host: 'local', workspace: 'folder:00000000-1111-2222-3333-444444444441', members: [local.id], complete: true },
      { id: 'team', name: 'PeerGrp ' + xss, host: 'peer', members: [peer[0].id], complete: true }
    ],
    sessions: [
      { ...session(local, 'home', 'working', 15), sid: 'xss-local-1' },
      { ...session(peer[0], 'team', 'working', 10), sid: 'xss-peer-1' }
    ],
    needsYou: [
      { uid: 'ny-xss', number: 301, bot: local.id, group: 'home', chatId: 'chat-xss', title: 'Need ' + xss, start: now - 600_000, end: 0 }
    ],
    unreadReplies: [
      { key: local.id + '|chat-xss', bot: local.id, group: 'home', sid: 'chat-xss', title: 'Reply ' + xss, end: now - 120_000, ackAt: 0 }
    ]
  }
  await refreshSnapshot(pack(xssBook))
  assert.equal(await page.locator('#overviewBoard img').count(), 0, 'XSS payload must not inject elements')
  assert.ok((await colWorking.innerText()).includes('Local ' + xss))
  assert.ok((await colWorking.innerText()).includes('Peer ' + xss))
  assert.ok((await colNeeds.innerText()).includes('Need ' + xss))
  assert.ok((await colUnread.innerText()).includes('Reply ' + xss))
  await refreshSnapshot(pack(withSignals))

  // Remote host filter scopes working column to remote Bots and shows local-only copy in needs/unread
  await page.click('#filter')
  await page.selectOption('#host', 'peer')
  assert.equal(await colWorking.locator('[data-jump-kind]').count(), 0)
  assert.match(await colNeeds.locator('.ov-empty').innerText(), /仅统计本机确认事项/)
  assert.match(await colUnread.locator('.ov-empty').innerText(), /仅展示本机未读答复/)
  await page.selectOption('#host', '')
  await page.click('#filter')

  // Responsive layout check: 3 equal columns at >= 720px, 1 stacked column at < 720px, zero overflow, dark & light themes
  for (const light of [false, true]) {
    await page.evaluate((on) => document.documentElement.classList.toggle('light', on), light)
    for (const width of [280, 320, 390, 650, 673, 719, 720, 1080, 1440]) {
      await page.setViewportSize({ width, height: 800 })
      const boxes = await page.locator('#overviewBoard .ov-col').evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect()
          return { left: r.left, top: r.top, width: r.width, sw: el.scrollWidth, cw: el.clientWidth }
        })
      )
      assert.equal(boxes.length, 3)
      if (width >= 720) {
        assert.ok(
          Math.max(...boxes.map((b) => b.top)) - Math.min(...boxes.map((b) => b.top)) <= 2,
          '3 columns must align side-by-side at ' + width + 'px'
        )
        assert.ok(boxes[0].left < boxes[1].left && boxes[1].left < boxes[2].left)
      } else {
        assert.ok(
          Math.max(...boxes.map((b) => b.left)) - Math.min(...boxes.map((b) => b.left)) <= 2,
          'narrow sidebar must stack columns vertically at ' + width + 'px'
        )
        assert.ok(boxes[0].top < boxes[1].top && boxes[1].top < boxes[2].top)
      }
      const overflow = await page.evaluate(() =>
        ['html', '.tools-right', '#overviewBoard', 'footer', ...Array.from(document.querySelectorAll('.ov-col')).map((_, i) => `.ov-col:nth-child(${i + 1})`)].filter((s) => {
          const el = document.querySelector(s)
          return el && el.scrollWidth > el.clientWidth + 1
        })
      )
      assert.deepEqual(overflow, [], 'overview board overflow at ' + width + 'px')
    }
    await checkContrast(page.locator('#active'), false)
    await checkContrast(page.locator('#needsPill'), false)
    await checkContrast(page.locator('#unreadPill'), false)
    await checkContrast(page.locator('#toggleOverviewBar'))
    await checkContrast(page.locator('#toggleTimelineBar'))
  }
  await page.evaluate(() => document.documentElement.classList.remove('light'))
  await page.setViewportSize({ width: 1080, height: 800 })

  // Disable timeline via 「自定义」 switch: collapses chart into slim matching bar, persists, keeps overview + footer visible
  await page.click('#filter')
  await page.click('#toggleTimeline')
  assert.equal(await page.getAttribute('#toggleTimeline', 'aria-checked'), 'false')
  assert.equal(await page.getAttribute('#toggleTimelineBar', 'aria-expanded'), 'false')
  assert.equal(await page.innerText('#toggleTimelineBar'), '展开')
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.showTimeline'))), false)
  assert.ok(await page.isVisible('#tools'))
  assert.ok(await page.isVisible('#timelineSummary'))
  assert.match(await page.innerText('#timelineSummary'), /工作时间轴\s*已收起/)
  assert.ok(await page.isHidden('#tools .legend'))
  assert.ok(await page.isHidden('#tools .range'))
  assert.ok(await page.isHidden('#viewport'))
  assert.ok(await page.isVisible('#overviewBoard:not(.is-collapsed)'))
  assert.ok(await page.isVisible('#version'))
  assert.ok(await page.isVisible('#updates'))

  await page.click('#filter')
  assert.ok(await page.isHidden('#filters'))
  await page.click('#filter')
  assert.ok(await page.isVisible('#filters'))
  assert.ok(await page.isVisible('#viewSwitch'))
  assert.ok(await page.isHidden('#viewport'))
  // Reload preserves both showOverviewBoard=true and showTimeline=false
  await reload()
  await refreshSnapshot(pack(withSignals))
  assert.equal(await page.getAttribute('#toggleOverview', 'aria-checked'), 'true')
  assert.equal(await page.getAttribute('#toggleTimeline', 'aria-checked'), 'false')
  assert.equal(await page.getAttribute('#toggleTimelineBar', 'aria-expanded'), 'false')
  assert.ok(await page.isVisible('#overviewBoard:not(.is-collapsed)'))
  assert.ok(await page.isVisible('#timelineSummary'))
  assert.ok(await page.isHidden('#viewport'))

  // Cross-panel storage sync collapses overview while timeline is OFF -> symmetrical slim bars right-aligned with zero overflow
  await page.evaluate(() => {
    localStorage.setItem('panel.showOverviewBoard', 'false')
    window.mock.notify({ key: 'panel.showOverviewBoard' })
  })
  await page.waitForFunction(() => document.getElementById('overviewBoard')?.classList.contains('is-collapsed'))
  assert.ok(await page.isVisible('#overviewBoard.is-collapsed'))
  assert.ok(await page.isVisible('#timelineSummary'))
  assert.ok(await page.isHidden('#viewport'))
  assert.equal(await page.innerText('#toggleOverviewBar'), '展开')
  assert.equal(await page.innerText('#toggleTimelineBar'), '展开')
  for (const light of [false, true]) {
    await page.evaluate((on) => document.documentElement.classList.toggle('light', on), light)
    for (const width of [280, 320, 390, 650, 673, 719, 720, 1080, 1440]) {
      await page.setViewportSize({ width, height: 800 })
      const [r1, r2] = await page.evaluate(() => [
        document.getElementById('toggleOverviewBar').getBoundingClientRect().right,
        document.getElementById('toggleTimelineBar').getBoundingClientRect().right
      ])
      assert.ok(Math.abs(r1 - r2) <= 1, 'collapsed toggle buttons misaligned at ' + width + 'px: ' + r1 + ' vs ' + r2)
      const overflow = await page.evaluate(() =>
        ['html', '.tools-right', '#overviewBoard', '#tools', 'footer'].filter((s) => {
          const el = document.querySelector(s)
          return el && el.scrollWidth > el.clientWidth + 1
        })
      )
      assert.deepEqual(overflow, [], 'both-collapsed overflow at ' + width + 'px')
    }
    await checkContrast(page.locator('.timeline-title'), false)
    await checkContrast(page.locator('.timeline-muted'), false)
    await checkContrast(page.locator('#toggleTimelineBar'))
  }
  await page.evaluate(() => document.documentElement.classList.remove('light'))
  await page.setViewportSize({ width: 1080, height: 800 })
  // Inline timeline bar toggle expands timeline cleanly and syncs with 「自定义」 switch + storage
  await page.click('#toggleTimelineBar')
  assert.ok(await page.isHidden('#timelineSummary'))
  assert.ok(await page.isVisible('#viewport'))
  assert.ok(await page.isVisible('#tools .legend'))
  assert.ok(await page.isVisible('#tools .range'))
  assert.equal(await page.getAttribute('#toggleTimeline', 'aria-checked'), 'true')
  assert.equal(await page.getAttribute('#toggleTimelineBar', 'aria-expanded'), 'true')
  assert.equal(await page.innerText('#toggleTimelineBar'), '收起')
  assert.equal(await page.locator('.member[data-bot]').count(), withSignals.bots.length)
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('panel.showTimeline'))), true)
  // Verify collapsing back preserves exact vertical position and restores pill click popovers
  const pillTopsCollapsedAgain = await page.evaluate(() =>
    ['active', 'needsPill', 'unreadPill'].map((id) => document.getElementById(id).getBoundingClientRect().top)
  )
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(pillTopsCollapsedAgain[i] - pillTopsBefore[i]) <= 1)
  }
  await page.click('#needsPill')
  await page.locator('#tip.interactive').waitFor()
  await page.keyboard.press('Escape')
  assert.ok(await page.isHidden('#tip'))
  console.log('PASS anchored 3-column overview board, zero jump, native pills, collapsible timeline, escaping, delegation, persistence and responsive layout')

  // Regression 1: Narrow & boundary scroll (390px, 719px, 720px) with 13 items per column using real mouse wheel
  const denseBots = Array.from({ length: 13 }, (_, i) =>
    bot('local', 'Dense Bot ' + String(i + 1).padStart(2, '0'))
  )
  const denseBook = {
    ...withSignals,
    bots: denseBots,
    groups: [
      {
        id: 'home',
        name: '本机组',
        host: 'local',
        workspace: 'folder:00000000-1111-2222-3333-444444444441',
        members: denseBots.map((b) => b.id),
        complete: true
      }
    ],
    sessions: denseBots.map((b, i) => ({
      ...session(b, 'home', 'working', 30 - i),
      sid: 'dense-s-' + (i + 1)
    })),
    needsYou: Array.from({ length: 13 }, (_, i) => ({
      uid: 'dense-ny-' + (i + 1),
      number: 400 + i + 1,
      bot: denseBots[i].id,
      group: 'home',
      chatId: 'dense-chat-' + (i + 1),
      title: '确认项 #' + (i + 1),
      start: now - (20 - i) * 60_000,
      end: 0
    })),
    unreadReplies: Array.from({ length: 13 }, (_, i) => ({
      key: denseBots[i].id + '|dense-unread-' + (i + 1),
      bot: denseBots[i].id,
      group: '',
      sid: 'dense-unread-' + (i + 1),
      title: '未读答复 #' + (i + 1),
      end: now - (20 - i) * 60_000,
      ackAt: 0
    }))
  }
  await refreshSnapshot(pack(denseBook))
  await page.click('#toggleOverviewBar')
  await page.click('#toggleTimelineBar')
  assert.ok(await page.isVisible('#overviewBoard:not(.is-collapsed)'))
  assert.ok(await page.isHidden('#viewport'))
  for (const width of [390, 719, 720]) {
    await page.setViewportSize({ width, height: 800 })
    await page.evaluate(() => {
      localStorage.setItem('panel.dismissedReplies', '{}')
      window.mock.notify({ key: 'panel.dismissedReplies' })
    })
    await page.waitForFunction(() => document.querySelectorAll('#ovUnreadList .pop-row').length === 13)
    for (const listId of ['ovWorkingList', 'ovNeedsList', 'ovUnreadList']) {
      await page.evaluate((id) => {
        document.getElementById(id).scrollTop = 0
      }, listId)
      const listLoc = page.locator('#' + listId)
      const metrics = await listLoc.evaluate((el) => ({
        ch: el.clientHeight,
        sh: el.scrollHeight,
        oy: getComputedStyle(el).overflowY
      }))
      assert.equal(metrics.oy, 'auto', listId + ' must have overflow-y: auto at ' + width + 'px')
      assert.ok(metrics.sh > metrics.ch, listId + ' must overflow vertically at ' + width + 'px')
      const box = await listLoc.boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 40))
      for (let step = 0; step < 12; step++) {
        const atBottom = await listLoc.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 2)
        if (atBottom) break
        await page.mouse.wheel(0, 260)
      }
      const after = await listLoc.evaluate((el) => ({
        st: el.scrollTop,
        ch: el.clientHeight,
        sh: el.scrollHeight
      }))
      assert.ok(
        after.st > 0 && after.st + after.ch >= after.sh - 2,
        listId + ' failed to wheel-scroll to bottom at ' + width + 'px: ' + JSON.stringify(after)
      )
      const lastJump = listLoc.locator('.pop-row').last().locator('[data-jump-kind]')
      const jumpsBeforeScroll = await page.evaluate(() => window.mock.jumpCalls.length)
      await lastJump.click()
      assert.equal(
        await page.evaluate(() => window.mock.jumpCalls.length),
        jumpsBeforeScroll + 1,
        'clicking last item in ' + listId + ' at ' + width + 'px must trigger jump'
      )
    }
  }
  await page.evaluate(() => {
    localStorage.setItem('panel.dismissedReplies', '{}')
    window.mock.notify({ key: 'panel.dismissedReplies' })
  })
  console.log('PASS regression 1: real mouse wheel scrolls to & clicks 13th item in all 3 columns at 390/719/720px')

  // Regression 2: Live per-second timer refresh preserves exact DOM nodes (===), keyboard focus, and held mouse clicks
  await page.setViewportSize({ width: 1080, height: 800 })
  await refreshSnapshot(pack(withSignals))
  // The working row's jump button keeps focus across a real 1s tick.
  const workingBotLink = page.locator('#ovWorkingList [data-jump-kind="bot"]').first()
  await workingBotLink.focus()
  const workingMetaBefore = await page.locator('#ovWorkingList .pop-meta').first().innerText()
  await page.evaluate(() => {
    window.__focusedNode = document.activeElement
  })
  await page.clock.setFixedTime(new Date(now + 2000))
  await page.waitForTimeout(1250)
  const workingMetaAfter = await page.locator('#ovWorkingList .pop-meta').first().innerText()
  assert.notEqual(workingMetaAfter, workingMetaBefore, 'live tick must update working elapsed meta in place')
  assert.equal(
    await page.evaluate(() => document.activeElement === window.__focusedNode),
    true,
    'focus on working Bot jump button must survive live 1s refresh with exact DOM node identity'
  )
  // Focus buttons in needs & unread columns across a minute rollover so waitAge changes in place (staying within LOCAL_TTL)
  for (const [idx, selector] of ['#ovNeedsList [data-ignore-need]', '#ovUnreadList [data-dismiss-reply]'].entries()) {
    const btn = page.locator(selector).first()
    await btn.focus()
    const metaSel = idx === 0 ? '#ovNeedsList .pop-meta' : '#ovUnreadList .pop-meta'
    const metaBefore = await page.locator(metaSel).first().innerText()
    await page.evaluate(() => {
      window.__focusedNode = document.activeElement
    })
    await page.clock.setFixedTime(new Date(now + (idx === 0 ? 62_000 : 65_000)))
    await page.waitForTimeout(1250)
    const metaAfter = await page.locator(metaSel).first().innerText()
    if (idx === 0) assert.notEqual(metaAfter, metaBefore, 'waitAge meta must update in place on minute rollover')
    assert.equal(
      await page.evaluate(() => document.activeElement === window.__focusedNode),
      true,
      'focus on ' + selector + ' must survive live timer refresh with exact DOM node identity'
    )
  }
  // Hold mouse down on a working 「跳转」 button across a live 1s tick, then release -> click must fire!
  await page.clock.setFixedTime(new Date(now + 68_000))
  const workingJump = page.locator('#ovWorkingList [data-jump-kind="bot"]').first()
  const jumpBox = await workingJump.boundingBox()
  const jumpsBeforeHold = await page.evaluate(() => window.mock.jumpCalls.length)
  const holdMetaBefore = await page.locator('#ovWorkingList .pop-meta').first().innerText()
  await page.mouse.move(jumpBox.x + jumpBox.width / 2, jumpBox.y + jumpBox.height / 2)
  await page.mouse.down()
  await page.clock.setFixedTime(new Date(now + 71_000))
  await page.waitForTimeout(1250)
  const holdMetaAfter = await page.locator('#ovWorkingList .pop-meta').first().innerText()
  assert.notEqual(holdMetaAfter, holdMetaBefore, 'tick must fire while mouse is held down')
  await page.mouse.up()
  assert.equal(
    await page.evaluate(() => window.mock.jumpCalls.length),
    jumpsBeforeHold + 1,
    'holding mouse down across 1s tick and releasing must still fire jump click'
  )
  await page.clock.setFixedTime(new Date(now))
  console.log('PASS regression 2: live timer ticks preserve DOM node identity (===), keyboard focus and held mouse clicks')

  // Regression 3: Short viewport (390x600) with 自定义 + 三栏总览 + 时间轴 ALL expanded keeps timeline usable & footer unclipped
  await page.setViewportSize({ width: 390, height: 600 })
  await page.click('#toggleTimelineBar')
  await page.click('#filter')
  assert.ok(await page.isVisible('#filters'))
  assert.ok(await page.isVisible('#overviewBoard:not(.is-collapsed)'))
  assert.ok(await page.isVisible('#viewport'))
  const shortMetrics = await page.evaluate(() => {
    const vp = document.getElementById('viewport').getBoundingClientRect()
    const scale = document.querySelector('#chart .scale').getBoundingClientRect()
    const firstRow = document.querySelector('#chart .track:not(.scale)').getBoundingClientRect()
    return {
      vpHeight: vp.height,
      scaleHeight: scale.height,
      rowHeight: firstRow.height,
      docScrollHeight: document.documentElement.scrollHeight
    }
  })
  assert.ok(
    shortMetrics.vpHeight >= shortMetrics.scaleHeight + shortMetrics.rowHeight,
    'timeline viewport must fit axis + at least 1 row at 390x600: ' + JSON.stringify(shortMetrics)
  )
  assert.ok(shortMetrics.docScrollHeight > 600, 'outer page must scroll vertically at 390x600 when all sections are expanded')
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  const footerBox = await page.evaluate(() => {
    const f = document.querySelector('footer').getBoundingClientRect()
    const b = document.getElementById('board').getBoundingClientRect()
    return { top: f.top, bottom: f.bottom, height: f.height, boardBottom: b.bottom }
  })
  assert.ok(footerBox.height >= 24 && footerBox.top >= 0 && footerBox.bottom <= 601, 'footer must be visible after outer scroll: ' + JSON.stringify(footerBox))
  assert.ok(footerBox.bottom <= footerBox.boardBottom + 1, 'footer must not be clipped by #board')
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.click('#filter')
  console.log('PASS regression 3: 390x600 with filters + overview + timeline keeps timeline >= axis+1 row and footer unclipped via outer scroll')

  // Regression 4: Pinned zero-count empty popovers stay open across refreshes & live ticks
  await page.setViewportSize({ width: 1080, height: 800 })
  await page.click('#toggleOverviewBar')
  assert.ok(await page.isVisible('#overviewBoard.is-collapsed'))
  const emptySignals = { ...book, needsYou: [], unreadReplies: [] }
  await refreshSnapshot(pack(emptySignals))
  assert.equal(await page.innerText('#needsPill'), '等我确认 0')
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 0')
  // Pin zero-count needsPill open, trigger background update refresh + live 1s tick -> stays open!
  await page.click('#needsPill')
  await page.locator('#tip.interactive.pinned').waitFor()
  assert.match(await page.locator('#tip').innerText(), /当前没有待你确认的事项/)
  await page.evaluate(() => window.mock.update())
  await page.clock.setFixedTime(new Date(now + 2000))
  await page.waitForTimeout(1250)
  assert.ok(await page.isVisible('#tip.interactive.pinned'), 'pinned 0-count needs popover must stay open across refresh & tick')
  assert.match(await page.locator('#tip').innerText(), /当前没有待你确认的事项/)
  await page.keyboard.press('Escape')
  assert.ok(await page.isHidden('#tip'))
  // Pin zero-count unreadPill open, trigger background update refresh + live 1s tick -> stays open, closes on outside click!
  await page.click('#unreadPill')
  await page.locator('#tip.interactive.pinned').waitFor()
  assert.match(await page.locator('#tip').innerText(), /暂无已答复待看会话/)
  await page.evaluate(() => window.mock.update())
  await page.clock.setFixedTime(new Date(now + 4000))
  await page.waitForTimeout(1250)
  assert.ok(await page.isVisible('#tip.interactive.pinned'), 'pinned 0-count unread popover must stay open across refresh & tick')
  assert.match(await page.locator('#tip').innerText(), /暂无已答复待看会话/)
  await page.click('#active')
  assert.ok(await page.isHidden('#tip'))
  await page.clock.setFixedTime(new Date(now))
  console.log('PASS regression 4: pinned 0-count empty popovers stay open across refresh & live ticks and dismiss cleanly')

  // Round 2 Regression 5: 390x600 collapsed overview + Customize open + 13 bots/14 active/13 needs/13 unread ->
  // hovering lower-right of pill for 125ms+ never covers trigger pill; clicking in place pins card without accidental jump/dismiss.
  const round2Book = {
    ...denseBook,
    folders: [
      { id: 'f-core', name: 'Core Team', color: '#4ea1ff', keys: denseBots.slice(0, 6).map((b) => b.id) },
      { id: 'f-ops', name: 'Ops Watch', color: '#39d353', keys: denseBots.slice(6, 11).map((b) => b.id) }
    ],
    sessions: [
      ...denseBook.sessions,
      { ...session(denseBots[0], 'home', 'working', 35), sid: 'dense-s-1-extra' }
    ],
    history: [
      {
        bot: denseBots[0].id,
        sid: 'r2-partial',
        group: 'home',
        start: 0,
        end: now - 1800_000,
        until: now - 1800_000,
        result: 'lost'
      }
    ]
  }
  await page.evaluate(() => {
    localStorage.setItem('panel.dismissedReplies', '{}')
    window.mock.notify({ key: 'panel.dismissedReplies' })
  })
  await refreshSnapshot(pack(round2Book))
  await page.setViewportSize({ width: 390, height: 600 })
  assert.ok(await page.isVisible('#overviewBoard.is-collapsed'))
  assert.ok(await page.isVisible('#viewport'))
  await page.click('#filter')
  assert.ok(await page.isVisible('#filters'))
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 13')
  assert.equal(await page.innerText('#needsPill'), '等我确认 13')
  for (const pillId of ['unreadPill', 'needsPill']) {
    await page.mouse.move(1, 1)
    await page.keyboard.press('Escape')
    if (await page.isHidden('#filters')) await page.click('#filter')
    const pBox = await page.locator('#' + pillId).boundingBox()
    const clickX = pBox.x + pBox.width * 0.63
    const clickY = pBox.y + pBox.height * 0.83
    const jumpsBeforeHover = await page.evaluate(() => window.mock.jumpCalls.length)
    const dismissedBefore = await page.evaluate(() => localStorage.getItem('panel.dismissedReplies'))
    await page.mouse.move(clickX, clickY)
    await page.locator('#tip.interactive').waitFor()
    await page.waitForTimeout(150)
    const clearance = await page.evaluate(
      ({ pillId, x, y }) => {
        const pill = document.getElementById(pillId)
        const p = pill.getBoundingClientRect()
        const t = document.getElementById('tip').getBoundingClientRect()
        const hit = document.elementFromPoint(x, y)
        return {
          pTop: p.top,
          pBottom: p.bottom,
          tTop: t.top,
          tBottom: t.bottom,
          clear: t.bottom <= p.top + 0.5 || t.top >= p.bottom - 0.5,
          inside: t.top >= 5 && t.bottom <= innerHeight - 5,
          hitIsPill: pill.contains(hit)
        }
      },
      { pillId, x: clickX, y: clickY }
    )
    assert.ok(clearance.clear && clearance.inside && clearance.hitIsPill, pillId + ' popover overlapped trigger: ' + JSON.stringify(clearance))
    await page.mouse.click(clickX, clickY)
    assert.ok(await page.isVisible('#tip.interactive.pinned'), pillId + ' click in place must pin popover')
    assert.equal(await page.evaluate(() => window.mock.jumpCalls.length), jumpsBeforeHover, pillId + ' click must not trigger jump')
    assert.equal(
      await page.evaluate(() => localStorage.getItem('panel.dismissedReplies')),
      dismissedBefore,
      pillId + ' click must not write panel.dismissedReplies'
    )
    assert.equal(await page.innerText('#unreadPill'), '已答复待看 13')
    await page.mouse.click(clickX, clickY)
    assert.ok(await page.isHidden('#tip'))
  }
  console.log('PASS regression 5 (R2-a): 390x600 hover popover stays clear of trigger pill; click in place pins without misclick')

  // Round 2 Regression 6: Short-window (390x600) pinned 0-item / 1-item popover growing to 13 items recalculates
  // position & max-height while preserving user resize width, focus, and reachable bottom actions.
  const pushSnapshot = async (payload, waitText, panel = page) => {
    await panel.evaluate((value) => {
      window.mock.payload = value
      window.mock.update()
    }, payload)
    if (waitText) await panel.waitForFunction(([id, txt]) => document.getElementById(id)?.textContent === txt, waitText)
  }
  const oneSignalBook = {
    ...round2Book,
    needsYou: round2Book.needsYou.slice(0, 1),
    unreadReplies: []
  }
  await refreshSnapshot(pack(oneSignalBook))
  await page.click('#unreadPill')
  await page.locator('#tip.interactive.pinned').waitFor()
  // Set a custom resized width and verify it survives content growth
  await page.evaluate(() => {
    const tip = document.getElementById('tip')
    tip.style.setProperty('--pop-w', '360px')
  })
  await pushSnapshot(pack(round2Book), ['unreadPill', '已答复待看 13'])
  const unreadGrown = await page.evaluate(() => {
    const tip = document.getElementById('tip')
    const r = tip.getBoundingClientRect()
    const pill = document.getElementById('unreadPill').getBoundingClientRect()
    const btn = tip.querySelector('[data-dismiss-all-replies]')
    const br = btn?.getBoundingClientRect()
    const hit = br ? document.elementFromPoint(br.x + br.width / 2, br.y + br.height / 2) : null
    const list = tip.querySelector('.pop-list')
    return {
      popW: tip.style.getPropertyValue('--pop-w'),
      inside: r.top >= 5 && r.bottom <= 595,
      clear: r.bottom <= pill.top + 0.5 || r.top >= pill.bottom - 0.5,
      listScrollable: !!list && list.scrollHeight > list.clientHeight,
      btnReachable: !!br && br.top >= 0 && br.bottom <= 600 && btn.contains(hit)
    }
  })
  assert.equal(unreadGrown.popW, '360px', 'user resize width must be preserved across growth')
  assert.ok(
    unreadGrown.inside && unreadGrown.clear && unreadGrown.listScrollable && unreadGrown.btnReachable,
    'grown unread popover must fit 600px viewport with reachable bottom action: ' + JSON.stringify(unreadGrown)
  )
  await page.locator('#tip [data-dismiss-all-replies]').click()
  assert.equal(await page.innerText('#unreadPill'), '已答复待看 0')
  await page.evaluate(() => {
    localStorage.setItem('panel.dismissedReplies', '{}')
    window.mock.notify({ key: 'panel.dismissedReplies' })
  })
  // Repeat for 1-item -> 13-item needsPill popover
  await refreshSnapshot(pack(oneSignalBook))
  await page.click('#needsPill')
  await page.locator('#tip.interactive.pinned').waitFor()
  await page.locator('#tip [data-ignore-need]').first().focus()
  await pushSnapshot(pack(round2Book), ['needsPill', '等我确认 13'])
  const needsGrown = await page.evaluate(() => {
    const tip = document.getElementById('tip')
    const r = tip.getBoundingClientRect()
    const pill = document.getElementById('needsPill').getBoundingClientRect()
    const link = tip.querySelector('[data-open-needs-drawer]')
    const lr = link?.getBoundingClientRect()
    const hit = lr ? document.elementFromPoint(lr.x + lr.width / 2, lr.y + lr.height / 2) : null
    return {
      inside: r.top >= 5 && r.bottom <= 595,
      clear: r.bottom <= pill.top + 0.5 || r.top >= pill.bottom - 0.5,
      focusKept: document.activeElement?.matches('#tip [data-ignore-need]'),
      linkReachable: !!lr && lr.top >= 0 && lr.bottom <= 600 && link.contains(hit)
    }
  })
  assert.ok(
    needsGrown.inside && needsGrown.clear && needsGrown.focusKept && needsGrown.linkReachable,
    'grown needs popover must preserve focus and keep footer link reachable: ' + JSON.stringify(needsGrown)
  )
  await page.locator('#tip [data-open-needs-drawer]').click()
  await page.getByRole('dialog').waitFor()
  await page.click('#close')
  console.log('PASS regression 6 (R2-b): 390x600 popover growth (0/1 -> 13 items) recalculates height/position with reachable bottom actions')

  // Round 2 Regression 7: 390x600 with Customize + Overview + Timeline all open keeps footer & #updates unclipped
  // and clickable across ALL 3 locales (both with matching bots AND empty-search state), and desktop 1080x800 has no outer scroll.
  await page.click('#toggleOverviewBar')
  assert.ok(await page.isVisible('#overviewBoard:not(.is-collapsed)'))
  assert.ok(await page.isVisible('#filters'))
  assert.ok(await page.isVisible('#viewport'))
  async function setLocale(locale, panel = page) {
    await panel.evaluate((loc) => {
      window.orca.locale = loc
      document.dispatchEvent(new Event('visibilitychange'))
    }, locale)
    await panel.waitForFunction((loc) => document.documentElement.lang === loc, locale)
  }
  for (const locale of ['en', 'zh-Hans', 'zh-Hant']) {
    await setLocale(locale)
    for (const emptySearch of [false, true]) {
      await page.fill('#search', emptySearch ? 'no-such-bot-xyz' : '')
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      if (emptySearch) assert.ok(await page.isVisible('#empty'), locale + ' #empty must be visible')
      else {
        const vpCheck = await page.evaluate(() => {
          const vp = document.getElementById('viewport').getBoundingClientRect()
          const scale = document.querySelector('#chart .scale').getBoundingClientRect()
          const row = document.querySelector('#chart .track:not(.scale)').getBoundingClientRect()
          return { vpH: vp.height, need: scale.height + row.height }
        })
        assert.ok(vpCheck.vpH >= vpCheck.need, locale + ' viewport floor too small: ' + JSON.stringify(vpCheck))
      }
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      const foot = await page.evaluate(() => {
        const f = document.querySelector('footer').getBoundingClientRect()
        const b = document.getElementById('board').getBoundingClientRect()
        const u = document.getElementById('updates')
        const ur = u.getBoundingClientRect()
        const hit = document.elementFromPoint(ur.x + ur.width / 2, ur.y + ur.height / 2)
        return {
          fTop: f.top,
          fBottom: f.bottom,
          bBottom: b.bottom,
          uTop: ur.top,
          uBottom: ur.bottom,
          uWidth: ur.width,
          uHeight: ur.height,
          uHit: u.contains(hit)
        }
      })
      assert.ok(
        foot.fBottom <= foot.bBottom + 1 &&
          foot.uTop >= 0 &&
          foot.uBottom <= 600.5 &&
          foot.uWidth > 20 &&
          foot.uHeight >= 12 &&
          foot.uHit,
        locale + ' emptySearch=' + emptySearch + ' footer/updates clipped: ' + JSON.stringify(foot)
      )
      await page.locator('#updates').click()
      await page.locator('#upgrade[open]').waitFor()
      await page.click('#dismissUpgrade')
      await page.evaluate(() => window.scrollTo(0, 0))
    }
  }
  await setLocale('zh-Hans')
  await page.click('#filter')
  await page.click('#toggleOverviewBar')
  // Verify normal desktop 1080x800 still keeps timeline scroll internal with zero outer page scroll
  await page.setViewportSize({ width: 1080, height: 800 })
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  const desktopScroll = await page.evaluate(() => ({
    docH: document.documentElement.scrollHeight,
    innerH: window.innerHeight,
    vpSH: document.getElementById('viewport').scrollHeight,
    vpCH: document.getElementById('viewport').clientHeight
  }))
  assert.ok(desktopScroll.docH <= desktopScroll.innerH + 1, 'desktop must not outer-scroll: ' + JSON.stringify(desktopScroll))
  console.log('PASS regression 7 (R2-c): 390x600 footer & updates button unclipped & clickable in en/zh-Hans/zh-Hant (normal + empty search); desktop stays single-screen')

  // Round 2 Regression 8: a11y polish — expanded pills out of Tab order & distinct 3-locale aria-labels on toggle buttons
  const expectedToggleLabels = {
    en: {
      ovExpand: 'Expand 3-column overview',
      ovCollapse: 'Collapse 3-column overview',
      tlExpand: 'Expand work timeline',
      tlCollapse: 'Collapse work timeline'
    },
    'zh-Hans': {
      ovExpand: '展开三栏总览',
      ovCollapse: '收起三栏总览',
      tlExpand: '展开工作时间轴',
      tlCollapse: '收起工作时间轴'
    },
    'zh-Hant': {
      ovExpand: '展開三欄總覽',
      ovCollapse: '收合三欄總覽',
      tlExpand: '展開工作時間軸',
      tlCollapse: '收合工作時間軸'
    }
  }
  for (const [locale, labels] of Object.entries(expectedToggleLabels)) {
    await setLocale(locale)
    // Collapsed overview + expanded timeline
    assert.equal(await page.getAttribute('#toggleOverviewBar', 'aria-label'), labels.ovExpand)
    assert.equal(await page.getAttribute('#toggleTimelineBar', 'aria-label'), labels.tlCollapse)
    assert.notEqual(
      await page.getAttribute('#toggleOverviewBar', 'aria-label'),
      await page.getAttribute('#toggleTimelineBar', 'aria-label')
    )
    assert.equal(await page.locator('#needsPill').evaluate((el) => el.tabIndex), 0)
    assert.equal(await page.locator('#unreadPill').evaluate((el) => el.tabIndex), 0)
    assert.equal(await page.getAttribute('#needsPill', 'aria-disabled'), null)
    assert.equal(await page.getAttribute('#unreadPill', 'aria-disabled'), null)
    // Expand overview -> pills leave Tab order & labels remain distinct
    await page.click('#toggleOverviewBar')
    assert.equal(await page.getAttribute('#toggleOverviewBar', 'aria-label'), labels.ovCollapse)
    assert.equal(await page.locator('#needsPill').evaluate((el) => el.tabIndex), -1)
    assert.equal(await page.locator('#unreadPill').evaluate((el) => el.tabIndex), -1)
    assert.equal(await page.getAttribute('#needsPill', 'aria-disabled'), 'true')
    assert.equal(await page.getAttribute('#unreadPill', 'aria-disabled'), 'true')
    await page.focus('#toggleOverviewBar')
    await page.keyboard.press('Shift+Tab')
    const nextTabId = await page.evaluate(() => document.activeElement?.id || document.activeElement?.className || '')
    assert.ok(
      nextTabId !== 'needsPill' && nextTabId !== 'unreadPill',
      locale + ' Shift+Tab from the overview toggle must skip non-interactive expanded pills, landed on: ' + nextTabId
    )
    // Collapse timeline -> verify expandTimeline aria-label
    await page.click('#toggleTimelineBar')
    assert.equal(await page.getAttribute('#toggleTimelineBar', 'aria-label'), labels.tlExpand)
    await page.click('#toggleTimelineBar')
    await page.click('#toggleOverviewBar')
  }
  console.log('PASS regression 8 (R2-d): expanded status pills removed from Tab order & 3-locale aria-labels distinguish overview vs timeline toggles')

  // Round 2 Regression 9: Narrow-bar alignment when both overview & timeline are expanded (with v1.6.1 folders + incomplete + mark-all-read)
  await page.click('#toggleOverviewBar')
  assert.ok(await page.isVisible('#overviewBoard:not(.is-collapsed)'))
  assert.ok(await page.isVisible('#viewport'))
  for (const locale of ['en', 'zh-Hans', 'zh-Hant']) {
    await setLocale(locale)
    for (const width of [280, 320, 360, 390, 650, 719, 720, 790, 1080]) {
      await page.setViewportSize({ width, height: 800 })
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const checkAlign = await page.evaluate(() => {
        const overflow = [
          'html',
          '.tools-right',
          '#overviewBoard',
          '#tools',
          '.range',
          '.toggle',
          'footer',
          ...Array.from(document.querySelectorAll('.ov-col')).map((_, i) => `.ov-col:nth-child(${i + 1})`)
        ].filter((s) => {
          const el = document.querySelector(s)
          return el && el.scrollWidth > el.clientWidth + 1
        })
        const ovBtn = document.getElementById('toggleOverviewBar').getBoundingClientRect()
        const tlBtn = document.getElementById('toggleTimelineBar').getBoundingClientRect()
        const bar = document.querySelector('.ov-bar').getBoundingClientRect()
        const legend = document.querySelector('.legend').getBoundingClientRect()
        const tools = document.getElementById('tools').getBoundingClientRect()
        const range = document.querySelector('#tools .range').getBoundingClientRect()
        const sameRowAsRange = Math.abs(tlBtn.top - range.top) < Math.min(tlBtn.height, range.height)
        return {
          overflow,
          ovRight: Math.round(ovBtn.right),
          tlRight: Math.round(tlBtn.right),
          barRight: Math.round(bar.right),
          atTop:
            ovBtn.bottom <= bar.bottom &&
            ovBtn.top >= bar.top &&
            bar.bottom <= document.getElementById('ovBody').getBoundingClientRect().top,
          singleRow: legend.top < tlBtn.bottom && legend.bottom > tlBtn.top,
          toolsRight: Math.round(tools.right),
          tlLeftOfRangeOnSameRow: sameRowAsRange && tlBtn.right <= range.left + 1
        }
      })
      if (width >= 600) assert.ok(checkAlign.singleRow, locale + ' ' + width + ' toolbar wrapped')
      assert.deepEqual(checkAlign.overflow, [], locale + ' ' + width + 'px overflow')
      assert.ok(
        Math.abs(checkAlign.ovRight - checkAlign.tlRight) <= 2,
        locale + ' ' + width + 'px toggle buttons misaligned: ' + JSON.stringify(checkAlign)
      )
      assert.ok(
        checkAlign.atTop && checkAlign.barRight - checkAlign.ovRight <= 14,
        locale + ' ' + width + 'px overview toggle not right-aligned in permanent bar: ' + JSON.stringify(checkAlign)
      )
      assert.ok(
        checkAlign.toolsRight - checkAlign.tlRight <= 14,
        locale + ' ' + width + 'px timeline toggle not right-aligned in #tools: ' + JSON.stringify(checkAlign)
      )
      assert.equal(
        checkAlign.tlLeftOfRangeOnSameRow,
        false,
        locale + ' ' + width + 'px timeline toggle must never sit left of .range: ' + JSON.stringify(checkAlign)
      )
    }
  }
  await setLocale('zh-Hans')
  await page.click('#toggleOverviewBar')
  await page.setViewportSize({ width: 1080, height: 800 })
  console.log('PASS regression 9 (R2-e): narrow-bar toggle & header alignment verified across 3 locales and 9 widths with v1.6.1 folders')

  // Start each case collapsed. Reopening a previously scrolled board can hide a first-open focus bug.
  const overviewToggle = page.locator('#toggleOverviewBar')
  const overviewSnapshot = pack(round2Book)
  async function resetToggles(snapshot, locale) {
    await page.mouse.move(1, 1)
    await page.evaluate(() => localStorage.clear())
    await reload()
    await pushSnapshot(snapshot, ['unreadPill', '已答复待看 13'])
    await setLocale(locale)
  }
  async function checkToggleFocus(id, expanded, scenario, panel = page) {
    const state = await panel.locator('#' + id).evaluate(async (button) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const r = button.getBoundingClientRect()
      const clipped = []
      if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) clipped.push('viewport')
      for (let el = button.parentElement; el; el = el.parentElement) {
        const style = getComputedStyle(el)
        if (style.display === 'contents') continue
        const box = el.getBoundingClientRect()
        const top = box.top + el.clientTop
        const left = box.left + el.clientLeft
        if (
          (style.overflowY !== 'visible' && (r.top < top || r.bottom > top + el.clientHeight)) ||
          (style.overflowX !== 'visible' && (r.left < left || r.right > left + el.clientWidth))
        ) {
          clipped.push(el.id || el.className || el.tagName)
        }
      }
      return {
        expanded: button.getAttribute('aria-expanded'),
        focused: button === document.activeElement && button.matches(':focus-visible'),
        hit: button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        clipped,
        y: [r.top, r.bottom]
      }
    })
    const { y, ...actual } = state
    assert.deepEqual(
      actual,
      { expanded: String(expanded), focused: true, hit: true, clipped: [] },
      scenario + ' ' + id + ' y=' + y.join('..')
    )
  }
  async function tabTo(id, panel = page) {
    if (id === 'toggleOverviewBar') await panel.focus('#unreadPill')
    for (let i = 0; i < 100; i++) {
      await page.keyboard.press('Tab')
      if (await panel.evaluate(() => document.activeElement.id) === id) return
    }
    assert.fail('Tab did not reach ' + id)
  }
  // With the timeline collapsed, a stacked overview can grow from 46dvh to 360px.
  const toggleSnapshot = pack({ ...round2Book, history: [], warnings: [], localWarnings: [], remoteWarnings: [] })
  // Cross the stacking breakpoint with the same button focused throughout.
  const resizePanel = async (width) => {
    await page.setViewportSize({ width, height: 600 })
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  }
  for (const locale of Object.keys(expectedToggleLabels)) {
    for (const customize of [false, true]) {
      const scenario = locale + ' resize customize=' + customize
      await resizePanel(720)
      await resetToggles(toggleSnapshot, locale)
      if (customize) {
        await tabTo('filter')
        await page.keyboard.press('Enter')
      }
      await tabTo('toggleOverviewBar')
      await page.keyboard.press('Enter')
      await checkToggleFocus('toggleOverviewBar', true, scenario)
      await resizePanel(719)
      await page.waitForTimeout(1200)
      await checkToggleFocus('toggleOverviewBar', true, scenario)
      await page.keyboard.press('Space')
      await checkToggleFocus('toggleOverviewBar', false, scenario)
      await resizePanel(720)
      await checkToggleFocus('toggleOverviewBar', false, scenario)
      await resizePanel(719)
      await page.keyboard.press('Enter')
      await checkToggleFocus('toggleOverviewBar', true, scenario)
      await resizePanel(720)
      await checkToggleFocus('toggleOverviewBar', true, scenario)
      await tabTo('toggleTimelineBar')
      await page.keyboard.press('Space')
      await checkToggleFocus('toggleTimelineBar', false, scenario)
      await resizePanel(719)
      await checkToggleFocus('toggleTimelineBar', false, scenario)
      await resizePanel(720)
      await checkToggleFocus('toggleTimelineBar', false, scenario)
      await resizePanel(719)
      await page.keyboard.press('Enter')
      await checkToggleFocus('toggleTimelineBar', true, scenario)
      await resizePanel(720)
      await checkToggleFocus('toggleTimelineBar', true, scenario)
      assert.equal(await page.isVisible('#filters'), customize, scenario)
      assert.deepEqual(await page.evaluate(() => window.mock.jumpCalls), [], scenario)
      assert.equal(await page.evaluate(() => localStorage.getItem('panel.dismissedReplies')), null, scenario)
    }
  }

  // Pointer activation and scrolling a focused button out of view must not opt into auto-scroll.
  await resetToggles(toggleSnapshot, 'zh-Hans')
  await page.click('#filter')
  await overviewToggle.click()
  await resizePanel(719)
  const toggleScroll = () => page.evaluate(() => [window.scrollY, document.getElementById('overviewBoard').scrollTop])
  assert.deepEqual(await toggleScroll(), [0, 0], 'mouse overview resize')
  await resizePanel(720)
  await page.click('#toggleTimelineBar')
  await resizePanel(719)
  assert.deepEqual(await toggleScroll(), [0, 0], 'mouse timeline resize')
  assert.deepEqual(await page.evaluate(() => window.mock.jumpCalls), [])
  assert.equal(await page.evaluate(() => localStorage.getItem('panel.dismissedReplies')), null)
  await resizePanel(720)
  await resetToggles(toggleSnapshot, 'zh-Hans')
  await tabTo('toggleOverviewBar')
  await page.keyboard.press('Enter')
  await checkToggleFocus('toggleOverviewBar', true, 'before manual scroll')
  await resizePanel(719)
  await checkToggleFocus('toggleOverviewBar', true, 'before manual scroll')
  await overviewToggle.hover()
  await page.mouse.wheel(0, -600)
  await page.waitForFunction(() => document.getElementById('overviewBoard').scrollTop === 0)
  await resizePanel(718)
  await resizePanel(719)
  await page.waitForTimeout(1200)
  assert.equal(await page.evaluate(() => document.activeElement.id), 'toggleOverviewBar')
  assert.deepEqual(await toggleScroll(), [0, 0], 'resize and live ticks preserve manual scroll')
  assert.deepEqual(await page.evaluate(() => window.mock.jumpCalls), [])
  assert.equal(await page.evaluate(() => localStorage.getItem('panel.dismissedReplies')), null)
  console.log('PASS keyboard focus across 720/719px reflow without overriding mouse or manual scroll')

  for (const [width, height] of [[719, 600], [390, 700], [390, 400], [390, 600], [720, 600]]) {
    await page.setViewportSize({ width, height })
    for (const customize of [true, false]) {
      for (const locale of Object.keys(expectedToggleLabels)) {
        const scenario = [width, height, locale, 'customize=' + customize].join(' ')
        await resetToggles(toggleSnapshot, locale)
        if (customize) {
          await tabTo('filter')
          await page.keyboard.press('Enter')
        }
        await tabTo('toggleOverviewBar')
        await page.keyboard.press('Enter')
        await checkToggleFocus('toggleOverviewBar', true, scenario)
        await page.keyboard.press('Space')
        await checkToggleFocus('toggleOverviewBar', false, scenario)
        await page.keyboard.press('Space')
        await checkToggleFocus('toggleOverviewBar', true, scenario)
        await tabTo('toggleTimelineBar')
        for (const key of ['Enter', 'Space']) {
          await page.keyboard.press(key)
          await checkToggleFocus('toggleTimelineBar', false, scenario + ' ' + key)
          if (width === 719 && customize && key === 'Enter') {
            const elapsed = page.locator('#ovWorkingList .pop-meta').first()
            const previous = await elapsed.innerText()
            await page.clock.setFixedTime(new Date(now + 2000))
            await page.waitForTimeout(1450)
            assert.notEqual(await elapsed.innerText(), previous)
            await checkToggleFocus('toggleTimelineBar', false, scenario + ' after tick')
            // Scrolling away deliberately must survive the next update.
            await page.mouse.wheel(0, -600)
            await page.waitForFunction(() => window.scrollY === 0)
            await page.clock.setFixedTime(new Date(now))
            await page.waitForFunction(
              (text) => document.querySelector('#ovWorkingList .pop-meta').innerText === text,
              previous
            )
            assert.equal(await page.evaluate(() => scrollY), 0, scenario + ' manual scroll')
          }
          await page.keyboard.press(key)
          await checkToggleFocus('toggleTimelineBar', true, scenario + ' ' + key)
        }
        if (width === 719 && customize) {
          await page.evaluate(() => window.scrollTo(0, 0))
          await page.click('#toggleTimelineBar')
          assert.equal(await page.evaluate(() => scrollY), 0, scenario + ' mouse collapse')
        }
        assert.equal(await page.isVisible('#filters'), customize, scenario)
        assert.deepEqual(await page.evaluate(() => window.mock.jumpCalls), [], scenario)
        assert.equal(await page.evaluate(() => localStorage.getItem('panel.dismissedReplies')), null, scenario)
      }
    }
  }
  console.log('PASS keyboard toggles stay visible through reflow and live updates, preserving manual scroll')

  for (const width of [390, 719, 720]) {
    await page.setViewportSize({ width, height: 600 })
    for (const [locale, labels] of Object.entries(expectedToggleLabels)) {
      for (const light of [false, true]) {
        for (const input of ['Enter', 'Space', 'mouse']) {
          const scenario = [width, locale, light ? 'light' : 'dark', input].join(' ')
          await resetToggles(overviewSnapshot, locale)
          await page.evaluate((on) => document.documentElement.classList.toggle('light', on), light)
          assert.equal(await overviewToggle.getAttribute('aria-label'), labels.ovExpand, scenario)
          assert.equal(await page.getAttribute('#toggleTimelineBar', 'aria-expanded'), 'true', scenario)
          if (input === 'mouse') {
            await overviewToggle.click()
            assert.equal(await page.locator('#overviewBoard').evaluate((el) => el.scrollTop), 0, scenario)
            if (width < 720) {
              const top = await overviewToggle.boundingBox()
              await page.hover('#ovUnreadList')
              await page.mouse.wheel(0, 600)
              await page.waitForFunction(() => document.getElementById('ovUnreadList').scrollTop > 0)
              assert.deepEqual(await overviewToggle.boundingBox(), top)
            }
          } else {
            await page.focus('#toggleOverviewBar')
            await page.keyboard.press('Shift+Tab')
            await page.keyboard.press('Shift+Tab')
            assert.equal(await page.evaluate(() => document.activeElement.id), 'needsPill', scenario)
            for (const id of ['unreadPill', 'toggleOverviewBar']) {
              await page.keyboard.press('Tab')
              assert.equal(await page.evaluate(() => document.activeElement.id), id, scenario)
            }
            await page.keyboard.press(input)
            await checkToggleFocus('toggleOverviewBar', true, scenario)
          }
          assert.equal(await overviewToggle.getAttribute('aria-label'), labels.ovCollapse, scenario)
          assert.equal(await page.locator('#ovUnreadList .pop-row').count(), 13, scenario)
          if (input !== 'mouse') {
            await page.keyboard.press(input)
            await checkToggleFocus('toggleOverviewBar', false, scenario)
          }
          assert.deepEqual(await page.evaluate(() => window.mock.jumpCalls), [], scenario)
          assert.equal(await page.evaluate(() => localStorage.getItem('panel.dismissedReplies')), null, scenario)
        }
      }
    }
  }
  console.log('PASS first overview expansion keeps keyboard focus visible without scrolling on mouse clicks')

  // A saved preference can arrive after Tab, either on startup or from the standalone view.
  const sharedSnapshot = pack({
    ...denseBook,
    warnings: [],
    localWarnings: [],
    remoteWarnings: [],
    needsYou: denseBook.needsYou.slice(0, 12),
    unreadReplies: denseBook.unreadReplies.slice(0, 12)
  })
  await page.setViewportSize({ width: 390, height: 600 })
  await page.mouse.move(1, 1)
  async function preparePreference(locale, customize, timeline, delayed) {
    const key = timeline ? 'panel.showTimeline' : 'panel.showOverviewBoard'
    await page.evaluate(
      ({ locale, timeline, delayed, key }) => {
        localStorage.clear()
        sessionStorage.setItem('initialLocale', locale)
        if (timeline) localStorage.setItem('panel.showOverviewBoard', 'true')
        if (delayed) localStorage.setItem(key, JSON.stringify(!timeline))
      },
      { locale, timeline, delayed, key }
    )
    await reload(delayed ? key : '')
    await pushSnapshot(sharedSnapshot)
    await page.waitForFunction(() => document.getElementById('unreadPill').textContent.endsWith(' 12'))
    assert.equal(await page.getAttribute('html', 'lang'), locale)
    if (customize) {
      await tabTo('filter')
      await page.keyboard.press('Enter')
    }
  }
  for (const delayed of [true, false]) {
    const editor = delayed ? null : await context.newPage()
    if (editor) {
      await editor.clock.setFixedTime(new Date(now))
      await editor.setViewportSize({ width: 1260, height: 820 })
      editor.on('pageerror', (e) => errors.push(e.message))
    }
    for (const locale of Object.keys(expectedToggleLabels)) {
      for (const customize of [false, true]) {
        for (const timeline of [false, true]) {
          const scenario = [locale, 'customize=' + customize, delayed ? 'startup' : 'sync'].join(' ')
          const id = timeline ? 'toggleTimelineBar' : 'toggleOverviewBar'
          await preparePreference(locale, customize, timeline, delayed)
          if (editor) {
            await editor.goto('https://attendance.invalid/panel.html?editor')
            await pushSnapshot(sharedSnapshot, ['unreadPill', '已答复待看 12'], editor)
            await setLocale(locale, editor)
          }
          await tabTo(id)
          await checkToggleFocus(id, timeline, scenario + ' before')
          if (editor) await editor.click('#' + id)
          else await resume()
          await page.waitForSelector('#' + id + '[aria-expanded="' + !timeline + '"]')
          await checkToggleFocus(id, !timeline, scenario)
          assert.equal(await page.isVisible('#filters'), customize, scenario)
          assert.deepEqual(await page.evaluate(() => window.mock.jumpCalls), [], scenario)
          assert.equal(await page.evaluate(() => localStorage.getItem('panel.dismissedReplies')), null, scenario)
        }
      }
    }
    await editor?.close()
  }
  // A pending read must not chase pointer focus, a new focus target or a manual scroll.
  for (const input of ['pointer', 'move', 'scroll']) {
    const timeline = input === 'scroll'
    const id = timeline ? 'toggleTimelineBar' : 'toggleOverviewBar'
    // The overview now starts at the top. Keep the timeline toggle below the fold for the scroll case.
    await page.setViewportSize({ width: 390, height: timeline ? 300 : 600 })
    await preparePreference('en', timeline, timeline, true)
    if (input === 'pointer') {
      await overviewToggle.hover()
      await page.mouse.down()
      await page.mouse.move(1, 1)
      await page.mouse.up()
      assert.ok(await overviewToggle.evaluate((b) => document.activeElement === b && !b.matches(':focus-visible')))
    } else {
      await tabTo(id)
      await checkToggleFocus(id, timeline, input)
    }
    await page.evaluate(async (input) => {
      if (input === 'move') requestAnimationFrame(() => document.getElementById('filter').focus())
      if (input === 'scroll') {
        window.scrollTo(0, 0)
        if (document.activeElement.getBoundingClientRect().top < innerHeight) throw Error('Expected hidden toggle')
      }
      window.mock.resume()
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, input)
    assert.equal(await page.getAttribute('#' + id, 'aria-expanded'), String(!timeline), input)
    assert.equal(await page.evaluate(() => document.activeElement.id), input === 'move' ? 'filter' : id, input)
    assert.deepEqual(await toggleScroll(), [0, 0], input)
  }
  console.log('PASS visible keyboard toggles survive delayed preferences and changes from the standalone view')

  // Parent-driven iframe layout can deliver intersection changes before the child's resize event.
  await page.context().setOffline(true)
  await page.setViewportSize({ width: 1050, height: 740 })
  await page.mouse.move(1, 1)
  await page.addInitScript(() => localStorage.clear())
  await page.route('**/embed.html', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><body style="margin:0">
      <iframe width="720" height="600" style="display:block;border:0;margin:45px 10px 0 auto"
        src="https://attendance.invalid/panel.html"></iframe>`
  }))
  for (const host of ['attendance.invalid', 'host.invalid']) {
    for (const locale of Object.keys(expectedToggleLabels)) {
      for (const key of ['Enter', 'Space']) {
        const scenario = [host, locale, key].join(' ')
        await page.goto('https://' + host + '/embed.html')
        const panel = page.frame({ url: 'https://attendance.invalid/panel.html' })
        await panel.locator('#host option[value="peer"]').waitFor({ state: 'attached' })
        await pushSnapshot(toggleSnapshot, ['unreadPill', '已答复待看 13'], panel)
        await setLocale(locale, panel)
        assert.equal(await panel.isVisible('#filters'), false, scenario)
        assert.equal(await panel.getAttribute('#toggleOverviewBar', 'aria-expanded'), 'false', scenario)
        assert.equal(await panel.getAttribute('#toggleTimelineBar', 'aria-expanded'), 'true', scenario)
        await tabTo('toggleOverviewBar', panel)
        await page.keyboard.press(key)
        await checkToggleFocus('toggleOverviewBar', true, scenario, panel)
        for (const width of [719, 720]) {
          await page.locator('iframe').evaluate(async (el, [key, width]) => {
            await new Promise((resolve) => requestAnimationFrame(resolve))
            if (key === 'Enter') el.width = String(width)
            else el.style.width = width + 'px'
          }, [key, width])
          if (width === 719) await page.waitForTimeout(1200)
          await panel.waitForFunction((w) => innerWidth === w, width)
          await checkToggleFocus('toggleOverviewBar', true, scenario + ' ' + width, panel)
        }
        assert.deepEqual(await panel.evaluate(() => window.mock.jumpCalls), [], scenario)
        assert.equal(await panel.evaluate(() => localStorage.getItem('panel.dismissedReplies')), null, scenario)
      }
    }
  }
  console.log('PASS focused overview stays visible when a same- or cross-origin parent resizes the iframe')

  assert.deepEqual(errors, [])
  console.log(
    'PASS filter persistence, startup races, synchronization, host/group, reset, IME and storage errors'
  )
} finally {
  await browser.close()
}

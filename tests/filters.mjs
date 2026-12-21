import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { deflateRawSync } from 'node:zlib'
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
  localAt: now,
  remoteAt: now,
  localWarnings: ['本机群成员名册未同步', '共同提示'],
  remoteWarnings: ['配对主机未覆盖', '共同提示'],
  warnings: ['本机群成员名册未同步', '配对主机未覆盖', '共同提示', '同步异常，等待重试'],
  bots: [local, ...peer],
  groups: [
    ...pending.groups,
    { id: 'team', name: '配对组', host: 'peer', members: peer.slice(0, 4).map((b) => b.id), complete: true },
    { id: 'partial', name: '未同步组', host: 'peer', members: [], complete: false }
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
const defaults = { search: '', group: '', host: '', state: 'all', sort: 'state' }
const team = { search: 'dev', group: 'team', host: 'peer', state: 'working', sort: 'name' }
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--disable-background-networking', '--disable-component-update']
})
try {
  const page = await browser.newPage()
  await page.clock.setFixedTime(new Date(now))
  page.setDefaultTimeout(3500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', async (route) => {
    const f = new URL(route.request().url()).pathname.slice(1)
    if (!['panel.html', 'panel.css', 'panel.ts', 'model.ts', 'timeline.ts', 'excel.ts'].includes(f))
      return route.abort()
    const text = await readFile('src/' + f, 'utf8')
    return route.fulfill({
      contentType: f.endsWith('.ts') ? 'text/javascript' : f.endsWith('css') ? 'text/css' : 'text/html',
      body: f.endsWith('.ts') ? stripTypeScriptTypes(text) : text
    })
  })
  await page.addInitScript(
    ({ full, pending }) => {
      const mode = sessionStorage.getItem('mode')
      sessionStorage.removeItem('mode')
      const mock = {
        writes: [],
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
      if (mode === 'read' || mode === 'snapshot') mock.hold(mode)
      window.orca = {
        storage: {
          async get(key) {
            const value = JSON.parse(localStorage.getItem(key))
            if (key === 'panel.filters' && mock.read) await mock.read
            return value
          },
          async set(key, value) {
            mock.writes.push(value)
            if (mock.write) await mock.write
            if (mock.failSearch === value.search) throw Error('storage unavailable')
            localStorage.setItem(key, JSON.stringify(value))
            if (!mock.silent) mock.notify({ key })
          },
          onDidChange(listener) {
            mock.notify = listener
          }
        },
        plugin: {
          on(name, listener) {
            if (name === 'attendance.update') mock.update = listener
          },
          async request(name) {
            if (name !== 'attendance.snapshot') throw Error('unexpected request')
            if (mock.snapshot) await mock.snapshot
            return mock.partial ? pending : full
          }
        }
      }
    },
    { full: pack(book), pending: pack(pending) }
  )

  const rows = page.locator('button.member')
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
  }
  async function checkTeam() {
    await page.getByText('配对组 · 今日工作时段', { exact: true }).waitFor()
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
  await page.goto('https://attendance.invalid/panel.html')
  await ready()
  await check(defaults)
  assert.equal(await page.innerText('#notice'), book.warnings.join(' · '))
  await page.click('#filter')
  await page.fill('#search', team.search)
  await page.selectOption('#host', team.host)
  assert.equal(await page.innerText('#notice'), '配对主机未覆盖 · 共同提示 · 同步异常，等待重试')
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
  await page.click('#refresh')
  await page.locator('#refresh:enabled').waitFor()
  assert.deepEqual(await page.evaluate(() => window.mock.assignments), [])

  const home = { ...defaults, group: 'home', host: 'local', state: 'waiting' }
  await change(home)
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
  assert.equal(await page.innerText('#notice'), '本机群成员名册未同步 · 共同提示 · 同步异常，等待重试')
  const switched = { ...team, host: 'local', group: '' }
  assert.deepEqual(await saved(), switched)
  await reload()
  await check(switched)
  await change({ ...defaults, host: 'missing', group: 'gone' })
  await check(defaults)
  assert.equal(await rows.count(), book.bots.length)
  await page.click('#filter')
  await page.selectOption('#group', 'home')
  assert.equal(await page.innerText('#notice'), '本机群成员名册未同步 · 共同提示 · 同步异常，等待重试')
  assert.deepEqual(await saved(), { ...defaults, group: 'home' })
  await page.selectOption('#host', 'local')
  assert.deepEqual(await saved(), { ...defaults, group: 'home', host: 'local' })

  await change({ ...team, host: '', group: 'partial' })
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
  assert.deepEqual(errors, [])
  console.log(
    'PASS filter persistence, startup races, synchronization, host/group, reset, IME and storage errors'
  )
} finally {
  await browser.close()
}

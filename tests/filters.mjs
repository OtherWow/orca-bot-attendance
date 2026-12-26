import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { deflateRawSync } from 'node:zlib'
import { findChrome } from './chrome.mjs'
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
const defaults = { search: '', group: '', host: '', state: 'all', sort: 'state' }
const team = { search: 'dev', group: 'team', host: 'peer', state: 'working', sort: 'name' }
const browser = await chromium.launch({
  executablePath: findChrome(),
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
    if (!['panel.html', 'panel.css', 'panel.ts', 'model.ts', 'timeline.ts', 'i18n.ts', 'locales.ts'].includes(f))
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
        rangeWrites: [],
        jumpCalls: [],
        releases: [],
        releaseCalls: [],
        releaseState(next) {
          return { current: '1.6.0', version: '1.6.1', notes: '', ...next }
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
      if (mode === 'read' || mode === 'snapshot' || mode === 'rangeRead') mock.hold(mode)
      window.orca = {
        locale: 'zh-Hans',
        storage: {
          async get(key) {
            const value = JSON.parse(localStorage.getItem(key))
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
              return { ok: true }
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
    assert.equal(await page.isVisible('#clearFilters'), selected)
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
  assert.equal(await page.innerText('footer #version'), 'v1.6.0')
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
    await page.click('#refresh')
    await page.locator('#refresh:enabled').waitFor()
  }
  const interrupted = '同步中断，显示上次记录'
  const oversized = pack({ ...pending, padding: '大'.repeat(700_000) })
  assert.ok(oversized.length < 10_000)
  await refreshSnapshot(oversized)
  assert.ok((await page.innerText('#notice')).includes(interrupted))
  assert.equal(await rows.count(), book.bots.length, 'oversized snapshot must preserve the last good view')
  assert.deepEqual(errors, [])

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
  assert.ok(!(await page.innerText('#notice')).includes(interrupted))
  for (const selector of ['button.member', '#incomplete']) {
    await page.click(selector)
    assert.equal(await page.locator('#detail .event-top').getByText('已结束', { exact: true }).count(), 1)
    assert.doesNotMatch(await page.innerText('#detail'), /function Object|native code/)
    await page.click('#close')
  }
  for (const invalid of [
    pack(book) + ' '.repeat(3_000_001),
    pack({ ...book, groups: null }),
    pack({ ...book, sessions: {} }),
    pack({ ...book, warnings: false })
  ]) {
    await refreshSnapshot(invalid)
    assert.ok((await page.innerText('#notice')).includes(interrupted))
    assert.equal(await rows.count(), 1)
  }
  await refreshSnapshot(pack(book))
  assert.deepEqual(errors, [])
  assert.equal(await rows.count(), book.bots.length)
  console.log('PASS snapshot size and shape limits, recovery and safe record labels')
  assert.equal(await page.innerText('#notice'), book.warnings.join(' · '))
  assert.equal(await page.textContent('#host option[value="peer"]'), '配对 · Orchid')
  await page.click('#filter')
  await page.fill('#search', 'orchid')
  assert.equal(await rows.count(), peer.length)
  assert.equal(await page.locator('button.member[data-bot^="local/"]').count(), 0)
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
    assert.equal(await page.innerText('#currentVersion'), '当前版本 v1.6.0')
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
    await push({ stage: 'available', message: '发现新版本 v1.6.1', notes: '通过 Orca 更新' })
    await checkHidden()
    await resumeRelease()
    assert.equal(await page.innerText('#updateMessage'), '发现新版本 v1.6.1', 'ignore a stale check reply')
    await page.locator('#applyRelease').waitFor()
    assert.equal(await page.innerText('#applyRelease'), '更新至 v1.6.1')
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
    await push({ stage: 'updated', current: '1.6.1', message: '已更新至 v1.6.1，等待面板重新加载' })
    await checkProgress(100, '更新已完成，等待 Orca 重载面板', '已用 1 分 01 秒', true)
    await page.locator('#getRelease:enabled').waitFor()
    assert.deepEqual(await calls(), ['check', 'install'])
    assert.equal(await page.innerText('#version'), 'v1.6.1')
    assert.equal(await page.innerText('#currentVersion'), '当前版本 v1.6.1')
    assert.equal(await page.innerText('#updateMessage'), '已更新至 v1.6.1，等待面板重新加载')
    await page.clock.runFor(3000)
    assert.equal(await elapsed(), '已用 1 分 01 秒', 'completion freezes elapsed time')
    assert.deepEqual(await calls(), ['check', 'install'], 'settled events must stop polling')

    for (const [stage, message, notes] of [
      ['manual', '新版本需要重新授权', '请在 Orca 中审核。'],
      ['latest', '当前已是最新版本', ''],
      ['failed', '检查更新失败，请检查网络后重试', '']
    ]) {
      await queue({ stage, message, notes, current: '1.6.1' })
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
    assert.equal(await page.innerText('#version'), 'v1.6.0', 'ignore pushes while closed')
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
            'header',
            '.actions',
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
            const centers = await page.locator('#filters > label, #reset').evaluateAll((controls) =>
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
  assert.equal(await page.innerText('#heading'), '配对 · Orchid · 今日工作时段')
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
      { uid: 'ny-2', number: 202, bot: local.id, group: '', chatId: '00000000-1111-2222-3333-444444444442', title: '核对并发显示方案', start: now - 1800_000, end: 0 },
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
  assert.equal(await page.locator('button.member[data-bot="local/Dev Local"].multi').getAttribute('data-concur'), '2')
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
  assert.equal(await page.locator('button.member[data-bot="local/Dev Local"]').getAttribute('data-concur'), null)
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
  await page.locator('#refresh:enabled').waitFor()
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
        ['html', 'header', '#overviewBoard', '#tools', 'footer'].filter((s) => {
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
  assert.equal(await page.locator('header .signal').count(), 0)
  assert.equal(await page.locator('header #active, header #needsPill, header #unreadPill').count(), 0)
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
  assert.equal(await page.locator('#overviewBoard .ov-count').count(), 0)

  const colWorking = page.locator('#overviewBoard .ov-col[data-col="working"]')
  const colNeeds = page.locator('#overviewBoard .ov-col[data-col="needs"]')
  const colUnread = page.locator('#overviewBoard .ov-col[data-col="unread"]')
  for (const col of [colWorking, colNeeds, colUnread]) {
    const hasDot = await col.locator('.ov-head .ov-pill').evaluate((el) => {
      const before = getComputedStyle(el, '::before')
      const style = getComputedStyle(el)
      return before.width === '6px' && before.height === '6px' && parseFloat(style.borderTopWidth) >= 1
    })
    assert.ok(hasDot, 'column header pill must reuse native pill dot + border styling')
  }
  // Local active Bot shows concurrency badge ×2 and local jump button; remote Bots show host label and NO jump button
  const localWorkingRow = colWorking.locator('.pop-row', { hasText: 'Dev Local' })
  assert.equal(await localWorkingRow.locator('.ov-concur').innerText(), '×2')
  assert.equal(await localWorkingRow.locator('.tag', { hasText: '本机组' }).count(), 1)
  assert.equal(await localWorkingRow.locator('[data-jump-kind="bot"]').count(), 1)
  const remoteWorkingRow = colWorking.locator('.pop-row', { hasText: 'Dev Z' })
  assert.match(await remoteWorkingRow.locator('.ov-host').innerText(), /配对 · Orchid/)
  assert.equal(await remoteWorkingRow.locator('[data-jump-kind]').count(), 0, 'remote Bot must not show local jump button')
  // Local working Bot jump & Bot detail drawer trigger work via overview board delegation
  const jumpsBefore = await page.evaluate(() => window.mock.jumpCalls.length)
  await localWorkingRow.locator('[data-jump-kind="bot"]').click()
  assert.equal(await page.evaluate(() => window.mock.jumpCalls.length), jumpsBefore + 1)
  assert.deepEqual(await page.evaluate(() => window.mock.jumpCalls.at(-1)), { kind: 'bot', botId: local.id })
  await localWorkingRow.locator('[data-open-bot]').click()
  await page.getByRole('dialog', { name: 'Bot 详情' }).waitFor()
  await page.click('#close')

  // Expanded pills do not open redundant popovers on hover/click
  const needsPillBox = await page.locator('#needsPill').boundingBox()
  await page.mouse.move(needsPillBox.x + needsPillBox.width / 2, needsPillBox.y + needsPillBox.height / 2)
  assert.ok(await page.isHidden('#tip'))
  await page.click('#needsPill')
  assert.ok(await page.isHidden('#tip'))
  await page.click('#unreadPill')
  assert.ok(await page.isHidden('#tip'))

  // Needs column inline actions: jump, ignore, and drawer restore
  await colNeeds.locator('[data-jump-kind]').first().click()
  assert.equal(await page.evaluate(() => window.mock.jumpCalls.length), jumpsBefore + 2)
  await colNeeds.locator('[data-ignore-need="ny-1"]').click()
  assert.equal(await page.innerText('#needsPill'), '等我确认 1')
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
    for (const width of [280, 320, 390, 673, 720, 1080, 1440]) {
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
        ['html', 'header', '#overviewBoard', 'footer', ...Array.from(document.querySelectorAll('.ov-col')).map((_, i) => `.ov-col:nth-child(${i + 1})`)].filter((s) => {
          const el = document.querySelector(s)
          return el && el.scrollWidth > el.clientWidth + 1
        })
      )
      assert.deepEqual(overflow, [], 'overview board overflow at ' + width + 'px')
    }
    await checkContrast(colWorking.locator('.ov-pill'), false)
    await checkContrast(colNeeds.locator('.ov-pill'), false)
    await checkContrast(colUnread.locator('.ov-pill'), false)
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
    for (const width of [280, 320, 390, 673, 720, 1080, 1440]) {
      await page.setViewportSize({ width, height: 800 })
      const [r1, r2] = await page.evaluate(() => [
        document.getElementById('toggleOverviewBar').getBoundingClientRect().right,
        document.getElementById('toggleTimelineBar').getBoundingClientRect().right
      ])
      assert.ok(Math.abs(r1 - r2) <= 1, 'collapsed toggle buttons misaligned at ' + width + 'px: ' + r1 + ' vs ' + r2)
      const overflow = await page.evaluate(() =>
        ['html', 'header', '#overviewBoard', '#tools', 'footer'].filter((s) => {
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
  assert.equal(await page.locator('button.member').count(), withSignals.bots.length)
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
  // Focus working Bot name, advance live clock + wait across a real 1s tick, assert exact node identity (===)
  const workingBotLink = page.locator('#ovWorkingList .ov-bot-link').first()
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
    'focus on working Bot name must survive live 1s refresh with exact DOM node identity'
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
  await page.click('#heading')
  assert.ok(await page.isHidden('#tip'))
  await page.clock.setFixedTime(new Date(now))
  console.log('PASS regression 4: pinned 0-count empty popovers stay open across refresh & live ticks and dismiss cleanly')

  assert.deepEqual(errors, [])
  console.log(
    'PASS filter persistence, startup races, synchronization, host/group, reset, IME and storage errors'
  )
} finally {
  await browser.close()
}

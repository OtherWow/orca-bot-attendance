import { checkProbe } from './probe.mjs'
import { checkRolling } from './three-hours.mjs'
import { findChrome, refreshPanel } from './chrome.mjs'
import { join } from 'node:path'
import { orcaDataDir, resolvePluginKey } from '../src/entry.ts'
import { inflateRawSync, deflateRawSync } from 'node:zlib'
import { chromium } from '../.dev/node_modules/playwright-core/index.mjs'
import { stripTypeScriptTypes } from 'node:module'
import { readFile } from 'node:fs/promises'
import { syncLocal, syncPeers } from '../src/native.ts'
import { avatarChunk, collect, localReader } from '../src/source.ts'
import { empty } from '../src/model.ts'
import assert from 'node:assert/strict'

const book = empty()
let roster = []
if (process.argv.includes('--stored')) {
  const key = await resolvePluginKey()
  const file = join(orcaDataDir(), 'plugins-data', key, 'storage.json')
  const store = JSON.parse(await readFile(file, 'utf8'))
  Object.assign(book, JSON.parse(inflateRawSync(Buffer.from(store['attendance.v1'], 'base64'))))
  if (process.argv.includes('--preview')) {
    const data = await localReader()()
    roster = data.roster ?? []
    syncLocal(book, data, Date.now())
  }
} else {
  const data = await collect(),
    now = Date.now()
  roster = data.roster ?? []
  syncLocal(book, data, now)
  syncPeers(book, data.page, now)
}
console.log({
  bots: book.bots.length,
  history: book.history.length,
  groups: book.groups.length,
  warnings: book.warnings
})
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--disable-background-networking', '--disable-component-update']
})
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 752 }, hasTouch: true })
  page.setDefaultTimeout(3500)
  const errors = []
  const loaded = new Set()
  await page.exposeFunction('readAvatar', ({ botId, avatar, index }) => {
    const bot = roster.find((r) => 'local/' + r.id === botId && r.avatar === avatar)
    if (!bot) return null
    return avatarChunk(bot, index).then((chunk) => {
      if (chunk && !chunk.more) loaded.add(botId)
      return chunk
    })
  })
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', async (route) => {
    const f = new URL(route.request().url()).pathname.slice(1)
    if (!['panel.html', 'panel.css', 'panel.ts', 'model.ts', 'timeline.ts', 'topology.ts', 'i18n.ts', 'locales.ts'].includes(f))
      return route.abort()
    const text = await readFile('src/' + f, 'utf8')
    return route.fulfill({
      contentType: f.endsWith('.ts') ? 'text/javascript' : f.endsWith('css') ? 'text/css' : 'text/html',
      body: f.endsWith('.ts') ? stripTypeScriptTypes(text) : text
    })
  })

  await page.addInitScript(
    (book) => {
      window.orca = {
        locale: 'zh-Hans',
        plugin: {
          on() {},
          request: async (name, opts) => {
            if (name === 'attendance.avatar') return window.readAvatar(opts)
            if (name === 'attendance.jump') return { ok: true }
            if (name === 'attendance.release') {
              window.releaseCalls.push(opts.action)
              if (opts.action === 'install') window.installStartedAt = Date.now() - 24_000
              if (opts.action !== 'check') {
                return {
                  stage: 'installing',
                  current: '1.7.0',
                  version: '1.7.1',
                  message: '本地市场目录较旧，正在自动刷新社区目录（约 30–60 秒）…',
                  notes: '',
                  phase: 'refresh-catalog',
                  progress: 60,
                  step: '阶段 2 · 正在刷新 Orca 社区目录（约 30–60 秒）',
                  startedAt: window.installStartedAt
                }
              }
              return {
                stage: 'available',
                current: '1.7.0',
                version: '1.7.1',
                message: '发现新版本 v1.7.1',
                notes: '将通过 Orca 更新插件。如需重新授权，请在 Orca 中审核。'
              }
            }
            if (name !== 'attendance.snapshot') throw Error('unexpected request')
            if (opts.refresh) window.refreshCalls++
            return book
          }
        }
      }
      window.refreshCalls = 0
      window.releaseCalls = []
    },
    deflateRawSync(JSON.stringify(book)).toString('base64')
  )
  page.on('pageerror', (e) => console.error(e.message))
  await page.goto('https://attendance.invalid/panel.html')
  assert.equal(await page.innerText('#version'), 'v1.7.0')
  assert.equal(await page.locator('[data-view], #list, #blocked, #state option[value="waiting"]').count(), 0)
  const shot = async (name) => page.screenshot({ path: '.dev/' + name + '.png' })
  const rows = page.locator('.member[data-bot]')
  await rows.first().waitFor()
  assert.equal(await rows.count(), book.bots.length)
  assert.equal(await rows.locator('.avatar').count(), book.bots.length)
  if (roster.length) {
    const expected = roster.filter((r) => /^(upload|mascot):/.test(r.avatar ?? '')).length
    await page.waitForFunction((count) => document.querySelectorAll('.member[data-bot] .avatar').length >= count &&
      [...document.querySelectorAll('.member[data-bot] .avatar')].filter(
        (el) => getComputedStyle(el, '::after').backgroundImage.startsWith('url(')
      ).length === count, expected, { timeout: 15000 })
    assert.equal(loaded.size, expected)
    console.log('Browser rendered', expected, 'local image avatars')
  }
  await shot('wide')
  await page.setViewportSize({ width: 820, height: 870 })
  await page.click('#filter')
  // Keep 全部 selected while a long option contributes to the native select's intrinsic width.
  const longGroup = await page.locator('#group').evaluateHandle((select) => {
    const option = new Option('这是一个非常非常长的多成员协作群组名称测试')
    select.add(option)
    return option
  })
  const filters = await page.locator('#filters').boundingBox()
  await page.screenshot({
    path: '.dev/filters-layout-dark.png',
    clip: { x: 0, y: 0, width: 820, height: Math.ceil(filters.y + filters.height) }
  })
  await longGroup.evaluate((option) => option.remove())
  await page.click('#filter')
  assert.equal(await page.locator('#save, button:has-text("Excel")').count(), 0)
  for (const width of [1440, 1080, 880, 791, 768, 700, 673, 651, 625, 499, 390, 320, 300, 280]) {
    await page.setViewportSize({ width, height: 870 })
    await page.waitForFunction(() => {
      const gap =
        document.getElementById('viewport').clientWidth - document.getElementById('chart').offsetWidth
      return gap === 9 || gap === 16
    })
    const bad = await page.evaluate(() =>
      ['#tools', '.tools-right', '#viewSwitch', '#overviewBoard', '.range', '.legend', '#viewport', 'footer', 'body'].filter((s) => {
        const el = document.querySelector(s)
        if (!el) throw new Error('Missing layout element ' + s)
        return el.scrollWidth > el.clientWidth + 1
      })
    )
    assert.deepEqual(bad, [], 'overflow at ' + width)
    const geometry = await page.evaluate(() => {
      const marks = [...document.querySelectorAll('.segment, .contour')]
      const heights = new Set()
      const rowHeights = new Set(
        [...document.querySelectorAll('.track:not(.scale)')].map((el) => el.getBoundingClientRect().height)
      )
      if (rowHeights.size > 1) return ['unequal row heights']
      const errors = []
      for (const mark of marks) {
        const r = mark.getBoundingClientRect()
        const row = mark.closest('.track').getBoundingClientRect()
        const css = getComputedStyle(mark)
        const cap = Math.max(parseFloat(css.borderTopLeftRadius), parseFloat(css.borderTopRightRadius))
        if (Math.abs((r.y - row.y) * 2 + r.height - row.height) > 0.1) errors.push('off center')
        if (r.height < 15 || r.y < row.y + 2 || r.bottom > row.bottom - 2) errors.push('bar outside its row')
        if (r.width < 2 || cap > 3 || cap > r.width / 2 + 0.01)
          errors.push(['minimum width or corner', r.width, cap, mark.className])

        heights.add(r.height)
      }
      if (heights.size > 1) errors.push('unequal bar height')
      return errors
    })
    assert.deepEqual(geometry, [], 'segment geometry at ' + width)

    if ([673, 390, 300].includes(width)) await shot('screen-' + width)
  }
  await page.setViewportSize({
    width: 673,
    height: Math.max(860, (book.bots.length + (book.needsYou?.length ? 1 : 0)) * 25 + 310)
  })
  await page.waitForFunction(
    () =>
      document.getElementById('viewport').clientWidth - document.getElementById('chart').offsetWidth === 16
  )
  const vertical = await page.locator('#viewport').evaluate((el) => el.scrollHeight - el.clientHeight)
  assert.equal(vertical, 0)
  await refreshPanel(page)
  assert.equal(await page.evaluate(() => window.refreshCalls), 1)
  await page.click('#zoom')
  const before = await rows.first().boundingBox()
  await page.locator('#viewport').evaluate((el) => (el.scrollLeft = 250))
  const after = await rows.first().boundingBox()
  assert.equal(before.x, after.x)
  for (const range of ['work', '3', '6', 'day']) {
    await page.click('[data-range="' + range + '"]')
    assert.equal(await page.getAttribute('[data-range="' + range + '"]', 'aria-pressed'), 'true')
  }
  const bar = page.locator('.target').first()
  await bar.focus()
  await page.locator('#tip').waitFor()
  await page.keyboard.press('Escape')
  const barBox = await bar.boundingBox()
  const barPoint = [barBox.x + barBox.width / 2, barBox.y + barBox.height / 2]
  await page.mouse.move(...barPoint)
  await page.locator('#tip').waitFor()
  await page.mouse.click(...barPoint)
  await shot('tip')
  await page.keyboard.press('Escape')
  await page.touchscreen.tap(...barPoint)
  await page.locator('#tip').waitFor()
  await page.keyboard.press('Escape')
  await page.click('#filter')
  await page.fill('#search', 'NO_MATCH_SCREEN_CHECK')
  assert.equal(await rows.count(), 0)
  await page.click('#reset')
  const g = book.groups.filter((g) => g.complete).sort((a, b) => b.members.length - a.members.length)[0]
  await page.selectOption('#group', g.id)
  assert.equal(await rows.count(), g.members.length)
  await page.click('#filter')
  await shot('group')
  await rows.first().click()
  assert.equal(await page.locator('dialog[open]').count(), 0)
  assert.equal(await rows.count(), g.members.length)
  await rows.first().tap()
  assert.equal(await page.locator('dialog[open]').count(), 0)
  const remote = book.groups.find((g) => !g.complete)
  if (remote) {
    await page.click('#filter')
    await page.selectOption('#group', remote.id)
    assert.equal(await page.locator('#notice').count(), 0)
    assert.equal(await page.innerText('#empty button'), '查看该主机全部 Bot')
    await page.click('#empty button')
    assert.equal(await rows.count(), book.bots.filter((b) => b.host === remote.host).length)
  }
  // The selected group may have no work today, particularly after midnight.
  // Restore all rows for the independent probe and gesture checks.
  if (!(await page.isVisible('#filters'))) await page.click('#filter')
  await page.click('#reset')
  await page.click('#filter')
  await bar.waitFor()
  for (const range of ['3', '6']) await checkRolling(page, range)
  await checkProbe(page)
  assert.deepEqual(await page.evaluate(() => window.releaseCalls), [])
  for (const width of [280, 390, 673, 1440]) {
    await page.setViewportSize({ width, height: 650 })
    await page.click('#updates')
    await page.locator('#applyRelease').waitFor()
    for (const selector of ['footer', '#upgrade']) {
      const fits = await page.locator(selector).evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth
      })
      assert.ok(fits, selector + ' overflow at ' + width)
    }
    await page.click('#dismissUpgrade')
  }
  assert.deepEqual(await page.evaluate(() => window.releaseCalls), Array(4).fill('check'))
  await page.click('#updates')
  await page.click('#applyRelease')
  await page.locator('#updateProgress.busy #updateBar[aria-valuenow="60"]').waitFor()
  await page.waitForFunction(() => {
    const bar = document.getElementById('updateBar')
    return Math.abs(document.getElementById('updateFill').offsetWidth - bar.clientWidth * 0.6) < 1
  })
  for (const theme of ['dark', 'light']) {
    await page.evaluate(
      (light) => document.documentElement.classList.toggle('light', light),
      theme === 'light'
    )
    await page.locator('#upgrade').screenshot({
      path: '.dev/upgrade-progress-' + theme + '.png',
      style: 'main { visibility: hidden; }'
    })
  }
  await page.click('#dismissUpgrade')
  assert.deepEqual(errors, [])
  console.log('Browser checks passed')
} finally {
  await browser.close()
}

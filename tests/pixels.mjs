import { deflateRawSync } from 'node:zlib'
import { findChrome } from './chrome.mjs'
import { chromium } from '../.dev/node_modules/playwright-core/index.mjs'
import { stripTypeScriptTypes } from 'node:module'
import { readFile } from 'node:fs/promises'
import { empty } from '../src/model.ts'
import assert from 'node:assert/strict'

// Isolated data for pixel and pointer tests. Never mounted in Orca.
const asOf = Date.parse('2026-12-16T14:52:54.392+08:00')
const book = empty()
const bot = 'local/synthetic'
book.bots = [{ id: bot, host: 'local', workspace: 'test', ok: true, name: 'test', agent: 'codex' }]
book.at = asOf
const zero = Date.parse('2026-12-16T00:00:00+08:00')
const start = zero + 138240 * 31
book.history = [
  [start, start + 5000],
  [start + 5000, start + 6000],
  [start + 138240 * 18, start + 138240 * 18 + 500],
  [0, start + 138240 * 38],
  [start + 138240 * 70, start + 138240 * 71.5]
].map(([start, end], index) => ({
  bot,
  sid: String(index),
  group: '',
  start,
  end,
  until: end,
  result: 'success'
}))
// Include exact overlaps of different lengths under the same visible run.
book.history.push(
  ...[
    [140, 180],
    [154, 165],
    [154, 165]
  ].map(([a, b], i) => ({
    bot,
    sid: 'overlap' + i,
    group: '',
    start: start + 138240 * a,
    end: start + 138240 * b,
    until: start + 138240 * b,
    result: 'success'
  }))
)
book.pauses = [
  {
    bot,
    sid: 'pause',
    group: '',
    start: start + 138240 * 88,
    end: start + 138240 * 88 + 1400,
    until: start + 138240 * 88 + 1400,
    result: 'blocked'
  }
]
book.sessions = [
  {
    bot,
    sid: 'live',
    group: '',
    state: 'working',
    since: asOf - 1200,
    at: asOf - 1200,
    seen: asOf,
    lost: false,
    outcome: ''
  }
]
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--disable-background-networking', '--disable-component-update']
})
try {
  const page = await browser.newPage({ viewport: { width: 797, height: 890 }, hasTouch: true })
  await page.clock.setFixedTime(new Date(asOf))
  page.setDefaultTimeout(3500)
  const errors = []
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
        storage: {
          get: async (key) => JSON.parse(localStorage.getItem(key)),
          set: async (key, value) => localStorage.setItem(key, JSON.stringify(value))
        },
        plugin: {
          on() {},
          request: async (name, opts) => {
            if (name !== 'attendance.snapshot') throw Error('unexpected request')
            if (opts.refresh) window.refreshCalls++
            return book
          }
        },
        files: {
          saveAs: async (o) => {
            window.download = { name: o.suggestedName, data: Array.from(new Uint8Array(o.data)) }
            return { status: 'saved' }
          }
        }
      }
      window.refreshCalls = 0
    },
    deflateRawSync(JSON.stringify(book)).toString('base64')
  )
  page.on('pageerror', (e) => console.error(e.message))
  await page.goto('https://attendance.invalid/panel.html')
  const shot = async (name) => page.screenshot({ path: '.dev/' + name + '.png' })
  const rows = page.locator('button.member')
  await rows.first().waitFor()
  assert.equal(await rows.count(), book.bots.length)

  const marks = page.locator('.segment')
  const targets = page.locator('.target')
  assert.equal(await marks.count(), 6)
  assert.equal(await targets.count(), 9)
  assert.equal(await page.locator('.segment.sample').count(), 0)
  assert.equal(await page.locator('#incomplete').innerText(), '不完整 1')
  await page.click('#incomplete')
  assert.equal(await page.locator('dialog .event').count(), 1)
  await page.keyboard.press('Escape')
  const pixel = async () => {
    const geometry = await marks.evaluateAll((nodes) =>
      nodes.map((el) => {
        const rect = el.getBoundingClientRect(),
          style = getComputedStyle(el)
        return {
          x: rect.x,
          y: rect.y,
          w: rect.width,
          h: rect.height,
          rad: style.borderRadius,
          border: style.borderTopWidth,
          kind: el.className,
          bg: style.backgroundColor
        }
      })
    )
    assert.deepEqual(
      geometry.map((v) => v.w),
      [3, 3, 3, 3, 40, 3]
    )
    assert.equal(new Set(geometry.map((v) => v.y)).size, 1)
    assert.ok(
      geometry.every(
        (v) => parseFloat(v.rad) >= 1.48 && parseFloat(v.rad) <= Math.min(3, v.w / 2) && v.border === '0px'
      )
    )
    const png = await page.screenshot()
    const colors = await page.evaluate(
      async ({ url, geometry }) => {
        const image = await createImageBitmap(
          new Blob([Uint8Array.from(atob(url), (c) => c.charCodeAt(0))], { type: 'image/png' })
        )
        const canvas = document.createElement('canvas')
        canvas.width = image.width
        canvas.height = image.height
        const context = canvas.getContext('2d')
        context.drawImage(image, 0, 0)
        return geometry.map(({ x, y, h }) =>
          Array.from(context.getImageData(Math.round(x), Math.floor(y + h / 2), 1, 1).data)
            .slice(0, 3)
            .join(', ')
        )
      },
      { url: png.toString('base64'), geometry }
    )
    console.log(colors)
    for (const i of [0, 1, 2, 3, 4, 5]) assert.equal('rgb(' + colors[i] + ')', geometry[i].bg)
    return geometry
  }
  const g = await pixel()
  await page.evaluate(() => document.documentElement.classList.add('light'))
  await pixel()
  const center = (v) => [Math.round(v.x) + 0.5, v.y + v.h / 2]
  const key = () => page.locator('.picked').getAttribute('data-key', { timeout: 800 })
  await page.mouse.move(center(g[1])[0] - 4, center(g[1])[1])
  assert.match(await key(), /\|2\|/)
  await page.mouse.click(...center(g[0]))
  const first = await key()
  assert.equal(await page.locator('#tip .tip-part.current').count(), 2)
  await page.mouse.click(...center(g[0]))
  assert.ok(await page.isHidden('#tip'))
  await page.mouse.click(...center(g[0]))
  assert.equal(await key(), first)
  await page.keyboard.press('Escape')
  await targets.nth(0).focus()
  await page.keyboard.press('Tab')
  assert.equal(await key(), await targets.nth(1).getAttribute('data-key'))
  await page.keyboard.press('Escape')
  await page.touchscreen.tap(...center(g[3]))
  assert.equal(await key(), await targets.nth(4).getAttribute('data-key'))
  await page.keyboard.press('Escape')
  const xy = [g[4].x + 17, g[4].y + g[4].h / 2]
  await page.mouse.move(...xy)
  assert.match(await page.locator('#tip').innerText(), /并发 3 路/)
  assert.equal(await page.locator('#tip .tip-part.current').count(), 3)
  const anchor = await key()
  for (const input of [() => page.mouse.click(...xy), () => page.touchscreen.tap(...xy)]) {
    await input()
    assert.ok(await page.isVisible('#tip.pinned'))
    assert.equal(await key(), anchor)
    assert.equal(await page.locator('#tip .tip-part.current').count(), 3)
    await input()
    assert.ok(await page.isHidden('#tip'))
  }
  await targets.nth(5).focus()
  for (let i = 5; i < 8; i++) {
    assert.equal(await key(), await targets.nth(i).getAttribute('data-key'))
    await page.keyboard.press('Tab')
  }
  await page.keyboard.press('Escape')
  await page.click('#zoom')
  const wide = await marks.nth(4).boundingBox()
  assert.equal(wide.width, 80)
  // Reload with a chain whose three actual gaps are 3, 3 and 4 CSS pixels.
  // Use a separate isolated snapshot; no path touches the user's ledger.
  const merged = {
    ...book,
    sessions: [],
    pauses: [],
    history: [10, 14, 18, 23].map((x, i) => ({
      bot,
      sid: 'cluster' + i,
      group: '',
      result: 'success',
      start: zero + x * 138240,
      end: zero + (x + 1) * 138240,
      until: zero + (x + 1) * 138240
    }))
  }
  await page.evaluate(
    (b) => {
      window.orca.plugin.request = async () => b
    },
    deflateRawSync(JSON.stringify(merged)).toString('base64')
  )
  await page.click('[data-range="day"]')
  await page.click('#refresh')
  await page.locator('.target[data-key*="cluster0"]').waitFor()
  assert.equal(await page.getAttribute('#merge', 'aria-checked'), 'true')
  assert.equal(await marks.count(), 2)
  const firstBar = await marks.first().boundingBox()
  assert.equal(firstBar.width, 9)
  const point = [firstBar.x + 2, firstBar.y + 8]
  await page.mouse.move(...point)
  assert.match(await page.innerText('#tip'), /空档未计时/)
  assert.equal(await page.locator('#tip .tip-part.current').count(), 0)
  await page.touchscreen.tap(...point)
  await page.tap('#allParts')
  assert.equal(await page.locator('#detail .event').count(), 3)
  await page.click('#close')
  await page.click('#filter')
  await page.focus('#merge')
  await page.keyboard.press('Space')
  assert.equal(await marks.count(), 4)
  assert.equal(await page.getAttribute('#merge', 'aria-checked'), 'false')
  await page.reload()
  await rows.first().waitFor()
  assert.equal(await page.getAttribute('#merge', 'aria-checked'), 'false')
  await page.click('#filter')
  await page.tap('#merge')
  await page.reload()
  await rows.first().waitFor()
  assert.equal(await page.getAttribute('#merge', 'aria-checked'), 'true')
  await checkAvatars(page)
  assert.deepEqual(errors, [])
  console.log('PASS same pixel, nearest hit, keyboard and touch, two themes')
} finally {
  await browser.close()
}

async function checkAvatars(page) {
  const names = ['Design', 'Research', 'Editor', 'QA', 'Analytics', 'Docs', 'Support', 'Reports', 'Search', 'Build',
    'Monitor', 'Planner', 'Notes', 'Data', 'Mobile', 'Web', 'Backend', 'Review', 'Test', 'Release', 'Audit', 'Archive']
  const refs = ['upload:one', 'mascot:D1', '🌱', 'upload:missing', '🧭', '📖', '🐳', '🌻', '🔎', '🦉', '🪐', '🌊',
    '🖋️', '📊', '🦋', '☀️', '🐝', '🧩', '🧪', '🚀', '👩‍💻', 'https://invalid.example/p.png']
  const bots = names.map((name, i) => ({
    id: 'local/' + i, host: 'local', name, ok: true, workspace: 'ws-' + i, avatar: refs[i],
    agent: i < 15 ? 'codex' : i < 21 ? 'dsh' : 'codebuddy'
  }))
  const hour = 3600_000
  const data = {
    ...empty(), bots, at: asOf, localAt: asOf, native: true,
    sessions: [0, 0, 1, 2, 3, 4].map((i, j) => ({
      ...book.sessions[0], bot: bots[i].id, sid: 'live-' + j,
      at: asOf - hour / (j + 1), since: asOf - hour / (j + 1)
    })),
    history: bots.flatMap(({ id }, i) => [0, 1].map((j) => {
      const start = zero + (7 + (i * 17 % 15) / 10 + j * 3) * hour
      const end = start + (18 + (i * 11 + 9 * j) % 70) * 60000
      return { bot: id, sid: 'complete-' + j, group: '', result: 'success', start, end, until: end }
    })),
    needsYou: [{ bot: bots[1].id, uid: 'a', number: 1, group: '', chatId: 'c', title: '确认计划', start: asOf - hour / 2, end: 0 }],
    unreadReplies: [{ bot: bots[2].id, key: 'b', sid: 'c', group: '', title: '更新文档', end: asOf - 120000, ackAt: 0 }]
  }
  const refresh = async () => {
    await page.evaluate((packed) => { window.snapshot = packed }, deflateRawSync(JSON.stringify(data)).toString('base64'))
    await page.click('#refresh')
    await page.locator('#refresh:enabled').waitFor()
  }
  await page.evaluate(() => {
    window.requests = []
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#3455eb'
    ctx.fillRect(0, 0, 64, 64)
    ctx.fillStyle = '#ffffff'
    ctx.font = 'bold 42px sans-serif'
    ctx.fillText('D', 16, 47)
    const png = canvas.toDataURL().split(',')[1]
    const svg = btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#ef7046"/><circle cx="16" cy="16" r="9" fill="white"/></svg>')
    window.orca.plugin.request = async (name, opts) => {
      if (name === 'attendance.snapshot') return window.snapshot
      if (name !== 'attendance.avatar') throw Error('unexpected request')
      window.requests.push(opts.avatar)
      if (opts.avatar === 'mascot:D1') return { data: svg, more: false }
      if (opts.avatar === 'upload:one') return { data: opts.index ? png.slice(32) : png.slice(0, 32), more: !opts.index }
      if (opts.avatar === 'upload:slow') await new Promise((resolve) => { window.finish = resolve })
      return opts.avatar === 'upload:missing' ? null : { data: png, more: false }
    }
  })
  await refresh()
  const photo = (el) => getComputedStyle(el, '::after').backgroundImage
  const row = (i) => page.locator('button.member[data-bot="local/' + i + '"]')
  await page.waitForFunction(() => [...document.querySelectorAll('button.member .avatar')]
    .filter((el) => getComputedStyle(el, '::after').backgroundImage.startsWith('url(')).length === 2)
  assert.equal(await page.locator('button.member .avatar[aria-hidden="true"]').count(), 22)
  assert.equal(await row(2).locator('.avatar').getAttribute('data-emoji'), '🌱')
  assert.equal(await row(3).locator('.avatar').evaluate(photo), 'none')
  assert.equal(await row(0).getAttribute('data-concur'), '2')
  const first = await row(0).locator('.avatar').evaluate(photo)
  assert.notEqual(first, await row(1).locator('.avatar').evaluate(photo))
  for (const width of [280, 390, 820, 1280]) {
    await page.setViewportSize({ width, height: 912 })
    for (const theme of ['light', 'dark']) {
      await page.evaluate(async (mode) => {
        document.documentElement.classList.toggle('light', mode === 'light')
        await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished))
      }, theme)
      assert.ok(await page.locator('button.member').evaluateAll((members) => members.every((el) => {
        const box = el.getBoundingClientRect()
        const image = el.querySelector('.avatar').getBoundingClientRect()
        const text = el.querySelector('span').getBoundingClientRect()
        const badge = getComputedStyle(el, '::before')
        return image.left >= box.left && image.right < text.left && image.top >= box.top &&
          image.bottom <= box.bottom && text.width >= 10 && text.right <= box.right &&
          (badge.content === 'none' || box.left + parseFloat(badge.left) + parseFloat(badge.width) < text.left)
      })), 'avatar and status must fit before the name at ' + width)
      if (width === 390 || width === 1280) await page.screenshot({ path: '.dev/avatars-' + width + '-' + theme + '.png' })
    }
  }
  await row(0).hover()
  assert.equal(await page.locator('.profile-head .avatar').evaluate(photo), first)
  await row(0).locator('.avatar').click()
  assert.equal(await page.locator('.summary .avatar').evaluate(photo), first)
  await page.click('#close')
  await page.click('#toggleOverviewBar')
  assert.equal(await page.locator('.ov-bot-link[data-open-bot="local/0"] .avatar').evaluate(photo), first)
  await page.click('#viewSwitch [data-switch-view="topology"]')
  assert.equal(await page.locator('.topo-bot[data-open-bot="local/0"] .avatar').evaluate(photo), first)
  await page.click('#viewSwitch [data-switch-view="gantt"]')
  assert.deepEqual(await page.evaluate(() => window.requests.slice().sort()), ['mascot:D1', 'upload:missing', 'upload:one', 'upload:one'])
  await page.click('#filter')
  for (const [term, count] of [['dsh', 6], ['codebuddy', 1], ['', 22]]) {
    await page.fill('#search', term)
    assert.equal(await page.locator('button.member').count(), count)
  }
  await page.click('#filter')
  bots[0].avatar = 'upload:slow'
  await refresh()
  await page.waitForFunction(() => !!window.finish)
  bots[0].avatar = '🍋'
  await refresh()
  await page.evaluate(() => window.finish())
  assert.equal(await row(0).locator('.avatar').getAttribute('data-emoji'), '🍋')
  assert.equal(await row(0).locator('.avatar').evaluate(photo), 'none')
  delete bots[0].avatar
  await refresh()
  assert.equal(await row(0).locator('.avatar svg').count(), 1)
  assert.equal(await row(0).locator('.avatar').getAttribute('data-emoji'), '')
  console.log('PASS 22 bots, uploaded, mascot, emoji, fallback, cache, switching, search and both themes')
}

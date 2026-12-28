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
  assert.deepEqual(errors, [])
  console.log('PASS same pixel, nearest hit, keyboard and touch, two themes')
} finally {
  await browser.close()
}

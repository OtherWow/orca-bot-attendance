import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { deflateRawSync } from 'node:zlib'
import { findChrome } from './chrome.mjs'
import { chromium } from '../.dev/node_modules/playwright-core/index.mjs'
import { empty } from '../src/model.ts'

// Use the real timeline projection and hit tests with isolated Beijing-time records.
const at = (time) => (typeof time === 'number' ? time : Date.parse('2026-12-16T' + time + '+08:00'))
const now = at('23:59:55')
const bot = 'local/tooltip'
const span = (sid, start, end, group = 'one') => ({
  bot,
  sid,
  group,
  start: at(start),
  end: at(end),
  until: at(end),
  result: 'success'
})
const many = Array.from({ length: 8 }, (_, i) => {
  const start = at('14:00:00') + i * 11 * 60000
  return span('long' + i, start, start + 10 * 60000)
})
const book = {
  ...empty(),
  at: now,
  bots: [{ id: bot, host: 'local', name: 'Test Bot', workspace: 'test', agent: 'codex', ok: true }],
  groups: [
    { id: 'one', host: 'local', name: '一组', complete: true, members: [bot] },
    { id: 'two', host: 'local', name: '二组 & <B>', complete: true, members: [bot] },
    {
      id: 'wide',
      host: 'local',
      name: '跨主机协作小组的长名称用于检查提示框是否按内容自动展宽',
      complete: true,
      members: [bot]
    }
  ],
  history: [
    span('edge', '23:25:00', '23:55:00'),
    span('middle', '12:00:06', '12:28:12', 'wide'),
    span('work', '04:25:00', '04:58:00'),
    {
      ...span('split', '08:00:06', '08:08:12'),
      gaps: [[at('08:02:10'), at('08:05:13')]],
      retries: 2
    },
    span('first', '10:00:00', '10:40:00'),
    { ...span('inside', '10:02:00', '10:35:00', 'two'), worker: true },
    span('last', '10:43:30', '11:15:00', 'two'),
    ...many,
    span('outer', '19:00:00', '20:00:00'),
    span('inner', '19:10:00', '19:50:00', 'two')
  ],
  pauses: [{ ...span('blocked', '05:00:00', '05:30:00'), result: 'blocked' }]
}
const profile = {
  ...book.bots[0],
  name: '一踏七 · 跨主机协作与交付助手 <img src=x onerror=alert(1)>',
  model: 'gemini-4-neon <b>test</b>',
  effort: 'xhigh',
  agent: 'antigravity',
  paused: true,
  specialty: '整理跨组任务和测试结果 <img src=x>，跟进待办事项。' + '长文本'.repeat(60)
}
const active = {
  ...book,
  bots: [profile],
  groups: [...book.groups, ...['第四组', '第五组'].map((name) => ({ ...book.groups[0], id: name, name }))],
  history: [span('edge', '23:25:00', '23:45:00')],
  pauses: [],
  sessions: [
    {
      bot,
      group: 'one',
      sid: 'live',
      state: 'working',
      lost: false,
      outcome: '',
      at: now - 300_000,
      since: now - 300_000,
      seen: now
    }
  ]
}
const tomorrow = Date.parse('2026-12-17T01:00:00+08:00')
const cross = {
  ...book,
  at: tomorrow,
  history: [span('night', '23:45:00', tomorrow - 40 * 60000)],
  pauses: []
}
const pack = (value) => deflateRawSync(JSON.stringify(value)).toString('base64')
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--disable-background-networking', '--disable-component-update']
})
try {
  const page = await browser.newPage({ hasTouch: true })
  page.setDefaultTimeout(3500)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/*', async (route) => {
    const f = new URL(route.request().url()).pathname.slice(1)
    if (!['panel.html', 'panel.css', 'panel.ts', 'model.ts', 'timeline.ts'].includes(f)) return route.abort()
    const text = await readFile('src/' + f, 'utf8')
    return route.fulfill({
      contentType: f.endsWith('.ts') ? 'text/javascript' : f.endsWith('css') ? 'text/css' : 'text/html',
      body: f.endsWith('.ts') ? stripTypeScriptTypes(text) : text
    })
  })
  await page.addInitScript((snapshot) => {
    window.snapshot = snapshot
    window.orca = {
      plugin: {
        on() {},
        async request(name) {
          if (name !== 'attendance.snapshot') throw Error('unexpected request')
          return window.snapshot
        }
      },
      storage: { get: async () => null, set: async () => {} }
    }
  }, pack(book))
  const tip = page.locator('#tip')
  const target = (sid) => page.locator('.target[data-key*="|' + sid + '|"]')
  const ranges = () => tip.locator('.tip-time').allTextContents()
  const lengths = () => tip.locator('.tip-len').allTextContents()
  async function hover(sid, index = 0) {
    const box = await target(sid).nth(index).boundingBox()
    const point = [box.x + box.width / 2, box.y + box.height / 2]
    await page.mouse.move(...point)
    await tip.waitFor()
    return point
  }
  async function checkTip() {
    const metrics = await tip.evaluate((el) => {
      const luminance = (color) => {
        const [r, g, b] = color.match(/[\d.]+/g).map((n) => {
          const c = Number(n) / 255
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const contrast = Array.from(el.querySelectorAll('strong, time, small, span, p, .overlap'), (text) => {
        let bg = text
        while (getComputedStyle(bg).backgroundColor === 'rgba(0, 0, 0, 0)') bg = bg.parentElement
        const a = luminance(getComputedStyle(bg).backgroundColor)
        const b = luminance(getComputedStyle(text).color)
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      })
      const rect = el.getBoundingClientRect()
      return {
        inside: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
        overflow: [document.documentElement, el, el.querySelector('#tipText')].some(
          (n) => n.scrollWidth > n.clientWidth
        ),
        singleLine: [...el.querySelectorAll('.tip-time')].every((t) => t.getBoundingClientRect().height < 24),
        aligned: [...el.querySelectorAll('.tip-part')].every((row) => {
          const time = row.querySelector('.tip-time').getBoundingClientRect()
          const len = row.querySelector('.tip-len').getBoundingClientRect()
          return len.left > time.right && len.top < time.bottom
        }),
        contrast: Math.min(...contrast)
      }
    })
    assert.ok(
      metrics.inside && !metrics.overflow && metrics.singleLine && metrics.aligned && metrics.contrast >= 4.5,
      JSON.stringify(metrics)
    )
    assert.doesNotMatch(await tip.innerText(), /\d{4}-\d{2}-\d{2}/)
  }
  async function openAll(point, expected) {
    await page.mouse.click(...point)
    assert.equal(await page.innerText('#allParts'), '查看全部 ' + expected.length + ' 段 ›')
    await checkTip()
    await page.tap('#allParts')
    await page.locator('dialog[open]').waitFor()
    assert.deepEqual(await page.locator('#detail .event time').allTextContents(), expected)
    await page.click('#close')
  }
  async function checkMember(width) {
    const member = page.locator('button.member')
    const card = page.locator('#tip.member-card')
    await member.hover()
    await card.waitFor()
    assert.match(await card.innerText(), /今日 \d+ 段 · 最近 23:25:00 → 23:55:00/)
    assert.equal(await card.locator('.profile-role').count(), 0)
    await checkTip()
    // Hover-bridge: moving pointer into the member card keeps it open past grace window
    const cardBox = await card.boundingBox()
    await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2)
    await page.waitForTimeout(280)
    assert.ok(await card.isVisible(), 'member card must stay open when pointer moves onto it')
    await page.mouse.move(1, 1)
    await tip.waitFor({ state: 'hidden' })
    await page.evaluate((value) => {
      window.snapshot = value
    }, pack(active))
    await page.click('#refresh')
    await target('live').waitFor()
    assert.equal(await member.getAttribute('title'), null)
    assert.ok((await member.getAttribute('aria-label')).includes(profile.name))
    await member.hover()
    await card.waitFor()
    assert.equal(await card.locator('strong').textContent(), profile.name)
    assert.equal(await card.locator('.profile-role').textContent(), profile.specialty)
    assert.equal(await card.locator('img, b:not(.dot)').count(), 0)
    const text = await card.textContent()
    for (const value of [
      '本机 · AGY · gemini-4-neon <b>test</b> (xhigh)',
      '已暂停',
      '当前：一组',
      '今日时长',
      '当前进行中',
      '点击查看近 30 天工作记录'
    ])
      assert.ok(text.includes(value), value)
    assert.deepEqual(await card.locator('.stats time').allTextContents(), ['00:25:00', '00:05:00'])
    assert.deepEqual(await card.locator('.tag').allTextContents(), [
      ...active.groups.slice(0, 4).map((g) => g.name),
      '+1'
    ])
    await checkTip()
    assert.ok(
      await card.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        const label = el.querySelector('strong')
        const body = el.querySelector('#tipText')
        return (
          rect.left >= 6 &&
          rect.right <= innerWidth - 6 &&
          rect.top >= 6 &&
          rect.bottom <= innerHeight - 6 &&
          label.scrollWidth <= label.clientWidth &&
          label.scrollHeight <= label.clientHeight &&
          body.scrollHeight <= body.clientHeight
        )
      })
    )
    if (width >= 673) {
      const btn = await member.boundingBox()
      assert.equal((await card.boundingBox()).x, btn.x + btn.width + 8)
    } else {
      const btn = await member.boundingBox()
      assert.ok((await card.boundingBox()).y >= btn.y + btn.height, 'card should fit below the member')
    }
    if (width === 1080) {
      await page.clock.setFixedTime(new Date(now + 1000))
      await card.getByText('00:05:01').waitFor()
      assert.equal(await card.locator('.stats time').first().innerText(), '00:25:01')
      await page.clock.setFixedTime(new Date(now))
    }
    await hover('edge')
    assert.equal(await card.count(), 0)
    assert.equal((await ranges())[0], '23:25:00 → 23:45:00')
    await page.mouse.move(1, 1)
    await page.focus('#zoom')
    await page.keyboard.press('Tab')
    await card.waitFor()
    assert.ok(await member.evaluate((el) => el.matches(':focus-visible')))
    await page.keyboard.press('Escape')
    assert.ok(await tip.isHidden())
    await member.hover()
    await member.click()
    await page.getByRole('dialog', { name: 'Bot 详情' }).waitFor()
    assert.ok(await tip.isHidden())
    assert.match(await page.innerText('#detail'), /近 30 天/)
    await page.click('#close')
    if (width === 673) {
      await page.click('#filter')
      await page.selectOption('#group', 'two')
      await member.hover()
      await card.waitFor()
      assert.match(await card.textContent(), /仅统计「二组 & <B>」/)
      assert.match(await card.textContent(), /今日暂无工作记录 · 其他来源进行中/)
      assert.deepEqual(await card.locator('.stats time').allTextContents(), ['00:00:00', '—'])
      await page.selectOption('#group', '')
      await page.click('#filter')
    }
    await page.evaluate((value) => {
      window.snapshot = value
    }, pack(book))
    await page.click('#refresh')
    await target('middle').waitFor()
  }
  for (const light of [false, true]) {
    for (const width of [280, 390, 673, 1080]) {
      await page.setViewportSize({ width, height: 740 })
      await page.clock.setFixedTime(new Date(now))
      await page.goto('https://attendance.invalid/panel.html')
      await page.evaluate((on) => document.documentElement.classList.toggle('light', on), light)
      await target('edge').waitFor()
      await checkMember(width)
      await hover('edge')
      assert.deepEqual(await ranges(), ['23:25:00 → 23:55:00'])
      await checkTip()
      await hover('middle')
      assert.deepEqual(await ranges(), ['12:00:06 → 12:28:12'])
      assert.match(await tip.innerText(), /时长 00:28:06/)
      const box = await tip.boundingBox()
      assert.ok(box.width <= Math.min(420, width - 18))
      if (width >= 673) assert.ok(box.width > 310)
      await checkTip()

      const split = ['08:00:06 → 08:02:10', '08:05:13 → 08:08:12']
      const point = await hover('split')
      assert.deepEqual(await ranges(), split)
      assert.deepEqual(await lengths(), ['00:02:04', '00:02:59'])
      const text = await tip.innerText()
      assert.match(text, /仅合并显示 · 间隔不计时（共 2 段）/)
      assert.doesNotMatch(text, /08:00:06 → 08:08:12/)
      for (const label of ['一组 · 已结束', '1 个缺口未计时', '模型重试 2 次'])
        assert.equal(text.split(label).length, 2)
      assert.match(text, /点击后可查看全部 2 段/)
      await checkTip()
      await openAll(point, split)

      const mixed = ['10:00:00 → 10:40:00', '10:02:00 → 10:35:00', '10:43:30 → 11:15:00']
      const inside = await hover('inside')
      assert.deepEqual(await ranges(), mixed)
      assert.deepEqual(await lengths(), ['00:40:00', '00:33:00', '00:31:30'])
      assert.deepEqual(await tip.locator('.tip-meta').allTextContents(), [
        '一组 · 已结束',
        '二组 & <B> · 子会话 · 已结束',
        '二组 & <B> · 已结束'
      ])
      assert.match(await tip.innerText(), /此处 1 \/ 2 · 再点切换/)
      assert.doesNotMatch(await tip.innerText(), /10:00:00 → 11:15:00/)
      await checkTip()
      await page.mouse.click(...inside)
      await page.mouse.click(...inside)
      assert.match(await tip.innerText(), /此处 2 \/ 2 · 再点切换/)
      await page.keyboard.press('Escape')
      assert.ok(await tip.isHidden())
      if (width === 1080) {
        const a = await target('first').boundingBox()
        const b = await target('last').boundingBox()
        await page.mouse.move((a.x + a.width + b.x) / 2, a.y + a.height / 2)
        assert.match(await tip.innerText(), /此处为间隔，未计时/)
        assert.deepEqual(await ranges(), mixed)
        assert.equal(await tip.locator('.current').count(), 0)
      }
      await hover('blocked')
      assert.deepEqual(await lengths(), ['00:33:00', '受阻 · 不计时'])
      await checkTip()

      const long = await hover('long0')
      const times = many.map(({ start, end }) =>
        [start, end].map((n) => new Date(n + 8 * 3600000).toISOString().slice(11, 19)).join(' → ')
      )
      assert.deepEqual(await ranges(), times.slice(0, 6))
      assert.match(await tip.innerText(), /其余 2 段 · 点击后可查看全部/)
      await checkTip()
      await openAll(long, times)

      await hover('inner')
      assert.deepEqual(await ranges(), ['19:10:00 → 19:50:00', '19:00:00 → 20:00:00'])
      assert.match(await tip.innerText(), /此处 1 \/ 2 · 再点切换/)
      assert.deepEqual(await lengths(), ['01:00:00'])
      await checkTip()
      await page.click('#heading')
      assert.ok(await tip.isHidden())
      await page.click('#filter')
      await page.click('#merge')
      await page.click('#filter')
      if (width >= 673) await hover('split', 1)
      else await target('split').nth(1).focus()
      assert.deepEqual(await ranges(), [split[1]])
      assert.match(
        await target('split').nth(1).getAttribute('aria-label'),
        /08:05:13 → 08:08:12 · 本段时长 00:02:59/
      )
      assert.match(await tip.innerText(), /本段时长 00:02:59/)
      assert.doesNotMatch(await tip.innerText(), /08:00:06/)
      await checkTip()
      await hover('blocked')
      assert.match(await tip.innerText(), /暂停时长 00:30:00 · 不计时/)

      await page.clock.setFixedTime(new Date(tomorrow))
      await page.evaluate((value) => (window.snapshot = value), pack(cross))
      await page.click('[data-range="6"]')
      await page.click('#refresh')
      await target('night').waitFor()
      await hover('night')
      assert.deepEqual(await ranges(), ['12/16 23:45:00 → 00:20:00'])
      await checkTip()
      assert.deepEqual(errors, [])
      console.log('PASS', light ? 'light' : 'dark', width)
    }
  }
} finally {
  await browser.close()
}

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { deflateRawSync } from 'node:zlib'
import { findChrome, refreshPanel } from './chrome.mjs'
import { chromium } from '../.dev/node_modules/playwright-core/index.mjs'
import { dictionaries } from '../src/i18n.ts'
import { empty, peerWorkerKey } from '../src/model.ts'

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
  name: '示例 Bot · 跨主机协作与交付助手 <img src=x onerror=alert(1)>',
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
const branch = (sid, seconds, group = '') => ({
  ...active.sessions[0],
  sid,
  group,
  at: now - seconds * 1000,
  since: now - seconds * 1000
})
const live = {
  ...book,
  bots: [
    {
      ...book.bots[0],
      name: 'Atlas',
      model: 'gpt-5.4',
      effort: 'high',
      specialty: '负责版本交付、回归测试与发布协调。'
    }
  ],
  groups: [{ ...book.groups[0], name: '发布协作组', workspace: 'folder:team' }],
  sessions: [{ ...branch('worker', 878), worker: true }, branch('direct', 544), branch('team', 192, 'one')],
  activeItems: [
    {
      bot,
      uid: 'a',
      number: 128,
      chatId: 'item',
      group: '',
      title: '登录流程回归',
      status: 'working',
      dispatches: ['ctx_1']
    },
    { bot, uid: 'b', number: 126, chatId: 'team', group: 'one', title: '确认发布窗口', status: 'needs_you' }
  ],
  sessionMeta: {
    worker: { dispatch: 'ctx_1', title: '验证登录与会话恢复' },
    direct: { title: '整理版本变更记录' }
  }
}
const peer = { ...book.bots[0], host: 'peer', id: 'peer/echo', name: 'Echo' }
const peerTitles = [
  '校对发布说明',
  '检查 <input> 和按钮的键盘顺序',
  '复核窄面板中的状态标签、长任务名、主机标识与一小时以上的运行计时'
]
const peerRuns = peerTitles.map((_, i) => ({
  ...branch('worker-' + i, i ? 401 : 3660),
  bot: peer.id,
  worker: true
}))
const peerLive = {
  ...empty(),
  at: now,
  bots: [peer],
  hostNames: { peer: 'Windows' },
  sessions: peerRuns,
  peerWorkerTitles: Object.fromEntries(peerRuns.map((s, i) => [peerWorkerKey(s), peerTitles[i]]))
}
const local = { ...book.bots[0], id: 'local/iris', name: 'Iris' }
const globalLive = {
  ...live,
  bots: [...live.bots, local, peer],
  hostNames: { peer: 'Orchid' },
  sessions: [
    ...live.sessions,
    { ...branch('build', 627), bot: local.id, worker: true },
    { ...branch('notes', 3564), bot: local.id },
    { ...branch('worker', 90), bot: peer.id, worker: true, state: 'blocked' },
    { ...branch('direct', 60), bot: peer.id, state: 'waiting' }
  ],
  activeItems: [
    ...live.activeItems,
    {
      bot: local.id,
      uid: 'c',
      number: 89,
      chatId: 'notes',
      group: '',
      title: '检查深浅主题的文字对比度',
      status: 'working'
    },
    {
      bot: local.id,
      uid: 'd',
      number: 85,
      chatId: 'notes',
      group: '',
      title: '等待设计稿更新',
      status: 'waiting'
    }
  ],
  sessionMeta: {
    ...live.sessionMeta,
    build: { itemUid: 'c', title: '核对图例和状态颜色' },
    notes: { title: '整理设计反馈' }
  },
  needsYou: [{ ...live.activeItems[1], start: now - 498000, end: 0 }],
  unreadReplies: [
    {
      bot: local.id,
      sid: 'notes',
      key: 'reply',
      group: '',
      title: '交互走查记录已整理',
      end: now - 127000,
      ackAt: 0
    }
  ]
}
const tomorrow = Date.parse('2026-12-17T01:00:00+08:00')
const cross = {
  ...book,
  at: tomorrow,
  history: [
    { ...span('night', '23:45:00', tomorrow - 40 * 60000, 'wide'), worker: true, end: 0, result: 'lost' }
  ],
  pauses: []
}
const example = {
  ...book,
  bots: [{ ...book.bots[0], name: '协作助手', host: 'peer' }],
  hostNames: { peer: 'Orchid' },
  groups: [],
  history: [
    span('main', '09:00:00', '09:17:12', ''),
    { ...span('lost', '09:04:45', '09:08:25', ''), end: 0, result: 'lost' },
    { ...span('resumed', 0, '09:20:20', ''), resume: at('09:18:00') },
    span('next', '09:21:00', '09:23:00', ''),
    span('later', '09:24:00', '09:26:00', ''),
    span('last', '09:27:00', '09:28:31', ''),
    { ...span('solo', '12:00:00', '12:28:12', ''), waits: [[at('12:00:00'), at('12:00:06')]] }
  ],
  pauses: [
    { ...span('wait1', '17:00:00', '17:17:00', ''), result: 'blocked' },
    { ...span('wait2', '17:18:00', '17:40:00', ''), result: 'blocked' },
    { ...span('waiting', '23:10:00', now, ''), end: 0, result: 'blocked' }
  ]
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
    if (!['panel.html', 'panel.css', 'panel.ts', 'model.ts', 'timeline.ts', 'topology.ts', 'i18n.ts', 'locales.ts'].includes(f)) return route.abort()
    const text = await readFile('src/' + f, 'utf8')
    return route.fulfill({
      contentType: f.endsWith('.ts') ? 'text/javascript' : f.endsWith('css') ? 'text/css' : 'text/html',
      body: f.endsWith('.ts') ? stripTypeScriptTypes(text) : text
    })
  })
  await page.addInitScript((snapshot) => {
    window.snapshot = snapshot
    window.orca = {
      locale: 'zh-Hans',
      on(name, callback) {
        if (name === 'theme') window.themeChanged = callback
      },
      plugin: {
        on() {},
        async request(name, payload) {
          if (name === 'attendance.closeChat') {
            ;(window.closeCalls ??= []).push(payload)
            return window.closeResult
          }
          if (name === 'attendance.jump') {
            window.jump = payload
            return window.jumpResult ?? { ok: true }
          }
          if (name !== 'attendance.snapshot') throw Error('unexpected request')
          return window.snapshot
        }
      },
      storage: {
        get: async key => JSON.parse(localStorage.getItem(key)),
        set: async (key, value) => {
          if (['panel.viewMode','panel.topoDir'].includes(key)) localStorage.setItem(key, JSON.stringify(value))
        }
      }
    }
  }, pack(book))
  const tip = page.locator('#tip')
  const target = (sid) => page.locator('.target[data-key*="|' + sid + '|"]')
  const ranges = () => tip.locator('.tip-time').allTextContents()
  const lengths = () => tip.locator('.tip-len').allTextContents()
  const highlighted = () => tip.locator('.tip-part.current .tip-time').allTextContents()
  const effective = () => tip.locator('.tip-summary time').innerText()
  async function hover(sid, index = 0) {
    const box = await target(sid).nth(index).boundingBox()
    const point = [box.x + box.width / 2, box.y + box.height / 2]
    await page.mouse.move(...point)
    await tip.waitFor()
    return point
  }
  async function checkTip(box = tip) {
    const metrics = await box.evaluate((el) => {
      const luminance = (color) => {
        const [r, g, b] = color.match(/[\d.]+/g).map((n) => {
          const c = Number(n) / 255
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const elements = el.querySelectorAll(
        'strong, time, small, span, p, .tip-note, .tip-foot, #allParts:not([hidden]), .topo-edge-group.topo-chat path'
      )
      const contrast = Array.from(elements, (element) => {
        let bg = element
        while (getComputedStyle(bg).backgroundColor === 'rgba(0, 0, 0, 0)') bg = bg.parentElement
        const a = luminance(getComputedStyle(bg).backgroundColor)
        const style = getComputedStyle(element)
        const b = luminance(element instanceof SVGPathElement ? style.stroke : style.color)
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      })
      const rect = el.getBoundingClientRect()
      return {
        inside: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
        overflow: [
          document.documentElement,
          ...(el.querySelector('[data-direction="LR"]') ? [] : [el]),
          ...el.querySelectorAll('#tipText, .tip-part, .tip-tags, .tip-summary, .profile-live-list, .profile-live-row, .topo-node')
        ].some((n) => n.scrollWidth > n.clientWidth),
        singleLine: [...el.querySelectorAll('.tip-time, .topo-tier, .topo-detail > span:first-of-type, .topo-elapsed')]
          .every((t) => t.getBoundingClientRect().height < 24 && t.scrollWidth <= t.clientWidth),
        aligned: [...el.querySelectorAll('.tip-part')].every((row) => {
          const time = row.querySelector('.tip-time').getBoundingClientRect()
          const len = row.querySelector('.tip-len').getBoundingClientRect()
          const tags = row.querySelector('.tip-tags')?.getBoundingClientRect()
          return (
            len.left > time.right &&
            len.top < time.bottom &&
            (!tags || tags.top >= time.bottom || (tags.left >= time.right && tags.right <= len.left))
          )
        }),
        contrast: Math.min(...contrast)
      }
    })
    assert.ok(
      metrics.inside && !metrics.overflow && metrics.singleLine && metrics.aligned && metrics.contrast >= 4.5,
      JSON.stringify(metrics)
    )
    if (box !== tip) return
    assert.doesNotMatch(await tip.innerText(), /\d{4}-\d{2}-\d{2}/)
    if (await tip.locator('.tip-head').count()) {
      assert.doesNotMatch(
        await tip.innerText(),
        /单独会话|已结束|此处 \d+ \/|再点切换|仅合并显示|配对 · |记录不完整/
      )
      for (const time of await ranges()) {
        assert.match(
          time,
          /^(?:\d\d\/\d\d )?\d\d:\d\d:\d\d – (?:(?:\d\d\/\d\d )?\d\d:\d\d:\d\d|进行中|受阻)$/
        )
      }
    }
  }
  async function openAll(point, expected, work) {
    await page.mouse.click(...point)
    assert.equal(await page.innerText('#allParts'), '查看全部 ' + expected.length + ' 段 ›')
    assert.equal(await tip.locator('.tip-foot').count(), 0)
    await checkTip()
    await page.tap('#allParts')
    await page.locator('dialog[open]').waitFor()
    assert.equal(
      await page.innerText('#detail .sub'),
      `有效 ${work} · 共 ${expected.length} 段 · 间隔与并发均不重复计时`
    )
    assert.deepEqual(await page.locator('#detail .event time').allTextContents(), expected)
    await page.click('#close')
  }
  async function checkMember(width) {
    const member = page.locator('.member[data-bot]')
    const card = page.locator('#tip.member-card')
    await member.hover()
    await card.waitFor()
    assert.match(await card.innerText(), /今日 \d+ 段 · 最近 23:25:00 → 23:55:00/)
    assert.equal(await card.locator('.profile-role').count(), 0)
    assert.equal(await card.locator('.profile-live-list').count(), 0)
    assert.equal((await card.boundingBox()).width, Math.min(width - 12, 348))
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
    await refreshPanel(page)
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
      '当前进行中'
    ])
      assert.ok(text.includes(value), value)
    assert.doesNotMatch(text, /点击查看近 30 天工作记录/)
    assert.equal(await page.textContent('.history-hint'), '并发时段只计一次')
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
          body.scrollWidth <= body.clientWidth &&
          (innerWidth >= 673 ? body.scrollHeight <= body.clientHeight : body.clientHeight > 0)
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
    assert.equal((await ranges())[0], '23:25:00 – 23:45:00')
    await hover('live')
    assert.equal((await ranges()).at(-1), '23:54:55 – 进行中')
    assert.equal(await tip.locator('.tip-badge.live').innerText(), '进行中')
    await checkTip()
    await page.mouse.move(1, 1)
    await page.focus('#zoom')
    await page.keyboard.press('Tab')
    await card.waitFor()
    assert.ok(await member.evaluate((el) => el.matches(':focus-visible')))
    await page.keyboard.press('Escape')
    assert.ok(await tip.isHidden())
    await member.hover()
    await member.click()
    assert.ok(await tip.isHidden())
    assert.equal(await member.evaluate((el) => el.matches('button, [role="button"]')), false)
    assert.equal(await page.locator('dialog[open]').count(), 0)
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
    await refreshPanel(page)
    await target('middle').waitFor()
  }
  async function checkTopology(width, light) {
    const member = page.locator('.member[data-bot]')
    const card = page.locator('#tip.member-card')
    const view = page.locator('#topoView')
    const stage = view.locator('.topo-stage')
    const mode = (name) => page.locator('#viewSwitch [data-switch-view="' + name + '"]')
    async function load(snapshot) {
      await page.mouse.move(1, 1)
      await page.keyboard.press('Escape')
      await page.evaluate((value) => {
        window.snapshot = value
      }, pack(snapshot))
      await refreshPanel(page)
    }
    await load(peerLive)
    await member.hover()
    await card.locator('.profile-live-list').waitFor()
    assert.deepEqual(await card.locator('.live-name').allTextContents(), peerTitles)
    assert.equal(await card.locator('.profile-live-row[data-jump-kind], .live-name input').count(), 0)
    await page.mouse.move(1, 1)
    await mode('topology').click()
    assert.equal(await stage.getAttribute('data-direction'), 'LR')
    const peerNodes = stage.locator('.topo-node.topo-worker')
    assert.deepEqual(await peerNodes.locator('.topo-name').allTextContents(), peerTitles)
    assert.equal(await stage.locator('.topo-edge-group.topo-executes').count(), 3)
    assert.equal(await stage.locator('.topo-chat, .topo-name input, [data-jump-kind]').count(), 0)
    assert.equal(await peerNodes.getByText('子任务 · 运行中', { exact: true }).count(), 3)
    assert.equal(await peerNodes.last().getAttribute('title'), peerTitles[2] + ' · 运行中')
    await checkTip(view)
    if (width === 280 || width === 1080) {
      await page.screenshot({
        path: '.dev/peer-titles-' + width + '-' + (light ? 'light' : 'dark') + '.png',
        animations: 'disabled'
      })
    }
    await mode('gantt').click()
    await load(live)
    await member.hover()
    await card.locator('.profile-live-list').waitFor()
    assert.equal((await card.boundingBox()).width, Math.min(width - 12, 348))
    assert.equal(await card.locator('img, b:not(.dot), .topo-stage').count(), 0)
    assert.equal(await card.locator('.jump').count(), 1)
    assert.deepEqual(await card.locator('.live-name').allTextContents(), [
      '登录流程回归',
      '验证登录与会话恢复',
      '整理版本变更记录'
    ])
    await checkTip()
    if (width === 1080) {
      if (!light) await card.screenshot({ path: '.dev/v2-member-slim-dark.png' })
      const liveWorker = card.locator('[data-jump-chat="worker"]')
      await liveWorker.evaluate((el) => {
        window.liveWorker = el
      })
      await page.clock.setFixedTime(new Date(now + 1000))
      await liveWorker.getByText('14:39').waitFor()
      assert.ok(await liveWorker.evaluate((el) => window.liveWorker === el))
      await page.clock.setFixedTime(new Date(now))
      await liveWorker.click()
      assert.deepEqual(await page.evaluate(() => window.jump), { kind: 'chat', botId: bot, chatId: 'worker' })
      await member.hover()
    }
    await card.locator('[data-switch-view="topology"]').click()
    await stage.waitFor()
    assert.equal(await mode('topology').getAttribute('aria-pressed'), 'true')
    assert.equal(
      await page
        .locator('#viewport:visible, .legend:visible, .range:visible, #tip:visible, #probe:visible')
        .count(),
      0
    )
    await load(globalLive)
    assert.equal(await stage.locator('.topo-bot').count(), 3)
    assert.equal(await stage.locator('.topo-node').count(), 15)
    assert.equal(await stage.locator('.topo-svg .topo-edge-group path').count(), 14)
    assert.equal(await stage.locator('.topo-pulse animateMotion mpath').count(), 5)
    assert.equal(await stage.locator('div.topo-bot .topo-host').count(), 1)
    assert.equal(await stage.locator('div.topo-node:not(.topo-bot) .topo-host').count(), 2)
    assert.equal(await stage.locator('.paused .topo-pulse').count(), 0)
    assert.equal(await stage.locator('div.topo-worker .topo-name').textContent(), '子任务')
    assert.match(await stage.locator('div.topo-worker .topo-detail').textContent(), /受阻/)
    assert.equal(await stage.locator('div.topo-node[data-jump-kind]').count(), 0)
    const linkedChat = stage.locator('.topo-chat[data-jump-chat="notes"]')
    assert.equal(await linkedChat.count(), 1)
    assert.equal(await linkedChat.locator('.topo-reply').innerText(), '已答复待看')
    const item = stage.locator('.topo-task').filter({ hasText: '#89' })
    const targetItem = await item.getAttribute('data-topo-id')
    const chatId = await linkedChat.getAttribute('data-topo-id')
    const link = stage.locator(`.topo-edge-group.topo-owns[data-from="${chatId}"][data-to="${targetItem}"]`)
    assert.equal(await stage.locator(`.topo-owns[data-to="${targetItem}"]`).count(), 2)
    assert.equal(
      await stage.locator(`.topo-chat[data-from$="-bot"][data-to="${chatId}"] .topo-pulse`).count(),
      1
    )
    // Pending items stay on their owner chat. Linked workers retain their own arrows.
    await page.setViewportSize({ width: 825, height: 880 })
    await page.waitForSelector('.topo-stage[data-direction="LR"]')
    assert.doesNotMatch(await link.locator('path').getAttribute('d'), / L /)
    assert.equal(await stage.locator('.topo-chat[data-from$="-bot"] path[d*=" L "]').count(), 0)
    assert.equal(await stage.locator('.topo-owns[data-from$="-bot"]').count(), 0)
    assert.equal(await stage.locator('.topo-node[data-status="idle"].topo-chat').count(), 1)
    // Compare rendered SVG strokes for all six cases in both themes.
    const samples = await page.evaluate(() => {
      const style = (el) => {
        const { stroke, strokeDasharray } = getComputedStyle(el)
        return [stroke, strokeDasharray]
      }
      return ['.topo-executes:not(.paused)', '.topo-chat:not(.paused):not(.idle)', '.topo-chat.idle', '.topo-executes.paused',
        '.topo-chat.paused', '.topo-owns'].map((kind) => ({
        sample: style(document.querySelector('.topo-key path' + kind)),
        edges: [...document.querySelectorAll('.topo-edge-group' + kind + ' path')].map(style)
      }))
    })
    assert.equal(new Set(samples.map((s) => s.sample.join('|'))).size, 6)
    for (const { sample, edges } of samples) {
      assert.ok(edges.length)
      for (const edge of edges) assert.deepEqual(edge, sample)
    }
    assert.equal(await stage.locator('.topo-owns path:not([marker-end])').count(), 0)
    assert.equal(await stage.locator('.topo-edge-group:not(.topo-owns) path[marker-end]').count(), 0)
    const amber = await stage
      .locator('.topo-executes.paused path')
      .evaluate((p) => getComputedStyle(p).stroke)
    assert.equal(
      await stage
        .locator('.topo-edge-group.topo-chat.paused path')
        .evaluate((p) => getComputedStyle(p).stroke),
      amber
    )
    if (width === 280) {
      // A paired host badge must leave space for the full live label and an hour-long timer.
      await load({
        ...globalLive,
        hostNames: { peer: 'Example workstation with a long label' },
        sessions: [...globalLive.sessions, { ...branch('remote', 3660), bot: peer.id, worker: true }]
      })
    }
    for (const size of [Math.max(width, 825), Math.min(width, 673)]) {
      await page.setViewportSize({ width: size, height: 880 })
      assert.equal(await stage.getAttribute('data-direction'), 'LR')
      assert.ok(await view.evaluate((el) => {
        const canvas = el.querySelector('.topo-stage')
        const viewport = el.getBoundingClientRect()
        const overflow = canvas.offsetWidth > el.clientWidth
        el.scrollLeft = el.scrollWidth
        const right = canvas.querySelector('.topo-task').getBoundingClientRect().right
        const scrolled = el.scrollLeft > 0
        el.scrollLeft = 0
        return scrolled === overflow && right <= viewport.left + el.clientWidth + 1 &&
          canvas.querySelector('.topo-bot').getBoundingClientRect().left >= viewport.left
      }), 'only the graph should scroll, with the item and Bot columns both reachable')
      for (const locale of width === 1080 || width === 280 ? ['en', 'zh-Hant', 'zh-Hans'] : ['zh-Hans']) {
        await page.evaluate((locale) => {
          window.orca.locale = locale
          window.themeChanged()
        }, locale)
        const dict = dictionaries[locale]
        const tiers = [dict.topoTierBot, dict.topoTierExec, dict.topoTierTasks]
        assert.deepEqual(await stage.locator('.topo-tier').allTextContents(), tiers)
        for (const [selector, label] of [
          ['[data-jump-chat="worker"]', dict.topoWorkerLive],
          ['.topo-chat[data-jump-chat="notes"]', dict.topoChatLive],
          ['.topo-chat[data-jump-group]', dict.topoGroupLive]
        ]) {
          assert.equal(await stage.locator(selector + ' .topo-detail > span:first-of-type').textContent(), label)
        }
        await checkTip(view)
      }
      assert.ok(
        await stage.evaluate((el) => {
          const rect = el.getBoundingClientRect()
          const nodes = [...el.querySelectorAll('.topo-node')].map((n) => n.getBoundingClientRect())
          for (const path of el.querySelectorAll('.topo-edge-group path')) {
            const length = path.getTotalLength()
            for (let i = 1; i < length; i += 3) {
              const p = path.getPointAtLength(i)
              const x = rect.x + p.x,
                y = rect.y + p.y
              if (nodes.some((n) => x > n.left && x < n.right && y > n.top && y < n.bottom)) return false
            }
          }
          return nodes.every(
            (a, i) =>
              a.left >= rect.left &&
              a.right <= rect.right &&
              a.bottom <= rect.bottom &&
              nodes
                .slice(i + 1)
                .every(
                  (b) => a.left >= b.right || b.left >= a.right || a.top >= b.bottom || b.top >= a.bottom
                )
          )
        })
      )
    }
    if (width === 280 || width === 1080) {
      // Two labels can coincide. The tabs, their owning item and a live
      // turn must converge on the right session without another running row.
      const namesake = '同名会话 <input>'
      const tabs = [
        { bot, sid: 'home', homeChat: true },
        { bot, sid: 'item', homeChat: false, title: namesake },
        { bot, sid: 'direct', homeChat: false, title: namesake, current: true }
      ]
      const snapshot = {
        ...live,
        sessions: [branch('direct', 544)],
        activeItems: [{ ...live.activeItems[0], status: 'needs_you' }],
        openChats: tabs
      }
      const size = page.viewportSize()
      await page.setViewportSize({ width: width === 280 ? 280 : 825, height: 800 })
      await load(snapshot)
      const current = stage.locator('.topo-chat[aria-current="true"]')
      assert.equal(await stage.locator('button.topo-chat').count(), 3)
      assert.equal(await stage.locator('.topo-chat[data-tab]').count(), 3)
      assert.equal(await stage.locator('.topo-chat[data-status="idle"]').count(), 2)
      assert.equal(await stage.locator('.topo-elapsed').count(), 1)
      assert.equal(await stage.locator('.topo-chat input').count(), 0)
      assert.equal(await current.getAttribute('data-jump-chat'), 'direct')
      assert.equal(await current.locator('.topo-tab').innerText(), '当前')
      assert.equal(await stage.locator('[data-tab="open"] .topo-tab').first().innerText(), '已打开')
      await checkTip(view)
      await stage.screenshot({
        path: '.dev/topology-tabs-' + width + '-' + (light ? 'light' : 'dark') + '.png',
        animations: 'disabled'
      })
      for (const { sid } of tabs) {
        await stage.locator('.topo-chat[data-jump-chat="' + sid + '"]').click()
        assert.deepEqual(await page.evaluate(() => window.jump), { kind: 'chat', botId: bot, chatId: sid, exact: true })
      }
      const task = stage.locator('.topo-task')
      assert.match(await task.getAttribute('title'), /打开事项所属会话/)
      await task.click()
      assert.deepEqual(await page.evaluate(() => window.jump), {
        kind: 'chat', botId: bot, chatId: 'item', exact: true, itemUid: 'a'
      })
      await load({
        ...snapshot,
        openChats: [{ ...tabs[0], current: true }, tabs[1]],
        sessions: [],
        activeItems: [{ ...snapshot.activeItems[0], chatId: 'home' }]
      })
      assert.equal(await current.getAttribute('data-jump-chat'), 'home')
      assert.equal(await stage.locator('button.topo-chat').count(), 2)
      await task.focus()
      await page.keyboard.press('Enter')
      assert.deepEqual(await page.evaluate(() => window.jump), {
        kind: 'chat', botId: bot, chatId: 'home', exact: true, itemUid: 'a'
      })
      // Switch to a different Bot with two open chats. The first Bot has
      // four tabs and one running session. Only the foreground tab is current.
      const primary = [
        ...tabs.map((t) => ({ ...t, current: false })),
        { bot, sid: 'fourth', homeChat: false, title: '检查账户额度' }
      ]
      const background = [
        { bot: local.id, sid: 'second-home', homeChat: true },
        { bot: local.id, sid: 'second', homeChat: false, title: namesake }
      ]
      const twoBots = {
        ...snapshot, bots: [...live.bots, local],
        openChats: [...primary.map((c) => ({ ...c, current: c.sid === 'fourth' })), ...background]
      }
      await load(twoBots)
      assert.equal(await current.locator('.topo-name').textContent(), '检查账户额度')
      assert.equal(await stage.locator('button.topo-chat').count(), 4)
      const switched = {
        ...twoBots, openChats: [...primary, background[0], { ...background[1], current: true }]
      }
      await load(switched)
      const oldTabs = stage.locator('.topo-chat[data-jump-bot="' + bot + '"]')
      assert.equal(await stage.locator('button.topo-chat').count(), 6)
      assert.equal(await oldTabs.count(), 4)
      assert.deepEqual(await oldTabs.locator('.topo-tab').allTextContents(), Array(4).fill('已打开'))
      assert.equal(await current.getAttribute('data-jump-chat'), 'second')
      assert.equal(await stage.locator('.topo-elapsed').count(), 1)
      await stage.locator('[data-jump-chat="fourth"]').click()
      assert.deepEqual(await page.evaluate(() => window.jump), { kind: 'chat', botId: bot, chatId: 'fourth', exact: true })
      await current.click()
      assert.deepEqual(await page.evaluate(() => window.jump), { kind: 'chat', botId: local.id, chatId: 'second', exact: true })
      await view.evaluate((el) => { el.scrollTop = 0 })
      await checkTip(view)
      await page.mouse.move(1, 1)
      await page.screenshot({ path: '.dev/switched-' + width + '-' + (light ? 'light' : 'dark') + '.png' })
      // A running terminal is not a structured chat. An idle local chat
      // next to it can be closed only by confirming its exact identity.
      const terminalId = 'test-tab'
      const paneKey = terminalId + ':pane'
      const terminalTitle = 'Run project checks <input>'
      const idleChat = { bot, sid: 'close-me', homeChat: false, title: namesake }
      const mixed = {
        ...snapshot, localAt: now,
        openChats: [...tabs, idleChat, { bot, sid: terminalId, terminal: true, title: terminalTitle }],
        terminals: [{ bot, group: '', sid: paneKey, workspace: 'test', state: 'working', at: now - 88000, seen: now }]
      }
      await load(mixed)
      const terminal = stage.locator('[data-jump-kind="terminal"]')
      assert.equal(await terminal.count(), 1)
      assert.equal(await terminal.locator('.topo-name').innerText(), terminalTitle)
      assert.match(await terminal.locator('.topo-detail').innerText(), /独立终端 · 运行中/)
      assert.equal(await terminal.locator('.topo-elapsed').innerText(), '01:28')
      assert.equal(await stage.locator('input').count(), 0)
      await terminal.click()
      assert.deepEqual(await page.evaluate(() => window.jump), { kind: 'terminal', botId: bot, paneKey })
      const btn = stage.locator('.topo-close')
      const dialog = page.locator('#closeChat')
      assert.equal(await btn.count(), 1)
      assert.equal(await btn.getAttribute('data-close-chat'), idleChat.sid)
      await stage.locator('[data-jump-chat="close-me"]').hover()
      await btn.click()
      assert.equal(await dialog.isVisible(), true)
      assert.match(await dialog.locator('#closeChatTarget').innerText(), /Atlas · 同名会话 <input>/)
      assert.equal(await dialog.locator('input').count(), 0)
      assert.equal(await page.evaluate(() => document.activeElement.id), 'cancelChatClose')
      await page.keyboard.press('Escape')
      assert.equal(await dialog.isVisible(), false)
      assert.equal(await page.evaluate(() => window.closeCalls?.length ?? 0), 0)
      await btn.focus()
      await page.keyboard.press('Enter')
      await dialog.locator('#cancelChatClose').click()
      assert.equal(await page.evaluate(() => window.closeCalls?.length ?? 0), 0)
      await stage.locator('[data-jump-chat="close-me"]').hover()
      await btn.click()
      await dialog.screenshot({
        path: '.dev/close-chat-' + width + '-' + (light ? 'light' : 'dark') + '.png',
        animations: 'disabled'
      })
      await page.evaluate(() => { window.closeResult = 'viewed' })
      await dialog.locator('#confirmChatClose').click()
      await dialog.waitFor({ state: 'hidden' })
      assert.match(await page.locator('#toast').innerText(), /正在查看/)
      assert.deepEqual(await page.evaluate(() => window.closeCalls), [{ botId: bot, chatId: 'close-me', confirmed: true }])
      assert.equal(await btn.count(), 1)
      await page.evaluate(() => { window.closeResult = 'closed' })
      await stage.locator('[data-jump-chat="close-me"]').hover()
      await btn.click()
      await page.evaluate((snapshot) => { window.snapshot = snapshot }, pack({
        ...mixed, openChats: mixed.openChats.filter((t) => t.sid !== idleChat.sid)
      }))
      await dialog.locator('#confirmChatClose').click()
      await btn.waitFor({ state: 'detached' })
      assert.match(await page.locator('#toast').innerText(), /记录已保留/)
      assert.equal(await page.evaluate(() => window.closeCalls.length), 2)
      assert.equal(await page.evaluate(() => window.jump.kind), 'terminal')
      await page.evaluate(() => { window.closeCalls = [] })
      const remoteHost = 'runtime:00000000-1111-2222-3333-444444444441'
      const workspace = 'folder:00000000-1111-2222-3333-444444444442'
      const paired = { ...peer, host: remoteHost, workspace, id: remoteHost + '/' + workspace }
      const peerTabs = Array.from({ length: 8 }, (_, i) => ({
        bot: paired.id, sid: '00000000-1111-2222-3333-55555555555' + i, title: namesake, homeChat: false
      }))
      const remoteWorker = { ...peerRuns[0], bot: paired.id, sid: '00000000-1111-2222-3333-555555555558' }
      const runningTab = { ...remoteWorker, worker: false, sid: peerTabs[2].sid }
      const remotePane = '00000000-1111-2222-3333-666666666666:00000000-1111-2222-3333-777777777777'
      await load({ ...peerLive, bots: [paired], hostNames: { [remoteHost]: 'Windows' },
        sessions: [remoteWorker, runningTab], openChats: peerTabs, terminals: [
          { bot: paired.id, group: '', sid: remotePane, workspace, state: 'done', seen: now }
        ] })
      assert.equal(await stage.locator('.topo-worker').count(), 1)
      assert.equal(await stage.locator('.topo-node[data-tab]').count(), 9)
      assert.equal(await stage.locator('.topo-elapsed').count(), 2)
      assert.equal(await stage.locator('.topo-close').count(), 0)
      assert.equal(await stage.locator('[data-jump-kind]').count(), 0)
      const pairedCards = stage.locator('button[data-peer-info]')
      assert.equal(await pairedCards.count(), 10)
      await page.evaluate(() => { window.jump = null })
      for (const target of [
        stage.locator('.topo-chat[data-status="working"]'),
        stage.locator('.topo-chat[data-status="idle"]').first(),
        stage.locator('.topo-worker'),
        stage.locator('.topo-chat').filter({ hasText: '独立终端' })
      ]) {
        assert.equal(await target.getAttribute('data-peer-info'), remoteHost)
        assert.match(await target.getAttribute('title'), /Windows/)
        await target.scrollIntoViewIfNeeded()
        await page.locator('#toast').evaluate(el => { el.hidden = true })
        if (await target.evaluate(el => el.classList.contains('topo-worker'))) await target.press('Enter')
        else await target.click()
        const hint = page.locator('#toast')
        assert.equal(await hint.isVisible(), true)
        assert.match(await hint.innerText(), /侧栏.*「Windows」/)
        assert.equal(await page.evaluate(() => window.jump), null)
        assert.equal(await page.evaluate(() => window.closeCalls.length), 0)
      }
      const notice = await page.locator('#toast').boundingBox()
      assert.ok(notice.x >= 0 && notice.x + notice.width <= width && notice.height < 95)
      await page.screenshot({
        path: '.dev/paired-hint-' + width + '-' + (light ? 'light' : 'dark') + '.png',
        animations: 'disabled'
      })
      await checkTip(view)
      await mode('gantt').click()
      await member.hover()
      const activity = card.locator('.profile-live-row[data-peer-info]')
      await activity.first().waitFor()
      assert.equal(await activity.count(), 2)
      assert.equal(await card.locator('[data-jump-kind]').count(), 0)
      await page.locator('#toast').evaluate(el => { el.hidden = true })
      await activity.first().click()
      assert.equal(await page.locator('#toast').isVisible(), true)
      assert.match(await page.locator('#toast').innerText(), /侧栏.*Windows/)
      assert.equal(await page.evaluate(() => window.jump), null)
      await page.mouse.move(1, 1)
      await mode('topology').click()
      // Each quiet Bot gets its own lane. The expanded chats align with the live graph.
      const quiet = { ...switched, sessions: [], activeItems: [] }
      await load(quiet)
      const roster = view.locator('details[data-group="idle"]')
      const more = roster.locator('[data-tabs-for="' + bot + '"]')
      const list = roster.locator('.topo-open-list')
      if (!(await roster.evaluate((el) => el.open))) await roster.locator('summary').click()
      assert.equal(await more.getAttribute('aria-expanded'), 'false')
      assert.equal(await list.locator('.topo-chat').count(), 0)
      const idleRoot = roster.locator('.topo-bot')
      const rootBefore = await idleRoot.boundingBox()
      const activeRoot = await stage.locator('.topo-bot').boundingBox()
      const activeChat = await stage.locator('button.topo-chat').first().boundingBox()
      assert.equal(rootBefore.x, activeRoot.x)
      await more.click()
      assert.equal(await more.getAttribute('aria-expanded'), 'true')
      assert.equal(await list.locator('.topo-chat').count(), 4)
      assert.equal(await page.locator('dialog[open]').count(), 0)
      const links = roster.locator('.topo-edge-group.topo-chat.idle')
      assert.equal(await links.count(), 4)
      const rootAfter = await idleRoot.boundingBox()
      const firstChat = await list.locator('button.topo-chat').first().boundingBox()
      assert.equal(rootAfter.x, rootBefore.x)
      assert.equal(firstChat.x, activeChat.x)
      assert.ok(firstChat.x >= rootAfter.x + rootAfter.width)
      assert.equal(firstChat.y, rootAfter.y)
      assert.equal(await roster.locator('.topo-pulse,.topo-elapsed').count(), 0)
      await list.locator('button.topo-chat').first().hover()
      assert.equal(await roster.locator('.topo-node.is-topo-active').count(), 2)
      assert.equal(await roster.locator('.topo-edge-group.is-topo-active').count(), 1)
      assert.equal(await stage.locator('.is-topo-active').count(), 0)
      assert.equal(await list.locator('input').count(), 0)
      await list.locator('[data-jump-chat="fourth"]').click()
      assert.deepEqual(await page.evaluate(() => window.jump), { kind: 'chat', botId: bot, chatId: 'fourth', exact: true })
      await view.evaluate((el) => { el.scrollTop = 0 })
      await page.mouse.move(1, 1)
      await page.screenshot({ path: '.dev/background-tabs-' + width + '-' + (light ? 'light' : 'dark') + '.png' })
      await load({ ...quiet, openChats: quiet.openChats.filter((c) => c.sid !== 'fourth') })
      assert.equal(await list.locator('.topo-chat').count(), 3)
      assert.equal(await view.locator('[data-jump-chat="fourth"]').count(), 0)
      await more.press('Enter')
      assert.equal(await more.getAttribute('aria-expanded'), 'false')
      assert.ok(await more.evaluate((el) => el === document.activeElement))
      // A full idle roster stays one row per Bot. Opening a large set at the
      // end reveals the first chat and leaves the other controls unchanged.
      const others = Array.from({ length: 12 }, (_, i) => ({
        ...local, id: 'local/quiet-' + i, name: 'Example ' + i
      }))
      const manyTabs = others.flatMap((b, i) => Array.from({ length: i === 0 ? 38 : 1 }, (_, j) => ({
        bot: b.id, sid: 'quiet-' + i + '-' + j, homeChat: !j, title: 'Example chat ' + j
      })))
      await load({ ...quiet, bots: [...quiet.bots, ...others], openChats: [...quiet.openChats, ...manyTabs] })
      const controls = roster.locator('button[data-tabs-for]')
      assert.equal(await controls.count(), 13)
      assert.ok(await controls.evaluateAll((els) => {
        const rows = els.map((e) => e.getBoundingClientRect())
        return rows.every((r, i) => r.height > 0 && r.height <= 40 && r.left === rows[0].left &&
          (!i || r.top >= rows[i - 1].bottom))
      }))
      const atEnd = controls.last()
      await view.evaluate((el) => { el.scrollTop = el.scrollHeight })
      await atEnd.click()
      const firstVisible = roster.locator('button.topo-chat').first()
      const bounds = await view.boundingBox()
      const shown = await firstVisible.boundingBox()
      assert.ok(shown.y >= bounds.y && shown.y + shown.height <= bounds.y + bounds.height)
      assert.equal(await roster.locator('[aria-expanded="false"]').count(), 12)
      await atEnd.click()
      const largest = roster.locator('[data-tabs-for="local/quiet-0"]')
      await largest.click()
      assert.equal(await links.count(), 38)
      assert.equal(await roster.locator('button.topo-chat').count(), 38)
      await more.click()
      assert.equal(await links.count(), 42)
      await largest.click()
      assert.equal(await links.count(), 4)
      assert.equal(await more.getAttribute('aria-expanded'), 'true')
      await more.click()
      assert.equal(await links.count(), 0)
      await roster.locator('summary').click()
      await page.setViewportSize(size)
      await load(globalLive)
      await view.evaluate((el) => { el.scrollTop = 0 })
    }
    if (width !== 1080) {
      await page.setViewportSize({ width, height: 740 })
      await mode('gantt').click()
      return
    }
    assert.deepEqual(
      await page.evaluate(() =>
        ['panel.viewMode', 'panel.topoDir'].map((k) => JSON.parse(localStorage.getItem(k)))
      ),
      ['topology', null]
    )
    // Adding or removing the last item in a sidebar must never stack the columns.
    await page.setViewportSize({ width: 704, height: 880 })
    for (const items of [[], live.activeItems.slice(0, 1), []]) {
      await load({ ...live, activeItems: items })
      assert.equal(await stage.getAttribute('data-direction'), 'LR')
      assert.equal(await stage.locator('.topo-tier').count(), items.length ? 3 : 2)
      assert.equal(await view.evaluate((el) => el.scrollWidth > el.clientWidth), !!items.length)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 704)
    }
    // A legacy vertical preference must not change the layout on reload.
    await page.evaluate(() => localStorage.setItem('panel.topoDir', JSON.stringify('TB')))
    await page.reload()
    await page.evaluate((on) => document.documentElement.classList.toggle('light', on), light)
    await load(globalLive)
    await page.waitForSelector('.topo-stage[data-direction="LR"]')
    await page.evaluate(() => localStorage.removeItem('panel.topoDir'))
    await page.setViewportSize({ width: 1080, height: 890 })
    await page.waitForSelector('.topo-stage[data-direction="LR"]')
    await page.click('#toggleTimelineBar')
    assert.ok(await view.isHidden())
    assert.ok(await page.isVisible('#timelineSummary'))
    await page.click('#filter')
    assert.ok(await page.isVisible('#filters'))
    await page.click('#filter')
    await page.click('#toggleTimelineBar')
    await stage.waitFor()
    await page.setViewportSize({ width: 825, height: 880 })
    await page.mouse.move(1, 1)
    await page.screenshot({
      path: '.dev/v2-topology-' + (light ? 'light' : 'dark') + '.png',
      animations: 'disabled'
    })
    const worker = stage.locator('[data-jump-chat="worker"]')
    const cardColors = () =>
      linkedChat.evaluate((el) => {
        const css = getComputedStyle(el)
        return [css.backgroundColor, css.borderColor]
      })
    const colors = await cardColors()
    await worker.hover()
    assert.equal(await view.locator('.has-topo-focus .topo-node.is-topo-active').count(), 3)
    assert.equal(await stage.locator('.topo-edge-group.is-topo-active').count(), 2)
    assert.equal(await stage.locator('.topo-chat.is-topo-active').count(), 0)
    assert.deepEqual(await cardColors(), colors)
    assert.equal(await linkedChat.evaluate((el) => getComputedStyle(el).opacity), '0.44')
    assert.equal(await link.evaluate((el) => getComputedStyle(el).opacity), '0.28')
    await stage.evaluate((el) => {
      window.svg = el.querySelector('svg')
    })
    await page.clock.setFixedTime(new Date(now + 1000))
    await worker.getByText('14:39').waitFor()
    assert.ok(await stage.evaluate((el) => el.querySelector('svg') === window.svg))
    assert.equal(await stage.locator('.is-topo-active.topo-worker').count(), 1)
    await page.clock.setFixedTime(new Date(now))
    await linkedChat.hover()
    assert.equal(await link.evaluate((el) => el.classList.contains('is-topo-active')), true)
    assert.deepEqual(await stage.locator('.is-topo-active .topo-number').allTextContents(), ['#89', '#85'])
    await item.hover()
    assert.equal(await stage.locator('.topo-node.is-topo-active').count(), 4)
    assert.equal(await stage.locator('.topo-edge-group.is-topo-active').count(), 4)
    await page.mouse.move(1, 1)
    const botNode = stage.locator('[data-topo-bot="' + bot + '"]')
    await botNode.focus()
    assert.equal(await botNode.evaluate((el) => el.matches(':focus.is-topo-active')), true)
    await page.keyboard.press('Tab')
    assert.equal(await stage.locator('button.topo-worker:focus.is-topo-active').count(), 1)
    assert.equal(await stage.locator('.topo-task.is-topo-active').count(), 1)
    assert.equal(await stage.locator('.topo-worker.is-topo-active').count(), 1)
    const pending = stage.locator('[data-topo-task="85"]')
    await pending.focus()
    assert.equal(await stage.locator('.topo-node.is-topo-active').count(), 3)
    assert.equal(await stage.locator('.topo-node.topo-chat.is-topo-active').count(), 1)
    assert.equal(await stage.locator('.topo-worker.is-topo-active').count(), 0)
    await page.evaluate(() => {
      window.orca.locale = 'en'
      window.themeChanged()
    })
    await stage.locator('[data-topo-task="85"]:focus').waitFor()
    await page.evaluate(() => {
      window.orca.locale = 'zh-Hans'
      window.themeChanged()
    })
    for (const [selector, expected] of [
      ['[data-jump-chat="worker"]', { kind: 'chat', botId: bot, chatId: 'worker' }],
      ['.topo-task[data-jump-chat="item"]', { kind: 'chat', botId: bot, chatId: 'item', exact: true, itemUid: 'a' }],
      ['[data-jump-chat="direct"]', { kind: 'chat', botId: bot, chatId: 'direct', exact: true }],
      ['.topo-chat[data-jump-group]', { kind: 'group', groupId: 'one' }]
    ]) {
      await stage.locator(selector).click()
      assert.deepEqual(await page.evaluate(() => window.jump), expected)
    }
    async function checkBotLabel(node) {
      await page.evaluate(() => { window.jump = null })
      assert.equal(await node.evaluate((el) => el.matches('button, [role="button"], [data-jump-kind]')), false)
      assert.notEqual(await node.evaluate((el) => getComputedStyle(el).cursor), 'pointer')
      await node.locator('.avatar').click()
      await node.locator('.topo-name > span').click()
      if (await node.evaluate((el) => el.tabIndex === 0)) await node.press('Enter')
      assert.equal(await page.locator('dialog[open]').count(), 0)
      assert.equal(await page.evaluate(() => window.jump), null)
    }
    await checkBotLabel(botNode)
    await load({ ...live, activeItems: [] })
    assert.equal(await stage.locator('.topo-tier').count(), 2)
    assert.equal(await stage.locator('.topo-edge-group.topo-chat .topo-pulse').count(), 2)
    assert.equal(await stage.locator('.topo-executes .topo-pulse').count(), 1)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    assert.equal(await stage.locator('.topo-pulse:visible').count(), 0)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    // A single chat owns all six pending items, including while idle.
    const pendingBook = {
      ...live,
      sessions: [branch('home', 86)],
      sessionMeta: { home: { title: 'Home' } },
      activeItems: [
        '确认验收范围',
        '选择发布窗口',
        '确认设计稿',
        '复核测试结果',
        '检查发布说明',
        '确认后续安排'
      ].map((title, i) => ({
        bot,
        uid: 'pending-' + i,
        number: 106 - i,
        chatId: 'home',
        group: '',
        title,
        status: 'needs_you'
      }))
    }
    await load(pendingBook)
    const home = stage.locator('.topo-chat[data-jump-chat="home"]')
    const root = stage.locator('.topo-bot')
    assert.equal((await root.boundingBox()).y, (await home.boundingBox()).y)
    assert.equal(await stage.locator('.topo-owns[data-from$="-bot"]').count(), 0)
    assert.equal(await stage.locator('.topo-owns[data-from$="-exec-0"]').count(), 6)
    await home.hover()
    assert.equal(await stage.locator('.topo-node.is-topo-active').count(), 8)
    assert.equal(await stage.locator('.topo-task.is-topo-active').count(), 6)
    const quiet = {
      ...pendingBook, sessions: [], sessionMeta: {},
      bots: [...live.bots, local, peer, { ...peer, id: 'peer/offline', name: 'Offline', ok: false }]
    }
    await load(quiet)
    assert.equal(await home.getAttribute('data-status'), 'idle')
    assert.equal(await home.locator('.topo-name').innerText(), '主聊天')
    assert.equal(await stage.locator('.topo-tier').nth(1).innerText(), '会话 / 子任务')
    assert.equal(await stage.locator('.topo-pulse, .topo-elapsed').count(), 0)
    assert.equal(await stage.locator('.topo-owns[data-from$="-exec-0"]').count(), 6)
    const idle = view.locator('details[data-group="idle"]')
    const inactive = idle.locator('summary')
    assert.equal(await inactive.innerText(), '空闲 Bot（2）')
    assert.equal(await view.locator('details[data-group="unknown"] summary').innerText(), '待核实 Bot（1）')
    assert.equal(await idle.locator('.topo-bot:visible').count(), 0)
    await inactive.focus()
    await page.keyboard.press('Enter')
    assert.equal(await idle.locator('.topo-bot:visible').count(), 2)
    await page.mouse.move(1, 1)
    await stage.screenshot({
      path: '.dev/topology-pending-' + (light ? 'light' : 'dark') + '.png',
      animations: 'disabled'
    })
    const entry = { bot, sid: 'home', group: '', key: 'local/home', end: now - 9000, ackAt: 0 }
    const reply = { ...entry, bot: local.id, sid: 'followup', title: 'Review <input>', key: 'local/check' }
    const withUnread = { ...quiet, unreadReplies: [entry, reply] }
    await load(withUnread)
    assert.equal(await idle.locator('.topo-bot:visible').count(), 1)
    assert.equal(await inactive.innerText(), '空闲 Bot（1）')
    assert.equal(await stage.locator('.topo-node.topo-chat').count(), 2)
    assert.equal(await stage.locator('.topo-node[data-status="unread"]').count(), 2)
    assert.equal(await stage.locator('.topo-chat input, .topo-pulse, .topo-elapsed').count(), 0)
    assert.equal(await home.locator('.topo-detail').innerText(), '已答复待看')
    assert.equal(await page.innerText('#unreadPill'), '已答复待看 2')
    await view.evaluate((el) => { el.scrollTop = 0 })
    await checkTip(view)
    await view.screenshot({
      path: '.dev/topology-unread-' + (light ? 'light' : 'dark') + '.png',
      animations: 'disabled'
    })
    for (const result of [{ ok: false, reason: 'failed' }, { ok: true, fallback: 'workspace' }]) {
      await page.evaluate((r) => { window.jumpResult = r }, result)
      await home.click()
      await page.waitForSelector('#toast:visible')
      assert.equal(await page.innerText('#unreadPill'), '已答复待看 2')
    }
    await page.evaluate(() => { delete window.jumpResult })
    await home.click()
    await stage.locator('.topo-chat[data-status="idle"]').waitFor()
    assert.deepEqual(await page.evaluate(() => window.jump), { kind: 'chat', botId: bot, chatId: 'home', exact: true })
    assert.equal(await page.innerText('#unreadPill'), '已答复待看 1')
    assert.equal(await stage.locator('.topo-task').count(), 6)
    await stage.locator('[data-jump-chat="followup"]').click()
    await stage.locator('[data-jump-chat="followup"]').waitFor({ state: 'detached' })
    assert.equal(await page.innerText('#unreadPill'), '已答复待看 0')
    assert.equal(await idle.locator('.topo-bot:visible').count(), 2)
    await load({ ...quiet, activeItems: [] })
    assert.equal(await stage.count(), 0)
    assert.equal(await idle.locator('.topo-bot:visible').count(), 3)
    assert.equal(await idle.locator('button, [tabindex]').count(), 0)
    await checkBotLabel(idle.locator('[data-topo-bot="local/iris"]'))
    await load(globalLive)
    await page.click('#filter')
    await page.fill('#search', 'Iris')
    await page.waitForFunction(() => document.querySelectorAll('.topo-bot').length === 1)
    assert.match(await stage.locator('.topo-bot').textContent(), /Iris/)
    await page.fill('#search', 'missing bot')
    await view.locator('[data-switch-view="gantt"]').click()
    await page.click('#clearFilters')
    if (await page.isVisible('#filters')) await page.click('#filter')
    await page.locator('#viewport').waitFor()
    if (!light) {
      await page.setViewportSize({ width: 650, height: 910 })
      await page.click('#toggleOverviewBar')
      await page.mouse.move(1, 1)
      await page.screenshot({ path: '.dev/v2-gantt-overview-dark.png', animations: 'disabled' })
    }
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
      assert.deepEqual(await ranges(), ['23:25:00 – 23:55:00'])
      assert.equal(await tip.locator('.tip-head strong').innerText(), 'Test Bot')
      assert.equal(await tip.locator('.tip-host').innerText(), '本机')
      assert.equal(await tip.locator('.tip-summary, .tip-foot, .tip-note').count(), 0)
      await checkTip()
      await hover('middle')
      assert.deepEqual(await ranges(), ['12:00:06 – 12:28:12'])
      assert.deepEqual(await lengths(), ['00:28:06'])
      assert.equal(await tip.locator('.tip-tags .group').textContent(), book.groups[2].name)
      const box = await tip.boundingBox()
      assert.ok(box.width <= Math.min(440, width - 18))
      if (width >= 673) assert.ok(box.width > 310)
      await checkTip()

      const split = ['08:00:06 – 08:02:10', '08:05:13 – 08:08:12']
      const point = await hover('split')
      assert.deepEqual(await ranges(), split)
      assert.deepEqual(await lengths(), ['00:02:04', '00:02:59'])
      assert.equal(await effective(), '00:05:03')
      const text = await tip.innerText()
      assert.doesNotMatch(text, /08:00:06 .* 08:08:12/)
      assert.equal(await tip.locator('.tip-summary .group').innerText(), '一组')
      assert.equal(await tip.locator('.tip-tags').count(), 0)
      assert.equal(await tip.locator('.tip-note').innerText(), '1 个缺口未计时 · 模型重试 2 次')
      assert.equal(await tip.locator('.tip-foot').innerText(), '点击查看明细')
      await checkTip()
      await openAll(point, split, '00:05:03')

      const mixed = ['10:00:00 – 10:40:00', '10:02:00 – 10:35:00', '10:43:30 – 11:15:00']
      const inside = await hover('inside')
      assert.deepEqual(await ranges(), mixed)
      assert.deepEqual(await lengths(), ['00:40:00', '00:33:00', '00:31:30'])
      assert.equal(await effective(), '01:11:30')
      assert.deepEqual(await tip.locator('.tip-tags .group').allTextContents(), [
        '一组',
        '二组 & <B>',
        '二组 & <B>'
      ])
      assert.equal(await tip.locator('.tip-tags .worker').innerText(), '子任务')
      assert.equal(await tip.locator('.tip-summary .concurrent').innerText(), '并发 2 路')
      assert.deepEqual(await highlighted(), mixed.slice(0, 2))
      assert.doesNotMatch(await tip.innerText(), /10:00:00 .* 11:15:00/)
      await checkTip()
      await page.mouse.click(...inside)
      assert.ok(await page.isVisible('#allParts'))
      assert.deepEqual(await highlighted(), mixed.slice(0, 2))
      await page.mouse.click(...inside)
      assert.ok(await tip.isHidden())
      if (width === 1080) {
        const a = await target('first').boundingBox()
        const b = await target('last').boundingBox()
        await page.mouse.move((a.x + a.width + b.x) / 2, a.y + a.height / 2)
        assert.equal(await tip.locator('.tip-summary .gap').innerText(), '空档未计时')
        assert.equal(await tip.locator('.concurrent').count(), 0)
        assert.deepEqual(await ranges(), mixed)
        assert.deepEqual(await highlighted(), [])
        await checkTip()
      }
      await hover('blocked')
      assert.deepEqual(await lengths(), ['00:33:00', '不计时'])
      assert.equal(await effective(), '00:33:00')
      assert.equal(await tip.locator('.tip-tags .warn').innerText(), '受阻')
      await checkTip()

      const long = await hover('long0')
      const times = many.map(({ start, end }) =>
        [start, end].map((n) => new Date(n + 8 * 3600000).toISOString().slice(11, 19)).join(' – ')
      )
      assert.deepEqual(await ranges(), times.slice(0, 6))
      assert.equal(await effective(), '01:20:00')
      assert.equal(await tip.locator('.tip-foot').innerText(), '还有 2 段 · 点击查看全部')
      await checkTip()
      await openAll(long, times, '01:20:00')
      await target('long7').focus()
      assert.deepEqual(await highlighted(), [times[7]])
      await page.keyboard.press('Escape')

      const inner = await hover('inner')
      const overlap = ['19:00:00 – 20:00:00', '19:10:00 – 19:50:00']
      assert.deepEqual(await ranges(), overlap)
      assert.deepEqual(await highlighted(), overlap)
      assert.equal(await effective(), '01:00:00')
      assert.equal(await tip.locator('.tip-summary .concurrent').innerText(), '并发 2 路')
      assert.deepEqual(await lengths(), ['01:00:00', '00:40:00'])
      await checkTip()
      await page.mouse.click(...inner)
      assert.ok(await page.isVisible('#tip.pinned'))
      await page.mouse.click(...inner)
      assert.ok(await tip.isHidden())

      await page.evaluate((value) => (window.snapshot = value), pack(example))
      await refreshPanel(page)
      await target('lost').waitFor()
      await hover('lost')
      assert.equal(await tip.locator('.tip-host').innerText(), 'Orchid')
      assert.equal(await tip.locator('.tip-part').count(), 6)
      assert.equal(await effective(), '00:25:03')
      assert.match(await tip.locator('.tip-summary').innerText(), /共 6 段/)
      assert.deepEqual(await tip.locator('.tip-tags .warn').allTextContents(), ['待核实', '待核实'])
      assert.equal(await tip.locator('.tip-tags').count(), 2)
      assert.equal(
        await tip.locator('.tip-part').nth(1).locator('.tip-time').innerText(),
        '09:04:45 – 09:08:25'
      )
      assert.equal(
        await tip.locator('.tip-part').nth(2).locator('.tip-time').innerText(),
        '09:18:00 – 09:20:20'
      )
      await checkTip()
      if (width === 1080) {
        assert.deepEqual(await highlighted(), ['09:00:00 – 09:17:12', '09:04:45 – 09:08:25'])
        assert.equal(await tip.locator('.concurrent').innerText(), '并发 2 路')
        await tip.screenshot({ path: '.dev/tooltip-redesign-' + (light ? 'light' : 'dark') + '.png' })
      }
      const solo = await hover('solo')
      assert.deepEqual(await ranges(), ['12:00:06 – 12:28:12'])
      assert.deepEqual(await lengths(), ['00:28:06'])
      assert.equal(await tip.locator('.tip-tags, .tip-summary, .tip-foot').count(), 0)
      assert.equal(await tip.locator('.tip-note').innerText(), '已扣除受阻时间')
      await checkTip()
      await page.mouse.click(...solo)
      assert.ok(await page.isVisible('#tip.pinned'))
      await page.mouse.click(...solo)
      assert.ok(await tip.isHidden())
      await hover('wait1')
      assert.match(await tip.locator('.tip-summary').innerText(), /全部受阻 · 不计时/)
      assert.deepEqual(await lengths(), ['不计时', '不计时'])
      await checkTip()
      await hover('waiting')
      assert.deepEqual(await ranges(), ['23:10:00 – 受阻'])
      assert.deepEqual(await lengths(), ['不计时'])
      await checkTip()

      await page.evaluate((value) => (window.snapshot = value), pack(book))
      await refreshPanel(page)
      await target('split').first().waitFor()
      await page.click('#filter')
      await page.click('#merge')
      await page.click('#filter')
      if (width >= 673) await hover('split', 1)
      else await target('split').nth(1).focus()
      assert.deepEqual(await ranges(), [split[1]])
      assert.match(
        await target('split').nth(1).getAttribute('aria-label'),
        /08:05:13 – 08:08:12 · 本段时长 00:02:59/
      )
      assert.deepEqual(await lengths(), ['00:02:59'])
      assert.doesNotMatch(await tip.innerText(), /08:00:06/)
      await checkTip()
      await hover('blocked')
      assert.deepEqual(await lengths(), ['不计时'])
      await checkTip()

      await page.clock.setFixedTime(new Date(tomorrow))
      await page.evaluate((value) => (window.snapshot = value), pack(cross))
      await page.click('[data-range="6"]')
      await refreshPanel(page)
      await target('night').waitFor()
      await hover('night')
      assert.deepEqual(await ranges(), ['12/16 23:45:00 – 00:20:00'])
      assert.deepEqual(await tip.locator('.tip-tags .tip-badge').allTextContents(), [
        book.groups[2].name,
        '子任务',
        '待核实'
      ])
      await checkTip()
      await page.clock.setFixedTime(new Date(now))
      await checkTopology(width, light)
      assert.deepEqual(errors, [])
      console.log('PASS', light ? 'light' : 'dark', width)
    }
  }
} finally {
  await browser.close()
}

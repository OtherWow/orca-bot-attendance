import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { deflateRawSync } from 'node:zlib'
import { findChrome } from './chrome.mjs'
import { checkWorkflowGraph } from './workflow-trace.mjs'
import { chromium } from '../.dev/node_modules/playwright-core/index.mjs'
import { empty } from '../src/model.ts'
import { workflowServer } from '../src/workflow-server.ts'
import { workflowHandlers } from '../src/workflow-worker.ts'
import { associate, buildWorkflowCatalog } from '../src/workflow-model.ts'
import { focusedChat } from '../src/workflow-data.ts'
import { letter } from '../src/workflow-evidence.ts'

const dir = process.env.WORKFLOW_SHOTS || '.dev/shots-workflow'
await mkdir(dir, { recursive: true })
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--disable-background-networking', '--disable-component-update']
})
const now = Date.parse('2026-12-27T19:22:00+08:00'),
  start = now - 65 * 60000,
  end = now - 25 * 60000
const bot = 'local/studio'
const book = {
  ...empty(),
  at: now,
  bots: [{ id: bot, host: 'local', name: '剪辑组', workspace: 'w', agent: 'codex', ok: true }],
  groups: [{ id: 'team', host: 'local', name: '视频制作', complete: true, members: [bot] }],
  history: [{ bot, sid: 'studio', group: 'team', start, end, until: end, result: 'success' }]
}
const snapshot = deflateRawSync(JSON.stringify(book)).toString('base64')
const evidence = [
  {
    source: 'machine',
    script: 'check_audio.py',
    revision: 'v2.3',
    args: '--input •••',
    exit: 1,
    rules: [
      { name: '响度上限', result: 'failed' },
      { name: '采样率', result: 'passed' }
    ],
    result: 'failed',
    ref: 'receipt #1 · 1'
  },
  { source: 'reported', ref: 'item_events #5', result: 'unknown', rules: [], note: '已提交复核，等待回复。' },
  { source: 'machine', ref: 'receipt #2 · 1', result: 'notRun', rules: [], script: 'export.py' }
]
const make = (number, owner, sid, title, status) => ({
  number,
  id: 'u' + number,
  uid: 'u' + number,
  owner,
  bot,
  sid,
  title,
  status,
  start,
  end,
  version: 2,
  request: '校对旁白时间码，修订片尾转场。保留原始素材。',
  input: '分镜脚本、音频与字幕',
  output: '交付成片与校验记录',
  source: 'items · u' + number,
  evidence
})
const processing = (count, at) =>
  Array.from({ length: count }, (_, i) => ({
    start: at + i * 210000,
    end: at + i * 210000 + 65000 + i * 3000,
    state: 'completed',
    shared: i === 0 || i === count - 1,
    events:
      i === 0
        ? ['made', 'commented', 'status']
        : i === count - 1
          ? ['edited', 'commented', 'status']
          : [1, 2, 4].includes(i)
            ? ['commented', 'status', 'automation']
            : ['commented'],
    status: i === count - 1 ? 'needs_you' : i < 3 || i === 4 ? 'waiting' : undefined
  }))
const prior = {
  ...make(9002, '剪辑组', 'studio', '初版 · 字幕与转场', 'done'),
  start: start - 7200000,
  end: start - 3600000,
  version: 1
}
const edit = make(9003, '剪辑组', 'studio', '返修 · 第二轮字幕与转场', 'working')
const root = { ...make(9001, '制片组', 'producer', '短片制作 · 旁白与分镜', 'done'), bot: 'local/producer' }
const audio = { ...make(9004, '声音组', 'sound', '补录旁白 · 等待音轨', 'waiting'), end: 0 }
const check = { ...make(9005, '审片组', 'review', '字幕校验与节奏复核', 'needs_you'), bot: 'local/review' }
const nodes = [root, edit, audio, check]
const directoryBots = [
  ['studio', '后期制作'],
  ['review', '审片组'],
  ['producer', '制片组'],
  ['design', '视觉设计'],
  ['archive', 'Archive'],
  ['writing', '文案组']
].map(([id, name]) => ({ id, name, host: 'local' }))
const chat = {
  ...edit, number: 0, uid: '', id: 'chain_demo', kind: 'chat', role: 'chat', purpose: 'question',
  title: '旁白音轨的交付格式', start: start - 60000, sid: 'thread', source: 'bot_requests'
}
const peer = { ...chat, id: 'peer', role: 'peer', purpose: undefined, owner: '声音组', sid: 'peer',
  status: 'done', title: '核对采样率与响度' }
const worker = { ...peer, id: 'worker', role: 'worker', owner: '704f5074-0000-4000-8000-000000000001',
  sid: '704f5074-0000-4000-8000-000000000001', dispatch: 'dispatch_demo', title: '导出音轨预览' }
const reviewer = {
  ...peer,
  id: 'reviewer',
  owner: '字幕审核组 · ' + 'LongName'.repeat(12),
  sid: '',
  status: 'unanswered',
  start,
  end: start,
  title: '核对字幕格式',
  request: '核对字幕格式',
  input: '',
  output: '',
  evidence: [{ source: 'unknown', result: 'unknown', rules: [], ref: '—' }]
}
const archived = Array.from({ length: 3 }, (_, i) => ({
  id: 'archived_' + i,
  from: chat.id,
  to: peer.id,
  kind: 'question',
  at: start + (4 + i) * 60000,
  outcome: i === 2 ? 'unanswered' : 'answered',
  summary: ['检查采样率', '再次确认声道数', '核对最终响度 <b>text</b>'][i]
}))
const directoryItems = [
  chat,
  ...[9011,9012,9013].map((n) => ({
    ...make(n, '后期制作', 'studio', '确认第 ' + (n - 9010) + ' 个剪辑版本', 'needs_you'),
    start: start - n * 1000
  })),
  ...Array.from({ length: 200 }, (_, i) => ({
    ...make(7000 + i, '后期制作', 'studio', '早期校对记录 ' + i, 'done'),
    start: start - (900 + i) * 60000
  })),
  edit,
  { ...audio, start: start - 8 * 60000 },
  prior,
  { ...check, start: start - 12 * 60000 },
  {
    ...check,
    id: 'u8998',
    uid: 'u8998',
    number: 8998,
    start: start - 3600000,
    status: 'done',
    title: '预览版 · 画面安全区'
  },
  { ...root, start: start - 7200000 },
  {
    ...make(8997, '视觉设计', 'design', 'Trailer · 片头与片尾的版式设计和导出规格', 'done'),
    bot: 'local/design',
    start: start - 9200000
  }
]
const directory = buildWorkflowCatalog(
  directoryBots,
  directoryItems.map(({ request, input, output, source, evidence, ...item }) => item)
)

const profile = {
  avatars: new Map([
    [bot, 'mascot:A1'], ['local/review', '💡'], ['local/design', 'upload:missing:1'],
    ['local/archive', '🌙'], ['local/producer', 'upload:studio:1']
  ]),
  tabs: [
    { bot, sid: 'studio', homeChat: true, current: true },
    { bot, sid: 'sound', homeChat: false, title: '同名窗口' },
    { bot, sid: 'thread', homeChat: false, title: '同名窗口' },
    { bot, sid: 'term', homeChat: false, terminal: true, title: '独立终端' },
    { bot: 'local/review', sid: 'review', homeChat: true },
    { bot: 'local/writing', sid: 'empty', homeChat: true },
    { bot: 'remote/studio', sid: 'studio', homeChat: true, title: 'Excluded' }
  ]
}
const sidebar = {
  snapshot: async () => profile,
  async readAvatar({ botId, avatar, index }) {
    if (profile.avatars.get(botId) !== avatar || index !== 0) return null
    if (avatar === 'mascot:A1') return {
      data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#75bacf"/><circle cx="16" cy="18" r="10" fill="#ffdb88"/><path d="M12 14v3m8-3v3m-7 4q3 3 6 0" stroke="#1b1b20" stroke-width="2" fill="none"/></svg>').toString('base64'),
      more: false
    }
    if (avatar === 'upload:studio:1') return {
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvZAAAAAElFTkSuQmCC',
      more: false
    }
    return null
  }
}
const waitAvatar = (page, id) => page.waitForFunction((id) => {
  const avatar = document.querySelector('[data-action="bot:local/' + id + '"] .avatar')
  return avatar && getComputedStyle(avatar, '::after').backgroundImage.includes('data:image/png')
}, id)

const msg = (id, from, to, subject, type = 'handoff', reply = '') => ({
  id,
  from: from.id,
  to: to.id,
  subject,
  type,
  reply,
  root: 'chain',
  at: start + 60000 * Number(id.slice(-1)),
  run: 'local',
  task: 'review',
  dispatch: 'batch-2'
})
const messages = [
  msg('msg_1', root, edit, '第一轮 · 校对字幕与转场'),
  msg('msg_2', root, edit, '第二轮 · 修订时间码与片尾'),
  msg('msg_3', edit, audio, '请补录旁白', 'question'),
  msg('msg_4', edit, check, '复核字幕节奏'),
  msg('msg_5', audio, edit, '回复 · 等待录音', 'status', 'msg_3')
]
const edges = messages.map((m) => ({
  from: m.from,
  to: m.to,
  id: m.id,
  mail: m.id,
  kind: m.reply ? 'reply' : m.id === 'msg_2' ? 'rework' : m.type
}))
const body =
  '请保留原始素材，独立导出一份预览。\n\n第一段旁白提前 2 帧。\n片尾转场改为 12 帧，保留环境声。\n\n```text\n<safe> <script>window.injected=true</script>\n```\nAuthorization: Bearer fake-secret\n\n' +
  '旁白与字幕逐句对齐。\n'.repeat(54)
const records = {
  msg_1: { body: '请保留原始素材，独立导出一份预览。\n\n第一段旁白提前 1 帧。\n片尾转场保留 6 帧。' },
  msg_2: { body, payload: '{"attachments":["brief.txt"]}' },
  msg_3: { body: 'summary', payload: '{"summaryOnly":true}' },
  msg_4: { body: 'part', payload: '{"truncated":true}' }
}

const liveSession = { bot, sid: 'studio', group: 'team', state: 'working', at: start, since: start, seen: now }

async function pushTimeline(page, timeline, { delayLabels = false } = {}) {
  const payload = deflateRawSync(JSON.stringify({ ...book, ...timeline })).toString('base64')
  await page.evaluate(({ payload, delayLabels }) => {
    window.opens = []
    window.batches = []
    window.lookups = []
    window.orca.plugin.request = async (name, input) => {
      if (name === 'attendance.snapshot') return payload
      if (name === 'attendance.workflowOpen') {
        window.opens.push(input)
        return true
      }
      const result = await window.request(name, input)
      if (name !== 'attendance.workflowLabels') return result
      window.batches.push(input.length)
      if (!delayLabels) return result
      // Hold actual worker matches until the test releases them, including out-of-order replies.
      return new Promise((resolve) => window.lookups.push(() => resolve(result)))
    }
    window.events['attendance.update']()
  }, { payload, delayLabels })
}

async function checkKeyboardTip(page) {
  const edge = now - 3 * 3600000 + 500
  const old = { ...book.history[0], sid: 'edge', start: edge - 60000, end: edge, until: edge }
  await pushTimeline(page, { history: [old], sessions: [liveSession] })
  await page.locator('.target.working').waitFor()
  await page.click('[data-range="3"]')
  await page.mouse.move(0, 0)
  const finished = page.locator('.target.finished')
  const current = page.locator('.target.working')
  await finished.focus()
  await page.keyboard.press('Tab')
  assert.ok(await current.evaluate((el) => el === document.activeElement))
  await page.locator('#tip:not(.pinned) .workflow-tip strong').filter({ hasText: '9003' }).waitFor()
  const remember = () => current.evaluate((el) => {
    window.oldTarget = el
  })
  const checkReplacement = async () => {
    assert.ok(
      await current.evaluate((el) =>
        el !== window.oldTarget && el.dataset.key === window.oldTarget.dataset.key && el === document.activeElement
      ),
      'the redrawn live bar must regain focus'
    )
    assert.ok(await page.isVisible('#tip:not(.pinned)'), 'the unpinned tip must survive focus restoration')
    assert.match(await page.innerText('.workflow-tip strong'), /#9003/)
  }
  await remember()
  await page.clock.setFixedTime(new Date(now + 1000))
  await finished.waitFor({ state: 'detached' })
  await checkReplacement()
  await remember()
  const history = [{ ...old, start: prior.start + 600000, end: prior.end, until: prior.end }]
  await pushTimeline(page, { history, sessions: [liveSession] })
  await finished.waitFor()
  await checkReplacement()
  const size = page.viewportSize()
  await remember()
  await page.setViewportSize({ width: 320, height: 650 })
  await page.waitForFunction(() => !window.oldTarget.isConnected)
  await checkReplacement()
  await page.keyboard.press('Alt+ArrowDown')
  assert.ok(await page.isVisible('#tip.pinned [data-workflow]:focus'))

  await page.keyboard.down('Enter')
  await page.clock.setFixedTime(new Date(now + 2000))
  await page.waitForFunction(() => document.querySelector('.tip-len').innerText === '01:05:02')
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  assert.equal(await page.evaluate(() => window.opens.length), 1, 'held Enter opens the workflow once')
  await page.keyboard.press('Enter')
  assert.equal(await page.evaluate(() => window.opens.length), 2, 'a new Enter press still works')
  await page.keyboard.press('Escape')
  await page.setViewportSize(size)
  console.log('PASS unpinned keyboard tip across rolling expiry, pushed history and resize, Alt+Down, held Enter')
}

async function checkResizedTip(page, zoom) {
  const size = page.viewportSize()
  const until = start - 2 * 60000
  const history = [{ ...book.history[0], sid: 'earlier', start: until - 600000, end: until, until }]
  await pushTimeline(page, { history, sessions: [liveSession] })
  await page.locator('.target.working').waitFor()
  await page.click('[data-range="3"]')
  if (zoom === 2) await page.click('#zoom')
  const current = page.locator('.target.working')
  const box = await current.boundingBox()
  if (zoom === 1) await page.mouse.move(420, box.y + box.height / 2)
  else await page.mouse.move(0, 0)
  await page.locator('.target.finished').focus()
  await page.keyboard.press('Tab')
  await page.locator('#tip:not(.pinned) .workflow-tip strong').filter({ hasText: '9003' }).waitFor()
  assert.equal(await page.locator('[data-workflow]').count(), 1)
  const left = await page.evaluate(() => {
    window.leaves = 0
    document.querySelector('#chart').addEventListener('pointerleave', () => window.leaves++)
    return document.querySelector('#viewport').scrollLeft
  })
  await page.setViewportSize({ width: 320, height: 650 })
  await page.waitForFunction(() => document.querySelector('#viewport').clientWidth < 320)
  // Include the asynchronous scroll event and the 220 ms pointerleave grace period.
  await page.waitForTimeout(450)
  if (zoom === 1) assert.ok(await page.evaluate(() => window.leaves > 0), 'stationary pointer left the chart')
  else assert.ok(await page.locator('#viewport').evaluate((el) => el.scrollLeft) < left, 'automatic pan')
  assert.ok(await current.evaluate((el) => document.activeElement === el))
  assert.ok(await page.isVisible('#tip:not(.pinned)'), 'keyboard tip still open at ' + zoom + 'x')
  if (zoom === 1) {
    const buttons = page.locator('[data-workflow]')
    assert.equal(await buttons.count(), 2)
    assert.match(await buttons.first().getAttribute('data-workflow'), /\|earlier\|/)
  }
  await page.keyboard.press('Alt+ArrowDown')
  assert.equal(
    await page.locator('[data-workflow]:focus').getAttribute('data-workflow'),
    await current.getAttribute('data-key')
  )
  await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.opens.map((o) => o.sid)), ['studio'])
  if (zoom === 2) {
    await page.mouse.move(120, (await current.boundingBox()).y)
    await page.mouse.wheel(40, 0)
    await page.locator('#tip').waitFor({ state: 'hidden' })
  } else await page.keyboard.press('Escape')
  await page.setViewportSize(size)
  console.log('PASS keyboard workflow target after delayed resize events at', zoom + 'x')
}

async function checkTruncatedKeyboardTip(page) {
  const size = page.viewportSize()
  const history = Array.from({ length: 7 }, (_, i) => {
    const from = start - (7 - i) * 12 * 60000
    const until = from + 10 * 60000
    return { ...book.history[0], sid: 'old-' + i, start: from, end: until, until }
  })
  await pushTimeline(page, { history, sessions: [liveSession] })
  const current = page.locator('.target.working')
  await current.waitFor()
  await page.click('[data-range="3"]')
  await page.mouse.move(0, 0)
  await page.locator('.target[data-key*="|old-6|"]').focus()
  await page.keyboard.press('Tab')
  assert.ok(await current.evaluate((el) => document.activeElement === el))
  await page.setViewportSize({ width: 320, height: 650 })
  const actions = page.locator('#tip [data-workflow]')
  await actions.nth(5).waitFor()
  await page.locator('.target[data-key*="|old-0|"]').hover()
  assert.ok(await page.isVisible('.target.picked[data-key*="|old-0|"]'))
  assert.equal(await actions.count(), 6)
  assert.ok(await current.evaluate((el) => document.activeElement === el))
  await page.keyboard.press('Alt+ArrowDown')
  const focused = await page.locator('#tip.pinned [data-workflow]:focus').getAttribute('data-workflow')
  await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.opens), [{ sid: 'studio', turn: '', start, end: now }])
  assert.equal(focused, await current.getAttribute('data-key'))
  assert.equal(await actions.count(), 6)
  await page.keyboard.press('Escape')
  await page.setViewportSize(size)
  console.log('PASS keyboard opens the focused eighth segment after hovering the first in a six-row tip')
}

async function checkConcurrentTip(page) {
  const history = Array.from({ length: 17 }, (_, i) => ({
    ...book.history[0],
    start: start + i * 1000,
    sid: i === 16 ? 'sound' : 'studio'
  }))
  await pushTimeline(page, { history }, { delayLabels: true })
  await page.locator('.target.finished').nth(16).waitFor()
  const box = await page.locator('.target.finished').last().boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  const labels = page.locator('.workflow-tip strong')
  await page.waitForFunction(() => window.lookups.length === 1)
  await page.evaluate(() => window.lookups[0]())
  await page.waitForFunction(() => window.lookups.length === 2)
  assert.equal(await labels.count(), 17)
  assert.equal(await labels.filter({ hasText: '9003' }).count(), 16, 'first batch visible before second resolves')
  assert.equal(await labels.last().innerText(), '…')
  await page.evaluate(() => window.lookups[1]())
  await labels.filter({ hasText: '9004' }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.batches), [16, 1])
  assert.equal(await labels.filter({ hasText: '9003' }).count(), 16)
  assert.match(await page.locator('.workflow-tip:has([data-workflow*="|sound|"]) strong').innerText(), /#9004/)
  console.log('PASS 17 concurrent workflow titles in two ordered batches')
}

async function checkLiveTip(page) {
  const live = {
    history: [
      { ...book.history[0], start: prior.start, end: prior.end, until: prior.end },
      {
        ...book.history[0],
        sid: 'unlinked',
        start: prior.start - 7200000,
        end: prior.start - 5400000,
        until: prior.start - 5400000
      }
    ],
    sessions: [liveSession]
  }
  await pushTimeline(page, live, { delayLabels: true })
  const label = page.locator('.workflow-tip strong')
  const older = page.locator('.target.finished[data-key*="|studio|"]')
  const current = page.locator('.target.working')
  const waitLookup = (n) => page.waitForFunction((n) => window.lookups.length >= n, n)
  const release = (i) => page.evaluate((i) => window.lookups[i](), i)
  await current.waitFor()
  await older.hover()
  await waitLookup(1)
  assert.equal(await label.innerText(), '…')
  await current.click()
  await waitLookup(2)
  await release(1)
  const resolved = '时间推断 · #9003 ' + edit.title
  assert.equal(await label.innerText(), resolved)
  await release(0)
  assert.equal(await label.innerText(), resolved)

  await page.locator('[data-workflow]').focus()
  await page.evaluate(() => {
    const button = document.activeElement
    const title = button.previousElementSibling
    window.changes = []
    new MutationObserver(() => window.changes.push(title.textContent)).observe(title, {
      subtree: true,
      childList: true,
      characterData: true
    })
    window.sameTip = () =>
      button === document.activeElement &&
      button === document.querySelector('[data-workflow]') &&
      title === button.previousElementSibling
  })
  await page.keyboard.down('Space')
  for (let second = 1; second <= 3; second++) {
    await page.clock.setFixedTime(new Date(now + second * 1000))
    if (second === 2) await page.evaluate(() => window.events['attendance.update']())
    await page.waitForFunction((s) => document.querySelector('.tip-len').innerText === '01:05:0' + s, second)
    assert.equal(await page.evaluate(() => window.sameTip()), true)
    assert.equal(await label.innerText(), resolved)
  }
  assert.deepEqual(await page.evaluate(() => window.changes), [])
  await page.keyboard.up('Space')
  assert.deepEqual(await page.evaluate(() => window.opens), [{ sid: 'studio', turn: '', start, end: now + 3000 }])
  await page.keyboard.press('Escape')
  await page.locator('.target[data-key*="|unlinked|"]').hover()
  await waitLookup(3)
  assert.equal(await label.innerText(), '…')
  await release(2)
  assert.equal(await label.innerText(), '未关联工作流')
  await older.hover()
  await waitLookup(4)
  assert.equal(await label.innerText(), '…')
  await release(3)
  assert.match(await label.innerText(), /#9002/)
  await current.hover()
  assert.equal(await label.innerText(), resolved)
  const size = page.viewportSize()
  await current.click()
  await page.mouse.move(0, 0)
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 650 })
  await page.waitForFunction(() => document.querySelector('#viewport').clientWidth < 320)
  assert.ok(await page.isHidden('#tip'), 'restoring focus on resize must not reopen a dismissed tip')
  await page.setViewportSize(size)
  console.log('PASS live workflow title, 3 ticks, push, held Space, fresh interval, late replies and unmatched period')
}

const nextCatalog = (page) =>
  page.waitForResponse(
    (res) =>
      res.url().endsWith('/api/rpc') && res.request().postDataJSON().name === 'attendance.workflowCatalog'
  )

async function checkContrast(page, theme, selector) {
  const { minimum, worst } = await page.locator(selector).evaluateAll((roots) => {
    // Resolve the actual theme and color-mix values into sRGB, including the selected row.
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    function luminance(color) {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (byte) => {
        const c = byte / 255
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    let minimum = Infinity
    let worst = ''
    for (const el of roots.flatMap((root) => [...root.querySelectorAll('*')])) {
      if (!el.getClientRects().length) continue
      if (
        !el.matches('input') &&
        !Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim())
      )
        continue
      let base = el
      while (getComputedStyle(base).backgroundColor === 'rgba(0, 0, 0, 0)') base = base.parentElement
      const background = luminance(getComputedStyle(base).backgroundColor)
      const text = luminance(getComputedStyle(el, el.matches('input') ? '::placeholder' : null).color)
      const ratio = (Math.max(background, text) + 0.05) / (Math.min(background, text) + 0.05)
      if (ratio < minimum) {
        minimum = ratio
        worst = el.tagName + '.' + el.className + ' ' + el.innerText?.slice(0, 24)
      }
    }
    return { minimum, worst }
  })
  assert.ok(Number.isFinite(minimum) && minimum >= 4.5, theme + ' ' + worst + ' contrast ' + minimum)
  console.log('PASS minimum text contrast', selector, theme, minimum.toFixed(2))
}

async function checkSockets(page) {
  const result = await page.evaluate(() => {
    const center = (element) => {
      const rect = element.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }
    const paths = Array.from(document.querySelectorAll('.cable'))
    return paths.map((path) => {
      const point = (length) => path.getPointAtLength(length).matrixTransform(path.getScreenCTM())
      const outDot = document.querySelector('[data-out="' + path.dataset.output + '"]')
      const inDot = document.querySelector('[data-in="' + path.dataset.input + '"]')
      const out = center(outDot)
      const input = center(inDot)
      const start = point(0),
        end = point(path.getTotalLength())
      return [
        Math.hypot(start.x - out.x, start.y - out.y),
        Math.hypot(end.x - input.x, end.y - input.y),
        Math.abs(point(1).y - start.y),
        getComputedStyle(path).strokeDasharray,
        Math.abs(out.x - outDot.closest('.node').getBoundingClientRect().right),
        Math.abs(input.x - inDot.closest('.node').getBoundingClientRect().left),
        [outDot, inDot].every(
          (dot) => getComputedStyle(dot).backgroundColor === getComputedStyle(path).stroke
        )
      ]
    })
  })
  assert.ok(
    result.length &&
      result.every(
        ([a, b, dy, , right, left, color]) =>
          a < 0.6 && b < 0.6 && dy < 0.1 && right < 0.6 && left < 0.6 && color
      ),
    JSON.stringify(result)
  )
  assert.ok(result.some((entry) => entry[3] !== 'none'))
}

async function checkStudio(page, theme) {
  assert.equal((await page.locator('header').boundingBox()).height, 44)
  assert.equal(await page.locator('#actions [data-action=code],#actions [data-action=draft]').count(), 0)
  assert.ok(await page.isHidden('#filtersPanel'))
  const card = page.locator('[data-action="node:u9001"]')
  const initial = await card.boundingBox()
  const start = await card.locator('.node-head').boundingBox()
  const path = page.locator('path.cable').first()
  const original = await path.getAttribute('d')
  await checkSockets(page)
  await card.evaluate((el) => {
    window.dragged = el
  })
  await page.mouse.move(start.x + 30, start.y + 10)
  await page.mouse.down()
  await page.mouse.move(start.x + 72, start.y + 96, { steps: 8 })
  assert.ok(await card.evaluate((el) => el === window.dragged))
  const moved = await card.boundingBox()
  const offset = () => card.evaluate((el) => [el.style.left, el.style.top])
  const manual = await offset()
  assert.ok(Math.abs(moved.x - initial.x - 42) < 1 && Math.abs(moved.y - initial.y - 86) < 1)
  assert.notEqual(await path.getAttribute('d'), original)
  await checkSockets(page)
  await page.mouse.up()
  assert.equal(await page.getAttribute('.node.selected', 'data-action'), 'node:u9003')
  await page.click('#inspectorToggle')
  assert.equal(await page.getAttribute('#inspectorToggle', 'aria-expanded'), 'false')
  assert.ok(await page.isHidden('aside'))
  await page.click('#inspectorToggle')
  assert.ok(await page.isVisible('#inspector'))
  assert.deepEqual(await offset(), manual)
  await page.click('#tabs [data-action=inspector]')
  assert.ok(await page.isHidden('aside'))
  await page.click('#inspectorToggle')
  await page.click('[data-action=relayout]')
  assert.deepEqual(await card.boundingBox(), initial)
  assert.equal(await path.getAttribute('d'), original)
  await page.click('#filterToggle')
  assert.equal(await page.locator('#filtersPanel select').count(), 4)
  await page.selectOption('#task', 'u9001')
  assert.equal(await page.locator('.node').count(), 1)
  assert.equal(await page.innerText('#filterToggle b'), '1')
  await page.keyboard.press('Escape')
  assert.ok(await page.isHidden('#filtersPanel'))
  await page.click('#filterToggle')
  await page.click('[data-action=clearFilters]')
  assert.equal(await page.locator('.node').count(), 4)
  await page.selectOption('#task', 'u9001')
  await page.selectOption('#session', 'sound')
  assert.equal(await page.locator('.node').count(), 0)
  assert.match(await page.innerText('#inspector'), /没有符合条件的节点/)
  await page.keyboard.press('Escape')
  await page.click('.no-nodes [data-action=clearFilters]')
  assert.equal(await page.locator('.node').count(), 4)
  assert.ok(await page.isVisible('#tabs [data-action=detail]'))
  await page.click('#filterToggle')
  await page.click('#subject')
  assert.ok(await page.isHidden('#filtersPanel'))
  await page.click('[data-action="node:u9003"]')
  await page.click('#filterToggle')
  await checkContrast(page, theme, '#filtersPanel')
  await page.screenshot({ path: join(dir, theme + '-filters.png') })
  await page.click('#filterToggle')
  await checkSockets(page)
  console.log('PASS socket alignment, node drag, auto-layout, inspector and filters', theme)
}

async function resizeCanvas(page, width, height) {
  // Wait for the actual viewport resize before checking the next painted layout.
  if (page.viewportSize().width === width && page.viewportSize().height === height) return
  await page.evaluate(() => {
    window.resized = false
    window.addEventListener('resize', () => requestAnimationFrame(() => requestAnimationFrame(() => {
      window.resized = true
    })), { once: true })
  })
  await page.setViewportSize({ width, height })
  await page.waitForFunction(() => window.resized)
}
async function checkLayout(page) {
  const defects = await page.evaluate(() => {
    const items = []
    const visible = (el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
    const elements = document.querySelectorAll(
      'header,#actions,#catalog,.cat-filter,#tabs,#inspector,#tools,.round-list,.round-entry,.round-focus,' +
        '.node-head,.node-stats,.node-widget,.node-preview,.node-ports,.turn-head,.turn-body,.turn-pages,button:not(.cat-item,.cat-group),#reader nav'
    )
    for (const el of elements) {
      if (!visible(el)) continue
      // Output sockets straddle the card border. Their centers are checked in checkSockets.
      const socket = el.matches('.node-ports') && el.querySelector('[data-out],.turn-port .socket')
      const bleed = socket ? socket.offsetWidth / 2 + el.closest('.node').clientLeft : 0
      if (
        el.scrollWidth > el.clientWidth + bleed + 1 ||
        (el.matches('button,.node-head') && el.scrollHeight > el.clientHeight + 1)
      )
        items.push([
          el.className || el.id || el.dataset.action,
          el.clientWidth,
          el.scrollWidth,
          el.clientHeight,
          el.scrollHeight
        ])
    }
    const cards = [...document.querySelectorAll('.node')].map((el) => el.getBoundingClientRect())
    const selected = document.querySelector('.node.selected')?.getBoundingClientRect()
    const viewport = document.querySelector('#viewport').getBoundingClientRect()
    const tools = document.querySelector('#tools').getBoundingClientRect()
    if (
      selected &&
      (selected.top < viewport.top ||
        selected.left < viewport.left ||
        selected.bottom > tools.top ||
        selected.right > viewport.right)
    )
      items.push([
        'selected node outside available canvas',
        selected.toJSON(),
        viewport.toJSON(),
        tools.toJSON()
      ])
    const labels = [...document.querySelectorAll('.edge')]
    for (const el of labels) {
      const rect = el.getBoundingClientRect()
      if (
        el.classList.contains('crowded') ||
        cards.some(
          (r) => rect.left < r.right && rect.right > r.left && rect.top < r.bottom && rect.bottom > r.top
        )
      )
        items.push(['label overlap', el.innerText])
      cards.push(rect)
    }
    return items
  })
  assert.deepEqual(defects, [], JSON.stringify(page.viewportSize()) + ' ' + JSON.stringify(defects))
}

async function checkRounds(page, theme) {
  const size = page.viewportSize()
  const select = page.locator('#inspector [data-round]')
  const focus = page.locator('#inspector .round-focus')
  await page.click('#tabs [data-action=inspector]')
  const cable = await page
    .locator('.cable.back')
    .first()
    .evaluate((path) => {
      const point = path.getPointAtLength(path.getTotalLength() * 0.3).matrixTransform(path.getScreenCTM())
      return { x: point.x, y: point.y }
    })
  await page.mouse.move(cable.x, cable.y)
  assert.equal(await page.locator('.socket.hover').count(), 2)
  assert.equal(await page.locator('.edge.hover').count(), 1)
  await page.mouse.click(cable.x, cable.y)
  assert.equal(await focus.locator('button').innerText(), '查看原文')
  assert.equal(await select.count(), 0)
  assert.match(await focus.innerText(), /回复.*确认/s)
  assert.equal(await page.locator('.edge-pop').count(), 0)
  await checkLayout(page)
  await page.screenshot({ path: join(dir, theme + '-reply.png') })
  await page.click('#tabs [data-action=inspector]')
  await page.click('.edge [data-action="edge:msg_3"]')
  await select.waitFor()
  assert.equal(await select.locator('option').count(), 4)
  assert.ok(await focus.locator('[data-action="prompt:msg_3"]').isVisible())
  await select.selectOption('archived_0')
  assert.match(await focus.innerText(), /第 2 轮.*已回复.*18:21:00.*检查采样率/s)
  assert.match(await focus.innerText(), /仅保留摘要/)
  assert.equal(await focus.locator('[data-action^="prompt:"]').count(), 0)
  await page.click('.round-entry[data-action="edge:archived_1"]')
  assert.equal(await select.inputValue(), 'archived_1')
  assert.match(await focus.innerText(), /第 3 轮.*18:22:00.*再次确认声道数/s)
  assert.equal(await page.locator('.round-entry[aria-current=true]').count(), 1)
  await page.click('.round-entry[data-action="edge:archived_2"]')
  assert.match(await focus.innerText(), /第 4 轮.*未回复.*18:23:00.*核对最终响度 <b>text<\/b>/s)
  assert.equal(await focus.locator('b').count(), 0)
  assert.doesNotMatch(await focus.innerText(), /检查采样率|再次确认声道数/)
  assert.match(await page.innerText('.edge.is-selected'), /4\/4/)
  await checkContrast(page, theme, '#inspector,.edge')
  await page.screenshot({ path: join(dir, theme + '-rounds.png') })
  await page.click('[data-action="expand:peer"]')
  const preview = page.locator('[data-action="node:peer"] .node-preview')
  assert.doesNotMatch(await preview.innerText(), /核对采样率与响度|未知/)
  assert.match(await preview.innerText(), /核对每条音轨/)
  assert.ok(await preview.evaluate((el) => el.scrollHeight > el.clientHeight))
  await page.click('[data-action=locate]')
  await preview.hover()
  const zoom = await page.innerText('#zoom')
  await page.mouse.wheel(0, 100)
  await page.waitForFunction(() => document.querySelector('.node-preview').scrollTop > 0)
  assert.equal(await page.innerText('#zoom'), zoom)
  await preview.evaluate((el) => (el.scrollTop = 0))
  await page.click('[data-action=fit]')
  await checkSockets(page)
  await page.screenshot({ path: join(dir, theme + '-preview.png') })
  for (const [width, height] of [
    [1920, 822],
    [1280, 720],
    [1100, 680],
    [1024, 700],
    [860, 650],
    [680, 700],
    [390, 780],
    [320, 640],
    [280, 620]
  ]) {
    await resizeCanvas(page, width, height)
    await checkLayout(page)
    await checkSockets(page)
    if ([1920, 390].includes(width))
      await page.screenshot({ path: join(dir, theme + '-rounds-' + width + '.png') })
  }
  await page.setViewportSize(size)
  await page.click('[data-action=fit]')
  await page.click('[data-action="expand:peer"]')
  await page.click('[data-action="node:reviewer"]')
  assert.doesNotMatch(
    await page.innerText('#inspector'),
    /00:00:00|—|交付要求|最新进展|收到的消息|发出的消息|对比指令|原始要求/
  )
  assert.equal(await page.locator('#tabs [data-action=code], #tabs [data-action=draft]').count(), 0)
  if (await page.isHidden('#catalog')) await page.click('#catalogToggle')
  console.log('PASS per-round summaries, fan-out, scrollable previews and 280–1920px layout', theme)
}

async function checkLocales(page, theme) {
  const size = page.viewportSize()
  const locale = async (tag) =>
    page.evaluate(
      ([tag, theme]) => {
        window.orca.locale = tag
        window.events.theme({ colorScheme: theme })
      },
      [tag, theme]
    )
  await page.click('.edge [data-action="edge:msg_1"]')
  await page.selectOption('#inspector [data-round]', 'msg_2')
  for (const [tag, label] of [
    ['en', 'View message'],
    ['zh-Hant', '檢視原文']
  ]) {
    await locale(tag)
    assert.equal(await page.innerText('.round-focus button'), label)
    for (const [width, height] of [
      [1450, 820],
      [1100, 700],
      [768, 600],
      [390, 740],
      [280, 620]
    ]) {
      await resizeCanvas(page, width, height)
      await checkLayout(page)
      await checkSockets(page)
    }
    await page.screenshot({ path: join(dir, theme + '-' + tag + '-compact.png') })
    await page.click('.round-focus button')
    await page.waitForSelector('#body')
    await checkLayout(page)
    await page.click('#reader [data-action=close]')
    await page.setViewportSize(size)
  }
  await locale('zh-Hans')
  await page.click('[data-action="node:u9003"]')
  console.log('PASS localized edge selection, responsive reader and keyboard controls', theme)
}

async function checkChat(page, theme) {
  await page.click('[data-action="catalogFilter:item"]')
  assert.equal(await page.locator('.cat-chat').count(), 0)
  assert.ok(await page.isVisible('.cat-number'))
  await page.click('[data-action="catalogFilter:chat"]')
  assert.equal(await page.locator('.cat-number').count(), 0)
  assert.equal(await page.innerText('.cat-chat'), '提问')
  await page.fill('#catalogSearch', '提问')
  await page.click('[data-action="pick:chain_demo"]')
  await page.waitForSelector('.node.chat.selected')
  assert.doesNotMatch(await page.innerText('#subject'), /#0/)
  assert.match(await page.locator('.node.peer').first().innerText(), /协作者/)
  assert.match(await page.innerText('.node.worker strong'), /子任务 · 704f5074/)
  assert.match(await page.innerText('.node.chat'), /发起提问/)
  assert.match(await page.locator('.node.peer').first().innerText(), /发出回复/)
  assert.equal(await page.locator('.node.chat [data-out]').count(), 1)
  assert.equal(await page.locator('.node.chat [data-in]').count(), 1)
  const lanes = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll('.node')].map((n) => n.getBoundingClientRect())
    const top = Math.min(...boxes.map((b) => b.top))
    const bottom = Math.max(...boxes.map((b) => b.bottom))
    return [...document.querySelectorAll('.edge-pill.amber')].map((pill) => {
      const rect = pill.getBoundingClientRect()
      return rect.bottom < top ? 'above' : rect.top > bottom ? 'below' : 'overlap'
    })
  })
  assert.deepEqual(lanes.sort(), ['above', 'below'])
  assert.equal(await page.locator('[data-action="expand:reviewer"]').count(), 0)
  assert.match(await page.innerText('[data-action="node:reviewer"]'), /未回复/)
  assert.doesNotMatch(await page.innerText('[data-action="node:reviewer"]'), /00:00:00|未知/)
  await page.fill('#catalogSearch', '')
  await page.click('[data-action="catalogFilter:all"]')
  await page.mouse.move(0, 0)
  await checkSockets(page)
  await checkContrast(page, theme, '#catalog, .node, #inspector, #tools')
  await page.screenshot({ path: join(dir, theme + '-chat.png') })
  await checkRounds(page, theme)
  await page.click('.node.worker')
  await page.click('#inspector .metadata summary')
  const code = page.locator('#inspector code').first()
  assert.equal(await code.innerText(), '704f5074…')
  assert.equal(await code.getAttribute('title'), worker.sid)
  await page.locator('#inspector .copy-id').first().click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), worker.sid)
  assert.equal(await page.locator('#tabs [data-action=draft]').count(), 0, 'no unusable rule editor on chats')
  assert.equal(await page.locator('#name').count(), 0)
  console.log('PASS catalog source filters, read-only chat chain, short worker and ID copy', theme)
}

async function checkItemTurns(page, theme) {
  const size = page.viewportSize()
  const turn = (i) => page.locator('.node[data-action="turn:' + i + '"]')
  await resizeCanvas(page, 1920, 822)
  assert.equal(await page.locator('.node').count(), 1)
  assert.equal(await page.locator('#legend button').count(), 0)
  await page.click('#inspector [data-action=history]')
  assert.equal(await page.locator('.node').count(), 10)
  assert.equal(await page.locator('.turn-link').count(), 9)
  assert.equal(await page.innerText('#zoom'), '100%')
  assert.equal(await page.locator('.node h3').evaluate((el) => getComputedStyle(el).fontWeight), '400')
  assert.equal(
    await page.locator('.node-head strong').evaluate((el) => getComputedStyle(el).fontWeight),
    '500'
  )
  assert.equal(await page.locator('#inspector h2').evaluate((el) => getComputedStyle(el).fontWeight), '500')
  assert.match(await turn(0).innerText(), /创建事项/)
  assert.match(await turn(1).innerText(), /关联自动跟进/)
  assert.match(await turn(8).innerText(), /编辑事项/)
  assert.equal(await page.locator('.turn-body .violet').count(), 2)
  assert.equal(await page.locator('.edge, .cable').count(), 0)
  assert.match(await page.innerText('#inspector'), /创建时间/)
  assert.match(await page.innerText('#inspector'), /最近处理/)
  const branch = await page
    .locator('path.turn-link')
    .nth(4)
    .evaluate((el) => {
      const point = el.getPointAtLength(el.getTotalLength() * 0.78).matrixTransform(el.getScreenCTM())
      return [point.x, point.y]
    })
  await page.mouse.click(...branch)
  assert.equal(await turn(4).getAttribute('aria-pressed'), 'true')
  assert.match(await page.innerText('#inspector h2'), /第 5 轮/)
  const path = page.locator('.turn-link.selected')
  const original = await path.getAttribute('d')
  const origin = await turn(4).boundingBox()
  await page.mouse.move(origin.x + 30, origin.y + 22)
  await page.mouse.down()
  await page.mouse.move(origin.x + 105, origin.y + 22, { steps: 5 })
  await page.mouse.up()
  assert.notEqual(await path.getAttribute('d'), original)
  await page.click('[data-action=relayout]')
  assert.equal(await path.getAttribute('d'), original)
  await turn(0).focus()
  await page.keyboard.press('Enter')
  assert.match(await page.innerText('#inspector'), /本轮还处理了其他事项/)
  assert.equal(await page.locator('#tabs [data-action=draft]').count(), 0)
  await turn(1).click()
  assert.doesNotMatch(await page.innerText('#inspector'), /本轮还处理了其他事项/)
  assert.match(await page.innerText('#inspector h2'), /第 2 轮/)
  await page.locator('#inspector [data-action="turn:8"]').click()
  assert.equal(await turn(8).getAttribute('aria-pressed'), 'true')
  assert.match(await page.innerText('#inspector'), /本轮已结束/)
  assert.match(await page.innerText('#inspector'), /等我确认/)
  await page.mouse.move(0, 0)
  await checkLayout(page)
  await checkContrast(page, theme, '.node, #inspector, #tools')
  await page.screenshot({ path: join(dir, theme + '-item-turns.png') })
  for (const [w, h] of [
    [1100, 660],
    [680, 700],
    [390, 730],
    [280, 620]
  ]) {
    await resizeCanvas(page, w, h)
    await checkLayout(page)
    assert.ok(await turn(8).isVisible())
  }
  await resizeCanvas(page, 390, 730)
  await page.click('#inspectorToggle')
  await page.waitForFunction(() => document.querySelectorAll('.node.turn').length === 6)
  await page.click('[data-action=earlier]')
  assert.ok(await turn(0).isVisible())
  await checkLayout(page)
  await page.click('[data-action=later]')
  assert.ok(await turn(8).isVisible())
  await page.screenshot({ path: join(dir, theme + '-item-narrow.png') })
  await turn(8).click()
  assert.equal(await turn(8).getAttribute('aria-pressed'), 'true')
  await resizeCanvas(page, size.width, size.height)
  await page.click('#inspector [data-action="node:u9002"]')
  assert.ok(await page.isVisible('#tabs [data-action=draft]'))
  if (await page.isHidden('#catalog')) await page.click('#catalogToggle')
  console.log('PASS nine item turns, typography, inspector, responsive pages and shared actions', theme)
}

async function checkCatalog(page, theme) {
  const list = page.locator('#catalogList')
  const search = page.locator('#catalogSearch')
  const studio = list.locator('[data-action="bot:local/studio"]')
  const item = (id) => list.locator('[data-action="pick:' + id + '"]')
  const select = async (id, number) => {
    await item(id).click()
    await page
      .locator('#subject')
      .filter({ hasText: '#' + number })
      .waitFor()
    assert.equal(await item(id).getAttribute('aria-current'), 'true')
  }
  assert.equal(page.viewportSize().width, 1480)
  assert.equal(await page.getAttribute('html', 'data-surface'), 'browser')
  assert.equal(await page.getAttribute('#catalogToggle', 'aria-expanded'), 'true')
  assert.equal((await page.locator('#catalog').boundingBox()).width, 268)
  await list.locator('.cat-item.active').waitFor()
  assert.equal(await item(edit.id).getAttribute('aria-current'), 'true')
  assert.equal(await studio.getAttribute('aria-expanded'), 'true')
  await studio.click()
  assert.equal(await item(edit.id).count(), 0)
  await studio.click()
  await waitAvatar(page, 'studio')
  await waitAvatar(page, 'producer')
  assert.equal(await studio.locator('.cat-identity small').innerText(), '4 个窗口')
  assert.equal(await studio.locator('.cat-pending').innerText(), '待确认 3')
  assert.equal(await list.locator('[data-action="bot:local/review"] .avatar').getAttribute('data-emoji'), '💡')
  assert.equal(await list.locator('[data-action="bot:local/design"] .avatar svg').count(), 1)
  const tabs = list.locator('.cat-session')
  assert.deepEqual(await tabs.locator('.cat-tab .cut').allTextContents(), ['主聊天', '同名窗口', '同名窗口', '独立终端'])
  assert.equal(await tabs.locator('.cat-window.current').count(), 1)
  assert.equal(await tabs.nth(0).locator('.cat-item').count(), 4)
  assert.equal(await tabs.nth(1).locator('[data-action="pick:u9004"]').count(), 1)
  assert.equal(await tabs.nth(2).locator('[data-action="pick:chain_demo"]').count(), 1)
  assert.equal(await tabs.nth(3).locator('.cat-item').count(), 0)
  assert.ok(!(await list.innerText()).includes('Excluded'))
  assert.equal(await item(prior.id).count(), 0)
  const more = tabs.first().locator('.cat-history')
  assert.equal(await more.getAttribute('aria-expanded'), 'false')
  assert.match(await more.innerText(), /201/)
  await page.locator('#catalog').screenshot({ path: '.dev/workflow-sidebar-' + theme + '.png' })
  const home = tabs.first().locator('.cat-tab')
  const fold = tabs.first().locator('.cat-fold')
  assert.equal(await home.getAttribute('aria-expanded'), null)
  assert.match(await home.getAttribute('aria-label'), /主聊天.*完整工作流/)
  for (const count of [1, 2]) {
    await home.click()
    await page.locator('#subject', { hasText: '主聊天' }).waitFor()
    assert.match(await page.innerText('#subject'), /完整会话/)
    assert.equal(await home.getAttribute('aria-current'), 'true')
    assert.equal(await fold.getAttribute('aria-expanded'), 'true')
    assert.equal(await more.getAttribute('aria-expanded'), 'false')
    assert.ok(await item(edit.id).isVisible())
    assert.ok(await page.isHidden('#picker'))
    assert.equal(await page.locator('.flow-node.flow-round').count(), 3)
    assert.equal(await page.locator('.flow-node.flow-item').count(), 0)
    assert.match(await page.innerText('#inspector'), /主聊天/)
    assert.match(await page.innerText('.flow-home'), /3 轮/)
    if (count === 1) {
      await page.mouse.move(280, 4)
      await page.screenshot({ path: '.dev/workflow-home-' + theme + '.png' })
      await checkContrast(page, theme, '#catalog')
    }
  }
  await fold.click()
  assert.equal(await fold.getAttribute('aria-expanded'), 'false')
  assert.equal(await item(edit.id).count(), 0)
  assert.equal(await page.locator('.flow-node.flow-round').count(), 3)
  for (const [index, sid] of [[1, 'sound'], [2, 'thread']]) {
    await tabs.nth(index).locator('.cat-tab').click()
    await page.locator('.flow-chat code[title="' + sid + '"]').waitFor()
    assert.equal(await page.locator('.flow-node.flow-round').count(), 1)
    assert.equal(await tabs.nth(index).locator('.cat-tab').getAttribute('aria-current'), 'true')
  }
  await home.focus()
  await page.keyboard.press('Enter')
  await page.locator('#subject', { hasText: '主聊天' }).waitFor()
  assert.equal(await fold.getAttribute('aria-expanded'), 'false')
  await fold.click()
  await select(edit.id, 9003)
  console.log('PASS full home chat, separate disclosure and exact duplicate chat names', theme)
  await more.click()
  assert.ok(await item(prior.id).isVisible())
  assert.equal(await item('u7199').count(), 1)
  await more.click()
  await search.fill('后期制作')
  assert.equal(await more.getAttribute('aria-expanded'), 'false')
  await more.click()
  assert.ok(await item('u7199').isVisible())
  await search.fill('主聊天')
  assert.equal(await more.getAttribute('aria-expanded'), 'false')
  await search.fill('#7199')
  assert.ok(await item('u7199').isVisible())
  await search.fill('')
  assert.equal(await item('u7199').count(), 0)
  await tabs.nth(1).locator('.cat-fold').click()
  assert.equal(await item('u9004').count(), 0)
  assert.ok(await item('chain_demo').isVisible())
  await tabs.nth(1).locator('.cat-fold').click()
  assert.ok(!(await list.innerText()).includes('Archive'))
  await list.locator('[data-action=emptyBots]').click()
  assert.match(await list.innerText(), /Archive/)
  await list.locator('[data-action=emptyBots]').click()
  await search.fill('aRCHive')
  assert.match(await list.innerText(), /Archive/)
  assert.equal(await list.locator('.cat-no-work .avatar').getAttribute('data-emoji'), '🌙')
  await search.fill('审片组')
  assert.equal(await list.locator('.cat-bot').count(), 1)
  assert.equal(await list.locator('.cat-item').count(), 1)
  assert.equal(await list.locator('.cat-history').getAttribute('aria-expanded'), 'false')
  await search.fill('tRAILER')
  assert.equal(await list.locator('.cat-item').count(), 1)
  const title = item('u8997').locator('.cut')
  assert.ok(await title.evaluate((el) => el.scrollWidth > el.clientWidth))
  assert.match(await item('u8997').getAttribute('title'), /导出规格/)
  await search.fill('#9002')
  assert.equal(await list.locator('.cat-item').count(), 1)
  await select(prior.id, 9002)
  await checkItemTurns(page, theme)
  await search.fill('')
  await page.click('[data-action="catalogFilter:active"]')
  assert.equal(await item(prior.id).count(), 0)
  assert.equal(await list.locator('.cat-bot').count(), 2)
  assert.ok(await item(audio.id).isVisible())
  await list.locator('[data-action="bot:local/review"]').click()
  assert.ok(await item(check.id).isVisible())
  await select(check.id, 9005)
  assert.equal(await page.locator('.node').count(), nodes.length)
  await page.click('[data-action=history]')
  assert.equal(await page.locator('.node.turn').count(), 9)
  assert.match(await page.innerText('.turn-pages span'), /14–22/)
  await page.click('[data-action=earlier]')
  assert.match(await page.innerText('.turn-pages span'), /5–13/)
  await page.click('[data-action=earlier]')
  assert.match(await page.innerText('.turn-pages span'), /1–4/)
  await page.click('.node[data-action="turn:0"]')
  await page.click('#inspector [data-action="turn:21"]')
  assert.ok(await page.isVisible('.node.selected[data-action="turn:21"]'))
  await page.click('[data-action=backToCanvas]')
  assert.equal(await page.locator('.node.turn').count(), 0)
  assert.equal(await page.locator('.node').count(), nodes.length)
  await checkSockets(page)
  await page.click('[data-action="catalogFilter:all"]')
  await select(edit.id, 9003)
  assert.equal(await page.locator('.node').count(), nodes.length)
  await checkChat(page, theme)
  await select(edit.id, 9003)
  await tabs.nth(1).locator('.cat-fold').click()
  const back = nextCatalog(page)
  const canvas = await page.locator('#world').getAttribute('style')
  profile.tabs.push({ bot, sid: 'new', homeChat: false, title: '新窗口' })
  try {
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
    })
    assert.ok((await back).ok())
    await list.locator('.cat-tab', { hasText: '新窗口' }).waitFor()
    assert.equal(await studio.locator('.cat-identity small').innerText(), '5 个窗口')
    assert.equal(await tabs.nth(1).locator('.cat-fold').getAttribute('aria-expanded'), 'false')
    assert.equal(await item(edit.id).getAttribute('aria-current'), 'true')
    assert.equal(await page.locator('#world').getAttribute('style'), canvas)
    const fresh = list.locator('.cat-tab', { hasText: '新窗口' })
    await fresh.click()
    await page.locator('#subject', { hasText: '新窗口' }).waitFor()
    assert.match(await page.innerText('#inspector'), /还没有可查看的轮次/)
    assert.equal(await page.locator('.flow-node.flow-chat').count(), 1)
    assert.equal(await page.locator('.flow-node.flow-round').count(), 0)
    await select(edit.id, 9003)
  } finally {
    profile.tabs.pop()
  }
  await tabs.nth(1).locator('.cat-fold').click()
  const refresh = nextCatalog(page)
  await page.click('#catalogRefresh')
  assert.ok((await refresh).ok())
  await page.waitForSelector('#catalogRefresh:enabled')
  assert.equal(await studio.locator('.cat-identity small').innerText(), '4 个窗口')
  await page.mouse.move(0, 0)
  await checkContrast(page, theme, '#catalog')
  await checkContrast(page, theme, '.node, #inspector, #tools')
  await page.locator('#toast').waitFor({ state: 'hidden' })
  await page.screenshot({ path: '.dev/workflow-browser-catalog-' + theme + '.png' })
  await page.click('#catalogToggle')
  assert.ok(await page.isHidden('#catalog'))
  await page.click('#catalogToggle')
  assert.equal(await item(edit.id).getAttribute('aria-current'), 'true')
  const size = page.viewportSize()
  await page.setViewportSize({ width: size.width, height: 520 })
  const bottom = await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight
    return el.scrollTop
  })
  assert.ok(bottom > 0)
  const review = list.locator('[data-action="bot:local/review"]')
  if ((await review.getAttribute('aria-expanded')) === 'false') await review.click()
  await review.locator('..').locator('.cat-history').click()
  await select('u8998', 8998)
  assert.equal(await list.evaluate((el) => el.scrollTop), bottom)
  await page.setViewportSize(size)
  await select(edit.id, 9003)
  console.log('PASS desktop catalog, bot groups, search, status filter, task switching and refresh', theme)
}

async function checkEmptyChat(panel, page, theme) {
  const { url } = await panel.evaluate(
    (theme) =>
      orca.plugin.request('attendance.workflowBrowser', { sid: 'unmatched', theme, locale: 'zh-Hans' }),
    theme
  )
  await page.goto(url)
  await page.waitForSelector('#catalog .cat-item')
  const latest = page.locator('#picker [data-action="pick:u9003"]')
  assert.match(await latest.innerText(), /打开最近工作流/)
  assert.equal(await page.innerText('#picker h2'), '当前聊天未关联工作流')
  assert.match(await page.innerText('#picker p'), /会话名查看完整工作流/)
  await latest.click()
  await page.locator('#subject').filter({ hasText: '9003' }).waitFor()
  await page.setViewportSize({ width: 390, height: 720 })
  await page.reload()
  await latest.waitFor()
  assert.ok(await page.isHidden('#catalog'))
  await page.click('#picker [data-action=catalog]')
  assert.equal((await page.locator('#catalog').boundingBox()).width, 296)
  assert.ok(await page.locator('#catalogList').evaluate((el) => el.scrollWidth === el.clientWidth))
  await page.click('#catalog [data-action="pick:u9005"]')
  await page.waitForSelector('.node.selected[data-action="node:u9005"]')
  assert.ok(await page.isHidden('#catalog'))
  assert.equal(await page.getAttribute('#catalogToggle', 'aria-expanded'), 'false')
  await page.click('#catalogToggle')
  await page.waitForSelector('.cat-item.active[data-action="pick:u9005"]')
  console.log('PASS unlinked chat, open latest, narrow overlay and auto-close', theme)
}

async function checkBrowser(panel, canvas, theme, reads, jumps, store) {
  await panel.evaluate(() => {
    window.externalUrls = []
    window.fallbacks = []
    const request = orca.plugin.request
    orca.plugin.request = (name, input) => {
      if (name === 'attendance.workflowOpen') window.fallbacks.push(input)
      return request(name, input)
    }
    orca.shell = {
      async openExternal(url) {
        window.externalUrls.push(url)
        if (window.reason === 'throw') throw Error('unavailable')
        return { opened: !window.reason, reason: window.reason }
      }
    }
  })
  const outcomes = [
    ['', 0],
    ['cancelled', 0],
    ['consent-unavailable', 1],
    ['throw', 2]
  ]
  for (const [i, [reason, fallbacks]] of outcomes.entries()) {
    await panel.evaluate((value) => {
      window.reason = value
    }, reason)
    await panel.click('#workflowCurrent')
    await panel.waitForFunction((count) => window.externalUrls.length === count, i + 1)
    const url = await panel.evaluate(() => window.externalUrls.at(-1))
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?ticket=[\w-]{43}$/)
    assert.deepEqual(await panel.evaluate(() => window.fallbacks), Array(fallbacks).fill({}))
    assert.ok(await panel.isHidden('#toast'))
  }
  console.log('PASS panel browser opening, cancellation, unavailable consent and shell error fallback', theme)

  // Opening from the editor must retain a specific round of the multi-round chat.
  await canvas.evaluate(() => {
    orca.shell = {
      async openExternal(url) {
        window.entry = url
        return { opened: true }
      }
    }
  })
  await canvas.click('[data-action="choose:0"]')
  const open = canvas.locator('#actions [data-action=browser]')
  assert.equal(await open.innerText(), '浏览器打开 ↗')
  await open.click()
  await canvas.waitForFunction(() => !!window.entry)
  const url = await canvas.evaluate(() => window.entry)
  const page = await panel.context().newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().includes('Content Security Policy')) errors.push(msg.text())
  })
  const readCount = reads.length
  let jumpCount = jumps.length
  const action = (name) =>
    page
      .locator('[data-action="' + name + '"]')
      .first()
      .click()
  // No request interception or injected scripts on this page.
  await page.goto(url)
  assert.equal(page.url(), new URL(url).origin + '/')
  await page.waitForSelector('.node.selected')
  assert.equal(await page.locator('.node').count(), nodes.length)
  assert.match(await page.innerText('#subject'), /9003/)
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), theme)
  assert.equal(await page.evaluate(() => orca.locale), 'zh-Hans')
  assert.equal(await page.locator('[data-action=browser]').count(), 0)
  assert.equal(await page.evaluate(() => document.cookie), '')
  assert.equal(await page.evaluate(() => orca.shell), undefined)
  await checkCatalog(page, theme)
  for (const target of [
    page.locator('.cat-session').first().locator('button.cat-go'),
    page.locator('.cat-session').nth(2).locator('button.cat-go'),
    page.locator('.cat-session').nth(3).locator('.cat-tab')
  ]) {
    const jumped = page.waitForResponse((r) => r.url().endsWith('/api/rpc') && r.request().postDataJSON().name === 'attendance.jump')
    await target.click()
    assert.ok((await jumped).ok())
  }
  assert.deepEqual(jumps.slice(jumpCount), [
    { kind: 'chat', botId: bot, chatId: 'studio', exact: true },
    { kind: 'chat', botId: bot, chatId: 'thread', exact: true },
    { kind: 'terminal', botId: bot, paneKey: 'term' }
  ])
  jumpCount = jumps.length
  await action('node:u9003')
  assert.equal(reads.length, readCount)
  await page.locator('#inspector [data-action="prompt:msg_2"]').first().click()
  await page.locator('#body').filter({ hasText: '[REDACTED]' }).waitFor()
  assert.deepEqual(reads.slice(readCount), ['msg_2'])
  await action('close')
  await action('node:u9004')
  const jumped = page.waitForResponse(
    (res) => res.url().endsWith('/api/rpc') && res.request().postDataJSON().name === 'attendance.jump'
  )
  await action('jump:u9004')
  assert.equal((await jumped).status(), 200)
  assert.deepEqual(jumps.slice(jumpCount), [{ kind: 'chat', botId: bot, chatId: 'sound' }])
  await action('draft')
  await page.fill('#name', 'Audio format')
  await page.click('#new button')
  await action('save')
  await page.waitForSelector('[data-action="restore:1"]')
  assert.equal(store.get('workflow.v1.task.u9004').at(-1).checks.at(-1).name, 'Audio format')

  const opposite = theme === 'dark' ? 'light' : 'dark'
  await panel.evaluate((colorScheme) => {
    orca.locale = 'en'
    window.events.theme({ colorScheme })
  }, opposite)
  await page.waitForFunction(
    (expected) =>
      document.documentElement.lang === 'en' &&
      document.title === 'Workflow' &&
      getComputedStyle(document.documentElement).colorScheme === expected,
    opposite
  )
  const refreshed = nextCatalog(page)
  await panel.evaluate(() => orca.plugin.request('attendance.workflowOpen', { sid: 'sound' }))
  assert.ok((await refreshed).ok())
  await page.locator('#subject').filter({ hasText: '9004' }).waitFor()
  await checkEmptyChat(panel, page, theme)
  assert.deepEqual(errors, [])
  await page.close()
  console.log(
    'PASS real loopback workflow, ticket redirect, graph, message, jump, draft and SSE updates',
    theme
  )
}

try {
  for (const theme of ['dark', 'light']) {
    const ctx = await browser.newContext({
      viewport: { width: 1480, height: 920 },
      permissions: ['clipboard-read', 'clipboard-write']
    })
    const panel = await ctx.newPage(),
      canvas = await ctx.newPage()
    const errors = [],
      reads = [],
      jumps = [],
      store = new Map(),
      handlers = new Map(),
      tabs = new Set()
    const hook = { dispose() {} }
    let active = 'studio',
      ready = false
    const jump = async (input) => {
      jumps.push(input)
      return { ok: true }
    }
    const workerArgs = [
      {
        storage: {
          get: (key) => structuredClone(store.get(key) || null),
          set: (key, v) => store.set(key, structuredClone(v))
        },
        commands: { register: () => hook },
        host: { call: async () => ({ workspaceId: 'w' }) },
        panels: {
          handle(name, fn) {
            handlers.set(name, fn)
            return hook
          },
          post(name, v) {
            if (ready) void canvas.evaluate(([name, v]) => window.events[name]?.(v), [name, v])
          }
        }
      },
      {
        focus: (ctx) =>
          focusedChat(
            {
              activeWorktreeId: 'w',
              activeTabIdByWorktree: { w: active },
              unifiedTabs: { w: ['studio', 'sound'].map((id) => ({ id, entityId: id })) }
            },
            ctx,
            [{ id: 'test', host: 'local', workspace: 'w' }],
            async () => []
          ),
        match: async (targets) => targets.map((t) => associate([edit, prior, audio], t)),
        list: async () => directory,
        graph: async (id, session) => {
          if (session) {
            const rounds = Array.from({ length: session.sid === 'new' ? 0 : session.sid === 'studio' ? 3 : 1 },
              (_, i) => ({
                start: start + i * 120000, end: start + i * 120000 + 45000, state: 'completed',
                ...(i === 0 && { contextPct: 42, skills: ['studio'], writes: [{ kind: 'context', target: 'SOUL.md' }] }),
                shared: false, events: [], items: i === 0 ? [9003] : [], received: 0
              }))
            return {
              selected: id, line: id, origin: id, edges: [], messages: [], gaps: [], receiptDir: '',
              nodes: [{ ...session, request: '', input: '', output: '', evidence: [], source: 'agent_session_records' }],
              log: { sessions: [{ sid: session.sid, bot: session.bot, owner: session.owner, current: true,
                creator: false, start, title: session.title, rounds }], calls: [] }
            }
          }
          if (id === chat.id)
            return {
              selected: id,
              line: id,
              nodes: [
                chat,
                {
                  ...peer,
                  output: '',
                  input: '',
                  request: peer.title + '\n' + '核对每条音轨的响度、采样率及首尾静音。\n'.repeat(14)
                },
                worker,
                reviewer
              ],
              gaps: [],
              receiptDir: '',
              edges: [
                { id: 'msg_3', kind: 'question', from: chat.id, to: peer.id, mail: 'msg_3' },
                ...archived,
                {
                  id: 'fanout',
                  kind: 'question',
                  from: chat.id,
                  to: reviewer.id,
                  at: start,
                  summary: reviewer.title
                },
                { id: 'dispatch_demo', kind: 'dispatch', from: peer.id, to: worker.id },
                { id: 'msg_5', kind: 'reply', from: peer.id, to: chat.id, mail: 'msg_5' },
                { id: 'earlier_reply', kind: 'reply', from: reviewer.id, to: chat.id, at: start - 1000 }
              ],
              messages: [
                msg('msg_3', chat, peer, chat.title, 'question'),
                msg('msg_5', peer, chat, '确认', 'status', 'msg_3')
              ]
            }
          const linked = nodes.some((n) => n.id === id)
          return {
            selected: id,
            line: linked ? root.id : id,
            nodes: linked ? nodes : directoryItems.filter((n) => n.id === id),
            turns: id === prior.id ? processing(9, prior.start) : id === check.id ? processing(22, check.start) : [],
            edges: linked ? edges : [],
            messages: linked ? messages : [],
            gaps: [],
            receiptDir: 'bot-attendance-receipts'
          }
        },
        message: async (id) => {
          reads.push(id)
          return letter(records[id] ? { ...records[id], delivered: 'yes' } : undefined)
        }
      },
      async () => {
        tabs.add('workflow')
        return true
      },
      jump,
      (rpc) => workflowServer(rpc, { port: 0 }),
      sidebar
    ]
    let stop = workflowHandlers(...workerArgs)
    for (const page of [panel, canvas]) {
      page.setDefaultTimeout(4500)
      page.on('pageerror', (e) => errors.push(e.message))
      await page.route('**/*', async (route) => {
        const file = new URL(route.request().url()).pathname.slice(1)
        if (!/^[a-z0-9-]+\.(ts|css|html)$/.test(file)) return route.abort()
        const source = await readFile('src/' + file, 'utf8')
        return route.fulfill({
          contentType: file.endsWith('ts')
            ? 'text/javascript'
            : file.endsWith('css')
              ? 'text/css'
              : 'text/html',
          body: file.endsWith('ts') ? stripTypeScriptTypes(source) : source
        })
      })
      await page.exposeFunction('request', async (name, input) => {
        if (name === 'attendance.snapshot') return snapshot
        if (name === 'attendance.avatar') return sidebar.readAvatar(input)
        if (name === 'attendance.jump') return jump(input)
        return handlers.get(name)(input, { panel: { contributionId: 'workflow-board' } })
      })
      await page.addInitScript((theme) => {
        window.events = {}
        window.orca = {
          locale: 'zh-Hans',
          document: location.pathname === '/workflow.html' ? {
            onDidChange(fn) {
              window.events.document = fn
              fn()
            }
          } : undefined,
          on: (name, fn) => (window.events[name] = fn),
          plugin: {
            on: (name, fn) => (window.events[name] = fn),
            request: (...args) => window.request(...args)
          },
          storage: { get: async () => null, set: async () => {} }
        }
        document.addEventListener('DOMContentLoaded', () =>
          document.documentElement.classList.toggle('light', theme === 'light')
        )
      }, theme)
    }
    const shot = (page, key) => page.screenshot({ path: join(dir, theme + '-' + key + '.png') })
    const click = (action) =>
      canvas
        .locator('[data-action="' + action + '"]')
        .first()
        .click()
    const text = (selector) => canvas.locator(selector).innerText()
    const draftActive = () => canvas.locator('#tabs [data-action=draft]').getAttribute('aria-pressed')
    await panel.clock.setFixedTime(new Date(now))
    await panel.goto('https://test.local/panel.html')
    if (theme === 'dark') {
      await panel.locator('.target').first().waitFor()
      await checkTruncatedKeyboardTip(panel)
      await panel.reload()
      for (const zoom of [2, 1]) {
        await panel.locator('.target').first().waitFor()
        await checkResizedTip(panel, zoom)
        await panel.reload()
      }
      await panel.locator('.target').first().waitFor()
      await checkKeyboardTip(panel)
      await checkConcurrentTip(panel)
      await panel.clock.setFixedTime(new Date(now))
      await panel.reload()
      await panel.locator('.target').first().waitFor()
      await checkLiveTip(panel)
      await panel.clock.setFixedTime(new Date(now))
      await panel.reload()
    }
    await panel.locator('.target').first().click()
    await panel.locator('.workflow-tip strong').filter({ hasText: '9003' }).waitFor()
    assert.match(await panel.innerText('#tip'), /时间推断/)
    for (const selector of ['#workflowCurrent', '[data-workflow]'])
      assert.equal(
        await panel
          .locator(selector)
          .first()
          .evaluate((el) => getComputedStyle(el).textDecorationLine),
        'none'
      )
    await shot(panel, 'timeline')
    await panel.click('[data-workflow]')
    await canvas.goto('https://test.local/workflow.html')
    await canvas.waitForSelector('.node.selected')
    ready = true
    assert.match(await text('#subject'), /9003/)
    assert.ok(await canvas.isHidden('#catalog'))
    await canvas.click('#catalogToggle')
    await canvas.waitForSelector('.cat-item.active')
    await waitAvatar(canvas, 'studio')
    assert.equal(await canvas.locator('.cat-tab').count(), 4)
    await canvas.locator('.cat-tab').first().click()
    await canvas.waitForSelector('.flow-chat')
    for (const [locale, title] of [['en', 'Direct chat'], ['zh-Hans', '主聊天']]) {
      await canvas.evaluate(({ locale, theme }) => {
        window.events.document({ get content() { throw Error('unexpected document read') } })
        window.orca.locale = locale
        window.events.theme({ colorScheme: theme })
      }, { locale, theme })
      assert.ok((await text('#subject')).includes(title))
      assert.ok((await text('.flow-chat')).includes(title))
      assert.equal(await canvas.locator('.flow-round').count(), 3)
      assert.equal(await canvas.locator('.flow-round .node-head .avatar').count(), 3)
      assert.equal(await canvas.locator('.flow-wire.turn').count(), 3)
      assert.match(await canvas.innerText('[data-key="round:0:0"]'), /42%/)
      assert.match(await canvas.innerText('[data-key="round:0:0"]'), /SOUL.md/)
    }
    if (await canvas.isVisible('#catalog')) await canvas.click('#catalogToggle')
    assert.ok(await canvas.isHidden('#catalog'))
    await panel.click('#workflowCurrent')
    await canvas.waitForSelector('#picker button')
    assert.equal(await canvas.locator('#picker button').count(), 2)
    assert.equal(await canvas.isVisible('#tools'), false)
    const spare = await canvas
      .locator('#picker')
      .evaluate(
        (el) => el.getBoundingClientRect().bottom - el.lastElementChild.getBoundingClientRect().bottom
      )
    assert.ok(spare > 0 && spare < 32)
    await shot(canvas, 'picker')
    await canvas.setViewportSize({ width: 600, height: 250 })
    assert.ok(await canvas.locator('#picker').evaluate((el) => el.scrollHeight > el.clientHeight))
    await canvas.setViewportSize({ width: 1480, height: 920 })
    // The editor remains mounted while the new worker opens its first target.
    stop()
    stop = workflowHandlers(...workerArgs)
    active = 'sound'
    await panel.click('#workflowCurrent')
    await canvas.locator('#subject').filter({ hasText: '9004' }).waitFor()
    active = 'studio'
    await panel.click('#workflowCurrent')
    await click('choose:0')
    await canvas.waitForSelector('.node.selected')
    assert.equal(tabs.size, 1)
    assert.equal(reads.length, 0)
    assert.equal(await text('#tools [data-action=locate]'), '定位所选')
    assert.equal(await draftActive(), 'false')
    await shot(canvas, 'canvas')
    await checkStudio(canvas, theme)
    await checkLocales(canvas, theme)
    assert.deepEqual(reads, ['msg_2', 'msg_2'], 'only opening a message loads its body, once per locale')
    const transform = () => canvas.locator('#world').evaluate((el) => el.style.transform)
    const before = await transform()
    await canvas.mouse.move(100, 230)
    await canvas.mouse.down()
    await canvas.mouse.move(144, 261)
    await canvas.mouse.up()
    assert.notEqual(await transform(), before)
    await click('plus')
    const z = await text('#zoom')
    await canvas.mouse.move(300, 220)
    await canvas.mouse.wheel(0, 160)
    await canvas.waitForFunction((z) => document.querySelector('#zoom').textContent !== z, z)
    await click('fit')
    assert.equal(await transform(), before)
    await click('expand:u9003')
    assert.match(await text('.node.selected'), /收起摘要/)
    assert.equal(await text('.node.selected .node-preview p'), edit.output)
    await checkSockets(canvas)
    await click('expand:u9003')
    await click('filters')
    for (const id of ['task', 'line', 'session', 'run']) {
      await canvas.selectOption('#' + id, { index: 1 })
      await canvas.selectOption('#' + id, '')
    }
    await click('filters')
    await click('node:u9003')
    await click('jump:u9003')
    assert.equal(jumps[0].chatId, 'studio')
    await click('code')
    assert.equal(await draftActive(), 'false')
    for (const label of ['机器记录', 'Bot 自报', '未知', '未执行', '失败'])
      assert.match(await text('#inspector'), new RegExp(label))
    await checkContrast(canvas, theme, '#inspector')
    await shot(canvas, 'code')
    await click('draft')
    assert.equal(await draftActive(), 'true')
    await canvas.fill('#name', '审美风格')
    assert.equal(await canvas.locator('#mode option[value=block]').isDisabled(), true)
    await canvas.click('#new button')
    assert.equal(await canvas.locator('[data-mode="2"] option[value=block]').isDisabled(), true)
    await click('remove:2')
    await click('undo')
    await canvas.selectOption('[data-mode="0"]', 'block')
    await click('save')
    await canvas.waitForSelector('[data-action="restore:1"]')
    await canvas.fill('#name', '音频格式')
    await canvas.click('#new button')
    await click('save')
    await canvas.waitForSelector('[data-action="restore:2"]')
    await click('restore:1')
    assert.equal(await canvas.locator('[data-mode]').count(), 3)
    await click('simulate')
    assert.match(await text('#comparison'), /阻断/)
    assert.match(await text('#comparison'), /未知/)
    await checkContrast(canvas, theme, '#inspector')
    await shot(canvas, 'draft')
    await canvas.selectOption('#scope', 'line')
    await canvas.waitForSelector('#name')
    await click('save')
    await canvas.waitForFunction(() => document.querySelectorAll('[data-action^="restore:"]').length === 1)
    assert.equal(store.size, 2)
    await canvas.mouse.move(0, 0)
    assert.equal(await canvas.locator('.edge-pop,.edge select,.edge [data-action^="prompt:"]').count(), 0)
    await canvas.focus('[data-action="edge:msg_1"]')
    await canvas.keyboard.press('Enter')
    await canvas.waitForSelector('#inspector [data-round]:focus')
    await canvas.locator('[data-round]').selectOption('msg_2')
    await canvas.waitForSelector('.round-focus [data-action="prompt:msg_2"]')
    assert.match(await text('.round-focus'), /第二轮 · 修订时间码与片尾/)
    assert.equal(await canvas.locator('.round-entry[aria-current=true]').getAttribute('data-action'),'edge:msg_2')
    await canvas.locator('[data-round]').selectOption('msg_1')
    await click('edge:msg_1')
    await canvas.mouse.move(0, 0)
    assert.equal(await text('#tabs strong'), '消息详情')
    await canvas.locator('.round-focus [data-action="prompt:msg_1"]').click()
    await canvas.waitForSelector('#body')
    await click('next')
    await canvas.locator('#body').filter({ hasText: '[REDACTED]' }).waitFor()
    assert.equal(await text('#body'), body.replace('Bearer fake-secret', '[REDACTED]'))
    assert.equal(await canvas.evaluate(() => window.injected), undefined)
    await click('wide')
    await canvas.fill('#search', '旁白')
    assert.match(await text('#count'), /1 \/ 55/)
    await click('down')
    assert.match(await text('#count'), /2 \/ 55/)
    await click('copy')
    assert.equal(
      (await canvas.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n'),
      await text('#body')
    )
    await click('source')
    assert.match(await text('#source'), /messages.id/)
    await click('compare')
    await canvas.waitForSelector('.diff')
    await canvas.locator('#toast').waitFor({ state: 'hidden' })
    await canvas.locator('#reader article').evaluate((el) => (el.scrollTop = 0))
    await shot(canvas, 'reader')
    await click('previous')
    await canvas.locator('#body').filter({ hasText: '6 帧' }).waitFor()
    await click('close')
    await click('node:u9003')
    for (const [id, label] of [
      ['msg_3', '仅摘要'],
      ['msg_4', '残缺'],
      ['msg_5', '来源不可用']
    ]) {
      await canvas
        .locator('#inspector [data-action="prompt:' + id + '"]')
        .first()
        .click()
      await canvas.waitForSelector('#reader nav')
      assert.match(await text('#reader'), new RegExp(label))
      await click('close')
    }
    assert.equal(JSON.stringify([...store]).includes('旁白与字幕'), false)
    try {
      await checkBrowser(panel, canvas, theme, reads, jumps, store)
      assert.deepEqual(errors, [])
    } finally {
      stop()
      await ctx.close()
    }
    console.log('PASS workflow', theme)
  }
  await checkWorkflowGraph(browser, dir, checkContrast)
} finally {
  await browser.close()
}

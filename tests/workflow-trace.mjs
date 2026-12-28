import assert from 'node:assert/strict'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { workflowServer } from '../src/workflow-server.ts'

// The browser receives scoped handles. It never needs a local session database.
const start = Date.parse('2026-12-25T14:36:18+08:00')
const from = {
  id: 'a',
  kind: 'item',
  number: 9001,
  uid: 'a',
  role: 'item',
  version: 3,
  bot: 'local/a',
  sid: 'demo-a',
  owner: '交付协调',
  status: 'needs_you',
  title: '发布前复核改动、持续集成状态与交付清单',
  start,
  end: 0,
  request: '整理待发布版本，核对各项检查和改动范围。',
  input: '',
  output: '等待人工确认。',
  source: 'items',
  evidence: []
}
const to = {
  ...from,
  id: 'b',
  kind: 'chat',
  number: 0,
  uid: '',
  role: 'peer',
  version: 0,
  bot: 'local/b',
  sid: 'demo-b',
  owner: '代码审查',
  status: 'unknown',
  title: '复核代码与检查结果',
  request: '',
  output: '',
  source: 'bot_requests'
}
const step = (kind, name, offset, exit = 0) => ({
  kind,
  name,
  result: exit == null ? 'unknown' : exit ? 'failed' : 'passed',
  at: start + offset * 1000,
  exit
})
function call(n, subject) {
  const at = start + (n - 1) * 100000
  return {
    kind: 'question',
    edge: 'c' + n,
    returnEdge: 'return_c' + n,
    route: 1,
    at,
    end: at + 77000,
    group: n,
    from: from.owner,
    to: to.owner,
    subject,
    outcome: 'answered',
    prompt: 'prompt' + n,
    reply: 'answer' + n,
    round: n,
    steps: [
      step('lookup', 'gh pr view', 2),
      step('script', 'collect_checks.py', 7),
      step('lookup', 'gh pr checks', 10),
      step('inline', 'python3', 21),
      step('tool', 'read_file', 36, null),
      step('lint', 'pnpm run lint', 39, n === 2 ? 1 : 0),
      step('test', 'pytest', 50)
    ].map((s) => ({ ...s, at: s.at + at - start }))
  }
}
const entries = [
  call(1, '检查本次变更涉及的模块与依赖'),
  { kind: 'feedback', at: start + 81000, from: '', to: from.owner, steps: [] },
  call(2, '复核失败检查，判断是否需要阻断发布'),
  {
    ...call(3, '核对回归范围'),
    association: 'chain',
    route: 2,
    to: '回归验证',
    group: 2,
    at: start + 100000,
    steps: [step('check', 'tsc', 155), step('other', '', 162, null)]
  },
  { kind: 'automation', at: start + 285000, from: '', to: from.owner, steps: [] },
  {
    ...call(4, '复核修复后结果'),
    association: 'shared',
    prompt: 'summary',
    reply: undefined,
    incomplete: true,
    steps: []
  },
  {
    ...call(5, '生成交付清单'),
    kind: 'dispatch',
    worker: 1,
    route: undefined,
    to: '',
    steps: [step('script', 'collect_checks.py', 418)]
  },
  {
    kind: 'receipt',
    from: from.owner,
    to: '',
    at: 0,
    steps: [
      {
        kind: 'check',
        name: 'validate',
        at: 0,
        receipt: true,
        result: 'passed',
        rules: [{ name: 'schema', result: 'passed' }]
      }
    ]
  }
]
const turns = Array.from({ length: 9 }, (_, i) => ({
  start: start + i * 100000,
  end: start + i * 100000 + 77000,
  state: 'completed',
  shared: i === 3,
  events: ['commented']
}))
const edges = [1, 2].flatMap((n) => [
  { id: 'c' + n, from: 'a', to: 'b', kind: 'question', at: start + (n - 1) * 100000 },
  { id: 'return_c' + n, from: 'b', to: 'a', kind: 'reply', at: start + (n - 1) * 100000 + 77000 }
])
const graph = {
  selected: 'a',
  line: 'a',
  nodes: [from, to],
  turns,
  edges,
  messages: [],
  gaps: [],
  receiptDir: '',
  trace: { entries, gaps: false, reported: 0 }
}
const solo = { ...graph, nodes: [from], edges: [], trace: { entries: [], gaps: true, reported: 0 } }
export async function checkExecution(browser, dir, checkContrast) {
  let data = graph
  const reads = []
  const server = workflowServer(
    (name, input) => {
      if (name === 'attendance.workflowTarget') return { basis: 'item', epoch: 't', seq: 1, choices: [from] }
      if (name === 'attendance.workflowCatalog')
        return {
          bots: [{ id: from.bot, name: from.owner, total: 1, active: 1, latest: start, items: [from] }]
        }
      if (name === 'attendance.workflowGraph') return deflateRawSync(JSON.stringify(data)).toString('base64')
      assert.equal(name, 'attendance.workflowMessage')
      const { id } = input
      reads.push(id)
      if (id === 'summary')
        return { state: 'summary', origin: 'request', body: '仅保留摘要', redacted: 0, attachments: [] }
      return {
        state: 'complete',
        origin: 'delivery',
        body: '<img onerror=bad> 合成样例 ' + id + '，已隐藏参数。',
        redacted: 1,
        attachments: []
      }
    },
    { port: 0 }
  )
  try {
    await server.ensureRunning()
    for (const theme of ['dark', 'light']) {
      data = graph
      server.setAppearance(theme, 'zh-Hans')
      const page = await browser.newPage({ viewport: { width: 1660, height: 930 } })
      page.setDefaultTimeout(5000)
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      const before = reads.length
      const click = (action, root = '') =>
        page
          .locator(root + ' [data-action="' + action + '"]')
          .first()
          .click()
      const shot = async (tag) => {
        await page.mouse.move(8, 7)
        await page.screenshot({ path: join(dir, theme + '-execution-' + tag + '.png') })
      }
      const layout = async () => {
        const errors = await page.evaluate(() =>
          [
            ...document.querySelectorAll(
              'body, #flow, .flow-item, #reader, #drawer, #inspector, #legend, #flow button, .flow-line, .flow-stat, .flow-steps li, #tabs, #flow .pill'
            )
          ]
            .filter((el) => el.getClientRects().length > 0 && el.scrollWidth > el.clientWidth + 1)
            .map((el) => [el.id || el.className, el.clientWidth, el.scrollWidth])
        )
        assert.deepEqual(errors, [])
      }
      await page.goto(server.issueEntryUrl())
      await page.waitForSelector('.flow-item')
      assert.equal(await page.locator('.flow-item').count(), 6)
      assert.equal(await page.isVisible('#world'), false)
      assert.match(await page.innerText('#inspector'), /gh pr checks/)
      assert.match(await page.innerText('#flow'), /4 次 Bot 调用 · 子任务 ×1/)
      assert.match(await page.innerText('#flow'), /Lint 校验 ×1 · 失败/)
      assert.match(await page.innerText('#flow'), /同时进行/)
      await layout()
      await shot('overview')
      await checkContrast(page, theme, '#flow, #inspector, #legend')
      await click('scope')
      assert.equal(await page.locator('.flow-item').count(), 4)
      assert.match(await page.innerText('#flow'), /2 次 Bot 调用/)
      await click('scope')
      await page.locator('.flow-stat').filter({ hasText: 'gh pr view' }).click()
      assert.equal(await page.locator('.flow-item').count(), 2)
      await click('step:0')
      assert.equal(await page.locator('.flow-steps li').count(), 1)
      await click('flowFilter:all', '#inspector')
      await click('flowFilter:lint')
      await click('step:2')
      assert.match(await page.innerText('#inspector'), /退出码 1/)
      await click('flowFilter:all')
      await click('step:0')
      assert.equal(await page.locator('.flow-steps li').count(), 7)
      assert.match(await page.innerText('#inspector'), /结果未记录/)
      await shot('steps')
      await checkContrast(page, theme, '#inspector, #flow')
      assert.equal(reads.length, before)
      await click('letter:0:prompt', '#flow')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#body'), /prompt1/)
      assert.equal(await page.locator('#body img').count(), 0)
      await click('letter:0:reply', '#reader')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#body'), /answer1/)
      assert.match(await page.innerText('#reader h2'), /代码审查 → 交付协调/)
      await page.fill('#search', 'answer')
      assert.equal(await page.locator('#body mark').count(), 1)
      await page.keyboard.press('Escape')
      await click('letter:2:prompt', '#flow')
      await click('compareTrace:0:2', '#reader')
      await page.waitForSelector('#diff pre')
      assert.match(await page.innerText('#diff'), /prompt1/)
      assert.match(await page.innerText('#diff'), /prompt2/)
      assert.deepEqual(reads.slice(before), ['prompt1', 'answer1', 'prompt2', 'prompt1'])
      await click('wide')
      await shot('reader')
      await click('close')
      assert.equal(await page.locator('#body').count(), 0)
      await click('letter:5:prompt', '#flow')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#reader'), /仅摘要/)
      await click('close')
      await click('traceTurn:0')
      await page.waitForSelector('.round-entry[aria-current=true]')
      await click('relations')
      assert.equal(await page.locator('.edge-pill').count(), 1)
      assert.match(await page.innerText('.edge-pill'), /提问 ↔ 回复/)
      await click('edge:c1')
      await click('showStep:0')
      assert.equal(await page.locator('.flow-item[aria-current=true]').count(), 1)
      await click('analysis', '#tabs')
      await click('traceItem')
      assert.match(await page.innerText('#inspector'), /整理待发布/)
      await click('analysis', '#tabs')
      for (const width of [1100, 885, 671, 390, 280]) {
        await page.setViewportSize({ width, height: 770 })
        await layout()
        if (width === 390) await shot('narrow')
      }
      await click('inspector')
      await click('step:0')
      assert.equal(await page.isVisible('#inspector'), true)
      await layout()
      await click('inspector')
      await page.setViewportSize({ width: 1350, height: 800 })
      for (const locale of ['zh-Hant', 'en']) {
        server.setAppearance(theme, locale)
        await page.waitForFunction((lang) => document.documentElement.lang === lang, locale)
        await layout()
        assert.equal(await page.locator('.flow-item').count(), 6)
      }
      data = solo
      await click('reload')
      await page.waitForSelector('#flow .hint')
      assert.match(await page.innerText('#flow'), /No attributable calls/)
      await click('flowFilter:lint')
      assert.match(await page.innerText('#flow'), /No Lint execution recorded/)
      await click('history')
      assert.ok(await page.isVisible('#world'))
      await click('flow')
      data = { ...solo, turns: turns.map((t) => ({ ...t, shared: true })) }
      await click('reload')
      await page.waitForSelector('#flow .hint')
      assert.match(await page.innerText('#flow'), /All 9 turns also updated other items/)
      await click('history', '#flow')
      assert.ok(await page.isVisible('#world'))
      await click('flow')
      await layout()
      assert.deepEqual(errors, [])
      await page.close()
      console.log(
        'PASS execution flow, scope, evidence, prompt reads, comparison, links, 3 languages, 280–1660px',
        theme
      )
    }
  } finally {
    server.dispose()
  }
}

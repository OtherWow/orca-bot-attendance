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
const startChat = {
  ...to,
  id: 'start',
  role: 'chat',
  sid: 'start-session',
  bot: 'local/origin',
  owner: '发布负责人',
  title: '发起发布前检查',
  start: start - 90000,
  status: 'done'
}
const entries = [
  call(1, '检查本次变更涉及的模块与依赖'),
  call(2, '复核失败检查，判断是否需要阻断发布'),
  {
    ...call(3, '复核修复后结果'),
    association: 'shared',
    prompt: 'summary',
    reply: undefined,
    returnEdge: undefined,
    incomplete: true,
    steps: []
  },
  {
    kind: 'handoff',
    edge: 'handoff',
    at: start - 90000,
    from: startChat.owner,
    to: from.owner,
    subject: '发起发布前检查',
    association: 'chain',
    steps: [
      {
        kind: 'check',
        name: 'validate',
        at: start,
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
const edges = [
  { id: 'handoff', from: startChat.id, to: from.id, kind: 'handoff', at: startChat.start },
  ...[1, 2].flatMap((n) => [
    { id: 'c' + n, from: 'a', to: 'b', kind: 'question', at: start + (n - 1) * 100000 },
    { id: 'return_c' + n, from: 'b', to: 'a', kind: 'reply', at: start + (n - 1) * 100000 + 77000 }
  ]),
  { id: 'c3', from: 'a', to: 'b', kind: 'question', at: start + 200000 }
]
const graph = {
  selected: 'a',
  line: 'a',
  origin: startChat.id,
  nodes: [from, to, startChat],
  turns,
  edges,
  messages: [],
  gaps: [],
  receiptDir: '',
  trace: { entries, gaps: false, reported: 0 }
}
const solo = {
  ...graph,
  origin: from.id,
  nodes: [from],
  edges: [],
  trace: { entries: [], gaps: true, reported: 0 }
}
const chat = {
  ...graph,
  selected: startChat.id,
  line: startChat.id,
  turns: [],
  nodes: [startChat, { ...from, role: 'peer', kind: 'chat', number: 0, uid: '' }, to]
}
const severalCallers = {
  ...graph,
  nodes: [
    ...graph.nodes,
    { ...to, id: 'second', sid: 'second', owner: '质量检查', title: '补充检查记录' },
    { ...to, id: 'reply', sid: 'reply', owner: '结果复核', title: '回复检查意见' }
  ],
  edges: [
    ...edges,
    { id: 'parallel', from: 'second', to: 'a', kind: 'handoff', at: start + 500 },
    { id: 'return', from: 'a', to: 'start', kind: 'question', at: start + 600 },
    { id: 'response', from: 'reply', to: 'a', kind: 'reply', at: start + 700 }
  ]
}
export async function checkWorkflowGraph(browser, dir, checkContrast) {
  let data = graph
  const reads = []
  const jumps = []
  const server = workflowServer(
    (name, input) => {
      if (name === 'attendance.workflowTarget')
        return {
          basis: 'item',
          epoch: 't',
          seq: 1,
          choices: [data.nodes.find((n) => n.id === data.selected)]
        }
      if (name === 'attendance.jump') {
        jumps.push(input)
        return { ok: true }
      }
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
        await page.screenshot({ path: join(dir, theme + '-graph-' + tag + '.png') })
      }
      const layout = async () => {
        const errors = await page.evaluate(() =>
          [
            ...document.querySelectorAll(
              'body, #reader, #drawer, #inspector, #legend, .call-steps li, .round-focus, .round-focus button, .node-head, .edge-pill, #tabs'
            )
          ]
            .filter((el) => el.getClientRects().length > 0 && el.scrollWidth > el.clientWidth + 1)
            .map((el) => [el.id || el.className, el.clientWidth, el.scrollWidth])
        )
        assert.deepEqual(errors, [])
      }
      await page.goto(server.issueEntryUrl())
      const noViews = async () => {
        assert.equal(
          await page
            .locator('#flow, .view-switch, [data-action=flow], [data-action=relations], #legend button')
            .count(),
          0
        )
        assert.doesNotMatch(
          await page.innerText('body'),
          /执行流程|协作关系|執行流程|協作關係|Execution flow/
        )
        assert.ok(await page.isVisible('#world'))
      }
      const positions = async () => {
        const bounds = await page.locator('#viewport').boundingBox()
        const cards = await Promise.all(
          ['start', 'a', 'b'].map((id) => page.locator('[data-action="node:' + id + '"].node').boundingBox())
        )
        assert.ok(cards[0].x >= bounds.x && cards[2].x + cards[2].width <= bounds.x + bounds.width)
        assert.ok(cards[0].x + cards[0].width < cards[1].x && cards[1].x + cards[1].width < cards[2].x)
      }
      await page.waitForSelector('.node.selected[data-action="node:a"]')
      await noViews()
      await positions()
      assert.equal(await page.locator('.node.origin').getAttribute('data-action'), 'node:start')
      assert.equal(await page.locator('.edge-pill').count(), 2)
      assert.match(await page.innerText('[data-action="edge:c1"]'), /提问 ↔ 回复 · 1\/3/)
      await layout()
      await shot('overview')
      await checkContrast(page, theme, '.node, #inspector, #legend')
      await click('node:start', '#world')
      await Promise.all([
        page.waitForResponse(
          (res) => res.url().endsWith('/api/rpc') && res.request().postDataJSON().name === 'attendance.jump'
        ),
        click('jump:start', '#inspector')
      ])
      assert.deepEqual(jumps.at(-1), { kind: 'chat', botId: startChat.bot, chatId: startChat.sid })
      await click('edge:handoff')
      assert.match(await page.innerText('#inspector'), /同一条协作链/)
      await page.click('.call-steps summary')
      assert.match(await page.innerText('#inspector'), /schema/)
      await click('edge:c1')
      await page.click('.call-steps summary')
      assert.equal(await page.locator('.call-steps li').count(), 7)
      assert.match(await page.innerText('#inspector'), /脚本文件/)
      assert.match(await page.innerText('#inspector'), /Lint 校验/)
      await page.selectOption('[data-round]', 'c2')
      await page.click('.call-steps summary')
      assert.match(await page.innerText('#inspector'), /退出码 1/)
      assert.match(await page.innerText('#inspector'), /复核失败检查/)
      await shot('steps')
      await checkContrast(page, theme, '#inspector, .node')
      await page.selectOption('[data-round]', 'c1')
      assert.equal(reads.length, before)
      await click('letter:0:prompt', '#inspector')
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
      await page.selectOption('[data-round]', 'c2')
      await click('letter:1:prompt', '#inspector')
      await click('compareTrace:0:1', '#reader')
      await page.waitForSelector('#diff pre')
      assert.match(await page.innerText('#diff'), /prompt1/)
      assert.match(await page.innerText('#diff'), /prompt2/)
      assert.deepEqual(reads.slice(before), ['prompt1', 'answer1', 'prompt2', 'prompt1'])
      await click('wide')
      await shot('reader')
      await click('close')
      assert.equal(await page.locator('#body').count(), 0)
      await page.selectOption('[data-round]', 'c3')
      assert.match(await page.innerText('#inspector'), /多个事项/)
      await click('letter:2:prompt', '#inspector')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#reader'), /仅摘要/)
      await click('close')
      await click('node:a', '#world')
      assert.match(await page.innerText('#inspector'), /整理待发布/)
      await click('history', '#inspector')
      await page.waitForSelector('.node.turn')
      await click('backToCanvas')
      await noViews()
      await positions()
      await click('edge:c1')
      await page.click('.call-steps summary')
      for (const width of [1100, 885, 671, 390, 280]) {
        await page.setViewportSize({ width, height: 770 })
        await layout()
        if (width === 390) await shot('narrow')
      }
      await click('inspector')
      await page.setViewportSize({ width: 1530, height: 840 })
      await click('edge:c1')
      assert.equal(await page.isVisible('#inspector'), true)
      await layout()
      for (const locale of ['zh-Hant', 'en']) {
        server.setAppearance(theme, locale)
        await page.waitForFunction((lang) => document.documentElement.lang === lang, locale)
        await noViews()
        await positions()
        await layout()
      }
      data = severalCallers
      server.setAppearance(theme, 'zh-Hans')
      await page.waitForFunction(() => document.documentElement.lang === 'zh-Hans')
      await page.setViewportSize({ width: 1920, height: 820 })
      await click('reload')
      await page.waitForSelector('.node[data-action="node:second"]')
      const checkFirstColumn = async () => {
        const first = await page.locator('.node.origin').boundingBox()
        const others = await page
          .locator('.node:not(.origin)')
          .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().left))
        assert.equal(others.length, 4)
        assert.ok(
          others.every((x) => x > first.x + first.width),
          'the origin needs a column to itself'
        )
        assert.equal(await page.getAttribute('.node.selected', 'data-action'), 'node:a')
        assert.equal(await page.locator('.edge-pill').count(), 5)
        await layout()
      }
      await checkFirstColumn()
      await click('relayout')
      await checkFirstColumn()
      await shot('parallel-callers')
      data = solo
      await click('reload')
      await page.waitForSelector('#inspector [data-action=history]')
      await noViews()
      assert.equal(await page.locator('.node').count(), 1)
      await click('history')
      await page.waitForSelector('.node.turn')
      await click('backToCanvas')
      data = chat
      await page.goto(server.issueEntryUrl())
      await page.waitForSelector('.node.selected[data-action="node:start"]')
      assert.equal(await page.locator('[data-action=history]').count(), 0)
      await noViews()
      await positions()
      await layout()
      await shot('chat')
      assert.deepEqual(errors, [])
      await page.close()
      console.log(
        'PASS originating chat, middle item, evidence, round comparison, direct canvas, 3 languages, 280–1660px',
        theme
      )
    }
  } finally {
    server.dispose()
  }
}

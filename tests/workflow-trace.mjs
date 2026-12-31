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
const tracker = {
  ...solo,
  turns: turns.map((turn, i) => ({ ...turn, shared: true, sid: i < 4 ? 'original-chat' : undefined })),
  activity: {
    previous: { sid: 'original-chat', count: 4, missing: 2 },
    related: Array.from({ length: 11 }, (_, i) => ({
      id: 'linked-' + i,
      number: 9002 + i,
      rounds: i === 0 ? [1, 2, 3] : [4, 5],
      title: '发布检查 ' + (i + 1)
    })),
    calls: ['代码审查', '交付复核', '音效检查', '字幕校对', '播放验收', '代码审查'].map((name, i) => ({
      workflow: 'start',
      ref: 'example-' + i,
      peer: 'demo-' + (i % 5),
      name,
      incoming: i > 2,
      kind: i % 2 ? 'handoff' : 'question',
      at: start + i * 100000,
      round: i + 1
    }))
  }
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
const sessionLog = {
  ...graph,
  log: {
    origin: { ...startChat, title: '上游聊天' },
    sessions: [
      {
        sid: 'original-chat',
        bot: from.bot,
        owner: from.owner,
        title: '最初的会话 <demo>',
        start: start - 120000,
        creator: true,
        current: false,
        rounds: Array.from({ length: 600 }, (_, i) => ({
          ...turns[0],
          ...(i === 10 && {
            contextPct: 38,
            wake: 'user',
            skills: ['orca-cli'],
            writes: [{ kind: 'item', target: '#9001', detail: 'made' }],
            steps: [step('test', 'pytest', 1)]
          }),
          ...(i === 11 && { contextPct: 85, wake: 'bot', contextCleared: true }),
          items: i === 10 ? [9001, 9002] : [],
          events: i === 10 ? ['made'] : [],
          start: start + (i - 10) * 10000,
          end: start + (i - 10) * 10000 + 3000,
          received: 0
        }))
      },
      {
        sid: 'demo-a',
        bot: from.bot,
        owner: from.owner,
        title: '后来移交的聊天',
        start: start + 6000000,
        creator: false,
        current: true,
        rounds: [{ ...turns[0], start: start + 6002000, end: 0, items: [], received: 1 }]
      }
    ],
    calls: [
      {
        ...entries[0],
        end: start + 80000,
        sourceSid: 'original-chat',
        targetSid: 'review-1',
        traceIndex: 0,
        sourceTurn: [0, 10],
        scope: 'shared',
        sessions: [0],
        processing: [{ start: start + 5000, end: start + 71000 }]
      },
      {
        ...entries[1],
        at: start + 5000,
        end: start + 40000,
        sourceSid: 'original-chat',
        targetSid: 'review-2',
        targetBot: to.bot,
        skills: ['orca-cli', 'mcp:codegraph'],
        writes: [
          { kind: 'memory', target: 'MEMORY.md', detail: '+1' },
          { kind: 'file', target: 'workflow.ts' }
        ],
        replyTurn: [0, 11],
        traceIndex: 1,
        scope: 'item',
        item: 9001,
        sessions: [0],
        processing: [{ start: start + 9000, end: start + 36000 }]
      },
      {
        ...entries[2],
        at: start + 5000,
        end: start + 55000,
        sourceSid: 'original-chat',
        targetSid: 'review-1',
        scope: 'chat',
        sessions: [0],
        batched: true
      },
      {
        ...entries[0],
        from: to.owner,
        to: '二次复核',
        at: start + 6000,
        end: start + 38000,
        route: 3,
        scope: 'chain',
        parentCall: 1,
        sessions: [],
        processing: [{ start: start + 16000, end: start + 33000 }]
      },
      ...Array.from({ length: 100 }, (_, i) => ({
        ...entries[0],
        to: '同一位复核人',
        at: start + 100000 + i * 20000,
        end: start + 101000 + i * 20000,
        scope: 'chat',
        route: 4,
        sessions: [0],
        sourceTurn: [0, 20 + i],
        targetSid: 'review-1'
      })),
      {
        ...entries[0],
        to: '最终验收',
        outcome: 'posted',
        at: start + 6005000,
        end: undefined,
        reply: undefined,
        scope: 'other',
        item: 9002,
        sessions: [1]
      }
    ]
  }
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
          bots: [{ id: from.bot, name: from.owner, total: 1, active: 1, latest: start, items: [from] },
            { id: to.bot, name: to.owner, avatar: '🦉', total: 0, active: 0, latest: start, items: [] }]
        }
      if (name === 'attendance.workflowGraph') {
        let result = data
        if (data === tracker && input.id === 'start')
          result = { ...chat, edges: chat.edges.map((e) => (e.id === 'c2' ? { ...e, ref: 'example-0' } : e)) }
        if (data === tracker && input.id === 'linked-0')
          result = {
            ...solo,
            selected: 'linked-0',
            line: 'linked-0',
            origin: 'linked-0',
            nodes: [{ ...from, id: 'linked-0', uid: 'linked-0', number: 9002 }]
          }
        return deflateRawSync(JSON.stringify(result)).toString('base64')
      }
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
              'body, #reader, #drawer, #inspector, #legend, .call-steps li, .round-focus, .round-focus button, .node-head, .edge-pill, #tabs, .flow-home, .flow-seek, .flow-body, .flow-field, .flow-foot, .flow-edge, .flow-ports, .flow-slots, .flow-tags, .parallel-line, .log-link'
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
            .locator(
              '#flow, .view-switch, [data-action=flow], [data-action=relations], #logEvents, .log-world, .log-rail, .event-line, .log-top'
            )
            .count(),
          0
        )
        assert.doesNotMatch(
          await page.innerText('body'),
          /执行流程|协作关系|執行流程|協作關係|Execution flow|会话记录|對話紀錄|Session history/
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
      data = tracker
      await click('reload')
      await page.waitForSelector('.node.context.origin')
      await noViews()
      const sharedReads = reads.length
      const checkTracker = async () => {
        assert.equal(await page.locator('.node').count(), 9)
        assert.equal(await page.locator('path.cable.shared').count(), 7)
        assert.equal(await page.locator('.node.origin').count(), 1)
        const origin = await page.locator('.node.origin').boundingBox()
        const item = await page.locator('.node.item').boundingBox()
        assert.ok(origin.x + origin.width < item.x)
        const boxes = await page
          .locator('.node.context.peer')
          .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))
        for (const [i, box] of boxes.entries()) {
          assert.ok(item.x + item.width < box.left)
          if (i) assert.ok(box.top > boxes[i - 1].bottom)
        }
        await layout()
      }
      await checkTracker()
      await click('relayout')
      await checkTracker()
      assert.match(await page.innerText('#inspector'), /创建会话 · 4 轮/)
      assert.match(await page.innerText('#inspector'), /当前会话 · 5 轮/)
      assert.match(await page.innerText('#inspector'), /2 组早期更新/)
      assert.doesNotMatch(await page.innerText('.node.item'), /收 .*发/)
      await shot('tracker')
      await checkContrast(page, theme, '.node, #inspector, #legend')
      await click('history')
      await click('turn:0', '#world')
      assert.equal(await page.locator('.activity-items button').count(), 1)
      assert.match(await page.innerText('.activity-items'), /#9002/)
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/api/rpc') && r.request().postDataJSON().name === 'attendance.jump'
        ),
        click('turnChat', '#inspector')
      ])
      assert.equal(jumps.at(-1).chatId, 'original-chat')
      await click('backToCanvas')
      await page.locator('.node.context.peer').first().click()
      assert.equal(await page.locator('#inspector .activity-link').count(), 1)
      assert.equal(await page.locator('#tabs [data-action=draft]').count(), 0)
      assert.match(await page.innerText('#inspector'), /交付协调 → 代码审查/)
      assert.doesNotMatch(await page.innerText('#inspector'), /代码审查 → 交付协调/)
      assert.match(await page.locator('.node.context.peer').nth(5).innerText(), /代码审查 → 交付协调/)
      assert.match(await page.innerText('#inspector [data-action="sharedCall:0"]'), /同轮事项 · #9002/)
      await click('sharedCall:0', '#inspector')
      await page.waitForSelector('#legend [data-action=returnItem]')
      assert.equal(await page.inputValue('[data-round]'), 'c2')
      assert.equal(reads.length, sharedReads)
      await click('letter:1:prompt', '#inspector')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#body'), /prompt2/)
      await click('close')
      await click('returnItem')
      await page.waitForSelector('.node.context.peer.selected')
      await page.locator('.node.context.peer').last().click()
      assert.equal(await page.locator('#inspector .activity-link').count(), 11)
      await click('relatedItem:0', '#inspector')
      await page.waitForSelector('#legend [data-action=returnItem]')
      assert.match(await page.innerText('#subject'), /#9002/)
      await click('returnItem')
      await page.waitForSelector('.node.context.peer.selected')
      for (const locale of ['en', 'zh-Hant', 'zh-Hans']) {
        server.setAppearance(theme, locale)
        await page.waitForFunction((lang) => document.documentElement.lang === lang, locale)
        for (const width of [280, 390, 885, 1280, 1920]) {
          await page.setViewportSize({ width, height: 820 })
          await layout()
        }
      }
      await click('node:a', '#world')
      await page.click('#inspector .activity-details summary')
      await click('sharedCall:1', '#inspector')
      await page.waitForSelector('#legend [data-action=returnItem]')
      assert.equal(await page.locator('[data-round]').count(), 0)
      assert.equal(reads.length, sharedReads + 1)
      await click('returnItem')
      await page.waitForSelector('.node.context.origin')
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
      data = sessionLog
      await page.setViewportSize({ width: 1860, height: 850 })
      await click('reload')
      await page.waitForSelector('.flow-call')
      await noViews()
      const count = reads.length
      assert.match(await page.innerText('.flow-home'), /601 轮/)
      assert.match(await page.innerText('.flow-seek'), /105 次调用/)
      assert.equal(await page.locator('.flow-round').count(), 601)
      assert.equal(await page.locator('.flow-call').count(), 105)
      assert.equal(await page.locator('.flow-answer, .flow-node .flow-route').count(), 0)
      assert.equal(await page.locator('.flow-edge.request').count(), 105)
      assert.equal(await page.locator('.flow-edge.reply').count(), 1)
      assert.equal(await page.locator('.flow-call .log-prompt').count(), 0)
      assert.equal(await page.locator('.flow-skills,.flow-writes').count(), 0)
      assert.equal(await page.locator('[data-key="call:1"] .node-head .avatar[data-emoji="🦉"]').count(), 1)
      const request = page.locator('.flow-edge.request[data-edge-for="call:1"]')
      assert.match(await request.innerText(), /#2 提问 · 交付协调 → 代码审查/)
      assert.match(await request.innerText(), /提示词/)
      assert.equal(await request.locator('.log-reply').count(), 0)
      assert.equal(await request.locator('[data-action="compareLog:0:1"]').count(), 1)
      assert.equal(await page.locator('.flow-edge.reply [data-action="logLetter:1:reply"]').count(), 1)
      assert.equal(await page.locator('.flow-edge.request [data-action="logLetter:0:reply"]').count(), 1)
      for (const [i, target] of [
        [1, '代码审查'],
        [3, '二次复核'],
        [4, '同一位复核人'],
        [104, '最终验收']
      ])
        assert.equal(await page.innerText('[data-key="call:' + i + '"] .node-head strong'), target)
      assert.match(await page.innerText('[data-key="round:0:10"]'), /Ctx 38%/)
      assert.match(await page.innerText('[data-key="round:0:10"]'), /orca-cli/)
      assert.equal(await page.locator('.flow-chat,.flow-origin').count(), 3)
      assert.match(await page.innerText('[data-key="chat:0"]'), /最初的会话/)
      assert.equal(await page.locator('.flow-node demo').count(), 0)
      assert.equal(await page.locator('.flow-call').filter({ hasText: '同一位复核人' }).count(), 100)
      assert.deepEqual(
        await page.locator('.flow-call').evaluateAll((els) => els.map((el) => el.dataset.key)),
        Array.from({ length: 105 }, (_, i) => 'call:' + i)
      )
      assert.equal(await page.locator('.flow-wire[data-from="call:1"][data-to="call:3"]').count(), 1)
      assert.equal(await page.locator('.flow-wire[data-from="call:1"][data-to="round:0:11"]').count(), 1)
      assert.equal(await page.locator('.flow-wire[data-from="round:0:10"][data-to="call:0"]').count(), 1)
      assert.ok(await page.isVisible('#flowMap'))
      const geometry = async () =>
        assert.deepEqual(
          await page.evaluate(() => {
            const nodes = [...document.querySelectorAll('.flow-node')]
            const byId = new Map(nodes.map((n) => [n.dataset.key, n]))
            const errors = []
            const root = nodes.find((n) => n.classList.contains('origin'))
            const columns = new Map()
            for (const n of nodes) {
              if (n !== root && n.offsetLeft <= root.offsetLeft) errors.push('origin column')
              if (!columns.has(n.offsetLeft)) columns.set(n.offsetLeft, [])
              columns.get(n.offsetLeft).push(n)
            }
            for (const column of columns.values()) {
              column.sort((a, b) => a.offsetTop - b.offsetTop)
              for (let i = 1; i < column.length; i++) {
                if (column[i - 1].offsetTop + column[i - 1].offsetHeight > column[i].offsetTop)
                  errors.push('overlap')
              }
            }
            const paths = [...document.querySelectorAll('.flow-wire')]
            const incoming = new Map(
              paths.filter((p) => p.classList.contains('turn')).map((p) => [p.dataset.to, p.dataset.from])
            )
            for (const n of nodes.filter((el) => el.classList.contains('flow-round'))) {
              const [, session, index] = n.dataset.key.split(':')
              const prior = Number(index) ? 'round:' + session + ':' + (index - 1) : 'chat:' + session
              if (incoming.get(n.dataset.key) !== prior) errors.push('orphan ' + n.dataset.key)
            }
            for (const p of paths) {
              const from = byId.get(p.dataset.from)
              const to = byId.get(p.dataset.to)
              const vertical = p.matches('.skill,.write')
              if (
                vertical
                  ? from.offsetLeft !== to.offsetLeft || from.offsetTop >= to.offsetTop
                  : from.offsetLeft >= to.offsetLeft
              )
                errors.push('backwards ' + p.dataset.to)
              for (const [el, attr, port, len] of [
                [from, 'out', p.dataset.fromPort, 0],
                [to, 'in', p.dataset.toPort, p.getTotalLength()]
              ]) {
                const socket = el.querySelector('.flow-' + attr + '[data-port-' + attr + '="' + port + '"]')
                if (!socket) {
                  errors.push('missing ' + port)
                  continue
                }
                const b = socket.getBoundingClientRect()
                const point = p.getPointAtLength(len).matrixTransform(p.getScreenCTM())
                if (Math.hypot(point.x - b.x - b.width / 2, point.y - b.y - b.height / 2) >= 1)
                  errors.push('detached ' + el.dataset.key + ' ' + port)
              }
            }
            const boxes = nodes.map((n) => n.getBoundingClientRect())
            for (const el of document.querySelectorAll('.flow-edge')) {
              const b = el.getBoundingClientRect()
              if (
                boxes.some(
                  (a) => b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top
                )
              )
                errors.push('covered badge ' + el.dataset.edgeFor)
            }
            return errors.slice(0, 4)
          }),
          []
        )
      await geometry()
      const jumpTo = async (n) => {
        await page.fill('#callNumber', String(n))
        await page.press('#callNumber', 'Enter')
        await page.waitForSelector('[data-key="call:' + (n - 1) + '"].selected')
        const inView = await page.evaluate(() => {
          const box = document.querySelector('#viewport').getBoundingClientRect()
          const card = document.querySelector('.flow-node.selected').getBoundingClientRect()
          return card.x >= box.x && card.y >= box.y && card.right <= box.right && card.bottom <= box.bottom
        })
        assert.ok(inView, 'call ' + n + ' in view')
      }
      await shot('session-graph')
      await jumpTo(105)
      assert.equal(await page.isDisabled('[data-action="seek:next"]'), true)
      await click('seek:prev')
      assert.equal(await page.inputValue('#callNumber'), '104')
      await jumpTo(1)
      assert.equal(await page.isDisabled('[data-action="seek:prev"]'), true)
      await click('seek:next')
      assert.equal(await page.inputValue('#callNumber'), '2')
      const second = page.locator('[data-key="call:1"]')
      const wire = page.locator('.flow-wire[data-to="call:1"]')
      await request.locator('.flow-pill').click()
      assert.match(await page.innerText('#inspector'), /MEMORY.md/)
      await click('toggleModules')
      assert.equal(await page.getAttribute('[data-action=toggleModules]', 'aria-pressed'), 'true')
      assert.equal(await page.locator('.flow-skills').count(), 2)
      assert.equal(await page.locator('.flow-writes').count(), 2)
      assert.equal(await page.getAttribute('.flow-node.selected', 'data-key'), 'call:1')
      await geometry()
      await second.locator('[data-action="logSkill:orca-cli"]').click()
      assert.equal(await page.locator('.flow-node.skill-match').count(), 2)
      assert.match(await page.innerText('#toast'), /orca-cli.*2/)
      await checkContrast(
        page,
        theme,
        '.flow-edge, .flow-skills, .flow-writes, .flow-round, .flow-call, #legend'
      )
      await click('toggleModules')
      assert.equal(await page.locator('.flow-skills,.flow-writes').count(), 0)
      await jumpTo(2)
      const oldD = await wire.getAttribute('d')
      const box = await second.boundingBox()
      await page.mouse.move(box.x + 100, box.y + 12)
      await page.mouse.down()
      await page.mouse.move(box.x + 128, box.y + 51, { steps: 3 })
      await page.mouse.up()
      const moved = await second.boundingBox()
      assert.ok(Math.abs(moved.x - box.x - 28) < 1 && Math.abs(moved.y - box.y - 39) < 1)
      assert.notEqual(await wire.getAttribute('d'), oldD)
      await click('relayout')
      assert.equal(await wire.getAttribute('d'), oldD)
      await click('fit')
      assert.ok(parseFloat(await page.innerText('#zoom')) < 3)
      await click('locate')
      assert.equal(await page.innerText('#zoom'), '100%')
      await click('minus')
      assert.ok(parseFloat(await page.innerText('#zoom')) < 100)
      await click('plus')
      assert.equal(await page.innerText('#zoom'), '100%')
      await second.locator('.node-head').click()
      assert.match(await page.innerText('[data-key="call:1"]'), /并发处理/)
      assert.match(await page.innerText('[data-key="call:1"]'), /同秒发出/)
      assert.doesNotMatch(await page.innerText('[data-key="call:2"]'), /并发处理/)
      assert.match(await page.innerText('[data-key="call:2"]'), /请求重叠/)
      assert.match(await page.innerText('#inspector'), /处理时段重叠/)
      assert.match(await page.innerText('#inspector'), /同一秒/)
      assert.match(await page.innerText('#inspector'), /00:00:27/)
      assert.equal(await page.locator('.parallel-chart').count(), 2)
      assert.equal(reads.length, count)
      await layout()
      await shot('sessions')
      await checkContrast(
        page,
        theme,
        '#legend, #inspector, .flow-call[aria-current=true], .flow-node.origin, .flow-item'
      )
      await page.click('#inspector .call-steps summary')
      assert.match(await page.innerText('#inspector'), /Lint 校验/)
      await click('logLetter:1:prompt', '#world')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#body'), /prompt2/)
      await click('compareLog:0:1', '#reader')
      await page.waitForSelector('#diff pre')
      assert.match(await page.innerText('#diff'), /prompt1/)
      await click('logLetter:1:reply', '#reader')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#body'), /answer2/)
      await click('close')
      assert.deepEqual(reads.slice(count), ['prompt2', 'prompt1', 'answer2'])
      await click('compareLog:0:1', '#world')
      await page.waitForSelector('#diff pre')
      assert.match(await page.innerText('#diff'), /prompt1/)
      await click('close')
      assert.deepEqual(reads.slice(-2), ['prompt2', 'prompt1'])
      await click('logLetter:1:reply', '#world')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#body'), /answer2/)
      await click('close')
      await click('logLocate:call:1', '#inspector')
      assert.equal(await page.getAttribute('.located', 'data-key'), 'call:1')
      await click('logEvent:round:0:11', '#inspector')
      assert.equal(await page.getAttribute('.located', 'data-key'), 'round:0:11')
      assert.match(await page.innerText('#inspector'), /85%/)
      assert.match(await page.innerText('#inspector'), /清除/)
      await jumpTo(1)
      await click('logEvent:round:0:10', '#inspector')
      assert.match(await page.innerText('#inspector'), /#9001 · #9002/)
      assert.match(await page.innerText('#inspector'), /本轮调用/)
      assert.match(await page.innerText('#inspector'), /orca-cli/)
      assert.match(await page.innerText('#inspector'), /38%/)
      assert.equal(await page.locator('#inspector .log-link').count(), 1)
      await click('logEvent:call:0', '#inspector')
      assert.equal(await page.getAttribute('.flow-call[aria-current=true]', 'data-key'), 'call:0')
      await click('logEvent:round:0:10', '#inspector')
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/api/rpc') && r.request().postDataJSON().name === 'attendance.jump'
        ),
        click('logJump:0', '#inspector')
      ])
      assert.equal(jumps.at(-1).chatId, 'original-chat')
      await click('logEvent:made', '#inspector')
      await click('logRelated', '#inspector')
      assert.equal(await page.locator('.flow-call').count(), 2)
      assert.match(await page.innerText('[data-key="call:1"]'), /关联 #9001/)
      await jumpTo(1)
      await click('logLetter:0:prompt', '#world')
      await page.waitForSelector('#body')
      await click('logLetter:1:prompt', '#reader')
      await page.waitForSelector('#body')
      assert.match(await page.innerText('#body'), /prompt2/)
      assert.equal(await page.locator('#reader [data-action="logLetter:2:prompt"]').count(), 0)
      await click('close')
      assert.deepEqual(reads.slice(-2), ['prompt1', 'prompt2'])
      assert.equal(await page.getAttribute('.flow-call[aria-current=true]', 'data-key'), 'call:1')
      await click('filters')
      await page.selectOption('#logMode', 'parallel')
      assert.equal(await page.locator('.flow-call').count(), 3)
      await page.selectOption('#logMode', 'calls')
      assert.equal(await page.locator('.flow-call').count(), 105)
      assert.equal(await page.locator('.flow-round').count(), 0)
      assert.equal(await page.locator('.flow-edge.request [data-action="logLetter:1:reply"]').count(), 1)
      await geometry()
      await page.selectOption('#logSession', '1')
      assert.equal(await page.locator('.flow-call').count(), 1)
      await page.keyboard.press('Escape')
      await click('logLocate:made')
      assert.equal(await page.locator('.flow-call').count(), 1)
      assert.equal(await page.getAttribute('.located', 'data-key'), 'made')
      await click('filters')
      await click('clearFilters', '#filters')
      await page.keyboard.press('Escape')
      assert.equal(await page.locator('.flow-round').count(), 601)
      await click('logLocate:root')
      assert.equal(await page.getAttribute('.located', 'data-key'), 'chat:0')
      await page.locator('.flow-node.origin .node-head').click()
      await click('logEvent:round:0:599', '#inspector')
      assert.equal(await page.getAttribute('.flow-node.selected', 'data-key'), 'round:0:599')
      await jumpTo(2)
      for (const locale of ['en', 'zh-Hant', 'zh-Hans']) {
        server.setAppearance(theme, locale)
        await page.waitForFunction((lang) => document.documentElement.lang === lang, locale)
        await checkContrast(
          page,
          theme,
          '#legend, #inspector, .flow-edge, .flow-call[aria-current=true], [data-key="round:0:10"]'
        )
        for (const w of [280, 390, 680, 882, 1150, 1920]) {
          await page.setViewportSize({ width: w, height: 820 })
          await layout()
        }
      }
      // Creation can happen late in a long chat. Verify the actual upstream
      // handoff and the item fit together, without a second view to switch to.
      const delivery = {
        ...entries[3],
        at: start - 2000,
        end: start + 2000,
        sourceSid: startChat.sid,
        sourceBot: startChat.bot,
        targetSid: 'original-chat',
        targetBot: from.bot,
        targetTurn: [0, 10],
        prompt: 'initial',
        reply: 'initial-reply',
        sessions: [0],
        scope: 'turn',
        traceIndex: 3
      }
      const creator = structuredClone(sessionLog.log.sessions[0])
      creator.rounds[10].received = 1
      data = {
        ...sessionLog,
        log: {
          ...sessionLog.log,
          sessions: [creator],
          calls: [delivery, ...sessionLog.log.calls.slice(0, 3)]
        }
      }
      await click('reload')
      // A horizontal SVG curve has a zero-height geometry box.
      await page.waitForSelector('.flow-wire[data-from="call:0"][data-to="chat:0"]', { state: 'attached' })
      await noViews()
      await geometry()
      await layout()
      const sequence = await page.evaluate(() => {
        const view = document.querySelector('#viewport').getBoundingClientRect()
        const nodes = ['origin', 'call:0', 'chat:0', 'made'].map((key) =>
          document.querySelector('[data-key="' + key + '"]').getBoundingClientRect()
        )
        return nodes.every(
          (box, i) =>
            box.left >= view.left &&
            box.right <= view.right &&
            box.top >= view.top &&
            box.bottom <= view.bottom &&
            (!i || box.left > nodes[i - 1].right)
        )
      })
      assert.ok(
        sequence,
        'the first frame shows the starting chat, its call, the creation chat, then the selected item'
      )
      await shot('handoff-cards')
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/api/rpc') && r.request().postDataJSON().name === 'attendance.jump'
        ),
        click('logJump:upstream', '#world')
      ])
      assert.equal(jumps.at(-1).chatId, startChat.sid)
      const map = await page.locator('#flowMap').boundingBox()
      const tx = () => page.locator('#world').evaluate((el) => el.style.transform)
      const originalTransform = await tx()
      await page.mouse.click(map.x + map.width / 2, map.y + map.height * 0.7)
      assert.notEqual(await tx(), originalTransform)
      await click('logLocate:made')
      assert.equal(await page.getAttribute('.flow-node.selected', 'data-key'), 'made')
      // A full chat with a verified wakeup keeps both the context line
      // and the execution branch in the initial frame.
      data = {
        ...chat,
        log: {
          sessions: [{ ...creator, creator: false, current: true, rounds: creator.rounds.slice(10, 12) }],
          calls: [{ ...sessionLog.log.calls[1], sourceTurn: [0, 0], replyTurn: [0, 1] }]
        }
      }
      await click('reload')
      await page.waitForSelector('.flow-wire.reply[data-to="round:0:1"]', { state: 'attached' })
      await geometry()
      await shot('reply-wakeup')
      await click('toggleModules')
      await geometry()
      assert.ok(
        await page.evaluate(() => {
          const area = document.querySelector('#viewport').getBoundingClientRect()
          return [...document.querySelectorAll('.flow-node,.flow-edge')].every((el) => {
            const b = el.getBoundingClientRect()
            return (
              b.top >= area.top && b.bottom <= area.bottom && b.left >= area.left && b.right <= area.right
            )
          })
        }),
        'short session and modules fit in the viewport'
      )
      await shot('reply-modules')
      await click('toggleModules')
      // Chat collaborations use the same cards. An empty filter must leave a
      // working way back and switching away must remove the old controls.
      data = {
        ...chat,
        log: {
          sessions: [{ ...creator, creator: false, current: true, rounds: [] }],
          calls: sessionLog.log.calls
            .slice(0, 2)
            .map((c) => ({ ...c, scope: 'chat', sourceTurn: undefined, processing: undefined }))
        }
      }
      await click('reload')
      await page.waitForSelector('.flow-chat.origin')
      await noViews()
      assert.equal(await page.locator('.flow-item,#flowMap').count(), 0)
      assert.equal(await page.locator('.flow-call').count(), 2)
      await geometry()
      await click('filters')
      await page.selectOption('#logMode', 'parallel')
      await page.keyboard.press('Escape')
      assert.equal(await page.locator('.flow-call').count(), 0)
      await click('clearFilters', '#legend')
      assert.equal(await page.locator('.flow-call').count(), 2)
      assert.equal(await page.locator('#legend [data-action="clearFilters"]').count(), 0)
      data = chat
      await click('reload')
      await page.waitForSelector('.node:not(.flow-node)')
      assert.equal(await page.locator('.flow-node, .flow-home, .flow-seek, #flowMap, #logMode').count(), 0)
      await noViews()
      console.log(
        'PASS single node canvas, all turns, repeated calls, replies, concurrency, message comparison and navigation',
        theme
      )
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

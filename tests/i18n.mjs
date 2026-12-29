import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { deflateRawSync } from 'node:zlib'
import { chromium } from '../.dev/node_modules/playwright-core/index.mjs'
import { findChrome, refreshPanel } from './chrome.mjs'
import { empty } from '../src/model.ts'
import { syncLocal } from '../src/native.ts'
import { dictionaries } from '../src/i18n.ts'
import { checkSharedLocale } from './shared-locale.mjs'

const now = Date.parse('2026-12-16T14:00:00+08:00')
const name = 'Example <Bot> & {count} ' + 'LongName'.repeat(10)
const title = '工作面板 {time} <b> & $& ' + 'Example'.repeat(15)
const group = 'Example group ' + 'Long'.repeat(30)
const bot = 'local/a'
const start = now - 3600000
const data = {
  ...empty(),
  at: now,
  native: true,
  localAt: now,
  remoteAt: now,
  bots: [
    { id: bot, host: 'local', name, workspace: 'demo', agent: 'codex', ok: true, specialty: title },
    { id: 'peer/b', host: 'peer', name: 'Example B', workspace: 'demo', agent: 'claude', ok: true }
  ],
  hostNames: { peer: 'Studio' },
  groups: [{ id: 'g', name: group, host: 'local', complete: true, members: [bot] }],
  sessions: ['a', 'b'].map((sid) => ({
    bot,
    sid,
    state: 'working',
    since: start,
    at: start,
    seen: now,
    group: 'g',
    lost: false,
    outcome: ''
  })),
  history: [
    {
      bot,
      sid: 'x',
      group: 'g',
      start: start - 8000000,
      end: start - 4000000,
      until: start - 4000000,
      result: 'success',
      retries: 2,
      gaps: [[start - 6000000, start - 5000000]]
    },
    { bot, sid: 'y', group: 'g', start: 0, end: start - 1000000, until: start - 1000000, result: 'lost' }
  ],
  warnings: ['本机群成员名册未同步', '1 台主机未覆盖'],
  needsYou: [{ bot, uid: 'n', number: 1, start, end: 0, title, group: 'g', chatId: 'chat' }],
  unreadReplies: [{ bot, sid: 'chat', key: 'u', end: now - 60000, ackAt: 0, group: 'g', title }]
}
const payload = deflateRawSync(JSON.stringify(data)).toString('base64')
const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ['--disable-background-networking']
})
const errors = [],
  overflow = new Set()
const url = 'https://attendance.invalid/panel.html'
const pathFor = (locale, theme, width, view) =>
  '.dev/layout-' + [locale, theme, width, view].join('-') + '.png'
async function createView(initial = {}) {
  // Use a different browser language and time zone from every requested UI.
  const page = await browser.newPage({ locale: 'fr-FR', timezoneId: 'America/Los_Angeles' })
  page.setDefaultTimeout(4000)
  page.on('pageerror', (e) => errors.push(e.message))
  // The shared-worker test needs Chromium's cross-frame performance time origins.
  if (!initial.shared) await page.clock.setFixedTime(new Date(now))
  await page.route('**/*', async (route) => {
    const f = new URL(route.request().url()).pathname.slice(1)
    if (
      !['panel.html', 'panel.css', 'panel.ts', 'model.ts', 'timeline.ts', 'topology.ts', 'locales.ts', 'i18n.ts'].includes(f)
    )
      return route.abort()
    const raw = await readFile('src/' + f, 'utf8')
    return route.fulfill({
      contentType: f.endsWith('.ts') ? 'text/javascript' : f.endsWith('css') ? 'text/css' : 'text/html',
      body: f.endsWith('.ts') ? stripTypeScriptTypes(raw) : raw
    })
  })
  await page.addInitScript(
    ({ payload, initial }) => {
      const prefs = new Map(),
        state = (window.mock = {
          locale: initial.locale ?? sessionStorage.locale,
          writes: [],
          reports: [],
          events: {}
        })
      window.orca = {
        document:
          initial.editor || sessionStorage.editor
            ? {
                onDidChange(listener) {
                  state.editorAttached = true
                  listener({ version: 1, readOnly: true, content: { kind: 'text', text: '' } })
                }
              }
            : undefined,
        get locale() {
          return state.locale
        },
        on(name, cb) {
          if (name === 'theme') state.theme = cb
        },
        storage: {
          get: async (k) => prefs.get(k),
          set: async (k, v) => {
            prefs.set(k, v)
            state.writes.push(k)
          }
        },
        plugin: {
          on(name, cb) {
            state.events[name] = cb
            if (name === 'attendance.release.changed') state.release = cb
          },
          async request(name, opts) {
            if (name === 'attendance.snapshot') {
              state.reports.push(opts.locale)
              if (initial.shared) return (state.response = window.workerSnapshot(opts))
              return state.payload ?? payload
            }
            if (name === 'attendance.workflowOpen') {
              state.workflowCalls = (state.workflowCalls ?? 0) + 1
              return true
            }
            if (name === 'attendance.jump') {
              state.jump = opts
              return { ok: false, reason: state.jumpFailure ?? 'permission' }
            }
            if (name === 'attendance.release')
              return {
                stage: 'installing',
                current: '1.6.3',
                version: '2.0.0',
                message: { key: 'stale' },
                notes: '',
                progress: 60,
                step: { key: 'catalog' },
                startedAt: Date.now() - 61000
              }
            throw Error(name)
          }
        }
      }
    },
    { payload, initial }
  )
  return page
}
try {
  await checkSharedLocale(createView, url)
  const page = await createView()
  const change = async (locale, theme = 'dark', view = page) => {
    await view.evaluate(
      ({ locale, theme }) => {
        document.documentElement.classList.toggle('light', theme === 'light')
        window.mock.locale = locale
        window.mock.theme({ colorScheme: theme })
      },
      { locale, theme }
    )
    await view.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
    )
  }
  for (const editor of [false, true]) {
    const view = await createView({ editor })
    await view.goto(url)
    await view.locator('button.member').first().waitFor()
    assert.equal(await view.evaluate(() => !!window.mock.editorAttached), editor)
    for (const [locale, dict] of Object.entries(dictionaries)) {
      await change(locale, 'dark', view)
      for (const width of [280, 320, 390, 600, 825, 1280]) {
        await view.setViewportSize({ width, height: 740 })
        const id = [editor ? 'attendance-board' : 'bot-attendance', locale, width].join(' ')
        const result = await view.locator('#workflowCurrent').evaluate((button) => {
          const rect = button.getBoundingClientRect()
          const topology = button.previousElementSibling
          const prev = topology.getBoundingClientRect()
          const elements = [topology, button, button.parentElement, document.querySelector('.tools-right'),
            document.querySelector('#tools'), document.documentElement]
          return {
            text: button.innerText,
            nextToTopology: topology.dataset.switchView === 'topology' && prev.right <= rect.x &&
              Math.abs(prev.y - rect.y) < 1,
            launcher: !button.hasAttribute('aria-pressed'),
            title: button.title,
            accessible: button.getAttribute('aria-label'),
            hit: button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
            fits: elements.every((el) => {
              const r = el.getBoundingClientRect()
              return r.width > 0 && r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1
            })
          }
        })
        assert.deepEqual(result, {
          text: dict.wfCurrentShort,
          nextToTopology: true,
          launcher: true,
          title: dict.wfCurrent,
          accessible: dict.wfCurrent,
          hit: true,
          fits: true
        }, id)
      }
    }
    await view.click('#viewSwitch [data-switch-view="topology"]')
    await view.locator('#workflowCurrent').press('Enter')
    assert.equal(await view.evaluate(() => window.mock.workflowCalls), 1)
    assert.equal(await view.getAttribute('#viewSwitch [aria-pressed="true"]', 'data-switch-view'), 'topology')
    await view.click('#toggleTimelineBar')
    await view.click('#workflowCurrent')
    assert.equal(await view.evaluate(() => window.mock.workflowCalls), 2)
    assert.ok(await view.isHidden('#topoView'))
    await view.close()
  }
  console.log('PASS workflow action in both views, 3 locales × 6 widths each')
  const check = async (label, selectors) => {
    const bad = await page.evaluate(
      (selectors) =>
        selectors.flatMap((s) =>
          [...document.querySelectorAll(s)].flatMap((el) => {
            const b = el.getBoundingClientRect()
            if (!b.width && !el.getClientRects().length) return []
            if (!b.width) return [s + ' zero width']
            return el.scrollWidth > el.clientWidth + 1 || b.left < -1 || b.right > innerWidth + 1
              ? [s + ' ' + el.scrollWidth + '/' + el.clientWidth]
              : []
          })
        ),
      selectors
    )
    for (const item of bad) overflow.add(label + ' ' + item)
  }
  const text = (s) => page.textContent(s)
  await page.goto(url)
  await page.locator('button.member').first().waitFor()
  assert.equal(await page.title(), 'Bot dashboard')
  assert.equal(await text('#updated'), '14:00:00')
  assert.ok(await page.isHidden('#refresh'))
  assert.ok(await page.isHidden('.fresh'))
  assert.equal(await page.locator('header, #heading, #day, #topoSummary, #topoDirBtn').count(), 0)
  assert.equal(await page.locator('main > #overviewBoard:first-child').count(), 1)
  assert.equal(await page.locator('#notice').count(), 0)
  assert.equal(await text('#active'), '1 active · 2 parallel')
  assert.equal(await page.locator('#board #tools .filter-group #filter').count(), 1)
  assert.equal(await page.locator('#tools + #filters').count(), 1)
  await page.click('#filter')
  for (const [locale, dict] of Object.entries(dictionaries)) {
    for (const theme of ['dark', 'light']) {
      await change(locale, theme)
      assert.equal(await page.title(), dict.title)
      assert.equal(await page.getAttribute('#viewSwitch', 'aria-label'), dict.viewSwitchAria)
      assert.deepEqual(await page.locator('#viewSwitch button').allTextContents(), [
        dict.viewGantt,
        dict.viewTopology,
        dict.wfCurrentShort
      ])
      await page.click('#viewSwitch [data-switch-view="topology"]')
      assert.equal(await page.getAttribute('.topo-key', 'aria-label'), dict.topoLegend)
      assert.deepEqual(await page.locator('.topo-key > span').allTextContents(), [
        dict.topoWorker, dict.topoChatTag, dict.topoPaused, dict.topoItem
      ])
      assert.deepEqual(await page.locator('.topo-key > span').evaluateAll((els) => els.map((el) => el.title)),
        [dict.topoWorkerHint, dict.topoChatHint, dict.topoPausedHint, dict.topoOwnsHint])
      await page.selectOption('#sort', 'name')
      for (const width of [280, 390, 600, 650, 720, 860, 1440]) {
        await page.setViewportSize({ width, height: 820 })
        await page.waitForFunction((target) => {
          const view = document.getElementById('topoView')
          const stage = view.querySelector('.topo-stage')
          const horizontal = view.clientWidth >= 524
          return innerWidth === target && stage?.dataset.direction === (horizontal ? 'LR' : 'TB') &&
            stage.offsetWidth === (horizontal ? 524 : Math.max(244, Math.min(520, view.clientWidth - 24)))
        }, width)
        await check(locale + ' ' + theme + ' topology ' + width, [
          'html',
          '#tools',
          '.topo-key',
          '.topo-key > span',
          '#workflowCurrent',
          '.tools-right',
          '#viewSwitch',
          '#filter',
          '#clearFilters',
          '#topoView',
          '.topo-node',
          'footer'
        ])
        const toggle = await page.locator('#toggleTimelineBar').boundingBox()
        const workflow = await page.locator('#workflowCurrent').boundingBox()
        assert.ok(Math.abs(workflow.y + workflow.height / 2 - toggle.y - toggle.height / 2) <= 1,
          locale + ' ' + width + ' controls wrapped with a filter')
        if (width >= 600) {
          const legend = await page.locator('.topo-key').boundingBox()
          assert.ok(Math.abs(legend.y + legend.height / 2 - toggle.y - toggle.height / 2) <= 1, locale + ' ' + width + ' topology row wrapped')
        }
      }
      await page.click('#viewSwitch [data-switch-view="gantt"]')
      for (const width of [1021, 1081, 1181]) {
        await page.setViewportSize({ width, height: 820 })
        const legend = await page.locator('.legend').boundingBox()
        const workflow = await page.locator('#workflowCurrent').boundingBox()
        assert.ok(Math.abs(legend.y + legend.height / 2 - workflow.y - workflow.height / 2) <= 1,
          locale + ' ' + width + ' Gantt controls wrapped with a filter')
      }
      await page.selectOption('#sort', 'state')
      assert.equal(await page.getAttribute('html', 'lang'), locale)
      assert.equal(await page.getAttribute('#search', 'placeholder'), dict.search)
      assert.equal(await page.getAttribute('#chart', 'aria-label'), dict.chart)
      assert.equal(await text('.scale .member strong'), dict.member)
      assert.equal(await page.locator('#notice').count(), 0)
      assert.equal(await page.locator('button.member').first().locator('span').textContent(), name)
      assert.equal(await page.evaluate(() => window.mock.reports.at(-1)), locale)
      const missing = await page.evaluate(() =>
        [...document.querySelectorAll('[data-t]')].filter((el) => !el.textContent).map((el) => el.dataset.t)
      )
      assert.deepEqual(missing, [])
      for (const width of [280, 320, 360, 390, 521, 650, 791, 940, 1440]) {
        await page.setViewportSize({ width, height: 820 })
        await page.waitForFunction(() => {
          const view = document.getElementById('viewport')
          return (
            view.clientWidth - document.getElementById('chart').offsetWidth ===
            (view.clientWidth < 510 ? 9 : 16)
          )
        })
        const id = locale + ' ' + theme + ' ' + width
        await check(id, [
          'html',
          '.fresh',
          '#overviewBoard',
          '#filters',
          '.switches',
          '#tools',
          '.range',
          '.toggle',
          '.toggle button',
          '.legend',
          'footer',
          '#viewport'
        ])
        if ([280, 390, 1440].includes(width)) {
          await page.screenshot({ path: pathFor(locale, theme, width, 'board') })
          await page.click('#needsPill')
          assert.equal(await text('.pop-item-title'), title)
          assert.equal(await text('.pop-btn.ignore'), dict.ignore)
          await check(id, ['#tip', '.pop-row', '.pop-foot'])
          await page.screenshot({ path: pathFor(locale, theme, width, 'card') })
          await page.keyboard.press('Escape')
          await page.click('#filter')
          await page.click('#updates')
          assert.equal(await text('#updateStep'), dict.catalog)
          await check(id, ['#upgrade', '.update-progress-meta', '.update-actions'])
          await page.screenshot({ path: pathFor(locale, theme, width, 'update') })
          await page.click('#dismissUpgrade')
        }
      }
    }
  }
  await page.fill('#search', 'Example <Bot>')
  await page.selectOption('#group', 'g')
  await page.click('[data-range="3"]')
  await page.click('#zoom')
  const snapshot = () =>
    page.evaluate(() => ({
      writes: window.mock.writes,
      filter: document.querySelector('#filter').getAttribute('aria-expanded'),
      search: document.querySelector('#search').value,
      group: document.querySelector('#group').value,
      zoom: document.querySelector('#zoom').textContent,
      range: document.querySelector('[aria-pressed=true][data-range]').dataset.range
    }))
  const before = await snapshot()
  await page.click('#needsPill')
  await change('en-US')
  assert.equal(await text('.pop-btn.ignore'), 'Ignore')
  assert.equal(await text('.pop-item-title'), title)
  assert.deepEqual(await snapshot(), before)
  await page.click('[data-open-needs-drawer]')
  await change('ZH_hant_cn')
  assert.equal(await text('#drawer-title'), '等我確認')
  assert.equal(await text('.drawer-list .pop-item-title'), title)
  await page.click('#close')
  await page.click('#unreadPill')
  await change('en')
  assert.equal(await text('.pop-btn.ignore'), 'Mark read')
  await page.click('.pop-btn.jump')
  await change('zh-Hant')
  assert.equal(await text('#toast'), dictionaries['zh-Hant'].permission)
  assert.equal(await text('#unreadPill'), dictionaries['zh-Hant'].unread + ' 0')
  assert.ok(await page.evaluate(() => window.mock.writes.includes('panel.dismissedReplies')))
  await page.click('button.member')
  await change('en')
  assert.equal(await text('#drawer-title'), 'Bot details')
  assert.equal(await text('#detail .name'), name)
  assert.match(await text('#detail'), /2 model retries/)
  await page.setViewportSize({ width: 280, height: 820 })
  await check('detail', ['dialog[open]', '.summary', '.stats', '.event-top'])
  await page.click('#close')
  await page.click('#updates')
  await change('zh_tw')
  assert.equal(await text('#updateStep'), dictionaries['zh-Hant'].catalog)
  assert.equal(await text('#updateElapsed'), '已用 1 分 01 秒')
  await page.evaluate(() =>
    window.mock.release({
      stage: 'available',
      current: '1.6.3',
      version: '2.0.0',
      message: { key: 'available', values: { version: '2.0.0' } },
      notes: { key: 'autoUpdate' }
    })
  )
  await change('de-DE')
  assert.equal(await text('#updateMessage'), 'Version v2.0.0 is available')
  assert.equal(await text('#applyRelease'), 'Update to v2.0.0')
  await page.click('#dismissUpgrade')
  await page.fill('#search', 'zzz')
  await page.evaluate(() => {
    window.mock.locale = 'zh_CN'
  })
  await page.waitForFunction(() => document.documentElement.lang === 'zh-Hans')
  assert.equal(await text('#empty'), '没有符合筛选条件的 Bot')
  await page.evaluate(() => {
    sessionStorage.locale = 'zh-HK'
    sessionStorage.editor = 'true'
  })
  await page.reload()
  await page.locator('button.member').first().waitFor()
  assert.equal(await text('#refresh'), '重新整理')
  assert.ok(await page.evaluate(() => window.mock.editorAttached))
  await page.setViewportSize({ width: 1440, height: 820 })
  for (const [locale, dict] of Object.entries(dictionaries)) {
    await change(locale)
    await check('editor ' + locale, ['html', '#overviewBoard', '#tools', '#viewport', 'footer'])
    assert.equal(await text('#refresh'), dict.refresh)
    assert.equal(await page.getAttribute('#incomplete', 'title'), dict.incompleteHint)
    assert.match(await page.getAttribute('.ny-target', 'aria-label'), /13:00:00 → 14:00:00/)
  }
  await page.click('#incomplete')
  await change('en')
  assert.equal(await text('#drawer-title'), 'Incomplete records')
  assert.ok((await text('#detail')).includes('2 model retries'))
  await page.click('#close')
  await page.locator('button.member').first().hover()
  await change('zh-TW')
  assert.equal(await text('.profile-hint'), dictionaries['zh-Hant'].historyPrompt)
  assert.equal(await text('.profile-role'), title)
  await page.locator('.ny-target').first().click()
  await change('en')
  assert.match(await text('#tipText'), /Needs you · Wait time/)
  assert.equal(await text('.pop-item-title'), title)
  await page.keyboard.press('Escape')
  await page.locator('.ny-target').first().press('Enter')
  await page.keyboard.press('Tab')
  assert.ok(await page.locator('#tip .jump:focus').count())
  await page.keyboard.press('Escape')
  assert.ok(await page.locator('.ny-target:focus').count())
  assert.ok(await page.isHidden('#tip'))
  await page.locator('.target[data-key*="|x|"]').first().focus()
  await page.locator('.tip-note').waitFor()
  await change('zh-Hans')
  assert.match(await text('.tip-note'), /模型重试 2 次/)
  // Simulate Orca delivering the same locale to two independent, mounted frames.
  const side = await createView()
  await side.setViewportSize({ width: 320, height: 700 })
  await side.goto(url)
  await side.locator('button.member').first().waitFor()
  await side.click('#nyRowBtn')
  await page.locator('button.member[data-bot="local/a"]').press('Enter')
  const views = [side, page]
  for (const [locale, dict] of Object.entries(dictionaries)) {
    await Promise.all(views.map((view) => change(locale, 'light', view)))
    for (const view of views) {
      assert.equal(await view.title(), dict.title)
      assert.equal(await view.textContent('#refresh'), dict.refresh)
      assert.equal(await view.evaluate(() => window.mock.reports.at(-1)), locale)
      assert.equal(await view.textContent('#drawer-title'), view === side ? dict.needs : dict.details)
    }
  }
  await Promise.all(views.map((view) => view.click('#close')))
  // close is asynchronous. An old native event must not clear a new selection.
  await side.evaluate(() => {
    document.querySelector('[data-bot="local/a"]').click()
    document.querySelector('#close').click()
    document.querySelector('[data-bot="peer/b"]').click()
  })
  await side.waitForTimeout(1100)
  assert.equal(await side.textContent('dialog[open] .name'), 'Example B')
  await side.click('#close')
  await checkRetention(side, (locale) => change(locale, 'dark', side))
  await checkDrawers(side, (locale, theme) => change(locale, theme, side))
  assert.deepEqual(errors, [])
  assert.deepEqual([...overflow], [])
  console.log(
    'PASS three locales, two themes, nine widths, state, data, warnings, updates, reopen, dual views, drawer layout, scrolling, focus and actions'
  )
} finally {
  await browser.close()
}

async function loadSnapshot(page, next) {
  await page.evaluate(
    (p) => {
      window.mock.payload = p
    },
    deflateRawSync(JSON.stringify(next)).toString('base64')
  )
  await refreshPanel(page)
}

async function checkRetention(page, change) {
  await page.setViewportSize({ width: 1280, height: 720 })
  const roster = ['Atlas', 'Maple', 'Orchid', 'Sky'].map((name, i) => ({
    id: String(i),
    name,
    workspace: 'folder:' + i,
    agent: 'codex',
    home: ''
  }))
  const book = empty()
  book.history = Array.from({ length: 1805 }, (_, i) => {
    const end = now - i * 20 * 60000
    return {
      bot: 'local/' + (i % roster.length),
      sid: 'h' + i,
      group: '',
      start: end - 15 * 60000,
      end,
      until: end,
      result: 'done'
    }
  })
  const layout = () =>
    page.evaluate(() => {
      const rect = (s) => document.querySelector(s).getBoundingClientRect()
      return {
        space: rect('#board').top - rect('#overviewBoard').bottom,
        gap: parseFloat(getComputedStyle(document.querySelector('main')).rowGap)
      }
    })
  for (const locale of Object.keys(dictionaries)) {
    await change(locale === 'zh-Hans' ? 'zh-CN' : locale)
    assert.equal(await page.getAttribute('html', 'lang'), locale)
    for (const warned of [true, false]) {
      syncLocal(book, { roster, members: warned ? null : [], turns: [], page: null }, now)
      assert.equal(book.history.length, 1800)
      await loadSnapshot(page, book)
      assert.equal(await page.locator('#notice').count(), 0)
      assert.equal(await page.locator('#localSync.late').count(), Number(warned))
      const { space, gap } = await layout()
      assert.equal(space, gap)
      if (locale === 'zh-Hans')
        await page.screenshot({ path: pathFor('zh-CN', 'dark', 1280, warned ? '1800-warning' : '1800') })
      console.log('PASS', locale, '1800 records, warning', warned, 'overview to board', space)
    }
  }
}

async function checkDrawers(page, change) {
  const longName = 'A'.repeat(56)
  const history = Array.from({ length: 98 }, (_, i) => {
    const end = start - 60000 * (i + 2)
    return {
      ...data.history[0],
      sid: 'h' + i,
      start: end - 55000,
      end,
      until: end,
      retries: i < 30 ? 2 : 0,
      gaps: []
    }
  })
  const needsYou = Array.from({ length: 11 }, (_, i) => ({
    ...data.needsYou[0],
    uid: 'n' + i,
    number: i + 1,
    chatId: 'chat' + i,
    start: start + i * 1000
  }))
  const load = async (sessions, count = 5, records = 35, overrides = {}) => {
    const next = {
      ...data,
      history: history.slice(0, records),
      needsYou: needsYou.slice(0, count),
      sessions,
      bots: [{ ...data.bots[0], name: longName }],
      ...overrides
    }
    await loadSnapshot(page, next)
    return next
  }
  const dialog = page.locator('dialog[open]')
  const member = page.locator('button.member[data-bot="local/a"]')
  const scroll = () => dialog.evaluate((d) => d.scrollTop)
  const tick = async (selector, seconds) => {
    const text = await page.textContent(selector)
    await page.clock.setFixedTime(new Date(now + seconds * 1000))
    await page.waitForFunction(
      ([s, before]) => {
        const el = document.querySelector(s)
        return el && el.textContent !== before
      },
      [selector, text]
    )
  }
  const focused = async (selector) =>
    assert.ok(await page.locator(selector).evaluate((el) => el === document.activeElement), selector)
  const pollLocale = async (locale) => {
    await page.evaluate((locale) => {
      window.mock.locale = locale
    }, locale)
    await page.waitForFunction((locale) => document.documentElement.lang === locale, locale)
  }
  const reachable = (selector) =>
    page.waitForFunction((s) => {
      const el = document.querySelector(s)
      if (!el) return false
      const r = el.getBoundingClientRect()
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.top >= 0 &&
        r.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      )
    }, selector)
  const wheelTo = async (selector) => {
    // Playwright's click auto-scrolls even overflow:hidden. Check real wheel input first.
    const { width, height } = page.viewportSize()
    await page.mouse.move(width - 140, height / 2)
    await page.mouse.wheel(0, 10000)
    await reachable(selector)
    assert.ok((await scroll()) > 0)
  }
  const layout = async (label, selectors) => {
    const problems = await dialog.evaluate((d, selectors) => {
      const bad = []
      if (d.scrollWidth > d.clientWidth || d.scrollLeft) bad.push('horizontal scroll')
      const seen = []
      for (const s of selectors) {
        const el = d.querySelector(s)
        const r = el.getBoundingClientRect()
        if (
          r.width < 20 ||
          !r.height ||
          r.left < 0 ||
          r.top < 0 ||
          r.right > innerWidth ||
          r.bottom > innerHeight ||
          (el.matches('button, .identity .sub, .state') && el.scrollWidth > el.clientWidth + 1) ||
          !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        )
          bad.push(s)
        for (const [name, b] of seen)
          if (b.left < r.right && r.left < b.right && b.top < r.bottom && r.top < b.bottom)
            bad.push(name + ' overlaps ' + s)
        seen.push([s, r])
      }
      return bad
    }, selectors)
    assert.deepEqual(problems, [], label)
  }

  const lastJump = '#detail .pop-row:last-child .jump'
  const lastIgnore = '#detail [data-ignore-need="n4"]'
  const status = 'dialog[open] [role="status"]'
  const jump = '.jump-bot-btn'
  for (const waiting of [true, false]) {
    await load(waiting ? [{ ...data.sessions[0], state: 'blocked' }] : data.sessions)
    await member.press('Enter')
    for (const [locale, dict] of Object.entries(dictionaries)) {
      for (const theme of ['dark', 'light']) {
        await change(locale, theme)
        for (const width of [280, 320, 360, 1440]) {
          await page.setViewportSize({ width, height: 700 })
          const id = [locale, theme, width, waiting ? 'waiting' : 'parallel'].join(' ')
          await layout(id, ['#close', '.avatar', '.name', '.identity .sub', '.summary .state', jump])
          assert.equal(await dialog.locator('.name').textContent(), longName)
          assert.equal(await dialog.locator('.identity .sub').textContent(), dict.local + ' · Codex')
          assert.equal(
            await dialog.locator('.summary .state').textContent(),
            waiting ? dict.waitConfirm : dict.working + ' ×2'
          )
          if (width === 280 || width === 1440)
            await page.screenshot({ path: pathFor(locale, theme, width, waiting ? 'waiting' : 'parallel') })
        }
      }
    }
    await page.setViewportSize({ width: 320, height: 700 })
    await change('en')
    await page.focus(jump)
    await page.keyboard.press('Enter')
    await reachable(status)
    assert.equal(await page.textContent(status), dictionaries.en.permission)
    assert.equal(await page.getAttribute(status, 'aria-live'), 'polite')
    await pollLocale('zh-Hant')
    assert.equal(await page.textContent(status), dictionaries['zh-Hant'].permission)
    await focused(jump)
    if (!waiting) await tick('#detail .stats div + div time', 1)
    await focused(jump)
    await page.locator(status).waitFor({ state: 'hidden' })
    await wheelTo('#more')
    await page.keyboard.press('Tab')
    await focused('#more')
    await change('en')
    await reachable('#more')
    const y = await scroll()
    if (!waiting) await tick('#detail .stats div + div time', 2)
    await focused('#more')
    assert.equal(await scroll(), y)
    await page.keyboard.press('Enter')
    assert.ok((await dialog.locator('.event').count()) >= 35)
    assert.equal(await dialog.locator('#more').count(), 0)
    await page.click('#close')
  }
  await page.locator('.target[data-key*="|h3|"]').first().press('Enter')
  for (const locale of Object.keys(dictionaries)) {
    await change(locale)
    assert.equal(await page.textContent('#drawer-title'), longName + ' · ' + dictionaries[locale].merged)
    await layout('merged ' + locale, ['#drawer-title', '#close'])
  }
  await page.click('#close')
  await change('en')
  for (const badge of ['#unreadPill', '#needsPill']) {
    await page.locator(badge).press('Enter')
    await focused('#tipText')
    assert.equal(await page.getAttribute('#tipText', 'role'), 'group')
    await page.keyboard.press('Tab')
    await focused('#tip .pop-row:first-child .jump')
    await page.keyboard.press('Tab')
    await focused('#tip .pop-row:first-child .ignore')
    await page.keyboard.press('Escape')
    await focused(badge)
    assert.ok(await page.isHidden('#tip'))
  }
  await page.locator('#needsPill').press('Space')
  const tipIgnore = '#tip [data-ignore-need="n4"]'
  for (let i = 0; i < 10; i++) await page.keyboard.press('Tab')
  await focused(tipIgnore)
  await change('zh-Hans')
  await change('en')
  await tick('#tip .pop-meta', 62)
  await focused(tipIgnore)
  await reachable(tipIgnore)
  assert.ok(await page.locator('.pop-list').evaluate((el) => el.scrollTop > 0))
  await page.keyboard.press('Escape')
  await page.click('#nyRowBtn')
  assert.equal(await dialog.locator('.pop-row').count(), 5)
  await wheelTo(lastJump)
  await page.click(lastJump)
  await reachable(status)
  await reachable(lastIgnore)
  assert.equal(await page.evaluate(() => window.mock.jump.chatId), 'chat4')
  assert.equal(await page.textContent(status), dictionaries.en.permission)
  await page.keyboard.press('Tab')
  await focused(lastIgnore)
  await change('zh-Hant')
  await change('en')
  await reachable(lastIgnore)
  const y = await scroll()
  await tick('#detail .stats div + div time', 63)
  assert.equal(await scroll(), y)
  await focused(lastIgnore)
  await page.keyboard.press('Enter')
  const restore = '#detail [data-restore-need="n4"]'
  await page.click(restore)
  assert.equal(await page.locator(lastIgnore).count(), 1)
  await page.click('#close')
  // Chinese rows can fit at 700px. Shorten the sidebar so every locale must scroll.
  await page.setViewportSize({ width: 280, height: 500 })
  for (const [locale, dict] of Object.entries(dictionaries)) {
    for (const theme of ['light', 'dark']) {
      await change(locale, theme)
      await page.click('#nyRowBtn')
      await wheelTo(lastJump)
      await page.click(lastJump)
      await reachable(status)
      assert.equal(await page.textContent(status), dict.permission)
      await layout(locale + ' ' + theme, ['#close', '#drawerStatus', '.pop-row:last-child .jump', lastIgnore])
      await page.screenshot({ path: pathFor(locale, theme, 280, 'last') })
      await page.click('#close')
    }
  }
  await page.setViewportSize({ width: 320, height: 700 })
  await load(data.sessions, 9)
  for (const locale of ['zh-Hans', 'zh-Hant']) {
    await change(locale)
    await page.click('#nyRowBtn')
    await wheelTo(lastJump)
    await focused('#close')
    await pollLocale('en')
    await reachable(lastJump)
    await focused('#close')
    assert.ok(await dialog.evaluate((d) => d.scrollHeight - d.clientHeight - d.scrollTop <= 1))
    await page.click('#close')
  }
  await load(data.sessions, 11)
  await page.evaluate(() => {
    window.mock.jumpFailure = 'failed'
  })
  const third = '#detail .pop-row:nth-child(3) '
  for (const [locale, dict] of Object.entries(dictionaries)) {
    await change(locale)
    await page.click('#nyRowBtn')
    const action = third + '.jump'
    await page.mouse.move(140, 420)
    await page.mouse.wheel(0, Math.round((await page.locator(action).boundingBox()).y - 54))
    await page.waitForFunction(
      (s) => Math.abs(document.querySelector(s).getBoundingClientRect().y - 54) < 2,
      action
    )
    await page.click(action)
    await reachable(status)
    assert.equal(await page.textContent(status), dict.jumpFailed)
    await focused(action)
    await layout(locale + ' failed jump', ['#drawerStatus', action])
    await page.keyboard.press('Tab')
    await focused(third + '.ignore')
    await layout(locale + ' next action', ['#drawerStatus', third + '.ignore'])
    await page.click('#close')
  }

  // Avoid locator.click/press here. Playwright would bring the target
  // back into view and hide an offscreen keyboard action.
  const key = (name) => page.keyboard.press(name)
  const visibleFocus = async (selector) => {
    const state = await page.evaluate((s) => {
      const el = document.activeElement
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      const header = document.querySelector('dialog[open] .detail-head')
      return {
        matches: el.matches(s),
        id: el.id,
        action: el.dataset.ignoreNeed,
        y: Math.round(r.y),
        inside:
          r.width > 0 &&
          r.height > 0 &&
          r.top >= header.getBoundingClientRect().bottom &&
          r.bottom <= innerHeight &&
          r.left >= 0 &&
          r.right <= innerWidth,
        hit: el.contains(hit)
      }
    }, selector)
    assert.ok(state.matches && state.inside && state.hit, selector + ' ' + JSON.stringify(state))
  }
  const clickCenter = async (selector) => {
    await reachable(selector)
    const r = await page.locator(selector).boundingBox()
    await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2)
  }
  const ninth = '#detail [data-ignore-need="n8"]'
  const ignored = () =>
    page.evaluate(async () => ({
      ids: (await window.orca.storage.get('panel.ignoredNeedsYou')) ?? [],
      writes: window.mock.writes.filter((k) => k === 'panel.ignoredNeedsYou').length
    }))
  const publish = (snapshot) =>
    page.evaluate(
      (p) => {
        window.mock.payload = p
        window.mock.events['attendance.update']()
      },
      deflateRawSync(JSON.stringify(snapshot)).toString('base64')
    )
  let seconds = 64
  for (const [width, height, theme, from, to] of [
    [280, 500, 'light', 'zh-Hans', 'en'],
    [280, 700, 'dark', 'zh-Hant', 'en'],
    [290, 500, 'dark', 'zh-Hans', 'en'],
    [300, 700, 'light', 'zh-Hant', 'en'],
    [320, 700, 'dark', 'en', 'zh-Hans'],
    [360, 700, 'light', 'en', 'zh-Hant'],
    [1440, 700, 'dark', 'zh-Hans', 'en']
  ]) {
    await page.setViewportSize({ width, height })
    await change(from, theme)
    const pending = needsYou.slice(0, 9)
    if (width === 280)
      pending.push({ ...needsYou[9], start: start - 60000, snoozedUntil: now + seconds * 1000 })
    const snapshot = await load(data.sessions, 9, 35, { needsYou: pending })
    const before = await ignored()
    await page.focus('#nyRowBtn')
    await key('Enter')
    await focused('#close')
    for (let i = 0; i < 18; i++) await key('Tab')
    await visibleFocus(ninth)
    await pollLocale(to)
    await visibleFocus(ninth)
    await tick('#detail .stats div + div time', seconds++)
    assert.equal(await dialog.locator('[data-ignore-need]').count(), pending.length)
    await visibleFocus(ninth)
    if (width === 280 && height === 500) {
      // Move the same item through the list, then remove the first row.
      const earlier = { ...pending[8], start: start - 120000 }
      await publish({ ...snapshot, needsYou: [earlier, ...pending.filter((n) => n.uid !== earlier.uid)] })
      await page.locator('#detail .pop-row:first-child [data-ignore-need="n8"]').waitFor()
      await visibleFocus(ninth)
      await publish({ ...snapshot, needsYou: pending.slice(0, 9) })
      await page.locator('#detail .pop-row:last-child [data-ignore-need="n8"]').waitFor()
      await visibleFocus(ninth)
      // Space starts on a visible action, but is released after scrolling away.
      await page.keyboard.down('Space')
      await page.mouse.move(140, 250)
      await page.mouse.wheel(0, -10000)
      await page.waitForFunction(() => document.querySelector('dialog[open]').scrollTop === 0)
      await page.keyboard.up('Space')
      await tick('#detail .stats div + div time', seconds++)
      assert.equal(await scroll(), 0)
      await focused(ninth)
      for (const action of ['Enter', 'Space']) {
        await key(action)
        assert.deepEqual(await ignored(), before)
        assert.equal(await scroll(), 0)
      }
      // A new row appears and the button becomes visible before Space is released.
      await page.keyboard.down('Space')
      await publish(snapshot)
      await page.locator('#detail [data-ignore-need="n9"]').waitFor()
      await focused(ninth)
      assert.equal(await scroll(), 0)
      await wheelTo(ninth)
      await page.keyboard.up('Space')
      await visibleFocus(ninth)
      assert.deepEqual(await ignored(), before)
      // The browser has accepted Enter, but the action is hidden before
      // its click handler runs. A stale activation must still do nothing.
      await page.evaluate(() =>
        document.addEventListener(
          'click',
          () => {
            document.querySelector('dialog[open]').scrollTop = 0
          },
          { capture: true, once: true }
        )
      )
      await key('Enter')
      assert.equal(await scroll(), 0)
      assert.deepEqual(await ignored(), before)
      await wheelTo(ninth)
    }
    await key(height === 700 ? 'Space' : 'Enter')
    assert.deepEqual(await ignored(), { ids: ['n8'], writes: before.writes + 1 })
    assert.equal(await dialog.locator('[data-ignore-need]').count(), pending.length - 1)
    const restoreNinth = '#detail [data-restore-need="n8"]'
    assert.equal(await page.locator(restoreNinth).count(), 1)
    await wheelTo(restoreNinth)
    await clickCenter(restoreNinth)
    assert.equal(await page.locator(ninth).count(), 1)
    assert.deepEqual(await ignored(), { ids: [], writes: before.writes + 2 })
    await key('Escape')
  }

  // Pin the bottom while an earlier row still has visible focus. English
  // pushes that row above the sticky header if bottom restoration wins.
  await load(data.sessions, 9)
  await page.setViewportSize({ width: 280, height: 700 })
  await change('zh-Hans')
  await page.focus('#nyRowBtn')
  await key('Enter')
  for (let i = 0; i < 8; i++) await key('Tab')
  const fourth = '#detail [data-ignore-need="n3"]'
  await wheelTo(ninth)
  assert.ok(await dialog.evaluate((d) => d.scrollHeight - d.clientHeight - d.scrollTop <= 1))
  await visibleFocus(fourth)
  await pollLocale('en')
  await visibleFocus(fourth)
  const unchanged = await ignored()
  // The button is in the viewport but its centre is behind the sticky title.
  const rect = await page.locator(fourth).boundingBox()
  await page.mouse.move(140, 350)
  await page.mouse.wheel(0, Math.round(rect.y - 10))
  await page.waitForFunction((s) => {
    const r = document.querySelector(s).getBoundingClientRect()
    return (
      r.top > 0 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.detail-head')
    )
  }, fourth)
  await key('Enter')
  await key('Space')
  assert.deepEqual(await ignored(), unchanged)
  await page.mouse.wheel(0, -80)
  await reachable(fourth)
  // A different record taking this slot must not inherit a held key.
  await page.keyboard.down('Space')
  await publish({ ...data, needsYou: needsYou.filter((n) => n.uid !== 'n3') })
  await page.locator(fourth).waitFor({ state: 'detached' })
  await page.keyboard.up('Space')
  assert.equal(await dialog.locator('[data-ignore-need]:focus').count(), 0)
  assert.deepEqual(await ignored(), unchanged)
  await key('Escape')

  await load([], 0, 98)
  for (const locale of Object.keys(dictionaries)) {
    for (const width of [280, 320, 360, 1440]) {
      await page.setViewportSize({ width, height: 700 })
      for (const keyboard of [true, false]) {
        await change(locale, keyboard ? 'dark' : 'light')
        await member.focus()
        await key('Enter')
        await focused('#close')
        if (keyboard) await key('Tab') // Open window
        for (const count of [30, 60, 90]) {
          assert.equal(await dialog.locator('.event').count(), count)
          if (keyboard) {
            await key('Tab')
            await visibleFocus('#more')
            await key('Enter')
          } else {
            await wheelTo('#more')
            await clickCenter('#more')
          }
          const expected = Math.min(count + 30, 98)
          const events = dialog.locator('.event')
          assert.equal(await events.count(), expected)
          const first = events.nth(count)
          assert.ok(
            await first.evaluate((el) => el === document.activeElement),
            'first new record after ' + count
          )
          await visibleFocus('#detail .event')
          const end = new Date(history[count].end + 8 * 3600000).toISOString().slice(11, 19)
          assert.ok((await first.locator('time').textContent()).includes(end))
          if (width === 280 && locale === 'en' && count === 30) {
            await page.waitForTimeout(1100)
            await visibleFocus('#detail .event')
          }
          await key('Enter')
          assert.equal(await events.count(), expected, 'Enter on a record must not load another page')
          assert.equal(await dialog.locator('#more').count(), expected < 98 ? 1 : 0)
        }
        await key('Escape')
      }
    }
  }
  // A Space press must not acknowledge a reply that arrived while held.
  const batch = '#tip [data-dismiss-all-replies]'
  const read = () =>
    page.evaluate(async () => ({
      values: (await window.orca.storage.get('panel.dismissedReplies')) ?? {},
      writes: window.mock.writes.filter((k) => k === 'panel.dismissedReplies').length
    }))
  for (const locale of Object.keys(dictionaries)) {
    await change(locale)
    for (const scenario of ['added', 'updated', 'replaced', 'tick', 'shortSpace', 'shortEnter']) {
      const short = scenario.startsWith('short')
      await page.setViewportSize({ width: 440, height: short ? 230 : 760 })
      await page.clock.setFixedTime(new Date(now))
      const [a, b, c] = [1, 2, 3].map((i) => {
        const sid = locale + '-' + scenario + '-' + i
        return { ...data.unreadReplies[0], sid, key: bot + '|' + sid, title: '', end: now - i * 60000 }
      })
      const snapshot = await load([], 0, 0, { unreadReplies: [a, b] })
      const before = await read()
      await page.focus('#unreadPill')
      await key('Enter')
      for (let i = 0; i < 5; i++) await key('Tab')
      await focused(batch)
      await reachable(batch)
      await page.keyboard.down('Space')
      let replies = [a, b]
      if (scenario === 'tick') {
        // A reordered snapshot and a changing age label keep the same batch.
        await publish({ ...snapshot, unreadReplies: [b, a] })
        await page.locator('#tip .pop-row:first-child .ignore[data-dismiss-reply="' + b.key + '"]').waitFor()
        await tick('#tip .pop-meta', 60)
      } else {
        if (scenario === 'added') replies = [a, b, c]
        if (short) replies = [{ ...c, title: 'Example' }, a, b]
        if (scenario === 'updated') replies = [{ ...a, end: a.end + 1000 }, b]
        if (scenario === 'replaced') replies = [a, c]
        await publish({ ...snapshot, unreadReplies: replies })
        const changed = scenario === 'updated' ? replies[0] : c
        await page
          .locator(
            '#tip .ignore[data-dismiss-reply="' + changed.key + '"][data-dismiss-end="' + changed.end + '"]'
          )
          .waitFor()
      }
      await page.keyboard.up('Space')
      if (scenario !== 'tick') {
        assert.deepEqual(await read(), before, locale + ' ' + scenario + ' must cancel the held Space')
        await focused(batch)
        if (short) {
          await reachable(batch)
          assert.ok(
            await page.locator(batch).evaluate((el) => {
              const r = el.getBoundingClientRect()
              const box = document.getElementById('tipText').getBoundingClientRect()
              // The scroll limit is integral even for fractional line heights.
              return (
                Math.round(r.top) >= Math.round(box.top) && Math.round(r.bottom) <= Math.round(box.bottom)
              )
            })
          )
        }
        if (scenario === 'replaced') await clickCenter(batch)
        else await key(scenario === 'shortEnter' ? 'Enter' : 'Space')
      }
      const values = { ...before.values, ...Object.fromEntries(replies.map((r) => [r.key, r.end])) }
      assert.deepEqual(await read(), { values, writes: before.writes + 1 }, locale + ' ' + scenario)
      assert.equal(await page.textContent('#unreadPill'), dictionaries[locale].unread + ' 0')
    }
  }

  // Multiple turns can share a session. Inserting a newer turn must move
  // focus with the first record from the second page.
  await page.setViewportSize({ width: 320, height: 700 })
  const turns = history.slice(0, 94).map((s) => ({ ...s, sid: 'shared' }))
  const snapshot = await load([], 0, 94, { history: turns })
  await member.focus()
  for (const k of ['Enter', 'Tab', 'Tab', 'Enter']) await key(k)
  const events = dialog.locator('.event')
  assert.equal(await events.count(), 60)
  await visibleFocus('#detail .event')
  assert.ok(await events.nth(30).evaluate((el) => el === document.activeElement))
  const first = await events.nth(30).locator('time').textContent()
  const added = { ...turns[0], start: start - 55000, end: start, until: start }
  const more = await page.textContent('#more')
  await publish({ ...snapshot, history: [added, ...turns] })
  await page.waitForFunction((old) => document.querySelector('#more').textContent !== old, more)
  await visibleFocus('#detail .event')
  assert.equal(await page.textContent('#detail .event:focus time'), first)
  assert.ok(await events.nth(31).evaluate((el) => el === document.activeElement))
  await publish({ ...snapshot, history: [added, ...turns.filter((s) => s !== turns[30])] })
  await page.waitForFunction((old) => document.querySelector('#more').textContent === old, more)
  assert.ok(await dialog.evaluate((el) => el === document.activeElement))
  await key('Enter')
  assert.equal(await events.count(), 60)
  await key('Escape')
  await checkProfiles(page, change, load, member)
}

async function checkProfiles(page, change, load, member) {
  const card = page.locator('#tip.member-card')
  const jump = card.locator('.jump')
  const key = (name) => page.keyboard.press(name)
  const center = async (locator) => {
    const r = await locator.boundingBox()
    return [r.x + r.width / 2, r.y + r.height / 2]
  }
  const hover = async (target) => {
    // Closing the dialog can return keyboard focus to the previous member.
    await page.mouse.move(1, 1)
    await key('Escape')
    await card.waitFor({ state: 'hidden' })
    const point = await center(target)
    await page.mouse.move(...point)
    await card.waitFor()
    return point
  }
  const check = async (target) => {
    const geometry = await target.evaluate((button) => {
      const r = button.getBoundingClientRect()
      const box = document.querySelector('#tip').getBoundingClientRect()
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      const text = document.querySelector('#tipText')
      return {
        clear: box.bottom <= r.top || box.top >= r.bottom || box.left >= r.right,
        inside: box.top >= 5 && box.bottom <= innerHeight - 5 && box.left >= 5 && box.right <= innerWidth - 5,
        readable: text.clientHeight > 0 && text.scrollWidth <= text.clientWidth,
        hit: button.contains(hit),
        top: box.top,
        bottom: box.bottom,
        buttonY: r.top,
        coveredBy: hit?.className
      }
    })
    assert.ok(
      geometry.clear && geometry.inside && geometry.readable && geometry.hit,
      JSON.stringify(geometry)
    )
  }
  await page.clock.setFixedTime(new Date(now))
  for (const full of [false, true]) {
    const profile = { ...data.bots[0], name: full ? name : 'Demo', specialty: full ? title.repeat(3) : '' }
    await load([], 9, 98, {
      bots: [profile],
      groups: [{ ...data.groups[0], name: 'Test' }],
      unreadReplies: [],
      warnings: []
    })
    for (const locale of Object.keys(dictionaries)) {
      for (const [width, height] of [
        [280, 500],
        [320, 700],
        [360, 500],
        [1440, 700]
      ]) {
        await page.setViewportSize({ width, height })
        await change(locale, full ? 'light' : 'dark')
        const point = await hover(member)
        await check(member)
        assert.equal(await card.locator('strong').textContent(), profile.name)
        if (full) {
          const role = card.locator('.profile-role')
          assert.equal(await role.textContent(), profile.specialty)
          assert.ok(await role.evaluate((el) => el.scrollHeight <= el.clientHeight + 1))
          await page.mouse.move(...(await center(card)))
          await page.mouse.wheel(0, 10000)
          await page.waitForFunction(() => {
            const el = document.querySelector('#tip.member-card .jump')
            const r = el?.getBoundingClientRect()
            return r && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
          })
          await page.mouse.move(...point)
          await check(member)
        }
        await page.mouse.click(...point)
        assert.equal(await page.textContent('dialog[open] .name'), profile.name)
        await key('Escape')
      }
    }
  }
  await page.mouse.move(1, 1)
  await page.setViewportSize({ width: 280, height: 500 })
  await page.focus('#nyRowBtn')
  for (let i = 0; i < 12 && !(await member.evaluate((el) => el === document.activeElement)); i++)
    await key('Tab')
  assert.ok(await member.evaluate((el) => el === document.activeElement))
  await card.waitFor()
  await key('Tab')
  assert.ok(await card.locator('#tipText:focus').count())
  await key('End')
  await key('Tab')
  assert.ok(await jump.evaluate((el) => el === document.activeElement))
  await check(member)
  await key('Enter')
  assert.deepEqual(await page.evaluate(() => window.mock.jump), { kind: 'bot', botId: bot })
  await key('Escape')
  assert.ok(await member.evaluate((el) => el === document.activeElement))
  await key('Enter')
  assert.equal(await page.textContent('dialog[open] .name'), name)
  await key('Escape')

  // Keep both extreme rows reachable in a full chart, including a remote
  // member whose card has no Open window action.
  const bots = Array.from({ length: 11 }, (_, i) => ({
    ...data.bots[1],
    id: 'peer/' + i,
    name: 'Demo ' + i,
    specialty: title.repeat(3)
  }))
  await page.setViewportSize({ width: 320, height: 700 })
  await load([], 0, 0, { bots, groups: [], warnings: [], unreadReplies: [] })
  const rows = page.locator('button.member')
  assert.equal(await rows.count(), bots.length)
  for (const row of [rows.first(), rows.last()]) {
    const point = await hover(row)
    await check(row)
    const r = await card.boundingBox()
    if (point[1] < 350) assert.ok(r.y > point[1])
    else assert.ok(r.y + r.height < point[1])
    const label = await row.locator('span').textContent()
    await page.mouse.click(...point)
    assert.equal(await page.textContent('dialog[open] .name'), label)
    await key('Escape')
  }
  await page.mouse.move(1, 1)
  await page.focus('#zoom')
  await key('Tab')
  await card.waitFor()
  await key('Tab')
  assert.ok(await card.locator('#tipText:focus').count())
  await key('Tab')
  assert.ok(await rows.first().evaluate((el) => el === document.activeElement))
  assert.ok(await page.isHidden('#tip'))
}

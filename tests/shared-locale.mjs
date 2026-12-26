import assert from 'node:assert/strict'
import { start } from '../src/worker.ts'
import { dictionaries } from '../src/i18n.ts'

// Two independent Chromium frames, a single real worker, synthetic host and ledger.
export async function checkSharedLocale(createView, url) {
  const frames = new Set(),
    posts = [],
    trace = [],
    requests = []
  const handlers = new Map(),
    storage = new Map()
  const disposable = { dispose() {} }
  let now = Date.now(),
    openBoard,
    bar,
    target,
    observations = 0,
    delayResponse
  const sample = { roster: [], members: [], turns: [], page: { hosts: ['local'], rows: [], omitted: [] } }
  // Inspect every status write AND sample after every snapshot, including those
  // that were coalesced. Probe all three command outcomes without opening Orca.
  const record = async () => {
    const results = []
    for (target of ['editor', 'sidebar', 'neither']) results.push(await openBoard())
    trace.push([bar.text, bar.tooltip, ...results])
    observations++
  }
  const activate = () =>
    start(
      {
        storage: { get: async (key) => storage.get(key) ?? null, set: async (key, v) => storage.set(key, v) },
        events: { on: () => disposable },
        host: {
          async call(name, args) {
            assert.equal(name, 'statusBar.update')
            bar = args
            await record()
          }
        },
        panels: {
          handle(name, cb) {
            handlers.set(name, cb)
            return disposable
          },
          post(name, value) {
            posts.push([name, value])
          }
        },
        commands: {
          register(name, cb) {
            assert.equal(name, 'openBoard')
            openBoard = cb
            return disposable
          }
        }
      },
      async () => sample,
      () => now,
      0,
      undefined,
      undefined,
      undefined,
      {},
      {
        getFile: async () => 'board',
        open: async (_, sidebar) => target === (sidebar ? 'sidebar' : 'editor')
      }
    )
  async function open(locale, editor = false) {
    const view = await createView({ shared: true, locale, editor })
    frames.add(view)
    await view.exposeFunction('workerSnapshot', async (opts) => {
      requests.push(opts)
      const snapshot = await handlers.get('attendance.snapshot')(opts)
      await record()
      if (delayResponse?.view === view) {
        const gate = delayResponse
        delayResponse = undefined
        gate.sent.resolve()
        await gate.release.promise
      }
      return snapshot
    })
    await view.goto(url)
    await view.waitForFunction(() => window.mock.response !== undefined)
    await view.evaluate(async () => {
      await window.mock.response
    })
    assert.equal(await view.evaluate(() => document.hidden), false)
    assert.equal(await view.evaluate(() => !!window.mock.editorAttached), editor)
    return view
  }
  async function close(view) {
    frames.delete(view)
    await view.close()
  }
  async function change(view, locale) {
    await view.evaluate(async (locale) => {
      window.mock.locale = locale
      window.mock.theme({})
      await window.mock.response
    }, locale)
    await deliver()
  }
  async function hide(view, hidden) {
    await view.evaluate(async (hidden) => {
      if (hidden) Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      else delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
      await window.mock.response
    }, hidden)
  }
  async function deliver(order = [...frames]) {
    for (const event of posts.splice(0)) {
      for (const view of order) {
        await view.evaluate(async ([name, value]) => {
          window.mock.events[name]?.(value)
          await window.mock.response
        }, event)
      }
    }
  }
  function expect(locale, label) {
    const dict = dictionaries[locale]
    assert.ok(trace.length)
    const seen = trace.splice(0)
    const wrong = seen.filter(
      ([text, tip, command, fallback, failed]) =>
        text !== dict.dashboard + ' · ' + dict.activeShort.replace('{count}', '0') ||
        !tip.startsWith(dict.openBoard) ||
        command !== dict.opened ||
        fallback !== dict.sidebarRequested ||
        failed !== dict.openFailed
    )
    assert.deepEqual(wrong, [], label + ' ' + JSON.stringify(seen.map(([text, , cmd]) => [text, cmd])))
  }
  async function rounds(locale) {
    for (let i = 0; i < 3; i++) {
      now += 31000
      const n = requests.length
      await handlers.get('attendance.refresh')()
      assert.equal(posts.filter(([name]) => name === 'attendance.update').length, 1)
      const order = [...frames]
      await deliver(i % 2 ? order : order.reverse())
      assert.deepEqual(
        requests.slice(n).map((o) => o.open),
        [false, false]
      )
    }
    expect(locale, 'three updates')
  }

  let stop = activate()
  try {
    await handlers.get('attendance.read')()
    expect('en', 'worker startup')
    posts.length = 0
    const side = await open('zh-CN')
    const old = await open('zh-CN', true)
    const stale = requests.slice()
    await deliver()
    expect('zh-Hans', 'initial frames')
    await close(old)
    const editor = await open('en-GB', true)
    assert.equal(await side.title(), dictionaries['zh-Hans'].title)
    assert.equal(await editor.title(), dictionaries.en.title)
    expect('en', 'reopened editor')
    // Do not rely on the old sidebar receiving the worker's relay.
    const delayed = posts.splice(0)
    await rounds('en')
    assert.equal(requests.at(-1).locale, 'zh-Hans')
    posts.push(...delayed)
    // Replay earlier opens and their broadcasts after the newer handshake.
    for (const req of stale.reverse()) {
      await handlers.get('attendance.snapshot')(req)
      await record()
      posts.push(['attendance.locale', { locale: req.locale, localeAt: req.localeAt }])
    }
    await deliver()
    await hide(side, true)
    await rounds('en')
    assert.equal(requests.at(-1).locale, undefined)
    await hide(side, false)
    expect('en', 'stale sidebar restored')

    // Genuine switch back, with a previous snapshot reply still in flight.
    const gate = (delayResponse = {
      view: editor,
      sent: Promise.withResolvers(),
      release: Promise.withResolvers()
    })
    await editor.evaluate(() => window.mock.events['attendance.update']())
    await gate.sent.promise
    expect('en', 'delayed snapshot')
    await change(editor, 'zh-CN')
    gate.release.resolve()
    await rounds('zh-Hans')
    await change(editor, 'en-GB')
    expect('en', 'switched again')
    await close(side)
    const sidebar = await open('zh-cmn-Hant-TW')
    await deliver()
    await rounds('zh-Hant')

    // A fresh worker is initially English. Even the stale editor must now be
    // able to restore the latest report before the new sidebar responds.
    await stop()
    stop = activate()
    await handlers.get('attendance.read')()
    expect('en', 'cold worker defaults')
    await deliver([editor, sidebar])
    expect('zh-Hant', 'restart')
    await rounds('zh-Hant')

    await close(editor)
    const late = await open(undefined, true)
    expect('zh-Hant', 'waiting for locale')
    await change(late, 'en-US')
    await rounds('en')
    await close(late)
    const rapid = await open('zh-CN', true)
    const prior = requests.at(-1)
    expect('zh-Hans', 'rapid reopen')
    await close(rapid)
    await open('en-US', true)
    await handlers.get('attendance.snapshot')(prior)
    await deliver()
    await rounds('en')
    assert.deepEqual([...storage.keys()], ['attendance.v1'])
    console.log(
      'PASS shared worker, sidebar and editor,',
      observations,
      'status checks and',
      observations * 3,
      'command results'
    )
  } finally {
    await stop()
    for (const view of frames) await close(view)
  }
}

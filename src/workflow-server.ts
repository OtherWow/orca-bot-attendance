import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import * as nodeModule from 'node:module'
import type { PluginRequestInput } from 'orca'
import type { WorkflowRevision } from './workflow-model.ts'

const host = '127.0.0.1'
const maxBody = 256 * 1024
const csp =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
const modules = new Set(['/workflow.ts', '/workflow-model.ts', '/model.ts', '/i18n.ts', '/locales.ts'])
const methods = [
  'attendance.workflowTarget',
  'attendance.workflowCatalog',
  'attendance.workflowCatalogPart',
  'attendance.avatar',
  'attendance.workflowGraph',
  'attendance.workflowMessage',
  'attendance.workflowDraft',
  'attendance.jump'
] as const
type Method = (typeof methods)[number]
type RequestArgs = { [K in Method]: [K, PluginRequestInput<K>] }[Method]
type Theme = 'light' | 'dark'

interface Transpiler {
  transformSync(source: string): string
}
type BunRuntime = { Transpiler?: new (options: { loader: 'ts' }) => Transpiler }

// Orca's Bun worker cannot link a named import of Node's type stripper.
export function createStripTs(
  Bun = (globalThis as { Bun?: BunRuntime }).Bun,
  node = nodeModule as { stripTypeScriptTypes?: (code: string) => string }
) {
  let transpiler: Transpiler | undefined
  return function stripTs(source: string): string {
    if (Bun?.Transpiler) {
      transpiler ??= new Bun.Transpiler({ loader: 'ts' })
      return transpiler.transformSync(source)
    }
    if (node.stripTypeScriptTypes) return node.stripTypeScriptTypes(source)
    throw Error('ts_transpiler_unavailable')
  }
}
const stripTs = createStripTs()

const token = () => randomBytes(32).toString('base64url')
function matches(actual: string, expected: string) {
  return (
    expected.length > 0 &&
    Buffer.byteLength(actual) === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  )
}

function bridge(locale: string) {
  return `(() => {
  const events = new EventSource('/api/events')
  const themes = new Set()
  window.orca = {
    locale: ${JSON.stringify(locale)},
    on(name, cb) {
      if (name === 'theme') themes.add(cb)
      return { dispose: () => themes.delete(cb) }
    },
    plugin: {
      async request(name, input) {
        const res = await fetch('/api/rpc', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Orca-Workflow': '1' },
          body: JSON.stringify({ name, input })
        })
        const data = await res.json()
        if (!res.ok || !data.ok) throw Error('request_failed')
        return data.output
      },
      on(name, cb) {
        const listener = event => cb(JSON.parse(event.data))
        if (name === 'attendance.workflowChanged') events.addEventListener('workflowChanged', listener)
        return { dispose: () => events.removeEventListener('workflowChanged', listener) }
      }
    }
  }
  events.addEventListener('state', event => {
    const { theme, locale } = JSON.parse(event.data)
    document.documentElement.classList.toggle('light', theme === 'light')
    window.orca.locale = locale
    for (const cb of themes) cb({ colorScheme: theme })
  })
})()`
}

function listen(server: Server, port: number) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function fail(res: ServerResponse, status: number) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end('{"ok":false,"error":"request_failed"}')
}

export function workflowServer(
  rpc: (...args: RequestArgs) => unknown,
  { port = 41937, idleMs = 15 * 60_000, clock = Date.now } = {}
) {
  const clients = new Set<ServerResponse>()
  const tickets: { value: string; expires: number }[] = []
  const cache = new Map<string, { mtimeMs: number; js: string }>()
  let server: Server | undefined
  let ready: Promise<void> | undefined
  let idle: NodeJS.Timeout | undefined
  let ping: NodeJS.Timeout | undefined
  let authority = '',
    sessionToken = ''
  let theme: Theme = 'dark',
    locale = 'en'

  function resetIdle() {
    clearTimeout(idle)
    if (server && !clients.size)
      idle = setTimeout(() => {
        if (!clients.size) dispose()
      }, idleMs).unref()
  }

  function dispose() {
    clearTimeout(idle)
    clearInterval(ping)
    tickets.length = 0
    cache.clear()
    for (const client of clients) client.end()
    clients.clear()
    if (server?.listening) {
      server.close()
      server.closeAllConnections?.()
    }
    server = undefined
    ready = undefined
    authority = sessionToken = ''
    theme = 'dark'
    locale = 'en'
  }

  async function start(http: Server) {
    try {
      await listen(http, port)
    } catch (err) {
      if (server !== http || !port || (err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err
      await listen(http, 0)
    }
    // A worker can be disposed and restarted while the bind is in flight.
    const addr = http.address()
    if (!addr || typeof addr === 'string' || server !== http) {
      http.close()
      throw Error('unavailable')
    }
    authority = host + ':' + addr.port
    sessionToken = token()
    ping = setInterval(() => {
      for (const client of clients) client.write(': ping\n\n')
    }, 25_000).unref()
    resetIdle()
  }

  function ensureRunning() {
    if (ready) {
      if (authority) resetIdle()
      return ready
    }
    const http = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      void handle(req, res).catch(() => fail(res, 500))
    })
    server = http
    ready = start(http).catch((err) => {
      if (server === http) dispose()
      throw err
    })
    return ready
  }

  function issueEntryUrl() {
    if (!authority) throw Error('unavailable')
    resetIdle()
    const value = token()
    if (tickets.length >= 16) tickets.shift()
    tickets.push({ value, expires: clock() + 60_000 })
    return 'http://' + authority + '/?ticket=' + value
  }

  const event = (name: string, value: unknown) =>
    'event: ' + name + '\ndata: ' + JSON.stringify(value) + '\n\n'
  function broadcast(message: string) {
    for (const client of clients) client.write(message)
  }
  function setAppearance(nextTheme = theme, nextLocale = locale) {
    // Locale is used as an HTML attribute as well as in the browser bridge.
    if (typeof nextLocale !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(nextLocale)) nextLocale = 'en'
    if (nextTheme === theme && nextLocale === locale) return
    theme = nextTheme === 'light' ? 'light' : 'dark'
    locale = nextLocale
    broadcast(event('state', { theme, locale }))
  }
  function subscribe(res: ServerResponse) {
    clients.add(res)
    resetIdle()
    res.on('close', () => {
      if (clients.delete(res)) resetIdle()
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' })
    res.write(event('state', { theme, locale }))
  }

  async function handleRpc(req: IncomingMessage, res: ServerResponse) {
    if (
      req.headers.origin !== 'http://' + authority ||
      req.headers['x-orca-workflow'] !== '1' ||
      !req.headers['content-type']?.startsWith('application/json')
    )
      return fail(res, 403)
    resetIdle()
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of req) {
      bytes += chunk.length
      if (bytes > maxBody) return fail(res, 413)
      chunks.push(chunk)
    }
    let data
    try {
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return fail(res, 400)
    }
    if (!methods.includes(data?.name)) return fail(res, 404)
    const output = await rpc(data.name, data.input)
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ ok: true, output }))
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!authority || req.headers.host !== authority) return fail(res, 403)
    const cookie = req.headers.cookie?.match(/(?:^|;\s*)orca_wf=([^;]*)/)?.[1] || ''
    const authorized = matches(cookie, sessionToken)
    // Match the raw request target. Never normalize a client path into an allowed file.
    const path = req.url || ''
    if (req.method === 'GET' && path.startsWith('/?ticket=')) {
      const value = path.slice('/?ticket='.length)
      const now = clock()
      const index = tickets.findIndex((t) => t.expires > now && matches(value, t.value))
      if (index >= 0) tickets.splice(index, 1)
      else if (!authorized) return fail(res, 403)
      resetIdle()
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': 'orca_wf=' + sessionToken + '; HttpOnly; SameSite=Strict; Path=/'
      })
      return res.end()
    }
    if (!authorized) return fail(res, 403)
    if (req.method === 'POST' && path === '/api/rpc') return handleRpc(req, res)
    if (req.method !== 'GET') return fail(res, 404)
    if (path === '/api/events') return subscribe(res)
    if (path === '/') {
      const html = await readFile(new URL('./workflow.html', import.meta.url), 'utf8')
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Content-Security-Policy', csp)
      return res.end(
        html
          .replace(
            '<html lang="en">',
            `<html lang="${locale}" data-surface="browser"${theme === 'light' ? ' class="light"' : ''}>`
          )
          .replace(
            '<script type="module" src="./workflow.ts"></script>',
            '<script src="/bridge.js"></script>\n    $&'
          )
      )
    }
    if (path === '/workflow.css') {
      res.setHeader('Content-Type', 'text/css; charset=utf-8')
      return res.end(await readFile(new URL('./workflow.css', import.meta.url)))
    }
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
    if (path === '/bridge.js') return res.end(bridge(locale))
    if (!modules.has(path)) return fail(res, 404)
    const file = new URL('.' + path, import.meta.url)
    const { mtimeMs } = await stat(file)
    let entry = cache.get(path)
    if (entry?.mtimeMs !== mtimeMs) {
      entry = { mtimeMs, js: stripTs(await readFile(file, 'utf8')) }
      cache.set(path, entry)
    }
    res.end(entry.js)
  }

  return {
    ensureRunning,
    issueEntryUrl,
    setAppearance,
    dispose,
    notifyChanged: (rev: WorkflowRevision) => broadcast(event('workflowChanged', rev))
  }
}

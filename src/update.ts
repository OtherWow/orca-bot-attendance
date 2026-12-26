import { message as msg, type Message } from './i18n.ts'
import { execFile } from 'node:child_process'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { childEnv, envGet, orcaPaths, pickPluginKey, pluginRoot, type InstalledPlugin } from './entry.ts'

export const VERSION = '1.6.0'
const repository = 'https://github.com/OtherWow/orca-bot-attendance'
const tagPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function readManifest(): { version?: string; repository?: string } {
  try {
    return JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')) ?? {}
  } catch {
    return {}
  }
}

function validVersion(value: unknown): value is string {
  return typeof value === 'string' && tagPattern.test('v' + value)
}

export function compareVersion(a: string, b: string) {
  const left = a.split('.')
  const right = b.split('.')
  for (let i = 0; i < 3; i++) {
    // Strict decimal components have no leading zeroes or precision limit.
    if (left[i].length !== right[i].length) return left[i].length > right[i].length ? 1 : -1
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1
  }
  return 0
}

export function latestSemverTag(tags: readonly unknown[]): string | null {
  let latest: string | null = null
  for (const tag of tags) {
    const name = tag && typeof tag === 'object' && 'name' in tag ? tag.name : tag
    if (typeof name !== 'string' || !tagPattern.test(name)) continue
    const version = name.slice(1)
    if (!latest || compareVersion(version, latest) > 0) latest = version
  }
  return latest
}

export function parseGitTags(output: string) {
  const tags: string[] = []
  for (const line of output.split(/\r?\n/)) {
    const name = /^[a-f\d]+\s+refs\/tags\/(\S+)$/i.exec(line)?.[1]
    if (name && tagPattern.test(name)) tags.push(name)
  }
  return tags
}

export function parseSmartHttpTags(body: string) {
  // Pkt-line lengths include the four hex digits and count bytes, even for UTF-8 refs.
  const bytes = Buffer.from(body)
  const tags: string[] = []
  let offset = 0
  while (offset + 4 <= bytes.length) {
    const header = bytes.toString('utf8', offset, offset + 4)
    const size = /^[0-9a-f]{4}$/i.test(header) ? parseInt(header, 16) : NaN
    if (size <= 2) {
      offset += 4 // flush, delimiter or response end
      continue
    }
    if (!Number.isFinite(size) || size < 4 || offset + size > bytes.length) {
      const newline = bytes.indexOf(10, offset)
      if (newline < 0) break
      offset = newline + 1
      continue
    }
    const line = bytes.toString('utf8', offset + 4, offset + size).split('\0', 1)[0]
    offset += size
    const name = /^(?:[a-f\d]{40}|[a-f\d]{64}) refs\/tags\/(\S+)\r?\n?$/i.exec(line)?.[1]
    if (name && tagPattern.test(name)) tags.push(name)
  }
  return tags
}

export function parseGithubRepo(value: unknown): string | null {
  if (typeof value !== 'string') return null
  // Match the raw path before URL normalization can hide dot segments or credentials.
  const match = /^https:\/\/github\.com\/([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)\/([a-z\d._-]+)\/?$/i.exec(value)
  if (!match || match[1].includes('--')) return null
  const repo = match[2].replace(/\.git$/i, '')
  if (!repo || repo === '.' || repo.includes('..') || repo.length > 100) return null
  return match[1] + '/' + repo
}

export function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#]+/i.test(value) || /[\s\\\x00-\x1f\x7f]/.test(value))
    return false
  try {
    const url = new URL(value)
    return !!url.hostname && !value.slice(8).split(/[/?#]/)[0].includes('@')
  } catch {
    return false
  }
}

export function isSafeGitRef(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9._/-]+$/.test(value) &&
    !value.startsWith('-') &&
    !value.includes('..')
  )
}

function executable(file: string) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export function resolveGit(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists = executable
) {
  const windows = platform === 'win32'
  const path = windows ? win32 : posix
  const dirs: string[] = []
  if (windows) {
    const programs = envGet(env, 'ProgramFiles') || 'C:\\Program Files'
    const local = envGet(env, 'LOCALAPPDATA')
    dirs.push(path.join(programs, 'Git', 'cmd'), path.join(programs, 'Git', 'bin'))
    if (local) dirs.push(path.join(local, 'Programs', 'Git', 'cmd'))
  } else dirs.push('/usr/bin', '/opt/homebrew/bin', '/usr/local/bin')
  dirs.push(...(envGet(env, 'PATH') || '').split(path.delimiter))
  for (const raw of dirs) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1')
    if (!path.isAbsolute(dir)) continue
    const file = path.join(dir, windows ? 'git.exe' : 'git')
    if (exists(file)) return file
  }
}

function gitEnv() {
  const env = childEnv()
  env.GIT_TERMINAL_PROMPT = '0'
  env.GCM_INTERACTIVE = 'Never'
  if (process.env.SSL_CERT_FILE) env.SSL_CERT_FILE = process.env.SSL_CERT_FILE
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY']) {
    for (const name of [key, key.toLowerCase()]) {
      if (process.env[name]) env[name] = process.env[name]
    }
  }
  return env
}

export type UpdatePhase =
  | 'check-source'
  | 'check-git'
  | 'install-update'
  | 'install-verify'
  | 'refresh-catalog'
  | 'retry-update'
  | 'done'

export type UpdateState = {
  stage: 'idle' | 'checking' | 'latest' | 'manual' | 'available' | 'installing' | 'updated' | 'failed'
  current: string
  version: string
  message: Message | string
  notes: Message | string
  phase?: UpdatePhase
  progress?: number
  startedAt?: number
  step?: Message | string
}

type OrcaResponse = {
  ok: boolean
  result?: { plugins?: InstalledPlugin[] }
  error?: { code?: string }
}
type Candidate = {
  pluginKey: string
  kind: 'marketplace' | 'git'
  marketplace?: NonNullable<InstalledPlugin['source']>['marketplace']
}
type Dependencies = {
  onChange?: (state: UpdateState) => void
  now?: () => number
  cli?: () => string
  git?: () => string | undefined
  fetch?: typeof fetch
  exec?: (
    file: string,
    args: string[],
    options: {
      env: NodeJS.ProcessEnv
      timeout: number
      maxBuffer: number
      windowsHide: boolean
      encoding: 'utf8'
    }
  ) => Promise<{ stdout: string }>
}

export function updater({
  onChange,
  now = Date.now,
  cli = () => orcaPaths().cli,
  git = resolveGit,
  fetch: get = globalThis.fetch,
  exec = promisify(execFile)
}: Dependencies = {}) {
  const manifest = readManifest()
  let current = validVersion(manifest.version) ? manifest.version : VERSION
  let state: UpdateState = { stage: 'idle', current, version: '', message: '', notes: '' }
  let candidate: Candidate | undefined

  function show(
    stage: UpdateState['stage'],
    message: Message | string,
    notes: Message | string = '',
    version = state.version,
    meta: Pick<UpdateState, 'phase' | 'progress' | 'step' | 'startedAt'> = {}
  ) {
    state = { stage, current, version, message, notes }
    if (meta.phase !== undefined) state.phase = meta.phase
    if (meta.progress !== undefined) state.progress = meta.progress
    if (meta.step !== undefined) state.step = meta.step
    if (meta.startedAt !== undefined) state.startedAt = meta.startedAt
    try {
      onChange?.(state)
    } catch {
      // A disconnected panel can still recover the latest snapshot via status.
    }
  }

  const run = (file: string, args: string[], timeout: number, env = childEnv()) =>
    exec(file, args, { env, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8' })

  async function orca(args: string[], timeout: number): Promise<OrcaResponse> {
    try {
      const { stdout } = await run(cli(), ['plugin', ...args, '--environment', 'local', '--json'], timeout)
      return JSON.parse(stdout)
    } catch (error) {
      // Orca also prints a structured error on non-zero exits (including consent requests).
      const stdout = (error as { stdout?: string })?.stdout
      if (stdout) {
        const response = JSON.parse(stdout)
        if (response?.ok === false) return response
      }
      throw error
    }
  }

  async function installedPlugins() {
    const response = await orca(['list'], 6500)
    const plugins = response.result?.plugins
    if (response.ok !== true || !Array.isArray(plugins)) throw Error('Plugin list unavailable')
    return plugins.filter((p) => typeof p?.pluginKey === 'string' && /^\w[\w.-]*$/.test(p.pluginKey))
  }

  function httpLookup(repo: string) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)])
    async function api() {
      const response = await get('https://api.github.com/repos/' + repo + '/tags?per_page=100', {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'orca-bot-attendance/' + current },
        signal
      })
      if (response.status !== 200) throw Error('GitHub tags unavailable')
      const tags = await response.json()
      const latest = Array.isArray(tags) && latestSemverTag(tags)
      if (!latest) throw Error('No stable tags')
      return latest
    }
    async function smartHttp() {
      const response = await get('https://github.com/' + repo + '.git/info/refs?service=git-upload-pack', {
        headers: { 'User-Agent': 'git/2.40.0' },
        signal
      })
      if (response.status !== 200) throw Error('Git refs unavailable')
      const latest = latestSemverTag(parseSmartHttpTags(await response.text()))
      if (!latest) throw Error('No stable tags')
      return latest
    }
    const cancel = () => controller.abort()
    const result = Promise.any([api(), smartHttp()])
      .catch(() => null)
      .finally(cancel)
    return { result, cancel }
  }

  async function gitVersion(repo: string, startedAt: number) {
    const file = git()
    if (!file) return null
    show('checking', msg('checking'), '', '', {
      phase: 'check-git',
      progress: 68,
      step: msg('gitQuery'),
      startedAt
    })
    const url = 'https://github.com/' + repo + '.git'
    const { stdout } = await run(file, ['ls-remote', '--tags', '--refs', url], 25_000, gitEnv())
    return latestSemverTag(parseGitTags(stdout))
  }

  async function check() {
    const startedAt = now()
    candidate = undefined
    show('checking', msg('checking'), '', '', {
      phase: 'check-source',
      progress: 35,
      step: msg('readSource'),
      startedAt
    })
    const defaultRepo = parseGithubRepo(manifest.repository || repository)
    const prefetch = defaultRepo ? httpLookup(defaultRepo) : null
    const plugins = await installedPlugins().catch(() => [])
    const key = pickPluginKey(plugins, pluginRoot)
    const installed = plugins.find((p) => p.pluginKey === key)
    const source = installed?.source
    const repo = parseGithubRepo(
      source?.authorRepository || installed?.repository || source?.url || manifest.repository || repository
    )
    const sameRepo = repo?.toLowerCase() === defaultRepo?.toLowerCase()
    if (!sameRepo) prefetch?.cancel()
    if (!repo) return show('failed', msg('noRepo'))
    // Defer the subprocess until we know which repository is actually installed.
    const lookup = sameRepo && prefetch ? prefetch : httpLookup(repo)
    const latest = (await lookup.result) ?? (await gitVersion(repo, startedAt))
    if (!latest) return show('failed', msg('noTags'))
    const order = compareVersion(current, latest)
    if (order >= 0) {
      const notes = order > 0 ? msg('ahead', { version: latest }) : ''
      return show('latest', msg('latestVersion'), notes, latest)
    }

    const message = msg('available', { version: latest })
    if (installed?.isDev || source?.kind === 'local-path') {
      return show('manual', message, msg('localUpdate', { key }), latest)
    }
    if (source?.kind === 'marketplace' || source?.kind === 'git') {
      candidate = { pluginKey: key, kind: source.kind, marketplace: source.marketplace }
      return show('available', message, msg('autoUpdate'), latest)
    }
    show('manual', message, msg('manualUpdate'), latest)
  }

  async function updateOnce(pluginKey: string, pass: 1 | 2, startedAt: number) {
    const response = await orca(['update', pluginKey], 120_000)
    if (response.ok !== true) {
      const code = response.error?.code
      if (code === 'approval_required' || code === 'approval_stale')
        return show('manual', msg('approval'), msg('approvalHint', { key: pluginKey }))
      if (code === 'git_auth_failed') return show('failed', msg('gitFailed'), msg('gitHint'))
      throw Error('Orca update failed')
    }

    // An accepted command may have installed an older catalog version or kept a pinned commit.
    show('installing', state.message, '', state.version, {
      phase: 'install-verify',
      progress: pass === 1 ? 45 : 92,
      step: pass === 1 ? msg('verify') : msg('verifyAfter'),
      startedAt
    })
    const plugins = await installedPlugins().catch(() => [])
    const after = plugins.find((p) => p.pluginKey === pluginKey)?.version
    if (!validVersion(after)) return show('manual', msg('unknownVersion'), msg('checkSettings'))
    return after
  }

  async function install({ pluginKey, kind, marketplace }: Candidate) {
    const startedAt = now()
    candidate = undefined
    const initial = current
    const latest = state.version
    show('installing', msg('installing'), '', latest, {
      phase: 'install-update',
      progress: 25,
      step: msg('fetchUpdate'),
      startedAt
    })
    let after = await updateOnce(pluginKey, 1, startedAt)
    if (!after) return

    const url = marketplace?.reference
    const ref = marketplace?.ref
    if (
      kind === 'marketplace' &&
      compareVersion(after, latest) < 0 &&
      isSafeHttpsUrl(url) &&
      (ref == null || isSafeGitRef(ref))
    ) {
      if (compareVersion(after, initial) > 0) current = after
      show('installing', msg('stale'), '', latest, {
        phase: 'refresh-catalog',
        progress: 60,
        step: msg('catalog'),
        startedAt
      })
      const args = ['catalog', 'add', url, ...(ref ? ['--ref', ref] : [])]
      const refresh = await orca(args, 120_000).catch(() => null)
      if (refresh?.ok !== true) {
        if (compareVersion(current, initial) > 0)
          return show('manual', msg('updated', { version: current }), msg('timeout', { version: latest }))
        return show('failed', msg('catalogFailed'), msg('catalogHint'))
      }
      show('installing', msg('retryUpdate'), '', latest, {
        phase: 'retry-update',
        progress: 80,
        step: msg('retryStep'),
        startedAt
      })
      after = await updateOnce(pluginKey, 2, startedAt)
      if (!after) return
    }

    current = after
    if (compareVersion(after, latest) >= 0)
      return show('updated', msg('reloading', { version: after }), '', after, {
        phase: 'done',
        progress: 100,
        step: msg('finished'),
        startedAt
      })
    if (compareVersion(after, initial) > 0)
      return show('manual', msg('updated', { version: after }), msg('lagHint', { version: latest }))
    if (kind === 'marketplace')
      return show('manual', msg('lag', { version: latest }), msg('marketHint', { version: after }))
    show('manual', msg('still', { version: after }), msg('pinned', { key: pluginKey }))
  }

  // Return a snapshot immediately so neither network nor CLI time counts against the panel IPC deadline.
  function request(action: 'check' | 'install' | 'status') {
    if (state.stage === 'checking' || state.stage === 'installing') return state
    if (action === 'check') {
      void check().catch(() => show('failed', msg('checkFailed')))
    } else if (action === 'install' && state.stage === 'available' && candidate) {
      void install(candidate).catch(() => show('failed', msg('installFailed')))
    }
    return state
  }

  return { request }
}

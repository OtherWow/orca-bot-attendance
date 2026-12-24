import { execFile } from 'node:child_process'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { childEnv, envGet, orcaPaths, pickPluginKey, pluginRoot, type InstalledPlugin } from './entry.ts'

export const VERSION = '1.5.6'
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
  message: string
  notes: string
  phase?: UpdatePhase
  progress?: number
  startedAt?: number
  step?: string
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
    message: string,
    notes = '',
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
    show('checking', '正在检查更新…', '', '', {
      phase: 'check-git',
      progress: 68,
      step: '网络接口受限，正在通过 Git 查询版本标签',
      startedAt
    })
    const url = 'https://github.com/' + repo + '.git'
    const { stdout } = await run(file, ['ls-remote', '--tags', '--refs', url], 25_000, gitEnv())
    return latestSemverTag(parseGitTags(stdout))
  }

  async function check() {
    const startedAt = now()
    candidate = undefined
    show('checking', '正在检查更新…', '', '', {
      phase: 'check-source',
      progress: 35,
      step: '正在读取本机插件信息并查询 GitHub 版本标签',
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
    if (!repo) return show('failed', '无法确认插件的 GitHub 仓库')
    // Defer the subprocess until we know which repository is actually installed.
    const lookup = sameRepo && prefetch ? prefetch : httpLookup(repo)
    const latest = (await lookup.result) ?? (await gitVersion(repo, startedAt))
    if (!latest) return show('failed', '无法获取 GitHub 版本标签，请稍后重试')
    const order = compareVersion(current, latest)
    if (order >= 0) {
      const notes = order > 0 ? '当前本地版本高于远端标签 v' + latest : ''
      return show('latest', '当前已是最新版本', notes, latest)
    }

    const message = '发现新版本 v' + latest
    if (installed?.isDev || source?.kind === 'local-path') {
      return show(
        'manual',
        message,
        '当前为本地目录安装，请拉取最新代码后在 Orca 重载或执行 orca plugin update ' + key,
        latest
      )
    }
    if (source?.kind === 'marketplace' || source?.kind === 'git') {
      candidate = { pluginKey: key, kind: source.kind, marketplace: source.marketplace }
      return show('available', message, '将通过 Orca 更新插件。如需重新授权，请在 Orca 中审核。', latest)
    }
    show('manual', message, '请在 Orca「设置 → 插件」中更新。', latest)
  }

  async function updateOnce(pluginKey: string, pass: 1 | 2, startedAt: number) {
    const response = await orca(['update', pluginKey], 120_000)
    if (response.ok !== true) {
      const code = response.error?.code
      if (code === 'approval_required' || code === 'approval_stale')
        return show(
          'manual',
          '新版本需要重新授权',
          '权限或入口有变化，请在 Orca「设置 → 插件」中审核更新，或在终端运行 orca plugin update ' + pluginKey
        )
      if (code === 'git_auth_failed')
        return show('failed', 'Git 凭据不可用，无法拉取更新', '请在终端确认 Git 认证状态后重试。')
      throw Error('Orca update failed')
    }

    // An accepted command may have installed an older catalog version or kept a pinned commit.
    show('installing', state.message, '', state.version, {
      phase: 'install-verify',
      progress: pass === 1 ? 45 : 92,
      step: pass === 1 ? '阶段 1 · 正在核验当前已安装版本' : '阶段 3 · 正在核验更新后的版本',
      startedAt
    })
    const plugins = await installedPlugins().catch(() => [])
    const after = plugins.find((p) => p.pluginKey === pluginKey)?.version
    if (!validVersion(after))
      return show('manual', '无法确认更新后的版本', '请在 Orca「设置 → 插件」中查看。')
    return after
  }

  async function install({ pluginKey, kind, marketplace }: Candidate) {
    const startedAt = now()
    candidate = undefined
    const initial = current
    const latest = state.version
    show('installing', '正在通过 Orca 安装更新…', '', latest, {
      phase: 'install-update',
      progress: 25,
      step: '阶段 1 · 正在调用 Orca 拉取并安装更新',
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
      show('installing', '本地市场目录较旧，正在自动刷新社区目录（约 30–60 秒）…', '', latest, {
        phase: 'refresh-catalog',
        progress: 60,
        step: '阶段 2 · 正在刷新 Orca 社区目录（约 30–60 秒）',
        startedAt
      })
      const args = ['catalog', 'add', url, ...(ref ? ['--ref', ref] : [])]
      const refresh = await orca(args, 120_000).catch(() => null)
      if (refresh?.ok !== true) {
        if (compareVersion(current, initial) > 0)
          return show(
            'manual',
            '已更新至 v' + current,
            '刷新 Orca 社区目录超时或失败，暂未同步至 v' + latest + '，请稍后重试。'
          )
        return show(
          'failed',
          '刷新 Orca 社区目录失败或超时',
          '目录仓库较大，请检查网络或代理后重试，或在 Orca「插件」页点击刷新后再更新。'
        )
      }
      show('installing', '目录已刷新，正在通过 Orca 安装更新…', '', latest, {
        phase: 'retry-update',
        progress: 80,
        step: '阶段 3 · 目录已刷新，正在重新安装更新',
        startedAt
      })
      after = await updateOnce(pluginKey, 2, startedAt)
      if (!after) return
    }

    current = after
    if (compareVersion(after, latest) >= 0)
      return show('updated', '已更新至 v' + after + '，等待面板重新加载', '', after, {
        phase: 'done',
        progress: 100,
        step: '更新已完成，等待 Orca 重载面板',
        startedAt
      })
    if (compareVersion(after, initial) > 0)
      return show(
        'manual',
        '已更新至 v' + after,
        'GitHub 最新为 v' + latest + '，Orca 社区市场索引通常在 30 分钟内同步，请稍后再检查。'
      )
    if (kind === 'marketplace')
      return show(
        'manual',
        '社区市场暂未同步至 v' + latest,
        '当前市场最新仍为 v' +
          after +
          '（通常 30 分钟内同步）。可稍后重试，或在 Orca「添加插件 → 从 Git URL 添加」直接安装最新标签。'
      )
    show(
      'manual',
      '当前版本仍为 v' + after,
      '当前安装可能固定在特定提交或分支，请在 Orca「设置 → 插件」检查来源或运行 orca plugin update ' +
        pluginKey
    )
  }

  // Return a snapshot immediately so neither network nor CLI time counts against the panel IPC deadline.
  function request(action: 'check' | 'install' | 'status') {
    if (state.stage === 'checking' || state.stage === 'installing') return state
    if (action === 'check') {
      void check().catch(() => show('failed', '检查更新失败，请检查网络后重试'))
    } else if (action === 'install' && state.stage === 'available' && candidate) {
      void install(candidate).catch(() => show('failed', '更新失败，请稍后重试或在 Orca 插件页手动更新'))
    }
    return state
  }

  return { request }
}

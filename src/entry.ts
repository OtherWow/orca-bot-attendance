import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { lstat, mkdir, writeFile, readdir } from 'node:fs/promises'

const orcaRequirement =
  '=anchor apple generic and identifier "com.stablyai.orca" and certificate leaf[subject.OU] = "6CX3WHS9HZ"'
const launchServices =
  'ObjC.import("AppKit"); var a = $.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier("com.stablyai.orca"); var o = []; for (var i = 0; i < a.count; i++) o.push(ObjC.unwrap(a.objectAtIndex(i).path)); o.join("\\n")'
const cliName = 'Contents/Resources/bin/orca'
type OrcaPaths = { app: string; cli: string }
type Discovery = {
  env?: NodeJS.ProcessEnv
  home?: string
  hosts?: string[]
  applications?: string[]
  links?: string[]
  run?: typeof probe
}

function probe(file: string, args: string[]) {
  const p = spawnSync(file, args, {
    env: { HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 4194304,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  if (!p.error && p.status === 0) return p.stdout.trimEnd()
}

function real(file: string) {
  try {
    return fs.realpathSync.native(file)
  } catch {
    return ''
  }
}

export function orcaFromPath(file: string) {
  // argv[1] can be a virtual path inside app.asar.
  for (let dir = real(file) || path.resolve(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (dir.endsWith('.app') && fs.existsSync(path.join(dir, cliName))) return dir
  }
}

export function resolveJq(env = process.env) {
  const dirs = ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin', ...(env.PATH?.split(':') || [])]
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue
    const file = path.join(dir, 'jq')
    try {
      if (!fs.statSync(file).isFile()) continue
      fs.accessSync(file, fs.constants.X_OK)
      return file
    } catch {
      // Missing or inaccessible. Try the next location.
    }
  }
}

export function jqPath() {
  const file = resolveJq()
  if (!file) throw Error('未找到可执行的 jq，请先安装 jq。')
  return file
}

function ignored(dir: string) {
  return /\/(?:\.Trash|\.Trashes|Contents|daemon-host)\//.test(dir)
}

function executable(app: string, file: string) {
  try {
    const target = real(file)
    if (!target.startsWith(app + '/') || !fs.statSync(target).isFile()) return false
    fs.accessSync(target, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function verifyOrcaApp(
  candidate: string,
  { run = probe }: Discovery = {},
  seen = new Set<string>(),
  host = false
): OrcaPaths | undefined {
  if (ignored(candidate)) return
  const app = real(candidate)
  if (!app.endsWith('.app') || ignored(app) || seen.has(app)) return
  seen.add(app)
  const signedApp = (dir: string) =>
    run('/usr/bin/codesign', ['--verify', '--no-strict', '--requirement', orcaRequirement, dir]) !== undefined
  try {
    const cli = path.join(app, cliName)
    if (!fs.statSync(app).isDirectory() || !executable(app, cli)) return
    const plist = path.join(app, 'Contents/Info.plist')
    if (!real(plist).startsWith(app + '/') || !fs.statSync(plist).isFile()) return
    if (host) {
      // Only the running plugin host can take this path. Overrides always need a signature.
      const xml = fs.readFileSync(plist, 'utf8')
      if (!/<key>CFBundleIdentifier<\/key>\s*<string>com\.stablyai\.orca<\/string>/.test(xml)) return
    } else if (!signedApp(app)) return
    return { app, cli }
  } catch {
    // Inaccessible or incomplete bundle. Continue to the next distinct candidate.
  }
}

function* scan(dir: string, descend = true): Generator<string> {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name)
    if (/orca.*\.app$/i.test(entry.name)) yield file
    else if (descend && entry.isDirectory() && !entry.name.endsWith('.app')) yield* scan(file, false)
  }
}

function* candidates({
  env = process.env,
  home = homedir(),
  run = probe,
  applications = ['/Applications', path.join(home, 'Applications')],
  links = ['/usr/local/bin/orca', '/opt/homebrew/bin/orca', path.join(home, '.local/bin/orca')]
}: Discovery) {
  const data = env.ORCA_USER_DATA_PATH || path.join(home, 'Library/Application Support/orca')
  try {
    const { pid } = JSON.parse(fs.readFileSync(path.join(data, 'orca-runtime.json'), 'utf8'))
    if (Number.isSafeInteger(pid) && pid > 0) {
      const command = run('/bin/ps', ['-p', String(pid), '-o', 'comm='])?.trim()
      if (command?.startsWith('/')) yield orcaFromPath(command)
    }
  } catch {
    /* Runtime metadata is optional. */
  }
  const uid = process.getuid?.()
  for (const line of (run('/bin/ps', ['-axo', 'uid=,comm=']) || '').split('\n')) {
    const row = /^\s*(\d+)\s+(\/.*\.app)\/Contents\/MacOS\/Orca$/.exec(line)
    if (row && Number(row[1]) === uid) yield row[2]
  }
  for (const dir of applications) yield path.join(dir, 'Orca.app')
  for (const dir of env.PATH?.split(':') || []) {
    const file = path.join(dir, 'orca')
    try {
      fs.accessSync(file, fs.constants.X_OK)
      if (!fs.statSync(file).isFile()) continue
    } catch {
      continue
    }
    yield orcaFromPath(file)
    break
  }
  for (const file of links) if (real(file)) yield orcaFromPath(file)
  for (const dir of applications) yield* scan(dir)
  for (const dir of ['Downloads', 'Desktop']) yield* scan(path.join(home, dir), false)
  yield* (run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', launchServices]) || '').split('\n')
  yield* (run('/usr/bin/mdfind', ["kMDItemCFBundleIdentifier == 'com.stablyai.orca'"]) || '').split('\n')
}

export function findOrcaApp(options: Discovery = {}): OrcaPaths {
  const override = (options.env || process.env).ORCA_APP
  if (override) {
    const result = verifyOrcaApp(override, options)
    if (!result) throw Error('指定的 Orca 路径不可用或签名校验未通过。')
    return result
  }
  const seen = new Set<string>()
  for (const file of options.hosts || [process.argv[1], process.execPath]) {
    const dir = file && orcaFromPath(file)
    const result = dir && verifyOrcaApp(dir, options, seen, true)
    if (result) return result
  }
  for (const dir of candidates(options)) {
    const result = dir && verifyOrcaApp(dir, options, seen)
    if (result) return result
  }
  throw Error('未找到可用的 Orca，请先安装并打开 Orca，或设置 ORCA_APP 指定应用路径后重试。')
}

let cachedOrca: { override?: string; paths: OrcaPaths } | undefined
export function orcaPaths() {
  const override = process.env.ORCA_APP
  if (!cachedOrca || cachedOrca.override !== override) cachedOrca = { override, paths: findOrcaApp() }
  return cachedOrca.paths
}

const title = 'Bot 工作面板'
const file = title + '.bot-attendance-orca'
// Only a real user command may create this empty document. Never place the
// ledger, installation or user project inside the workspace exposed to Orca.
export async function boardFile(parent: string) {
  const dir = path.join(parent, title)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const d = await lstat(dir)
  if (!d.isDirectory() || d.isSymbolicLink()) throw new Error('unsafe folder')
  const entries = await readdir(dir)
  if (entries.some((name) => name !== file && name !== '.DS_Store')) throw new Error('occupied folder')
  const target = path.join(dir, file)
  if (!entries.includes(file)) await writeFile(target, '', { flag: 'wx', mode: 0o600 })
  const stat = await lstat(target)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 0) throw new Error('unsafe document')
  return target
}

type InstalledPlugin = {
  pluginKey: string
  source?: { reference?: string }
  status?: string
  panels?: { id: string }[]
  customEditors?: { id: string }[]
}

const suffix = '.bot-attendance'
export function pickPluginKey(plugins: readonly InstalledPlugin[], pluginRoot: string): string {
  const folder = path.basename(pluginRoot)
  const matches = plugins.filter(
    (p) =>
      p.pluginKey.endsWith(suffix) ||
      (p.panels?.some((panel) => panel.id === 'bot-attendance') &&
        p.customEditors?.some((editor) => editor.id === 'attendance-board'))
  )
  const exact =
    matches.find((p) => p.source?.reference === pluginRoot) ?? matches.find((p) => p.pluginKey === folder)
  if (exact) return exact.pluginKey

  const named = matches.filter((p) => p.pluginKey.endsWith(suffix))
  const candidates = named.length ? named : matches
  const running = candidates.find((p) => p.status === 'running')
  if (running) return running.pluginKey
  if (candidates.length === 1) return candidates[0].pluginKey
  return folder.endsWith(suffix) ? folder : 'local' + suffix
}

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const exec = promisify(execFile)
async function pluginCommand(...args: string[]) {
  const { stdout } = await exec(orcaPaths().cli, ['plugin', ...args, '--environment', 'local', '--json'], {
    env: { HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8' },
    timeout: 6500,
    maxBuffer: 4 * 1024 * 1024
  })
  const response = JSON.parse(stdout)
  if (response?.ok !== true) throw Error('Orca command failed')
  return response.result
}

let cachedPluginKey: string | undefined
export async function resolvePluginKey() {
  if (cachedPluginKey) return cachedPluginKey
  try {
    const { plugins } = await pluginCommand('list')
    cachedPluginKey = pickPluginKey(plugins, pluginRoot)
    return cachedPluginKey
  } catch {
    // Retry discovery on the next invocation if the host was unavailable.
    return pickPluginKey([], pluginRoot)
  }
}

export async function openInOrca(target: string, sidebar = false) {
  const key = await resolvePluginKey()
  try {
    await pluginCommand('open', key, ...(sidebar ? ['--panel', 'bot-attendance'] : ['--editor', target]))
    return true
  } catch {
    cachedPluginKey = undefined
    return false
  }
}

export function openCommand(
  getFile = () => boardFile(path.join(homedir(), 'Library', 'Application Support')),
  open = openInOrca
) {
  let opening: Promise<string> | undefined
  async function launch() {
    try {
      if (await open(await getFile())) return '已打开 Bot 工作面板'
    } catch {
      /* Never overwrite a conflicting local directory. */
    }
    const fallback = '请在普通工作区点标签栏 ＋，选择「Bot 工作面板 · 时间条」'
    if (await open('', true).catch(() => false)) return '已请求侧栏。若群聊隐藏侧栏，' + fallback
    return '未能打开独立工作区。' + fallback
  }
  return () =>
    opening ??
    (opening = launch().finally(() => {
      opening = undefined
    }))
}

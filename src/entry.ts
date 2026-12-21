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
const macCliName = 'Contents/Resources/bin/orca'
const winCliName = path.join('resources', 'bin', 'orca.exe')
const winExeName = 'Orca.exe'
const winUpdateYml = path.join('resources', 'app-update.yml')
const trustedWinPublishers = new Set([
  'SignPath Foundation',
  'Lovecast Inc. d/b/a Stably AI',
  'Lovecast Inc.',
  'Stably AI'
])

const trimSpace = (s: string) => s.replace(/^ +| +$/g, '')

function decodeRdnValue(rawVal: string): string | null {
  if (!rawVal) return null
  if (rawVal.startsWith('"')) {
    if (rawVal.length < 2 || !rawVal.endsWith('"')) return null
    let out = ''
    for (let i = 1; i < rawVal.length - 1; i++) {
      const ch = rawVal[i]
      if (ch === '"') {
        if (i + 1 < rawVal.length - 1 && rawVal[i + 1] === '"') {
          out += '"'
          i++
        } else {
          return null
        }
      } else {
        out += ch
      }
    }
    return out
  }
  for (let i = 0; i < rawVal.length; i++) {
    const ch = rawVal[i]
    if (ch === '"' || ch === '+' || ch === ';' || ch === '\r' || ch === '\n') return null
  }
  return rawVal
}

export function isTrustedWinPublisher(subject: string): boolean {
  if (typeof subject !== 'string' || !trimSpace(subject)) return false
  const parts: string[] = []
  let start = 0
  let inQuote = false
  for (let i = 0; i < subject.length; i++) {
    const ch = subject[i]
    if (inQuote) {
      if (ch === '"') {
        if (subject[i + 1] === '"') i++
        else inQuote = false
      }
      continue
    }
    if (ch === '"') {
      inQuote = true
    } else if (ch === ',') {
      parts.push(subject.slice(start, i))
      start = i + 1
    }
  }
  if (inQuote) return false
  parts.push(subject.slice(start))

  const cns: string[] = []
  for (const part of parts) {
    const trimmed = trimSpace(part)
    if (!trimmed) return false
    const eq = trimmed.indexOf('=')
    if (eq <= 0) return false
    const attr = trimSpace(trimmed.slice(0, eq)).toUpperCase()
    const rawVal = trimSpace(trimmed.slice(eq + 1))
    if (!/^[A-Z0-9._-]+$/.test(attr) || !rawVal) return false
    const val = decodeRdnValue(rawVal)
    if (val === null) return false
    if (attr === 'CN' || attr === '2.5.4.3' || attr === 'OID.2.5.4.3') cns.push(val)
  }
  return cns.length === 1 && trustedWinPublishers.has(cns[0])
}
const psSigScript =
  '$f=@($env:ORCA_VERIFY_EXE,$env:ORCA_VERIFY_CLI);$r=foreach($p in $f){$s=Get-AuthenticodeSignature -LiteralPath $p;[PSCustomObject]@{Status=[string]$s.Status;Subject=[string]$s.SignerCertificate.Subject}};ConvertTo-Json -InputObject $r -Compress'
const psPidPathScript =
  '$p=Get-CimInstance Win32_Process -Filter ("ProcessId="+[int]$env:ORCA_RUNTIME_PID) -ErrorAction SilentlyContinue;if($p -and $p.ExecutablePath){$p.ExecutablePath}'
const psOrcaProcsScript =
  '$u=$env:USERNAME;if(-not $u){exit 0};$procs=Get-CimInstance Win32_Process -Filter "Name=\'Orca.exe\'" -ErrorAction SilentlyContinue;foreach($p in $procs){if(-not $p.ExecutablePath){continue};try{$o=Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction Stop;if($o.ReturnValue -ne 0 -or -not $o.User -or ($o.User -ine $u)){continue}}catch{continue};$p.ExecutablePath}'

type OrcaPaths = { app: string; cli: string }
export type ProbeFn = (file: string, args: string[], extraEnv?: Record<string, string>) => string | undefined
export type Discovery = {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  hosts?: string[]
  applications?: string[]
  links?: string[]
  run?: ProbeFn
}

export function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name]
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

export function orcaDataDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform
): string {
  const override = envGet(env, 'ORCA_USER_DATA_PATH')
  if (override) return override
  if (platform === 'win32') {
    const appData = envGet(env, 'APPDATA') || path.win32.join(home, 'AppData', 'Roaming')
    return path.win32.join(appData, 'orca')
  }
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support', 'orca')
  }
  const xdg = envGet(env, 'XDG_CONFIG_HOME') || path.posix.join(home, '.config')
  return path.posix.join(xdg, 'orca')
}

export function boardParentDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    return envGet(env, 'APPDATA') || path.win32.join(home, 'AppData', 'Roaming')
  }
  if (platform === 'darwin') {
    return path.posix.join(home, 'Library', 'Application Support')
  }
  return envGet(env, 'XDG_DATA_HOME') || path.posix.join(home, '.local', 'share')
}

export function childEnv(
  platform: NodeJS.Platform = process.platform,
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  if (platform === 'win32') {
    const sysRoot = envGet(sourceEnv, 'SystemRoot') || envGet(sourceEnv, 'WINDIR') || 'C:\\Windows'
    const out: NodeJS.ProcessEnv = {
      SystemRoot: sysRoot,
      WINDIR: envGet(sourceEnv, 'WINDIR') || sysRoot,
      PATH: `${sysRoot}\\System32;${sysRoot}`
    }
    for (const key of [
      'ComSpec',
      'USERPROFILE',
      'HOMEDRIVE',
      'HOMEPATH',
      'APPDATA',
      'LOCALAPPDATA',
      'TEMP',
      'TMP',
      'ORCA_USER_DATA_PATH',
      'ORCA_PROFILE_ID'
    ]) {
      const value = envGet(sourceEnv, key)
      if (value) out[key] = value
    }
    return out
  }
  const out: NodeJS.ProcessEnv = {
    HOME: sourceEnv.HOME || homedir(),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LC_ALL: 'en_US.UTF-8',
    LANG: 'en_US.UTF-8'
  }
  const override = envGet(sourceEnv, 'ORCA_USER_DATA_PATH')
  if (override) out.ORCA_USER_DATA_PATH = override
  const profileId = envGet(sourceEnv, 'ORCA_PROFILE_ID')
  if (profileId) out.ORCA_PROFILE_ID = profileId
  return out
}

function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  const sysRoot = envGet(env, 'SystemRoot') || envGet(env, 'WINDIR') || 'C:\\Windows'
  return path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function probe(file: string, args: string[], extraEnv?: Record<string, string>) {
  const baseEnv = childEnv()
  if (process.platform === 'win32') {
    const user = envGet(process.env, 'USERNAME')
    if (user) baseEnv.USERNAME = user
  }
  const p = spawnSync(file, args, {
    env: extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 4194304,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true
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

export function orcaFromPath(file: string, platform: NodeJS.Platform = process.platform) {
  // argv[1] can be a virtual path inside app.asar.
  for (let dir = real(file) || path.resolve(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (platform === 'win32') {
      if (fs.existsSync(path.join(dir, winExeName)) && fs.existsSync(path.join(dir, winCliName))) return dir
    } else {
      if (dir.endsWith('.app') && fs.existsSync(path.join(dir, macCliName))) return dir
    }
  }
}

function ignored(dir: string) {
  const norm = dir.replaceAll('\\', '/')
  return /(?:^|\/)(?:\.Trash|\.Trashes|\$Recycle\.Bin|Contents|daemon-host|daemon-host-profiles)(?:\/|$)/i.test(
    norm
  )
}

function isInside(parent: string, target: string, platform: NodeJS.Platform) {
  if (!parent || !target) return false
  const base = platform === 'win32' ? parent.toLowerCase() : parent
  const child = platform === 'win32' ? target.toLowerCase() : target
  const rel = path.relative(base, child)
  return (
    Boolean(rel) &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !path.isAbsolute(rel)
  )
}

function executable(app: string, file: string, platform: NodeJS.Platform = process.platform) {
  try {
    const base = real(app)
    const target = real(file)
    if (!isInside(base, target, platform) || !fs.statSync(target).isFile()) return false
    if (platform === 'win32') return target.toLowerCase().endsWith('.exe')
    fs.accessSync(target, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function verifyWindowsSignature(
  exe: string,
  cli: string,
  run: ProbeFn,
  env: NodeJS.ProcessEnv
): boolean {
  const raw = run(
    powershellPath(env),
    ['-NoProfile', '-NonInteractive', '-Command', psSigScript],
    { ORCA_VERIFY_EXE: exe, ORCA_VERIFY_CLI: cli }
  )
  if (!raw) return false
  try {
    const parsed = JSON.parse(raw)
    const list = Array.isArray(parsed) ? parsed : [parsed]
    if (list.length !== 2) return false
    return list.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        item.Status === 'Valid' &&
        typeof item.Subject === 'string' &&
        isTrustedWinPublisher(item.Subject)
    )
  } catch {
    return false
  }
}

function verifyOrcaApp(
  candidate: string,
  options: Discovery = {},
  seen = new Set<string>(),
  host = false
): OrcaPaths | undefined {
  const { run = probe, env = process.env, platform = process.platform } = options
  if (!candidate || ignored(candidate)) return

  if (platform === 'win32') {
    let dirCandidate = candidate
    try {
      if (dirCandidate.toLowerCase().endsWith('.exe') && fs.statSync(dirCandidate).isFile()) {
        dirCandidate = path.dirname(dirCandidate)
      }
    } catch {
      return
    }
    const app = real(dirCandidate)
    if (!app || ignored(app)) return
    const key = app.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    try {
      if (!fs.statSync(app).isDirectory()) return
      const exe = path.join(app, winExeName)
      const cli = path.join(app, winCliName)
      if (!executable(app, exe, 'win32') || !executable(app, cli, 'win32')) return
      const ymlPath = path.join(app, winUpdateYml)
      const ymlReal = real(ymlPath)
      if (!isInside(app, ymlReal, 'win32') || !fs.statSync(ymlReal).isFile()) return
      const yml = fs.readFileSync(ymlReal, 'utf8')
      if (!/^\s*owner:\s*stablyai\s*$/m.test(yml) || !/^\s*repo:\s*orca\s*$/m.test(yml)) return
      if (!host && !verifyWindowsSignature(real(exe), real(cli), run, env)) return
      return { app, cli }
    } catch {
      return
    }
  }

  const app = real(candidate)
  if (!app.endsWith('.app') || ignored(app) || seen.has(app)) return
  seen.add(app)
  const signedApp = (dir: string) =>
    run('/usr/bin/codesign', ['--verify', '--no-strict', '--requirement', orcaRequirement, dir]) !== undefined
  try {
    const cli = path.join(app, macCliName)
    if (!fs.statSync(app).isDirectory() || !executable(app, cli, platform)) return
    const plist = path.join(app, 'Contents/Info.plist')
    const plistReal = real(plist)
    if (!isInside(app, plistReal, platform) || !fs.statSync(plistReal).isFile()) return
    if (host) {
      // Only the running plugin host can take this path. Overrides always need a signature.
      const xml = fs.readFileSync(plistReal, 'utf8')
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

function* candidates(options: Discovery) {
  const {
    env = process.env,
    home = homedir(),
    platform = process.platform,
    run = probe
  } = options

  if (platform === 'win32') {
    const data = orcaDataDir(env, home, 'win32')
    try {
      const { pid } = JSON.parse(fs.readFileSync(path.join(data, 'orca-runtime.json'), 'utf8'))
      if (Number.isSafeInteger(pid) && pid > 0) {
        const exePath = run(
          powershellPath(env),
          ['-NoProfile', '-NonInteractive', '-Command', psPidPathScript],
          { ORCA_RUNTIME_PID: String(pid) }
        )?.trim()
        if (exePath && !ignored(exePath)) yield orcaFromPath(exePath, 'win32')
      }
    } catch {
      /* Runtime metadata is optional. */
    }

    const localAppData = envGet(env, 'LOCALAPPDATA') || path.join(home, 'AppData', 'Local')
    const programFiles = envGet(env, 'ProgramFiles') || 'C:\\Program Files'
    const standardDirs = options.applications ?? [
      path.join(localAppData, 'Programs', 'orca'),
      path.join(programFiles, 'orca'),
      path.join(programFiles, 'Orca'),
      path.join(localAppData, 'orca')
    ]
    for (const dir of standardDirs) yield dir

    const pathVar = envGet(env, 'PATH') || ''
    for (const rawDir of pathVar.split(';')) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
      if (!dir) continue
      const exeFile = path.join(dir, 'orca.exe')
      try {
        if (fs.existsSync(exeFile) && fs.statSync(exeFile).isFile()) {
          const found = orcaFromPath(exeFile, 'win32')
          if (found) {
            yield found
            break
          }
        }
      } catch {
        continue
      }
    }

    const running = run(powershellPath(env), ['-NoProfile', '-NonInteractive', '-Command', psOrcaProcsScript])
    for (const line of (running || '').split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed && !ignored(trimmed)) yield orcaFromPath(trimmed, 'win32')
    }
    return
  }

  const applications = options.applications ?? ['/Applications', path.join(home, 'Applications')]
  const links = options.links ?? [
    '/usr/local/bin/orca',
    '/opt/homebrew/bin/orca',
    path.join(home, '.local/bin/orca')
  ]
  const data = orcaDataDir(env, home, platform)
  try {
    const { pid } = JSON.parse(fs.readFileSync(path.join(data, 'orca-runtime.json'), 'utf8'))
    if (Number.isSafeInteger(pid) && pid > 0) {
      const command = run('/bin/ps', ['-p', String(pid), '-o', 'comm='])?.trim()
      if (command?.startsWith('/')) yield orcaFromPath(command, platform)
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
    yield orcaFromPath(file, platform)
    break
  }
  for (const file of links) if (real(file)) yield orcaFromPath(file, platform)
  for (const dir of applications) yield* scan(dir)
  for (const dir of ['Downloads', 'Desktop']) yield* scan(path.join(home, dir), false)
  yield* (run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', launchServices]) || '').split('\n')
  yield* (run('/usr/bin/mdfind', ["kMDItemCFBundleIdentifier == 'com.stablyai.orca'"]) || '').split('\n')
}

export function findOrcaApp(options: Discovery = {}): OrcaPaths {
  const platform = options.platform ?? process.platform
  const override = envGet(options.env || process.env, 'ORCA_APP')
  if (override) {
    const result = verifyOrcaApp(override, options)
    if (!result) throw Error('指定的 Orca 路径不可用或签名校验未通过。')
    return result
  }
  const seen = new Set<string>()
  for (const file of options.hosts || [process.argv[1], process.execPath]) {
    const dir = file && orcaFromPath(file, platform)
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

export type InstalledPlugin = {
  pluginKey: string
  version?: string
  isDev?: boolean
  repository?: string
  source?: {
    reference?: string
    kind?: string
    url?: string
    authorRepository?: string
    marketplace?: { reference?: string; ref?: string | null }
  }
  status?: string
  panels?: { id: string }[]
  customEditors?: { id: string }[]
}

const suffix = '.bot-attendance'
function normalizePluginRef(value: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return value
  const slashNormalized = value.replaceAll('/', '\\')
  if (!path.win32.isAbsolute(slashNormalized)) {
    return value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  }
  const resolved = path.win32.resolve(slashNormalized)
  return resolved.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

export function pickPluginKey(
  plugins: readonly InstalledPlugin[],
  pluginRoot: string,
  platform: NodeJS.Platform = process.platform
): string {
  const folder =
    platform === 'win32'
      ? path.win32.basename(pluginRoot.replaceAll('/', '\\'))
      : path.posix.basename(pluginRoot)
  const matches = plugins.filter(
    (p) =>
      p.pluginKey.endsWith(suffix) ||
      (p.panels?.some((panel) => panel.id === 'bot-attendance') &&
        p.customEditors?.some((editor) => editor.id === 'attendance-board'))
  )
  const normRoot = normalizePluginRef(pluginRoot, platform)
  const exact =
    matches.find(
      (p) =>
        typeof p.source?.reference === 'string' &&
        normalizePluginRef(p.source.reference, platform) === normRoot
    ) ??
    matches.find((p) =>
      platform === 'win32' ? p.pluginKey.toLowerCase() === folder.toLowerCase() : p.pluginKey === folder
    )
  if (exact) return exact.pluginKey

  const named = matches.filter((p) => p.pluginKey.endsWith(suffix))
  const candidatesList = named.length ? named : matches
  const running = candidatesList.find((p) => p.status === 'running')
  if (running) return running.pluginKey
  if (candidatesList.length === 1) return candidatesList[0].pluginKey
  return folder.endsWith(suffix) ? folder : 'local' + suffix
}

export const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const exec = promisify(execFile)
async function pluginCommand(...args: string[]) {
  const { stdout } = await exec(orcaPaths().cli, ['plugin', ...args, '--environment', 'local', '--json'], {
    env: childEnv(),
    timeout: 6500,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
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

export type RightSidebarProbe = { open: boolean; revision: number }
export type WorkspaceEntry = { id: string; path: string; hostId: string | null }
export type BoardSidebarHooks = {
  readRightSidebar?: () => Promise<RightSidebarProbe | null>
  toggleRightSidebar?: () => Promise<boolean>
  listWorkspaces?: () => Promise<WorkspaceEntry[]>
  readWorkspaceContext?: () => Promise<{ workspaceId?: string } | null>
  platform?: NodeJS.Platform
}

export function pathContains(
  dir: string,
  target: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!dir || !target) return false
  const mod = platform === 'win32' ? path.win32 : path.posix
  const normalize = (p: string) => {
    const clean = platform === 'win32' ? p.replaceAll('/', '\\') : p
    const resolved = mod.resolve(clean)
    return platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const base = normalize(dir)
  const child = normalize(target)
  const rel = mod.relative(base, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + mod.sep) && !mod.isAbsolute(rel))
}

export function isBotGroupPath(folderPath: unknown): boolean {
  if (typeof folderPath !== 'string' || !folderPath) return false
  return /\/\.orca\/bots\/group-[^/]+\/?$/i.test(folderPath.replaceAll('\\', '/'))
}

export function findBoardWorkspaceId(
  workspaces: readonly WorkspaceEntry[],
  targetFile: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  let best: { id: string; len: number } | null = null
  const mod = platform === 'win32' ? path.win32 : path.posix
  for (const ws of workspaces) {
    if (ws.hostId !== null && ws.hostId !== 'local') continue
    if (!ws.id || !ws.path || !pathContains(ws.path, targetFile, platform)) continue
    const clean = platform === 'win32' ? ws.path.replaceAll('/', '\\') : ws.path
    const norm = mod.resolve(clean)
    if (!best || norm.length > best.len) best = { id: ws.id, len: norm.length }
  }
  return best?.id ?? null
}

export function createBoardController(
  getFile = () => boardFile(boardParentDir()),
  open = openInOrca,
  hooks: BoardSidebarHooks = {}
) {
  const {
    readRightSidebar,
    toggleRightSidebar,
    listWorkspaces,
    readWorkspaceContext,
    platform = process.platform
  } = hooks
  let opening: Promise<string> | undefined
  let sidebarQueue = Promise.resolve()
  let collapsedRevision: number | undefined
  let restoredRevision: number | undefined
  let restorePending = false
  let boardWorkspaceId: string | null = null
  let lastWorkspaceId: string | null = null

  const enqueueSidebar = (task: () => Promise<void>) => {
    sidebarQueue = sidebarQueue.then(task, task)
    return sidebarQueue
  }

  async function resolveBoardWorkspace(targetFile: string, beforeId: string | null) {
    if (listWorkspaces) {
      try {
        const list = await listWorkspaces()
        const matched = findBoardWorkspaceId(list, targetFile, platform)
        if (matched) return matched
      } catch {
        /* Fall back to live workspace context when workspace.list is unavailable. */
      }
    }
    if (readWorkspaceContext) {
      try {
        const ctx = await readWorkspaceContext()
        if (ctx?.workspaceId && (ctx.workspaceId !== beforeId || beforeId === null)) return ctx.workspaceId
      } catch {
        /* Keep boardWorkspaceId null if live context is unavailable. */
      }
    }
    return null
  }

  async function isGroupWorkspace(workspaceId: string) {
    if (!listWorkspaces) return false
    try {
      const list = await listWorkspaces()
      const ws = list.find((item) => item.id === workspaceId)
      return ws ? isBotGroupPath(ws.path) : false
    } catch {
      return false
    }
  }

  async function launch() {
    const beforeId = lastWorkspaceId
    let opened = false
    let targetFile = ''
    try {
      targetFile = await getFile()
      opened = await open(targetFile)
    } catch {
      /* Never overwrite a conflicting local directory. */
    }
    if (opened) {
      if (readRightSidebar && toggleRightSidebar) {
        await enqueueSidebar(async () => {
          try {
            const resolvedBoardId = targetFile ? await resolveBoardWorkspace(targetFile, beforeId) : null
            if (resolvedBoardId) boardWorkspaceId = resolvedBoardId
            const sidebar = await readRightSidebar()
            if (sidebar) {
              const effectivelyOpen =
                (sidebar.open && sidebar.revision !== collapsedRevision) ||
                (!sidebar.open && sidebar.revision === restoredRevision)
              if (!effectivelyOpen) {
                if (!sidebar.open) {
                  collapsedRevision = undefined
                  restoredRevision = undefined
                }
              } else if (await toggleRightSidebar()) {
                collapsedRevision = sidebar.open ? sidebar.revision : undefined
                restoredRevision = undefined
                restorePending = true
              }
            }
          } catch {
            /* Sidebar collapse is best-effort and must never fail board opening. */
          }
        })
      }
      return '已打开 Bot 工作面板'
    }
    const fallback = '请在普通工作区点标签栏 ＋，选择「Bot 工作面板 · 时间条」'
    if (await open('', true).catch(() => false)) return '已请求侧栏。若群聊隐藏侧栏，' + fallback
    return '未能打开独立工作区。' + fallback
  }

  function runOpen() {
    return (
      opening ??
      (opening = launch().finally(() => {
        opening = undefined
      }))
    )
  }

  function onWorkspaceChanged(context: { workspaceId?: string; displayName?: string } | null) {
    const nextId = context?.workspaceId ?? null
    if (nextId) lastWorkspaceId = nextId
    if (!readRightSidebar || !toggleRightSidebar) return Promise.resolve()
    return enqueueSidebar(async () => {
      if (!restorePending || !nextId) return
      if (!boardWorkspaceId && context?.displayName === title) {
        boardWorkspaceId = nextId
        return
      }
      if (boardWorkspaceId && nextId === boardWorkspaceId) return
      if (await isGroupWorkspace(nextId)) return
      try {
        const sidebar = await readRightSidebar()
        if (!sidebar) {
          restorePending = false
          return
        }
        const alreadyOpen = sidebar.open && sidebar.revision !== collapsedRevision
        if (alreadyOpen) {
          collapsedRevision = undefined
          restoredRevision = undefined
          restorePending = false
          return
        }
        const stalePreCollapse = sidebar.open && sidebar.revision === collapsedRevision
        if (await toggleRightSidebar()) {
          restoredRevision = stalePreCollapse ? undefined : sidebar.revision
        }
        collapsedRevision = undefined
        restorePending = false
      } catch {
        restorePending = false
      }
    })
  }

  return { open: runOpen, onWorkspaceChanged }
}

export function openCommand(
  getFile = () => boardFile(boardParentDir()),
  open = openInOrca,
  readRightSidebar?: () => Promise<RightSidebarProbe | null>,
  collapseRightSidebar?: () => Promise<boolean>
) {
  return createBoardController(getFile, open, {
    readRightSidebar,
    toggleRightSidebar: collapseRightSidebar
  }).open
}

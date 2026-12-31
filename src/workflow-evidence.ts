import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { ContextWrite, Evidence, Letter, Result, TraceStep } from './workflow-model.ts'

// Apply before any clipping. Redact multi-line secrets even if the end was lost.
export function redact(text: string) {
  let redacted = 0
  const mask = () => {
    redacted++
    return '[REDACTED]'
  }
  const body = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, mask)
    .replace(/\b(?:Bearer|OAuth2?|Basic)[ \t]+["']?[^\s"'<>,;]+["']?/gi, mask)
    .replace(/^(\s*(?:set-cookie|cookie|x-auth-token|x-api-key):[ \t]*)[^\r\n]+/gim, (_, k) => k + mask())
    .replace(
      /((?:^|[?&\s"'.,;:{])(?:[\w-]*(?:password|passwd|pwd|api[-_]?key|token|secret|authorization|cookie|signature))["']?\s*[:=]\s*)(?!"?\[REDACTED\])(?:"[^"\n]*"|'[^'\n]*'|[^\s&"',;<>]+)/gi,
      (_, k) => k + mask()
    )
    .replace(
      /(--(?:password|passwd|token|api[-_]?key|secret)\s+)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi,
      (_, k) => k + mask()
    )
    .replace(
      /(?:github_pat_|gh[pousr]_|\bsk-|AIza|ya29\.|xox[baprs]-|AKIA)[\w.-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
      mask
    )
    .replace(/(:\/\/[^/\s:@]+:)[^/\s@]+@/g, (_, k) => k + mask() + '@')
  return { body, redacted }
}
export const clean = (text: unknown, n = 220) =>
  typeof text === 'string' ? redact(text).body.slice(0, n) : ''
export function letter(row?: { body?: string; payload?: string; delivered?: string }): Letter {
  const empty: Letter = { state: 'unavailable', body: '', attachments: [], redacted: 0 }
  if (!row) return empty
  let meta
  try {
    meta = JSON.parse(row.payload || '{}') || {}
  } catch {
    return empty
  }
  const raw = typeof row.body === 'string' ? row.body : ''
  const summary =
    meta.summaryOnly ||
    meta.bodyKind === 'summary' ||
    meta.summary === true ||
    meta.summary === raw ||
    (!raw && meta.summary) ||
    /^(?:\[summary only\]|仅摘要|僅摘要)/i.test(raw)
  if (!raw.trim() && !summary) return empty
  const text = redact(raw)
  const partial =
    meta.truncated ||
    meta.partial ||
    meta.bodyTruncated ||
    meta.bodyKind === 'partial' ||
    /(?:\[truncated[^\]]*\]|\[partial\]|\(truncated\)|已截断|已截斷|内容截断|\[\.\.\.\])\s*$/i.test(raw)
  const attachments: string[] = []
  for (const list of [meta.attachments, meta.images, meta.filesModified, [meta.reportPath]]) {
    if (!Array.isArray(list)) continue
    for (const file of list) {
      const name = typeof file === 'string' ? file : file?.name || file?.filename || file?.path
      if (typeof name !== 'string' || /^data:/i.test(name)) continue
      const safe = redact(name)
      text.redacted += safe.redacted
      attachments.push(basename(safe.body.replaceAll('\\', '/').split(/[?#]/)[0]).slice(0, 150))
    }
  }
  return {
    ...text,
    attachments,
    state: summary ? 'summary' : partial || !row.delivered ? 'partial' : 'complete'
  }
}

const results = new Set<Result>(['failed', 'passed', 'notRun', 'unknown'])
const only = (o: object, keys: string[]) => Object.keys(o).every((key) => keys.includes(key))
const label = (s: unknown): s is string =>
  typeof s === 'string' &&
  s.trim() === s &&
  s.length > 0 &&
  s.length <= 100 &&
  /^[\p{L}\p{N}_. ()/@:-]+$/u.test(s) &&
  !redact(s).redacted &&
  !/[\w-]{40}/.test(s)

function skillLabel(value: string) {
  return /^[\p{L}\d_.:/-]{1,64}$/u.test(value) &&
    !/(?:^|\/)\.{1,2}(?:$|\/)/.test(value) &&
    !redact(value).redacted
    ? value
    : undefined
}

// Accept only a declared invocation, never arbitrary command arguments.
export function extractSkill(toolName: string, inputJsonOrPath: string, command: string): string | undefined {
  const tool = toolName.toLowerCase()
  const mcp = /^([a-zA-Z][\w-]{0,31})\/[\w.-]+$/.exec(toolName)
  if (mcp && !redact(mcp[1]).redacted) return skillLabel('mcp:' + mcp[1].toLowerCase())
  if (tool === 'run_workflow') return 'run-workflow'
  let input = inputJsonOrPath
  if (input.startsWith('{')) {
    try {
      const data = JSON.parse(input)
      input = tool === 'invoke_subagent' ? data.TypeName : (data.Path ?? data.file_path ?? data.path)
      if (typeof input !== 'string') input = ''
    } catch {
      return
    }
  }
  if (tool === 'invoke_subagent')
    return /^[a-zA-Z][\w-]{0,31}$/.test(input) ? skillLabel('subagent:' + input) : 'subagent'
  if (['read_file', 'read', 'view_file'].includes(tool)) {
    const m =
      /(?:^|[\\/])skills[\\/]([\p{L}\d_.-]{1,56})[\\/](?:SKILL\.md|references[\\/][\p{L}\d_.-]+\.md)$/iu.exec(
        input
      )
    return m ? skillLabel(m[1]) : undefined
  }
  if (tool !== 'shell' && tool !== 'execute') return
  const get =
    /(?:^|\s|[/"'])orca(?:\.exe)?["']?\s+skills\s+get\s+['"]?([\p{L}\d_.-]{1,48})['"]?(?:\s+--reference\s+['"]?([\p{L}\d_.-]{1,32})['"]?)?(?=\s|$|[;&|])/u.exec(
      command
    )
  if (get) return skillLabel(get[1] + (get[2] ? '/' + get[2] : ''))
  if (/^\s*(?:cat|head|sed)\s+[^;&|<>$\n]+$/.test(command)) {
    const m = /(?:\s|[\\/"'])skills[\\/]([\p{L}\d_.-]{1,56})[\\/]SKILL\.md['"]?\s*$/iu.exec(command)
    if (m) return skillLabel(m[1])
  }
}

export function extractFileWrite(
  kind: 'diff' | 'tool-call',
  toolName: string,
  rawPath: string
): ContextWrite | undefined {
  if (kind !== 'diff' && !['write_file', 'edit_file', 'apply_patch', 'write', 'edit'].includes(toolName))
    return
  const path = rawPath.replaceAll('\\', '/').split(/[?#]/)[0]
  const base = path.split('/').at(-1) || ''
  if (!label(base) || base.startsWith('..')) return
  if (base === 'MEMORY.md') return { kind: 'memory', target: base }
  const topic = /(?:^|\/)memory\/([\p{L}\d_.-]{1,48}\.md)$/iu.exec(path)
  if (topic) return { kind: 'memory', target: 'memory/' + topic[1] }
  if (base === 'SOUL.md' || base === 'AGENTS.md') return { kind: 'context', target: base }
  const skill = /(?:^|\/)skills\/([\p{L}\d_.-]{1,48})\/SKILL\.md$/iu.exec(path)
  if (skill) return skillLabel(skill[1]) ? { kind: 'context', target: 'skills/' + skill[1] } : undefined
  if (/^[\p{L}\d_.-]{1,64}\.[a-zA-Z0-9]{1,12}$/u.test(base)) return { kind: 'file', target: base }
}

const safeArgs = (args: string[]) =>
  args
    .map((arg) => (/^--?[a-zA-Z][a-zA-Z-]{0,23}$/.test(arg) && !redact(arg).redacted ? arg : '•••'))
    .join(' ')

export type Receipt = { id: string; evidence: Evidence }
export function parseReceipt(value: unknown, ref: string): Receipt | undefined {
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== 'object' ||
    !only(value, ['node', 'script', 'revision', 'args', 'exit', 'rules', 'result'])
  )
    return
  const v = value as Record<string, any>
  if (
    typeof v.node !== 'string' ||
    !/^[\w-]{1,96}$/.test(v.node) ||
    !label(v.script) ||
    (v.revision !== undefined && !label(v.revision)) ||
    (v.exit !== undefined && (!Number.isSafeInteger(v.exit) || Math.abs(v.exit) > 2147483648)) ||
    (v.result !== undefined && !results.has(v.result)) ||
    (v.args !== undefined &&
      (!Array.isArray(v.args) ||
        v.args.length > 32 ||
        v.args.some((x: unknown) => typeof x !== 'string' || x.length > 512))) ||
    (v.rules !== undefined &&
      (!Array.isArray(v.rules) ||
        v.rules.length > 120 ||
        v.rules.some(
          (r: any) => !r || !only(r, ['name', 'result']) || !label(r.name) || !results.has(r.result)
        )))
  )
    return
  const rules: Evidence['rules'] = v.rules || []
  if (new Set(rules.map((r) => r.name)).size !== rules.length) return
  if (
    v.result === 'notRun' &&
    (v.exit !== undefined || rules.some((r) => r.result === 'passed' || r.result === 'failed'))
  )
    return
  const failed =
    (v.exit !== undefined && v.exit !== 0) ||
    rules.some((r) => r.result === 'failed') ||
    v.result === 'failed'
  const result: Result = failed
    ? 'failed'
    : v.result === 'notRun'
      ? 'notRun'
      : rules.some((r) => r.result !== 'passed')
        ? 'unknown'
        : (v.result ?? (v.exit === 0 ? 'passed' : 'unknown'))
  return {
    id: v.node,
    evidence: {
      source: 'machine',
      ref,
      script: v.script,
      revision: v.revision,
      args: safeArgs(v.args || []),
      exit: v.exit,
      result,
      rules
    }
  }
}

// Fixed directory outside installation & workspace. No traversal, links or executable hooks.
export async function receipts(dir: string) {
  const records: Receipt[] = []
  let rejected = 0
  try {
    const folder = await lstat(dir)
    if (!folder.isDirectory() || folder.isSymbolicLink()) return { records, rejected: 1 }
    const files = (await readdir(dir)).filter((f) => /^[\w.-]{1,96}\.jsonl?$/i.test(f)).sort()
    if (files.length > 128) rejected += files.length - 128
    for (const [index, f] of files.slice(0, 128).entries()) {
      try {
        const file = join(dir, f),
          stat = await lstat(file)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 131072) {
          rejected++
          continue
        }
        const raw = await readFile(file, 'utf8')
        const rows = /\.jsonl$/i.test(f) ? raw.split(/\r?\n/) : [raw]
        for (const [i, row] of rows.entries()) {
          if (!row.trim()) continue
          if (i >= 512 || records.length >= 512) {
            rejected++
            break
          }
          try {
            const receipt = parseReceipt(JSON.parse(row), 'receipt #' + (index + 1) + ' · ' + (i + 1))
            if (receipt) records.push(receipt)
            else rejected++
          } catch {
            rejected++
          }
        }
      } catch {
        rejected++
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') rejected++
  }
  return { records, rejected }
}

// Exit belongs to the top-level command only. Never infer per-rule successes,
// recurse through shell pipelines or return inline programs and argument values.
export function commandEvidence(command: string, exit: number | null, ref: string): Evidence | undefined {
  const line = command.trim()
  if (!line || /[;&|\r\n]/.test(line)) return
  const parts = line.match(/"[^"]*"|'[^']*'|[^\s]+/g)?.map((p) => p.replace(/^["']|["']$/g, '')) || []
  const tool = parts.shift()?.split(/[\\/]/).pop() || ''
  if (
    !/^(?:python[\d.]*|py|node|deno|bun|pwsh|powershell|bash|sh|tsc|eslint|ruff|pytest|npm|npx|pnpm|yarn|cargo|go|dotnet)(?:\.exe)?$/i.test(
      tool
    )
  )
    return
  const file = parts.find((x) => /\.(?:py|[cm]?[jt]s|ps1|sh)$/i.test(x))
  const script = file?.split(/[\\/]/).pop() || tool
  return {
    source: 'machine',
    ref,
    script: clean(script, 90),
    args: safeArgs(parts.slice(0, 20)),
    exit: exit ?? undefined,
    result: exit === null ? 'unknown' : exit === 0 ? 'passed' : 'failed',
    rules: []
  }
}
export function reported(note: string, ref: string): Evidence {
  return {
    source: 'reported',
    ref,
    note: clean(note, 420),
    rules: [],
    result: /\bfailed\b|\bfail\b|失败|失敗|未通过|未通過/i.test(note)
      ? 'failed'
      : /未执行|未執行|not run/i.test(note)
        ? 'notRun'
        : 'unknown'
  }
}

// Recognize the executable, never words in a prompt, an argument or a log.
// Only fixed labels and safe file basenames may leave the worker.
const linters = new Set([
  'eslint',
  'stylelint',
  'pylint',
  'flake8',
  'golangci-lint',
  'shellcheck',
  'markdownlint',
  'yamllint',
  'hadolint',
  'ktlint',
  'oxlint',
  'lint'
])
const testTools = new Set(['pytest', 'vitest', 'jest', 'mocha', 'playwright', 'phpunit'])
const checks = new Set(['tsc', 'mypy', 'pyright', 'checkstyle', 'prettier'])
const visibleTools = new Set([
  'read_file',
  'write_file',
  'apply_patch',
  'edit_file',
  'list_dir',
  'search_files',
  'view_file',
  'grep_search',
  'view_file_outline',
  'read',
  'write',
  'edit',
  'web_search',
  'web_fetch'
])
type TraceKind = TraceStep['kind']
function classify(command: string, toolName: string): [TraceKind, string] | undefined {
  const line = command.trim()
  if (!line) {
    const tool = toolName.toLowerCase()
    return visibleTools.has(tool) ? ['tool', tool] : ['other', '']
  }
  const token = /^(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?:\s|$)/
  const first = token.exec(line)
  const fileName = (s: string) => s.replaceAll('\\', '/').split('/').pop() || ''
  const tool = fileName(first?.[1] || first?.[2] || first?.[3] || '')
    .replace(/\.(?:cmd|exe)$/i, '')
    .toLowerCase()
  const tail = first ? line.slice(first[0].length).trimStart() : ''
  const lang = /^(?:python[\d.]*|py|node|deno|bun|pwsh|powershell|bash|sh|zsh|ruby|perl)$/i.test(tool)
  if (lang && /^(?:-c|-e|--eval|-command|-encodedcommand|-)(?:\s|$)|^<</i.test(tail)) return ['inline', tool]
  // A compound command's exit belongs to the shell, not its component checks.
  const shell = line.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '_')
  if (/[\r\n;&|`<>]|\$\(|["']/.test(shell) || !first) return ['other', '']
  const args = tail.match(/"[^"]*"|'[^']*'|[^\s]+/g)?.map((x) => x.replace(/^['"]|['"]$/g, '')) || []
  const [a = '', b = '', c = ''] = args
  if (args.some((x) => x === '--version' || x === '--help') || ['-h', '-V'].includes(a)) return ['other', '']
  if (tool === 'orca' && (a === 'orchestration' || a === 'automations' || (a === 'bot' && b === 'item')))
    return
  if (tool === 'gh') {
    if (a === 'pr' && ['checks', 'view', 'diff', 'list', 'status'].includes(b))
      return ['lookup', 'gh pr ' + b]
    if (a === 'run' && ['list', 'view', 'watch'].includes(b)) return ['lookup', 'gh run ' + b]
    if (a === 'api') return ['tool', 'gh api']
    return ['tool', 'gh']
  }
  if (tool === 'git' && ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files'].includes(a))
    return ['lookup', 'git ' + a]
  if (
    tool === 'git' ||
    ['rg', 'grep', 'cat', 'sed', 'jq', 'curl', 'ls', 'find', 'head', 'tail', 'wc', 'diff'].includes(tool)
  )
    return ['tool', tool]
  if (tool === 'orca' && a === 'plugin' && ['check', 'validate', 'test'].includes(b))
    return [b === 'test' ? 'test' : 'check', 'orca plugin ' + b]
  if (tool === 'ruff' && a === 'check') return ['lint', 'ruff check']
  if (tool === 'deno' && a === 'lint') return ['lint', 'deno lint']
  if (tool === 'biome' && (a === 'lint' || a === 'check'))
    return [a === 'lint' ? 'lint' : 'check', 'biome ' + a]
  if (tool === 'cargo' && a === 'clippy') return ['lint', 'cargo clippy']
  if (
    ['go', 'dotnet', 'cargo', 'node', 'deno', 'bun', 'mvn', 'gradle', 'gradlew'].includes(tool) &&
    (a === 'test' || a === '--test')
  )
    return ['test', tool + ' ' + a]
  if (['npm', 'pnpm', 'yarn', 'bun', 'npx'].includes(tool)) {
    const prefix = ['run', 'run-script', 'exec', 'dlx'].includes(a)
    const sub = prefix ? b : a
    const label = tool + ' ' + (prefix ? a + ' ' : '') + sub
    if (/^lint(?::[a-z0-9-]{1,18})?$/.test(sub) || linters.has(sub)) return ['lint', label]
    if (/^test(?::[a-z0-9-]{1,18})?$/.test(sub) || testTools.has(sub)) return ['test', label]
    if (checks.has(sub) || ['check', 'typecheck', 'type-check'].includes(sub)) return ['check', label]
    if (prefix && ['build', 'compile', 'format', 'generate', 'bundle'].includes(sub)) return ['script', label]
  }
  if (/^p(?:ython[\d.]*|y)$/.test(tool) && a === '-m') {
    if (linters.has(b) || (b === 'ruff' && c === 'check'))
      return ['lint', tool + ' -m ' + b + (b === 'ruff' ? ' check' : '')]
    if (testTools.has(b) || b === 'unittest') return ['test', tool + ' -m ' + b]
    if (checks.has(b)) return ['check', tool + ' -m ' + b]
  }
  if (linters.has(tool)) return ['lint', tool]
  if (testTools.has(tool)) return ['test', tool]
  if (checks.has(tool)) return ['check', tool]
  const path = lang
    ? a === 'run' || a === '-File' || a === '-file'
      ? b
      : a
    : first[1] || first[2] || first[3] || ''
  const script = fileName(path)
  if (/^[\p{L}\d_.-]{1,72}\.(?:py|[cm]?[jt]s|sh|ps1|rb|pl)$/iu.test(script) && label(script))
    return ['script', script]
  return ['other', '']
}
export function traceStep(
  command: string,
  tool: string,
  exit: number | null,
  at: number
): TraceStep | undefined {
  const match = classify(command, tool)
  if (!match) return
  const [kind, name] = match
  const code = typeof exit === 'number' && Number.isSafeInteger(exit) ? exit : undefined
  return {
    kind,
    name,
    at: at || 0,
    exit: code,
    compound: (kind === 'other' && /[\r\n;&|<>]/.test(command)) || undefined,
    result: code === undefined ? 'unknown' : code === 0 ? 'passed' : 'failed'
  }
}
export function traceReceipt(e: Evidence): TraceStep {
  const script = e.script || ''
  const [kind, name] = classify(script, '') || ['other', '']
  const base = script.split(/[\\/]/).at(-1) || ''
  return {
    kind: kind !== 'other' ? kind : 'script',
    name: name || (/^[\p{L}\d_.-]+$/u.test(base) && label(base) ? base : ''),
    at: 0,
    result: e.result,
    exit: e.exit,
    receipt: true,
    rules: e.rules
  }
}

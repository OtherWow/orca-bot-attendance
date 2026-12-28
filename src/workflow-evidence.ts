import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Evidence, Letter, Result } from './workflow-model.ts'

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

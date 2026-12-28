import type { createI18n, Key } from './i18n.ts'
import type { Graph, TraceEntry, TraceStep } from './workflow-model.ts'

type UI = ReturnType<typeof createI18n>
type Helpers = {
  esc: (s: unknown) => string
  btn: (action: string, label: string, attrs?: string) => string
  pill: (label: string, tone?: string) => string
  stamp: (ms: number) => string
  state: (n: { status: string }) => string
}
const actionKeys: Record<TraceEntry['kind'], Key> = {
  question: 'wfQuestion',
  handoff: 'wfHandoff',
  rework: 'wfRework',
  dispatch: 'wfDispatch',
  reply: 'wfReply',
  automation: 'wfFlowAuto',
  local: 'wfFlowLocal',
  feedback: 'wfFlowFeedback',
  receipt: 'wfFlowReceipt'
}
const stepKeys: Record<TraceStep['kind'], Key> = {
  script: 'wfCodeFile',
  inline: 'wfInlineCode',
  lint: 'wfLint',
  test: 'wfTest',
  check: 'wfCheck',
  lookup: 'wfQuery',
  tool: 'wfTool',
  other: 'wfUnclassified'
}
const tones = {
  script: 'green',
  inline: 'violet',
  lint: 'amber',
  test: 'indigo',
  check: 'indigo',
  lookup: 'blue',
  tool: 'dim',
  other: 'dim'
}
const results = {
  passed: 'wfPassed',
  failed: 'wfFailed',
  unknown: 'wfResultUnknown',
  notRun: 'wfNotRun'
} as const
const isCall = (e: TraceEntry) => ['handoff', 'question', 'dispatch', 'rework'].includes(e.kind)
const indirect = (e: TraceEntry) => e.association === 'chain' || e.association === 'shared'
const isMarker = (e: TraceEntry) => e.kind === 'feedback' || e.kind === 'automation'
const isCheck = (s: TraceStep) => s.kind === 'test' || s.kind === 'check'
const operationNames: Record<string, Key> = {
  'gh pr view': 'wfReadPr',
  'gh pr checks': 'wfReadCI',
  'gh pr diff': 'wfReadDiff',
  'gh run view': 'wfReadRun',
  read_file: 'wfReadFile',
  write_file: 'wfWriteFile',
  edit_file: 'wfEditFile',
  apply_patch: 'wfEditFile'
}
export type FlowSelection = { index: number; filter: string; direct: boolean }
export const initialFlow = (): FlowSelection => ({ index: -1, filter: 'all', direct: false })

export function executionView(
  g: Graph,
  ui: UI,
  { index, filter, direct }: FlowSelection,
  { esc, btn, pill, stamp, state }: Helpers
) {
  const t = ui.t,
    trace = g.trace!,
    selected = g.nodes.find((n) => n.id === g.selected)!
  const rows = trace.entries.map((e, i) => ({ e, i })).filter(({ e }) => !direct || !indirect(e))
  const entries = rows.map(({ e }) => e)
  const steps = entries.flatMap((e) => e.steps)
  const related = trace.entries.filter((e) => isCall(e) && indirect(e)).length
  const calls = entries.filter((e) => isCall(e) && !e.worker)
  const workers = entries.filter((e) => isCall(e) && e.worker)
  const counts = (xs: TraceStep[]) => {
    const map = new Map<TraceStep['kind'], number>()
    for (const s of xs) map.set(s.kind, (map.get(s.kind) || 0) + 1)
    return map
  }
  const totals = counts(steps)
  // Group safe names, never bodies, arguments, paths or hidden tool output.
  const frequencies = new Map<
    string,
    { name: string; kind: TraceStep['kind']; count: number; calls: Set<TraceEntry> }
  >()
  for (const e of entries)
    for (const s of e.steps) {
      if (!s.name || !['lookup', 'script', 'inline', 'lint', 'test', 'check'].includes(s.kind)) continue
      const key = s.kind + '/' + s.name
      const stat = frequencies.get(key) || {
        name: s.name,
        kind: s.kind,
        count: 0,
        calls: new Set<TraceEntry>()
      }
      stat.count++
      if (isCall(e)) stat.calls.add(e)
      frequencies.set(key, stat)
    }
  const stats = Array.from(frequencies.values()).sort((a, b) => b.count - a.count)
  const stat = filter.startsWith('op_') ? stats[Number(filter.slice(3))] : undefined
  const matches = (s: TraceStep) =>
    stat ? s.kind === stat.kind && s.name === stat.name : filter === 'checks' ? isCheck(s) : filter === s.kind
  const allSteps = filter === 'all' || filter === 'calls' || filter === 'workers'
  const visible = rows.filter(
    ({ e }) =>
      filter === 'all' ||
      (filter === 'calls'
        ? isCall(e) && !e.worker
        : filter === 'workers'
          ? !!e.worker
          : e.steps.some(matches))
  )
  const worker = (n?: number) => t('wfWorker') + (n ? ' ' + n : '')
  const route = (e: TraceEntry, reverse = false) => {
    const from = e.parentWorker ? worker(e.parentWorker) : e.from || worker()
    const to = e.to || worker(e.worker)
    if (e.kind === 'local' || e.kind === 'receipt')
      return [e.from, t(actionKeys[e.kind])].filter(Boolean).join(' · ')
    return reverse ? to + ' → ' + from : from + ' → ' + to
  }
  const prompts = (e: TraceEntry, i: number) => {
    if (!isCall(e) && e.kind !== 'reply') return ''
    const replyOnly = e.kind === 'reply'
    return (
      (e.prompt
        ? btn('letter:' + i + ':prompt', t(replyOnly ? 'wfReply' : 'wfCallPrompt'), 'class="accent"')
        : '<small>' + t('wfRequestMissing') + '</small>') +
      (e.reply
        ? btn('letter:' + i + ':reply', t('wfCallReply'))
        : e.outcome === 'answered' && !replyOnly
          ? '<small>' + t('wfAnswerMissing') + '</small>'
          : '')
    )
  }
  const attribution = (e: TraceEntry) =>
    e.association === 'shared' ? 'wfSharedHint' : e.association === 'chain' ? 'wfAssociationHint' : undefined
  const chips = (e: TraceEntry) => {
    const tally = counts(e.steps)
    return (['script', 'inline', 'lookup', 'lint', 'test', 'check', 'tool', 'other'] as const)
      .filter((k) => tally.has(k))
      .map((k) => {
        const failed =
          ['lint', 'test', 'check'].includes(k) && e.steps.some((s) => s.kind === k && s.result === 'failed')
        return pill(
          t(stepKeys[k]) + ' ×' + tally.get(k) + (failed ? ' · ' + t('wfFailed') : ''),
          failed ? 'red' : tones[k]
        )
      })
      .join('')
  }
  const overlapping = new Set<number>()
  let longest = -1
  for (const { e, i } of rows) {
    if (!isCall(e) || !e.at) continue
    if (longest >= 0 && (trace.entries[longest].end || 0) > e.at) {
      overlapping.add(i)
      overlapping.add(longest)
    }
    if ((e.end || 0) > (trace.entries[longest]?.end || 0)) longest = i
  }
  const clock = (at: number) => (at ? `<time title="${stamp(at)}">${ui.clock(at)}</time>` : '')
  const timeRange = (e: TraceEntry) => {
    if (!e.end || !e.at || e.end < e.at) return clock(e.at)
    const sameDay = ui.date(e.end) === ui.date(e.at)
    return (
      clock(e.at) +
      ' – ' +
      (sameDay ? clock(e.end) : stamp(e.end)) +
      (e.end - e.at >= 1000 ? ' · ' + ui.duration(e.end - e.at) : '')
    )
  }
  function card(e: TraceEntry, i: number) {
    if (isMarker(e)) return `<li class="flow-marker">${clock(e.at)}<span>${t(actionKeys[e.kind])}</span></li>`
    const hint = attribution(e)
    const badge = hint
      ? `<span class="pill amber" title="${esc(t(hint))}">${t(e.association === 'chain' ? 'wfThreadOnly' : 'wfSharedLink')}</span>`
      : ''
    const subject =
      e.subject && e.subject !== selected.title ? `<span class="flow-subject">${esc(e.subject)}</span>` : ''
    const matched = !allSteps ? e.steps.filter(matches).length : 0
    const count =
      matched && matched < e.steps.length
        ? t('wfTraceTarget', { count: matched })
        : t('wfCallSteps', { count: e.steps.length })
    const outcome = e.outcome ? state({ status: e.outcome }) : ''
    return `<li class="flow-item" data-step="${i}" aria-current="${index === i}">
    <div class="flow-bar">
      <span class="flow-time">${timeRange(e)}</span>
      ${e.group ? '<span title="' + t('wfThreadHint') + '">' + t('wfChain', { n: e.group }) + '</span>' : ''}
      ${overlapping.has(i) ? pill(t('wfOverlap'), 'indigo') : ''}${badge}${outcome}
    </div>
    <button class="flow-open" data-action="step:${i}" aria-controls="inspector">
      <span class="flow-route">${isCall(e) || e.kind === 'reply' ? pill(t(actionKeys[e.kind]), e.worker ? 'green' : 'blue') : ''}<strong>${esc(route(e))}</strong></span>
      ${subject}
      <span class="flow-chips">${chips(e) || '<small>' + t('wfStepsMissing') + '</small>'}</span>
    </button>
    <div class="flow-actions">${prompts(e, i)}
    ${btn('step:' + i, (e.steps.length ? count : t('wfCallDetail')) + ' ›', 'class="flow-more" aria-controls="inspector"')}</div>
   </li>`
  }
  function canvas() {
    const options: [string, Key, number][] = [
      ['all', 'wfAll', 0],
      ['calls', 'wfCalls', calls.length],
      ['workers', 'wfWorkers', workers.length],
      ['lookup', 'wfQuery', totals.get('lookup') || 0],
      ['script', 'wfCodeFile', totals.get('script') || 0],
      ['inline', 'wfInlineCode', totals.get('inline') || 0],
      ['lint', 'wfLint', totals.get('lint') || 0],
      ['checks', 'wfOtherChecks', steps.filter(isCheck).length]
    ]
    if (filter === 'other') options.push(['other', 'wfUnclassified', totals.get('other') || 0])
    const filters = options
      .filter(([id, , n]) => n || id === 'all' || id === 'lint' || filter === id)
      .map(([id, label, n]) =>
        btn('flowFilter:' + id, t(label) + (id === 'all' ? '' : ' ' + n), `aria-pressed="${id === filter}"`)
      )
      .join('')
    const summary = related
      ? btn(
          'scope',
          (direct ? '✓ ' : '') + t('wfDirectOnly'),
          `aria-pressed="${direct}" title="${t('wfDirectLinksHint')}"`
        )
      : ''
    const empty =
      !calls.length && !workers.length && !steps.length && !entries.some((e) => e.kind === 'reply')
    const start = selected.role === 'item' && selected.start && filter === 'all'
    const content = visible.map(({ i, e }) => ({ at: e.at, html: card(e, i) }))
    if (start)
      content.unshift({
        at: Math.floor(selected.start / 1000) * 1000,
        html: `<li class="flow-marker">${clock(selected.start)}<span>${t('wfFlowStart')} · ${esc(selected.owner)}</span></li>`
      })
    let day = ''
    const timeline = content
      .sort((a, b) => (a.at || Infinity) - (b.at || Infinity))
      .map(({ at, html }) => {
        const next = at ? ui.date(at) : ''
        const date = next && next !== day ? `<li class="flow-day"><span>${next}</span></li>` : ''
        day = next
        return date + html
      })
      .join('')
    const noSteps = filter === 'lint' ? t('wfNoLint') + ' · ' + t('wfNoLintHint') : t('wfFilterEmpty')
    const noLinks =
      g.turns?.length && g.turns.every((r) => r.shared)
        ? t('wfSharedOnly', { count: g.turns.length })
        : t('wfFlowEmpty')
    const history = g.turns?.length ? btn('history', t('wfItemHistory') + ' ›') : ''
    return `<div class="flow-wrap">
     <div class="flow-head"><div><strong>${ui.count('wfCallOne', 'wfCallCount', calls.length)}${workers.length ? ' · ' + t('wfWorkers') + ' ×' + workers.length : ''}</strong>
     ${related && !direct ? '<small>' + t('wfRelatedCount', { count: related }) + '</small>' : ''}</div>
     <div>${summary}${btn('analysis', t('wfAnalysisBack') + ' ›', 'class="flow-analysis-toggle"')}</div></div>
     <div class="flow-filters" role="group" aria-label="${t('wfFilters')}">${filters}
       ${stat ? btn('flowFilter:all', stat.name + ' ×' + stat.count + '  ✕', 'aria-pressed="true"') : ''}
     </div>
     ${trace.gaps ? '<div class="hint">' + t('wfFlowMissing') + '</div>' : ''}
     ${empty && filter === 'all' ? '<div class="hint">' + noLinks + ' ' + history + '</div>' : !visible.length ? '<div class="hint">' + noSteps + ' ' + btn('flowFilter:all', t('wfShowAllSteps')) + '</div>' : ''}
     <ol class="flow-track">${timeline}</ol>
   </div>`
  }

  function overview() {
    const more = (key: Key) => '<p>' + t(key) + '</p>'
    const block = (key: Key, contents: string, tone = 'dim') =>
      `<section class="flow-advice"><h3 class="${tone}">${t(key)}</h3>${contents}</section>`
    const list = (k: TraceStep['kind'], min = 1) =>
      stats
        .map((x, j) =>
          x.kind === k && x.count >= min
            ? `<button class="flow-stat" data-action="flowFilter:op_${j}" aria-pressed="${stat === x}">
       <span>${operation(x.name)}${x.calls.size > 1 ? '<small>' + t('wfOpScope', { count: x.calls.size }) + '</small>' : ''}</span><span>×${x.count} ›</span>
     </button>`
            : ''
        )
        .join('')
    const repeat = list('lookup', 2)
    const scripts = list('script')
    const inline = list('inline')
    const lint = list('lint')
    const failed = steps.filter((s) => s.kind === 'lint' && s.result === 'failed').length
    const unknown = totals.get('other') || 0
    return `<div class="flow-review">
     ${repeat ? block('wfAutomate', repeat + more('wfAutomateHint'), 'blue') : ''}
     ${scripts ? block('wfReuse', scripts + more('wfReuseHint'), 'green') : ''}
     ${inline ? block('wfReviewInline', inline + more('wfReviewHint'), 'violet') : ''}
     ${!steps.length ? more('wfNoActions') : ''}
     ${block('wfLint', lint ? lint + (failed ? '<span class="red">' + t('wfCheckProblem', { count: failed }) + '</span>' : '') : '<strong>' + t('wfNoLint') + '</strong>' + more('wfNoLintHint'), 'amber')}
     ${calls.length || workers.length ? block('wfKeepBot', more('wfKeepHint'), 'indigo') : ''}
     ${unknown ? '<div>' + btn('flowFilter:other', t('wfUnknownSteps', { count: unknown }) + ' ›') + '<p class="dim">' + t('wfEvidenceScope') + '</p></div>' : ''}
     ${trace.reported ? btn('traceEvidence', t('wfReportedCount', { count: trace.reported }) + ' ›') : ''}
     ${btn('traceItem', t(selected.uid ? 'wfTraceSource' : 'wfDetail') + ' ›')}
   </div>`
  }
  function operation(name: string) {
    const label = Object.hasOwn(operationNames, name) ? t(operationNames[name]) : ''
    return (label ? '<span class="op-label">' + label + '</span> ' : '') + esc(name)
  }
  function detail(e: TraceEntry, i: number) {
    const hint = attribution(e)
    const subset = allSteps ? e.steps : e.steps.filter(matches)
    const stepRows = e.steps
      .map((s, n) => {
        if (!allSteps && !matches(s)) return ''
        const result = s.exit != null ? t('wfExit') + ' ' + s.exit : t(results[s.result])
        const tone = s.result === 'failed' ? 'red' : s.result === 'passed' ? 'green' : 'dim'
        return `<li><div class="flow-line">
        <span class="flow-seq">${ui.pair(n + 1)}</span>
        ${pill(t(s.compound ? 'wfCompound' : stepKeys[s.kind]), tones[s.kind])}
        ${s.receipt ? pill(t('wfFlowReceipt')) : ''}${clock(s.at)}
       </div>
       <div class="flow-line">
        <strong>${operation(s.name)}</strong>
        <span class="${tone}">${result}</span>
       </div>
       ${s.rules?.map((r) => `<div class="flow-line"><span>${esc(r.name)}</span>${pill(t(results[r.result]), r.result === 'failed' ? 'red' : r.result === 'passed' ? 'green' : 'dim')}</div>`).join('') || ''}</li>`
      })
      .join('')
    return `<div class="flow-detail">
     <div class="flow-line">${pill(t(actionKeys[e.kind]), 'blue')}
      ${e.group ? pill(t('wfChain', { n: e.group })) : ''}${e.outcome ? state({ status: e.outcome }) : ''}</div>
     <h2>${esc(route(e))}</h2>
     ${e.at ? '<div class="dim">' + ui.date(e.at) + ' · ' + timeRange(e) + '</div>' : ''}
     ${e.end && e.reply ? '<small>' + t('wfReturnedAt', { time: stamp(e.end) }) + '</small>' : ''}
     ${e.subject ? '<p>' + esc(e.subject) + '</p>' : ''}
     ${hint ? '<div class="hint">' + t(hint) + '</div>' : ''}
     ${e.incomplete ? '<p class="dim">' + t('wfTraceGap') + '</p>' : ''}
     <div class="flow-actions">${prompts(e, i)}
      ${e.round && g.turns?.[e.round - 1] ? btn('traceTurn:' + i, t('wfFlowRound', { n: e.round }) + ' ›') : ''}
     </div>
     <h3>${t('wfCallSteps', { count: subset.length })}</h3>
     ${!allSteps ? btn('flowFilter:all', t('wfShowAllSteps')) : ''}
     ${stepRows ? '<p class="dim">' + t('wfEvidenceHint') + '</p><ol class="flow-steps">' + stepRows + '</ol>' : '<p>' + t('wfStepsMissing') + '</p>'}
   </div>`
  }
  return { canvas, overview, detail, route, prompts }
}

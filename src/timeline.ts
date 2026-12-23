import { counted, total, HOUR, midnightBJ, type NeedRecord, type Row, type Span, type UnreadInterval } from './model.ts'
export const dateBJ = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(0, 10)
export const clock = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(11, 19)
export const stamp = (ms: number) => (ms ? dateBJ(ms) + ' ' + clock(ms) : '未确认')
export const duration = (ms: number) => {
  const s = Math.floor(ms / 1000)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
}
export const rolling = (range: string) => range === '3' || range === '6'
export function windowFor(range: string, now: number) {
  const zero = midnightBJ(now)
  if (range === 'work') return { from: zero + 8 * HOUR, to: zero + 20 * HOUR }
  if (rolling(range)) return { from: now - Number(range) * HOUR, to: now }
  return { from: zero, to: zero + 24 * HOUR }
}
export type Period = ReturnType<typeof windowFor>
export function timeAt({ from, to }: Period, fraction: number) {
  return Math.floor(from + (to - from) * Math.max(0, Math.min(1, fraction)))
}
export function probeTime(at: number, now: number) {
  const day = midnightBJ(at) - midnightBJ(now)
  return (
    (day < 0 ? '昨日 ' : day > 0 ? '明日 ' : '') +
    (Math.floor(at / 1000) > Math.floor(now / 1000) ? '未来 ' : '') +
    clock(at)
  )
}
export function marks({ from, to }: Period, width: number) {
  const count = width >= 570 ? 6 : width >= 310 ? 4 : width >= 225 ? 3 : 2
  return Array.from({ length: count + 1 }, (_, i) => {
    const t = from + ((to - from) * i) / count
    return {
      x: (100 * i) / count,
      label: i === count && t === midnightBJ(t) ? '24:00' : clock(t).slice(0, 5)
    }
  })
}
// Each rolling view reserves the right half for orientation only.
// Filter records on the real window. Project those records onto the
// left half, including the visual floor, so even very short turns end by "now".
export function timeScale(range: string, now: number, width: number, zoom = 1) {
  const period = windowFor(range, now)
  const centered = rolling(range)
  const display = centered ? { from: period.from, to: now + (now - period.from) } : period
  const pos = ((now - display.from) * 100) / (display.to - display.from)
  const dataWidth = centered ? width / 2 : width
  if (!centered)
    return {
      period,
      display,
      pos,
      dataWidth,
      ticks: marks(display, width).map((t) => ({ ...t, future: false }))
    }
  // Keep a single label for now, on the marker. Use symmetric graduations
  // and avoid squeezing endpoint labels against their neighbors.
  const count =
    zoom > 1
      ? width >= 1440
        ? 24
        : width >= 700
          ? 12
          : 6
      : width >= 1000
        ? 12
        : width >= 390
          ? 6
          : width >= 254
            ? 4
            : 2
  const ticks = Array.from({ length: count + 1 }, (_, i) => {
    const t = display.from + ((display.to - display.from) * i) / count
    return { x: (100 * i) / count, label: clock(t).slice(0, 5), future: t > now }
  }).filter((t) => t.x !== pos)
  return { period, display, pos, dataWidth, ticks }
}
export type RecordPart = {
  span: Span
  pause: boolean
  kind: 'pause' | 'sample' | 'working' | 'finished'
  a: number
  b: number
}
export function parts(row: Row, { from, to }: Period) {
  const list: RecordPart[] = []
  for (const pause of [false, true]) {
    for (const span of pause ? row.pauses : row.spans) {
      const start = span.start || span.resume || 0,
        last = span.until
      if (
        !last ||
        last < from ||
        start >= to ||
        (!start && last >= to) ||
        (start && last === from && start < from)
      )
        continue
      if (start > last) continue
      const a = Math.max(from, start || last),
        b = Math.min(to, last)
      const kind = pause
        ? 'pause'
        : span.result === 'working'
          ? 'working'
          : !span.start || (!span.end && span.result !== 'suspended')
            ? 'sample'
            : 'finished'
      list.push({ span, pause, kind, a, b })
    }
  }
  return list.sort((x, y) => x.a - y.a || y.b - x.b)
}
// Keep zero-length observations for review even when they occupy no time on the chart.
export function incomplete(row: Row, period: Period) {
  return parts(row, period).filter(
    ({ span, pause }) =>
      !pause &&
      (!span.start || (!span.end && !['working', 'suspended'].includes(span.result)) || !!span.gaps?.length)
  )
}
type Paint = {
  kind: 'working' | 'finished' | 'pause'
  a: number
  b: number
}
// Keep slim marks tall: a narrow horizontal radius and a longer vertical
// radius soften only their ends. Wide marks approach a 3px quarter circle.
export function cap(width: number) {
  return { x: Math.min(width / 2, 3 * Math.tanh(width / 5.5)), y: 1.95 + 1.05 * Math.tanh(width / 5) }
}
export function layout(row: Row, period: Period, width: number, density = 0) {
  const { from, to } = period
  const scale = width / (to - from)
  // Translate a rolling view by whole *device* pixels. Otherwise Chromium
  // snaps each edge independently, changing the apparent widths and gaps
  // between static records as time moves. Share one phase across all tracks,
  // without changing the measured times or the widths of historical records.
  const origin = from * scale
  const phase = density > 0 ? origin - Math.round(origin * density) / density : 0
  const targets: (Paint & { original: RecordPart; piece: number; start: number; end: number })[] = []
  const changes: { at: number; kind: Paint['kind']; delta: number }[] = []
  for (const original of parts(row, period)) {
    const { span, pause } = original
    const kind = pause ? 'pause' : span.result === 'working' ? 'working' : 'finished'
    // Keep the uncut boundaries until projection so cropped edges stay flat.
    for (const [piece, [a, b]] of counted(span).entries()) {
      if (b <= from || a >= to || a >= b) continue
      targets.push({ original, kind, a, b, piece, start: a, end: b })
      changes.push({ at: a, kind, delta: 1 }, { at: b, kind, delta: -1 })
    }
  }
  // Simultaneous work takes precedence over a wait in a different session.
  // No two runs overlap, and only exactly contiguous runs of one color join.
  // Track concurrent depth (2 / 3+) in parallel so bars show multitasking intensity
  // without altering deduplicated work totals or base segment geometry.
  const active = { working: 0, finished: 0, pause: 0 }
  const runs: Paint[] = []
  const depthRuns: (Paint & { kind: 'working' | 'finished'; level: 2 | 3 })[] = []
  let previous = 0
  for (const { at, kind, delta } of changes.sort((x, y) => x.at - y.at)) {
    if (previous < at) {
      const color = active.working ? 'working' : active.finished ? 'finished' : active.pause ? 'pause' : null
      if (color) {
        const last = runs.at(-1)
        if (last?.kind === color && last.b === previous) last.b = at
        else runs.push({ kind: color, a: previous, b: at })
        if (color === 'working' || color === 'finished') {
          const count = color === 'working' ? active.working + active.finished : active.finished
          if (count >= 2) {
            const level = Math.min(3, count) as 2 | 3
            const prevDepth = depthRuns.at(-1)
            if (prevDepth?.kind === color && prevDepth.level === level && prevDepth.b === previous)
              prevDepth.b = at
            else depthRuns.push({ kind: color, level, a: previous, b: at })
          }
        }
      }
    }
    active[kind] += delta
    previous = at
  }
  function project<T extends Paint>(item: T) {
    const a = Math.max(from, item.a),
      b = Math.min(to, item.b)
    const real = (b - a) * scale
    let w = Math.min(width, Math.max(1, real))
    const left = real < 1 && item.kind === 'working' ? (b - from) * scale - w : (a - from) * scale
    let x = Math.max(0, Math.min(width - w, left))
    if (density > 0) {
      const edge = (px: number) => Math.round((px + phase) * 64) / 64
      // Viewport boundaries and now remain fixed. A clipped run may only
      // grow at its moving edge. The same projection is used for hit tests.
      if (a === from) {
        if (b < to) w = Math.min(width, Math.max(1, edge(real)))
      } else if (b === to) {
        x = Math.max(0, Math.min(width - 1, edge((a - from) * scale)))
        w = width - x
      } else x = Math.max(0, Math.min(width - w, edge(left)))
    }
    const radius = cap(w).x
    return {
      ...item,
      a,
      b,
      x,
      w,
      startRadius: item.a < from ? 0 : radius,
      endRadius: item.b > to ? 0 : radius
    }
  }
  const items = runs.filter((x) => x.b > from && x.a < to).map(project)
  for (let i = 1; i < items.length; i++) {
    if (items[i - 1].b === items[i].a) items[i - 1].endRadius = items[i].startRadius = 0
  }
  // Stabilize the 1 CSS pixel grid against rolling window translation.
  const gridOrigin = density > 0 ? Math.round(origin * density) / density : origin
  const depths = depthRuns.filter((x) => x.b > from && x.a < to).map(project)
  return { items, targets: targets.map(project), depths, gridOrigin }
}
// Touching paint gets one exterior clip. Optional visual joins bridge small
// gaps on a CSS pixel grid, independent of the display density. Neither path
// changes the original intervals or their individual hit targets.
type Piece = ReturnType<typeof layout>['items'][number]
export const MERGE_GAP = 3
const MIN_WIDTH = 3
// Fit a colored layer or hit area to its own visible contour. In a merged
// region leave the original targets intact so that the gaps stay detectable.
export function fitPiece<T extends Piece>(item: T, group: { x: number; w: number; joined: boolean }): T {
  if (item.w >= MIN_WIDTH || (group.joined && item.kind === 'finished')) return item
  const w = Math.min(group.w, MIN_WIDTH)
  const offset = (w - item.w) * (item.kind === 'working' ? 1 : 0.5)
  const x = Math.max(group.x, Math.min(group.x + group.w - w, item.x - offset))
  const radius = cap(w).x
  return { ...item, x, w, startRadius: radius, endRadius: radius }
}
export function contours(items: Piece[], density: number, gap = 0, origin = 0, limit = Infinity) {
  const grid = (x: number) => Math.round(x + origin)
  const pixel = (x: number) => Math.round(x * density)
  // Chromium lays out left and width separately in 1/64px units. Derive the
  // parent from the same edges as the standalone pieces before nesting them.
  // Subtracting two raw lengths first can clip a whole device pixel.
  const unit = (x: number) => Math.floor(x * 64) / 64
  const groups: { left: number; right: number; parts: Piece[]; gridEnd: number }[] = []
  for (const item of items) {
    const prev = groups.at(-1)
    const gridEnd = grid(item.x + item.w)
    const left = unit(item.x),
      end = left + unit(item.w)
    if (!prev || (gap ? grid(item.x) - prev.gridEnd > gap : pixel(left) > pixel(prev.right)))
      groups.push({ left, right: end, parts: [item], gridEnd })
    else {
      prev.left = Math.min(prev.left, left)
      prev.gridEnd = Math.max(prev.gridEnd, gridEnd)
      prev.right = Math.max(prev.right, end)
      prev.parts.push(item)
    }
  }

  // Grow only the final narrow silhouettes, not every contributing turn.
  // Preserve both original endpoints and, where possible, one clear pixel
  // on each side. The packed fallback is 2 CSS pixels. The same integer
  // device grid moves with history, so the choice cannot flicker on scroll.
  let previous = 0
  const contours = groups.map(({ left, right, parts }, i) => {
    const first = parts[0],
      last = parts.at(-1)!
    const joined = gap > 0 && parts.some((p, j) => j > 0 && p.a > parts[j - 1].b)
    const start = pixel(left),
      end = pixel(right)
    const next = groups[i + 1]
    if (end - start < pixel(MIN_WIDTH)) {
      const max = pixel(limit)
      const before = Math.max(0, start - (i ? previous + 1 : 0))
      const after = Math.max(0, (next ? pixel(next.left) - 1 : max) - end)
      const needed = pixel(MIN_WIDTH) - (end - start)
      const extra = Math.min(needed, Math.max(pixel(2) - (end - start), before + after))
      const desired = last.kind === 'working' ? extra : Math.round(extra / 2)
      const growLeft = Math.min(
        start,
        Math.max(end + extra - max, Math.min(before, Math.max(extra - after, desired)))
      )
      const size = Math.min(limit, MIN_WIDTH, Math.max(2, (end - start + extra) / density))
      const anchor = last.kind === 'working' ? right - size : (start - growLeft) / density
      left = Math.max(0, Math.min(limit - size, anchor))
      right = left + size
    }
    previous = pixel(right)
    const width = right - left
    const radius = cap(width).x
    return {
      x: left,
      w: width,
      parts,
      joined,
      a: first.a,
      b: last.b,
      // At a selected time boundary the visible silhouette still has an
      // outside edge. Only shared, internal color seams should be square.
      startRadius: radius,
      endRadius: radius
    }
  })
  // At extreme densities the two-pixel floor can consume the last blank
  // column. Square only that internal seam; keep both targets independent.
  for (let i = 1; i < contours.length; i++) {
    const prev = contours[i - 1],
      next = contours[i]
    if (pixel(prev.x + prev.w) >= pixel(next.x)) prev.endRadius = next.startRadius = 0
  }
  return contours
}
export function description(item: RecordPart) {
  const { span: s, pause } = item,
    start = s.start || s.resume || 0
  const ongoing = !s.end && (s.result === 'working' || s.result === 'suspended' || pause)
  const label = pause
    ? s.result === 'blocked'
      ? '受阻 · 等待确认'
      : '受阻 · 等待输入'
    : s.result === 'working'
      ? '进行中'
      : s.result === 'suspended'
        ? '受阻'
        : !start
          ? '记录不完整 · 仅确认结束'
          : item.kind === 'sample'
            ? '记录不完整'
            : '已结束'
  const from = s.start ? stamp(s.start) : s.resume ? '恢复观测 ' + stamp(s.resume) : '开始未确认'
  const to = s.end ? stamp(s.end) : ongoing ? '截至 ' + stamp(s.until) : '最后确认 ' + stamp(s.until)
  const elapsed = start
    ? (s.start && s.result !== 'lost' ? '' : '≥ ') + duration(total([s], 0, s.until))
    : '未计时'
  const note = [
    s.gaps?.length ? '记录不完整 · ' + s.gaps.length + ' 个缺口未计时' : '',
    s.waits?.length ? '已扣除受阻时间' : '',
    s.retries ? '模型重试 ' + s.retries + ' 次' : ''
  ]
    .filter(Boolean)
    .join(' · ')
  return { label, from, to, elapsed, note }
}

export type NeedSegment = {
  key: string
  a: number
  b: number
  x: number
  w: number
  startRadius: number
  endRadius: number
  level: 1 | 2 | 3
  records: NeedRecord[]
}

// Sweep-line projection for the pinned needs-you track: computes concurrent
// waiting intensity (1 / 2 / 3+) without touching Bot work totals.
export function layoutNeeds(
  records: readonly NeedRecord[],
  period: Period,
  width: number,
  now: number,
  density = 0,
  paintLimit = width
): NeedSegment[] {
  const { from, to } = period
  if (width <= 0 || to <= from) return []
  const clamped: { record: NeedRecord; a: number; b: number }[] = []
  const points = new Set<number>()
  for (const record of records) {
    const end = record.end || now
    if (end <= from || record.start >= to || record.start >= end) continue
    const a = Math.max(from, record.start)
    const b = Math.min(to, end)
    if (a >= b) continue
    clamped.push({ record, a, b })
    points.add(a)
    points.add(b)
  }
  if (!clamped.length) return []
  const sorted = [...points].sort((x, y) => x - y)
  const slices: { a: number; b: number; records: NeedRecord[] }[] = []
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i],
      b = sorted[i + 1]
    if (a >= b) continue
    const active = clamped
      .filter((c) => c.a <= a && c.b >= b)
      .map((c) => c.record)
      .sort((x, y) => (x.end === 0 ? 0 : 1) - (y.end === 0 ? 0 : 1) || x.start - y.start || x.number - y.number)
    if (!active.length) continue
    const prev = slices.at(-1)
    if (
      prev &&
      prev.b === a &&
      prev.records.length === active.length &&
      prev.records.every((r, idx) => r.uid === active[idx].uid && r.start === active[idx].start)
    ) {
      prev.b = b
    } else {
      slices.push({ a, b, records: active })
    }
  }
  const scale = width / (to - from)
  const origin = from * scale
  const phase = density > 0 ? origin - Math.round(origin * density) / density : 0
  const maxRight = Math.max(0, Math.min(width, paintLimit))
  const seenKeys = new Map<string, number>()
  const out = slices.map((s) => {
    const real = (s.b - s.a) * scale
    let w = Math.min(maxRight, Math.max(MIN_WIDTH, real))
    const ongoing = s.records.some((r) => r.end === 0)
    const left = real < MIN_WIDTH && ongoing ? (s.b - from) * scale - w : (s.a - from) * scale
    let x = Math.max(0, Math.min(Math.max(0, maxRight - w), left))
    if (density > 0) {
      const edge = (px: number) => Math.round((px + phase) * 64) / 64
      if (s.a === from && s.b < to) w = Math.min(maxRight, Math.max(MIN_WIDTH, edge(real)))
      else if (s.b === to) {
        x = Math.max(0, Math.min(Math.max(0, maxRight - MIN_WIDTH), edge((s.a - from) * scale)))
        w = Math.max(0, maxRight - x)
      } else {
        x = Math.max(0, Math.min(Math.max(0, maxRight - w), edge(left)))
      }
    }
    const radius = cap(w).x
    const level = Math.min(3, s.records.length) as 1 | 2 | 3
    const baseKey = 'ny|' + s.records.map((r) => r.uid + '@' + r.start + ':' + r.end).join(',')
    const occ = seenKeys.get(baseKey) ?? 0
    seenKeys.set(baseKey, occ + 1)
    return {
      key: baseKey + '#' + occ,
      a: s.a,
      b: s.b,
      x,
      w,
      startRadius: radius,
      endRadius: radius,
      level,
      records: s.records
    }
  })
  for (let i = 1; i < out.length; i++) {
    if (out[i - 1].b === out[i].a) out[i - 1].endRadius = out[i].startRadius = 0
  }
  return out
}

export type UnreadSegment = {
  key: string
  a: number
  b: number
  x: number
  w: number
  startRadius: number
  endRadius: number
  level: 1 | 2 | 3
  records: UnreadInterval[]
}

// Sweep-line projection for the pinned unread-replies track: computes concurrent
// waiting intensity (1 / 2 / 3+) without touching Bot work totals.
export function layoutUnread(
  records: readonly UnreadInterval[],
  period: Period,
  width: number,
  now: number,
  density = 0,
  paintLimit = width
): UnreadSegment[] {
  const { from, to } = period
  if (width <= 0 || to <= from) return []
  const clamped: { record: UnreadInterval; a: number; b: number }[] = []
  const points = new Set<number>()
  for (const record of records) {
    const end = record.end || now
    if (end <= from || record.start >= to || record.start >= end) continue
    const a = Math.max(from, record.start)
    const b = Math.min(to, end)
    if (a >= b) continue
    clamped.push({ record, a, b })
    points.add(a)
    points.add(b)
  }
  if (!clamped.length) return []
  const sorted = [...points].sort((x, y) => x - y)
  const slices: { a: number; b: number; records: UnreadInterval[] }[] = []
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i],
      b = sorted[i + 1]
    if (a >= b) continue
    const active = clamped
      .filter((c) => c.a <= a && c.b >= b)
      .map((c) => c.record)
      .sort((x, y) => (x.end === 0 ? 0 : 1) - (y.end === 0 ? 0 : 1) || x.start - y.start || x.uid.localeCompare(y.uid))
    if (!active.length) continue
    const prev = slices.at(-1)
    if (
      prev &&
      prev.b === a &&
      prev.records.length === active.length &&
      prev.records.every((r, idx) => r.uid === active[idx].uid && r.start === active[idx].start)
    ) {
      prev.b = b
    } else {
      slices.push({ a, b, records: active })
    }
  }
  const scale = width / (to - from)
  const origin = from * scale
  const phase = density > 0 ? origin - Math.round(origin * density) / density : 0
  const maxRight = Math.max(0, Math.min(width, paintLimit))
  const seenKeys = new Map<string, number>()
  const out = slices.map((s) => {
    const real = (s.b - s.a) * scale
    let w = Math.min(maxRight, Math.max(MIN_WIDTH, real))
    const ongoing = s.records.some((r) => r.end === 0)
    const left = real < MIN_WIDTH && ongoing ? (s.b - from) * scale - w : (s.a - from) * scale
    let x = Math.max(0, Math.min(Math.max(0, maxRight - w), left))
    if (density > 0) {
      const edge = (px: number) => Math.round((px + phase) * 64) / 64
      if (s.a === from && s.b < to) w = Math.min(maxRight, Math.max(MIN_WIDTH, edge(real)))
      else if (s.b === to) {
        x = Math.max(0, Math.min(Math.max(0, maxRight - MIN_WIDTH), edge((s.a - from) * scale)))
        w = Math.max(0, maxRight - x)
      } else {
        x = Math.max(0, Math.min(Math.max(0, maxRight - w), edge(left)))
      }
    }
    const radius = cap(w).x
    const level = Math.min(3, s.records.length) as 1 | 2 | 3
    const baseKey = 'ur|' + s.records.map((r) => r.uid + '@' + r.start + ':' + r.end).join(',')
    const occ = seenKeys.get(baseKey) ?? 0
    seenKeys.set(baseKey, occ + 1)
    return {
      key: baseKey + '#' + occ,
      a: s.a,
      b: s.b,
      x,
      w,
      startRadius: radius,
      endRadius: radius,
      level,
      records: s.records
    }
  })
  for (let i = 1; i < out.length; i++) {
    if (out[i - 1].b === out[i].a) out[i - 1].endRadius = out[i].startRadius = 0
  }
  return out
}

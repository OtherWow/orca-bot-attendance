// Minimal Open XML workbook. Text cells are inline strings, including values
// beginning with '=','+' or '@'. No active content or external relationships.
import { total, type Row } from './model.ts'
import { duration, parts, stamp, description, type Period } from './timeline.ts'
const enc = new TextEncoder()
function crc(bytes: Uint8Array) {
  let c = 0xffffffff
  for (const byte of bytes) {
    c ^= byte
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}
function zip(files: Record<string, string>) {
  const chunks: Uint8Array[] = [],
    index: Uint8Array[] = []
  let offset = 0
  const fields = (...numbers: number[]) => new Uint8Array(numbers.flatMap((n) => [n & 255, (n >>> 8) & 255]))
  for (const [path, content] of Object.entries(files)) {
    const name = enc.encode(path),
      bytes = enc.encode(content)
    const sum = crc(bytes),
      n = bytes.length
    const body = fields(20, 0, 0, 0, 33, sum, sum >>> 16, n, n >>> 16, n, n >>> 16, name.length, 0)
    const local = fields(0x4b50, 0x403)
    chunks.push(local, body, name, bytes)
    index.push(fields(0x4b50, 0x201, 20), body, fields(0, 0, 0, 0, 0, offset, offset >>> 16), name)
    offset += local.length + body.length + name.length + n
  }
  const size = index.reduce((n, b) => n + b.length, 0),
    count = Object.keys(files).length
  const footer = fields(0x4b50, 0x605, 0, 0, count, count, size, size >>> 16, offset, offset >>> 16, 0)
  const archive = new Uint8Array(offset + size + footer.length)
  let at = 0
  for (const block of [...chunks, ...index, footer]) {
    archive.set(block, at)
    at += block.length
  }
  return archive.buffer
}
const escapeXml = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const types = 'application/vnd.openxmlformats-officedocument.spreadsheetml.'
function sheet(rows: (string | number)[][]) {
  const columns = rows[0]
    .map((_, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="26" customWidth="1"/>')
    .join('')
  const xml = rows
    .map(
      (row, i) =>
        '<row r="' +
        (i + 1) +
        '">' +
        row
          .map((v, j) => {
            const ref = String.fromCharCode(65 + j) + (i + 1)
            return (
              '<c r="' +
              ref +
              '" ' +
              (typeof v === 'number'
                ? 't="n"><v>' + v + '</v>'
                : 't="inlineStr"><is><t xml:space="preserve">' + escapeXml(v) + '</t></is>') +
              '</c>'
            )
          })
          .join('') +
        '</row>'
    )
    .join('')
  return (
    '<worksheet xmlns="' +
    main +
    '"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>' +
    columns +
    '</cols><sheetData>' +
    xml +
    '</sheetData><autoFilter ref="A1:' +
    String.fromCharCode(64 + rows[0].length) +
    rows.length +
    '"/></worksheet>'
  )
}
const links = (entries: string[][]) =>
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  entries
    .map(
      ([type, path], i) =>
        '<Relationship Id="rId' + (i + 1) + '" Type="' + rel + '/' + type + '" Target="' + path + '"/>'
    )
    .join('') +
  '</Relationships>'
export function workbook(
  rows: Row[],
  period: Period,
  now: number,
  scope: string,
  source: (g: string) => string,
  host: (h: string) => string
) {
  const summary: (string | number)[][] = [
    [
      'Bot',
      '主机',
      '统计范围',
      '状态',
      '今日时长',
      '区间去重秒数',
      '区间开始（北京）',
      '区间结束（北京）',
      '快照时间（北京）'
    ]
  ]
  const detail: (string | number)[][] = [
    [
      'Bot',
      '主机',
      '来源',
      '记录类型',
      '开始（北京）',
      '结束或最后观测（北京）',
      '本段时长',
      '区间内计时秒数',
      '计时口径'
    ]
  ]
  for (const r of rows) {
    const who = [r.bot.name, host(r.bot.host)]
    const status =
      [
        r.active.length ? '进行中' : '',
        r.waiting.length ? '受阻' : '',
        r.unknown ? '待核实' : '',
        r.elsewhere.length ? '其他来源进行中' : ''
      ]
        .filter(Boolean)
        .join('、') || '空闲'
    summary.push([
      ...who,
      scope,
      status,
      duration(r.today),
      total(r.spans, period.from, period.to) / 1000,
      stamp(period.from),
      stamp(period.to),
      stamp(now)
    ])
    for (const part of parts(r, period)) {
      const d = description(part)
      detail.push([
        ...who,
        source(part.span.group) + (part.span.worker ? ' · 子会话' : ''),
        d.label,
        d.from,
        d.to,
        d.elapsed,
        part.pause ? 0 : total([part.span], part.a, part.b) / 1000,
        part.pause ? '等待不计时' : [d.note, '并发仅在汇总中去重'].filter(Boolean).join(' · ')
      ])
    }
  }
  return zip({
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="' +
      types +
      'sheet.main+xml"/>' +
      [1, 2]
        .map(
          (i) =>
            '<Override PartName="/xl/worksheets/sheet' +
            i +
            '.xml" ContentType="' +
            types +
            'worksheet+xml"/>'
        )
        .join('') +
      '</Types>',
    '_rels/.rels': links([['officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml':
      '<workbook xmlns="' +
      main +
      '" xmlns:r="' +
      rel +
      '"><sheets><sheet name="工作汇总" sheetId="1" r:id="rId1"/><sheet name="工作明细" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': links([
      ['worksheet', 'worksheets/sheet1.xml'],
      ['worksheet', 'worksheets/sheet2.xml']
    ]),
    'xl/worksheets/sheet1.xml': sheet(summary),
    'xl/worksheets/sheet2.xml': sheet(detail)
  })
}

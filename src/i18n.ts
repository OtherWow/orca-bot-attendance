import { en, hans, hant, type Key } from './locales.ts'
export type { Key }
export const dictionaries = { en, 'zh-Hans': hans, 'zh-Hant': hant }
export type Locale = keyof typeof dictionaries
export type LocaleReport = { locale: Locale; localeAt: number }
export function newerLocale(report: LocaleReport, previous?: LocaleReport) {
  return Number.isSafeInteger(report.localeAt) && report.localeAt > (previous?.localeAt ?? 0)
}
type Values = Record<string, string | number>
export type Message = { key: Key; values?: Values }

export function resolveLocale(tag: unknown): Locale {
  if (typeof tag !== 'string') return 'en'
  try {
    // Parse only the language, script and region. Extensions (including private use)
    // must never override an explicit script or region.
    // Intl.Locale rejects the legacy BCP 47 extlang slot (e.g. zh-cmn-Hant).
    // Strip only that slot after the primary zh, leaving script and region intact.
    const normalized = tag
      .trim()
      .replaceAll('_', '-')
      .replace(/^zh(?:-[a-z]{3}){1,3}(?=-|$)/i, 'zh')
    const { language, script, region } = new Intl.Locale(normalized)
    if (language !== 'zh') return 'en'
    if (script) return script === 'Hant' ? 'zh-Hant' : script === 'Hans' ? 'zh-Hans' : 'en'
    return region === 'TW' || region === 'HK' || region === 'MO' ? 'zh-Hant' : 'zh-Hans'
  } catch {
    return 'en'
  }
}

export function message(key: Key, values?: Values): Message {
  return values ? { key, values } : { key }
}

// These are the original v1 ledger diagnostics. Match only known warning fields,
// never user text or entire rendered fragments. Keep the storage wire format stable.
const warnings = new Map(
  (Object.keys(hans) as Key[]).filter((key) => key.startsWith('warn')).map((key) => [hans[key], key])
)

export function createI18n(raw: unknown, translations?: Partial<Record<Key, string>>) {
  const locale = resolveLocale(raw)
  const dictionary = translations ?? dictionaries[locale]
  const numbers = new Intl.NumberFormat(locale)
  const digits = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false })
  const number = numbers.format
  const pair = digits.format
  const dates = (year: boolean) =>
    new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      year: year ? 'numeric' : undefined,
      month: locale === 'en' ? 'short' : 'numeric',
      day: 'numeric'
    })
  const full = dates(true),
    short = dates(false)
  // Same fixed UTC+8 axis as midnightBJ, independent of the machine's time zone.
  const date = (ms: number, year = true) => (year ? full : short).format(ms + 8 * 3600_000)
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const clock = (ms: number) => time.format(ms + 8 * 3600_000)
  const duration = (ms: number) => {
    const seconds = Math.floor(ms / 1000)
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pair).join(':')
  }
  function t(key: Key, values: Values = {}) {
    const template = dictionary[key] || en[key]
    return template.replace(/\{(\w+)\}/g, (token, name) => {
      const value = values[name]
      return typeof value === 'number' ? number(value) : (value ?? token)
    })
  }
  const count = (one: Key, many: Key, n: number) => t(n === 1 ? one : many, { count: n })
  function warning(text: string) {
    const key = warnings.get(text)
    if (key) return t(key)
    const omitted = /^(\d+) 台主机未覆盖$/.exec(text)
    return omitted ? count('omittedOne', 'omitted', Number(omitted[1])) : text
  }
  // Older workers may still send plain text while an update is reloading.
  const format = (msg: Message | string) => (typeof msg === 'string' ? msg : t(msg.key, msg.values))
  return { locale, t, count, number, pair, date, clock, duration, warning, format }
}
export const english = createI18n('en')

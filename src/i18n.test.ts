import { assert, test } from 'orca/testing'
import { createI18n, dictionaries, english, message, resolveLocale, type Key } from './i18n.ts'
import { probeTime } from './timeline.ts'

test('host locale resolution respects explicit scripts, regions and unsupported inputs', () => {
  for (const tag of [
    'zh',
    'zh-CN',
    'zh_sG',
    'ZH-hAnS_tw',
    'zh-Hans-HK',
    'zh-MY',
    'zh-CN-x-hant',
    'zh-cmn-Hans-CN',
    'ZH_CMN_hans_TW',
    'zh-cmn-CN-x-Hant',
    ' zh_HANS '
  ])
    assert.equal(resolveLocale(tag), 'zh-Hans', tag)
  for (const tag of [
    'zh-Hant',
    'zh-tW',
    'ZH_hk',
    'zh_MO',
    'zh-Hant-cn',
    'ZH_HANT_SG',
    'zh-TW-u-nu-latn',
    'zh-cmn-Hant-TW',
    'ZH_cmn_hANT_CN',
    'zh-yue-HK-u-nu-latn'
  ])
    assert.equal(resolveLocale(tag), 'zh-Hant', tag)
  for (const tag of [
    undefined,
    null,
    12,
    {},
    '',
    'en',
    'EN_us',
    'fr-CA',
    'ja',
    'zh-Latn-TW',
    'zh-cmn-Latn-TW',
    'en-cmn-Hant-TW',
    'zh-cmn--TW',
    'en-Hant-TW',
    'zh---TW',
    'zhx'
  ])
    assert.equal(resolveLocale(tag), 'en')
})

test('the workflow action has a short label and a full accessible name in every locale', () => {
  for (const [locale, short, full] of [
    ['en', 'Workflow', 'View Current Chat Workflow'],
    ['zh-Hans', '工作流', '查看当前聊天工作流'],
    ['zh-Hant', '工作流', '檢視目前聊天工作流']
  ]) {
    const ui = createI18n(locale)
    assert.equal(ui.t('wfCurrentShort'), short)
    assert.equal(ui.t('wfCurrent'), full)
  }
})

test('all dictionaries have the exact same nonempty keys and interpolation parameters', () => {
  const fields = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort()
  for (const [locale, dict] of Object.entries(dictionaries)) {
    assert.deepEqual(Object.keys(dict).sort(), Object.keys(dictionaries.en).sort())
    for (const key of Object.keys(dictionaries.en) as Key[]) {
      const label = locale + '.' + key
      assert.ok(dict[key].trim(), label)
      assert.deepEqual(fields(dict[key]), fields(dictionaries.en[key]), label)
      assert.ok(!/[{}]/.test(dict[key].replace(/\{\w+\}/g, '')), label)
    }
  }
})

test('missing entries use English and inserted user text is never reinterpreted', () => {
  const ui = createI18n('zh-TW', { all: '全部' })
  assert.equal(ui.t('refresh'), 'Refresh')
  assert.equal(ui.t('heading', { scope: '{scope} $& 工作面板' }), "{scope} $& 工作面板 · Today's work")
  assert.equal(ui.count('bot', 'bots', 1), '1 bot')
  assert.equal(ui.count('bot', 'bots', 0), '0 bots')
  assert.equal(ui.count('bot', 'bots', 2300), '2,300 bots')
  assert.equal(english.warning('1 台主机未覆盖'), '1 host not covered')
  assert.equal(english.warning('3 台主机未覆盖'), '3 hosts not covered')
  assert.equal(english.warning('sample'), 'sample')
  const available = message('available', { version: '2.3.4' })
  assert.equal(english.format(available), 'Version v2.3.4 is available')
  assert.equal(createI18n('zh-Hant').format(available), '發現新版本 v2.3.4')
})

test('presentation follows the host language while all clocks stay on the UTC+8 timeline', () => {
  const midnight = Date.parse('2026-12-15T16:00:00Z')
  for (const tag of Object.keys(dictionaries)) {
    const ui = createI18n(tag)
    assert.equal(ui.clock(midnight), '00:00:00')
    assert.equal(ui.clock(midnight - 1000), '23:59:59')
    assert.equal(ui.duration(360000000 + 122000), '100:02:02')
    assert.ok(ui.date(midnight).includes('16'))
    assert.ok(ui.date(midnight - 1).includes('15'))
    assert.equal(probeTime(midnight - 1, midnight, ui), ui.t('yesterday') + ' 23:59:59')
  }
})

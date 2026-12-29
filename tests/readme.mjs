import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, relative } from 'node:path'

const read = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const manifest = JSON.parse(read('orca-plugin.json'))
const files = ['README.md', 'README.zh-Hant.md', 'README.en.md']
const nav = ['简体中文', '繁體中文', 'English']
  .map((lang, i) => '[' + lang + '](' + files[i] + ')')
  .join(' · ')
const code = (doc) => Array.from(doc.matchAll(/`{3}sh\n([\s\S]+?)\n`{3}/g), (m) => m[1])
const commands = [
  'orca plugin install OtherWow/orca-bot-attendance@v' + manifest.version,
  'orca plugin list\norca plugin update otherwow.bot-attendance'
]
const contributors = ['OtherWow', 'nlzx01']
const overviewPR = 'https://github.com/OtherWow/orca-bot-attendance/pull/5'
const reopenPR = 'https://github.com/OtherWow/orca-bot-attendance/pull/4'
const publicLinks = new Set([overviewPR, reopenPR])
const overviewLink = `[#5](${overviewPR})`
const reopenLink = `[#4](${reopenPR})`
const creditsByLanguage = [
  {
    OtherWow: '作者与维护者',
    nlzx01: `三栏总览与独立时间轴开关（${overviewLink}）· 跳转时重开本机历史会话（${reopenLink}）`
  },
  {
    OtherWow: '作者與維護者',
    nlzx01: `三欄總覽與獨立時間軸開關（${overviewLink}）· 前往本機歷史對話時重新開啟分頁（${reopenLink}）`
  },
  {
    OtherWow: 'Author and maintainer',
    nlzx01: `Three-column overview and independent timeline toggle (${overviewLink}) · Reopening past local chats with Go to (${reopenLink})`
  }
]
for (const account of contributors) {
  publicLinks.add('https://github.com/' + account)
  publicLinks.add('https://github.com/' + account + '.png?size=64')
}
const expected = [
  'Bot工作面板',
  'Bot 工作面板',
  '**v1.6.1**',
  '1.4.315',
  manifest.engines.orca.slice(2),
  '1.4.320',
  'orca.locale',
  'zh-Hans',
  'zh-Hant',
  'zh-cmn-Hant-TW',
  'zh-CN',
  'zh-SG',
  'UTC+8',
  'HH:MM:SS',
  '08:00–20:00',
  '09:00–09:30',
  '09:20–09:40',
  '30–60',
  '1,800',
  '3,600',
  'avatar.png',
  'botsNewerAgents',
  'DSH',
  'CodeBuddy',
  '600',
  '120',
  '80',
  '240',
  manifest.execution,
  ...manifest.capabilities.map((c) => c.kind),
  'agent.status.changed',
  'workspace.open',
  'terminal.focus',
  'storage:own',
  'node:sqlite',
  'macOS',
  'Windows',
  'profile-state.db',
  'app-update.yml',
  'CFBundleIdentifier',
  'ORCA_APP',
  'needs_you',
  'conversationName',
  'admitted_personal',
  'personTurns',
  'specialty',
  'orca bot list --json',
  '%APPDATA%\\Bot 工作面板\\',
  '~/Library/Application Support/Bot 工作面板/',
  '{count}',
  '{version}',
  '## Contributors'
]
const anchors = (doc) =>
  [...doc.matchAll(/^#{1,6} (.+)$/gm)].map((m) =>
    m[1]
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, '')
      .replaceAll(' ', '-')
  )
const links = (doc) => [...doc.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1])
const destinations = (doc) =>
  links(doc)
    .filter((href) => !href.startsWith('#'))
    .sort()
const behavior = [
  ['若独立页打开失败', '跳转失败也不会恢复', '旧视图的日常刷新', '默认收起「三栏总览」，展开「时间轴」'],
  ['若獨立頁開啟失敗', '切換失敗也不會還原', '舊檢視的一般重新整理', '「三欄總覽」預設收合，「時間軸」預設展開'],
  [
    'If the standalone view fails',
    'even if navigation fails',
    'Routine refreshes from an older view',
    '**Overview** starts collapsed and **Timeline** starts expanded'
  ]
]
for (const [i, file] of files.entries()) {
  const doc = read(file)
  assert.equal(doc.split('\n')[0], nav)
  assert.ok(doc.match(/^## .+$/m)?.[0].includes('v' + manifest.version), file + ' missing release heading')
  assert.deepEqual(code(doc), commands)
  assert.equal(anchors(doc).length, anchors(read(files[0])).length)
  assert.equal(doc.match(/^- \*\*/gm).length, 10)
  for (const item of [...expected, ...behavior[i]]) assert.ok(doc.includes(item), file + ' missing ' + item)
  const sections = doc.split('## Contributors\n')
  assert.equal(sections.length, 2, file + ' must have one Contributors section')
  const credits = sections[1].split('\n')
  const hrefs = links(doc)
  for (const account of contributors) {
    const home = 'https://github.com/' + account
    const entries = credits.filter(
      (line) => line.includes('](' + home + ')') || line.includes('[' + account + ']')
    )
    assert.equal(entries.length, 1, file + ' must credit ' + account + ' once')
    const profile = `[![${account}](${home}.png?size=64)](${home}) [${account}](${home})`
    assert.equal(
      entries[0],
      profile + ' · ' + creditsByLanguage[i][account],
      file + ' invalid credit for ' + account
    )
    // Both the avatar and the account name link to the contributor's profile.
    assert.equal(hrefs.filter((href) => href === home).length, 2, file + ' invalid profile links for ' + account)
    assert.equal(
      hrefs.filter((href) => href === home + '.png?size=64').length,
      1,
      file + ' must have one avatar for ' + account
    )
  }
  for (const pr of [overviewPR, reopenPR]) {
    assert.equal(hrefs.filter((href) => href === pr).length, 1, file + ' must link to ' + pr + ' once')
  }
  assert.deepEqual(destinations(doc), destinations(read(files[0])))
  for (const href of hrefs) {
    if (href.startsWith('https://')) {
      assert.ok(publicLinks.has(href), file + ' unexpected link ' + href)
      continue
    }
    const [path, fragment] = href.split('#')
    let current = resolve('.')
    for (const part of (path || file).split('/')) {
      assert.ok(readdirSync(current).includes(part), file + ' invalid link ' + href)
      current = resolve(current, part)
    }
    assert.ok(!relative('.', current).startsWith('..'))
    if (fragment)
      assert.ok(
        anchors(read(current)).includes(decodeURIComponent(fragment)),
        file + ' invalid anchor ' + href
      )
  }
}
console.log('PASS README navigation, files, anchors, images, attribution, version, commands and shared facts')

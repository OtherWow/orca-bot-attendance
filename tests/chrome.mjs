import * as fs from 'node:fs'
import * as path from 'node:path'

export function findChrome(env = process.env, platform = process.platform) {
  const override = env.CHROME_PATH
  if (override) {
    if (fs.existsSync(override)) return override
    throw new Error('CHROME_PATH does not exist: ' + override)
  }

  const candidates =
    platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : platform === 'win32'
        ? [
            env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            env['PROGRAMFILES(X86)'] &&
              path.join(env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
            env.LOCALAPPDATA &&
              path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
          ].filter(Boolean)
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']

  for (const file of candidates) {
    if (fs.existsSync(file)) return file
  }
  throw new Error('Google Chrome not found. Set CHROME_PATH to the Chrome executable.')
}

// Follow the same path a user takes. Leave Customize as we found it.
export async function refreshPanel(page) {
  const open = await page.isVisible('#filters')
  if (!open) await page.click('#filter')
  await page.click('#filters #refresh')
  await page.locator('#refresh:enabled').waitFor()
  if (!open) await page.click('#filter')
}

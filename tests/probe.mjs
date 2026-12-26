import assert from 'node:assert/strict'

// Independently reconstruct Beijing time from the visible rail, including
// scroll offset. Use browser coordinates, never bar or hit-box coordinates.
export async function checkProbe(page) {
  const frame = () =>
    page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    )
  const read = async (x, y, range) => {
    await page.mouse.move(x, y)
    const m = await page.evaluate(() => {
      const el = document.querySelector('#probe')
      const r = el.querySelector('time').getBoundingClientRect()
      const m = document.querySelector('.marker:not([data-cropped])')?.getBoundingClientRect()
      const a = document.querySelector('.scale .rail').getBoundingClientRect()
      return {
        hidden: el.hidden,
        text: el.textContent,
        line: parseFloat(el.style.getPropertyValue('--x')),
        start: a.left,
        width: a.width,
        left: r.left,
        right: r.right,
        overlap: m && r.left < m.right && r.right > m.left,
        at: Date.now(),
        snap: el.hasAttribute('data-now')
      }
    })
    const context = JSON.stringify({ range, x, y, m })
    assert.ok(!m.hidden && !m.overlap && m.left >= 0 && m.right <= page.viewportSize().width, context)
    assert.ok(Math.abs(m.line - x) < 1, context)
    if ((range === '6' || range === '3') && m.start > 0 && x >= m.start + m.width - 1)
      assert.ok(m.right >= x, context)
    const H = 3600000
    const midnight = Math.floor((m.at + 8 * H) / (24 * H)) * 24 * H - 8 * H
    const from = range === 'day' ? midnight : range === 'work' ? midnight + 8 * H : m.at - Number(range) * H
    const length = range === 'day' ? 24 : range === 'work' ? 12 : Number(range) * 2
    const ms = from + ((x - m.start) / m.width) * length * H
    const parsed = m.text.match(/(\d\d):(\d\d):(\d\d)$/)
    assert.ok(parsed, context)
    const seen = (+parsed[1] * 3600 + +parsed[2] * 60 + +parsed[3]) * 1000
    const diff = Math.abs((((m.snap ? m.at : ms) + 8 * H) % (24 * H)) - seen)
    // Real ticks can run just before the next one-second refresh.
    assert.ok(Math.min(diff, 24 * H - diff) < 2400, context)
    if (!m.snap && ms > m.at + 2500) assert.match(m.text, /未来/, context)
  }
  const probe = page.locator('#probe time')
  for (const width of [300, 390, 766, 797, 1380]) {
    await page.setViewportSize({ width, height: 646 })
    for (const range of ['day', 'work', '3', '6']) {
      await page.click('[data-range="' + range + '"]')
      for (const zoom of [1, 2, 4]) {
        if (zoom > 1) await page.click('#zoom')
        await frame()
        const edges = () =>
          page.evaluate(() => {
            const r = (s) => document.querySelector(s).getBoundingClientRect()
            const full = r('.scale .rail'),
              v = document.querySelector('#viewport')
            return {
              left: r('.scale .member').right,
              right: Math.min(full.right, r('#viewport').left + v.clientWidth),
              now: document.querySelector('.needle') ? r('.needle').left : -1,
              top: full.top,
              y: full.bottom + 3
            }
          })
        const { left, right, now, top, y } = await edges()
        for (const x of [
          left + 0.25,
          (left + right) / 2,
          now - 1,
          Math.round(now),
          Math.round(now) + 1,
          right - 0.25
        ]) {
          if (x >= left && x < right) await read(x, y, range)
        }
        await read(left + 1, top + 6, range)
        await page.mouse.move(left - 4, y)
        assert.ok(await probe.isHidden())
        if (zoom > 1) {
          await page.locator('#viewport').evaluate((v) => {
            v.scrollLeft = (v.scrollWidth - v.clientWidth) * 0.34
            v.scrollTop = 50
          })
          await frame()
          await read(left + 12, y, range)
          await page.locator('#viewport').evaluate((v) => {
            v.scrollTop = 0
            v.scrollLeft += 40
          })
          await frame()
          await read(left + 12, y, range)
        }
      }
    }
    assert.equal(await page.locator('button:has-text("Excel")').count(), 0)
  }
  await page.click('[data-range="day"]')
  // A busy snapshot can have several .target buttons on the same pixel.
  // Point at the visible one, not a button obscured by another interval.
  await page.locator('#viewport').evaluate((v) => {
    v.scrollTop = 0
  })
  await frame()
  const hit = await page.locator('.target').evaluateAll((targets) =>
    targets.findIndex((target) => {
      const rect = target.getBoundingClientRect()
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === target
    })
  )
  assert.ok(hit >= 0, 'expected a visible segment for mouse and touch probes')
  const bar = page.locator('.target').nth(hit)
  await bar.hover()
  await page.locator('#tip').waitFor()
  assert.ok(await probe.isVisible())
  await page.mouse.move(0, 0)
  assert.ok(await probe.isHidden())
  await bar.tap()
  assert.ok(await probe.isHidden())
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('#save, [data-view], #list, #blocked').count(), 0)
  console.log('Pointer clock and collision checks passed at 5 widths, 4 ranges and 3 zooms')
}

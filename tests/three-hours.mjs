import { refreshPanel } from './chrome.mjs'
import assert from 'node:assert/strict'

// Exercise the real panel. Use the time rail's inner edges, excluding the
// sticky names, the scrollbar and the same end inset as the 1x overview.
export async function checkRolling(page, hours) {
  const button = '[data-range="' + hours + '"]'
  const frame = () =>
    page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    )
  const metrics = async () => {
    await frame()
    return page.evaluate(() => {
      const bounds = (selector) => document.querySelector(selector).getBoundingClientRect()
      const viewport = document.querySelector('#viewport')
      const left = bounds('.scale .member').right
      const right = bounds('#viewport').left + viewport.clientWidth - (viewport.clientWidth < 510 ? 9 : 16)
      const rail = bounds('.scale .rail')
      const center = rail.x + rail.width / 2
      const mid = (r) => r.left + r.width / 2
      const labels = [...document.querySelectorAll('.ticks time,.scale .marker')]
        .filter((el) => getComputedStyle(el).visibility !== 'hidden')
        .map((el) => el.getBoundingClientRect())
        .sort((a, b) => a.x - b.x)
      const needles = [...document.querySelectorAll('.needle')].map((el) => el.getBoundingClientRect())
      return {
        clipped: labels.filter(
          (r) => r.left < left || r.right > bounds('#viewport').left + viewport.clientWidth
        ).length,
        count: labels.length,
        error: Math.abs(center - (left + right) / 2),
        at: center,
        scroll: viewport.scrollLeft,
        width: rail.width,
        offset: Math.max(
          ...needles.map((r) => Math.abs(mid(r) - center)),
          Math.abs(mid(bounds('.scale .marker')) - center)
        ),
        minGap: Math.min(...labels.slice(1).map((label, i) => label.left - labels[i].right)),
        rightOverflow: [...document.querySelectorAll('.segment,.target')].filter(
          (el) => el.getBoundingClientRect().right > center + 0.02
        ).length,
        future: document.querySelectorAll('.ticks .future').length,
        miscolored: [...document.querySelectorAll('.ticks time')].filter(
          (el) => el.classList.contains('future') !== el.getBoundingClientRect().left > center
        ).length,
        position: ((left + right) / 2 - rail.x) / rail.width
      }
    })
  }
  await page.click(button)
  let maximum = 0
  const counts = [280, 300, 320, 390, 499, 625, 651, 673, 700, 768, 791, 797, 880, 1080, 1440]
  for (const width of counts) {
    await page.setViewportSize({ width, height: 890 })
    for (const zoom of [1, 2, 4]) {
      const m = await metrics()
      assert.ok(m.error <= 0.51 && m.offset <= 0.02, JSON.stringify({ width, zoom, m }))
      assert.ok(
        m.count >= 3 &&
          m.clipped === 0 &&
          m.future > 0 &&
          m.miscolored === 0 &&
          m.minGap >= 3 &&
          m.rightOverflow === 0,
        JSON.stringify({ width, zoom, m })
      )
      if (zoom === 1) assert.equal(m.scroll, 0)
      maximum = Math.max(maximum, m.error)
      if (width === 797 && zoom === 1) console.log(hours + 'h baseline', m)
      await page.click('#zoom')
    }
  }
  console.log('Centered widths:', counts.length, 'max deviation (1x/2x/4x)', maximum)
  for (const width of [300, 390, 797, 1380]) {
    await page.setViewportSize({ width, height: 890 })
    await frame()
    for (const zoom of [2, 4]) {
      await page.click('#zoom')
      for (const ratio of [0, 0.012, 0.19, 0.35, 0.49, 0.65, 0.91, 0.991, 1]) {
        await page.locator('#viewport').evaluate((el, k) => {
          el.scrollLeft = (el.scrollWidth - el.clientWidth) * k
        }, ratio)
        const m = await metrics()
        assert.ok(m.clipped === 0 && m.minGap >= 3 && m.count >= 1, JSON.stringify({ width, zoom, ratio, m }))
      }
    }
    await page.click('#zoom')
  }
  console.log('Checked 72 manual scroll positions, no clipped labels')
  await page.setViewportSize({ width: 797, height: 890 })
  await frame()
  await page.click('#zoom')
  await page.setViewportSize({ width: 390, height: 890 })
  assert.ok((await metrics()).error <= 0.51)
  await page.setViewportSize({ width: 797, height: 890 })
  assert.ok((await metrics()).error <= 0.51)
  await page.locator('#viewport').evaluate((el) => {
    el.scrollLeft = 86
  })
  const panned = await metrics()
  await refreshPanel(page)
  await page.waitForTimeout(1150)
  assert.equal((await metrics()).scroll, 86)
  await page.setViewportSize({ width: 673, height: 890 })
  assert.ok(Math.abs((await metrics()).position - panned.position) < 0.001)
  await page.click('#zoom')
  assert.ok(Math.abs((await metrics()).position - panned.position) < 0.001)
  for (const range of ['work', 'day']) {
    await page.click('[data-range="' + range + '"]')
    assert.equal(await page.locator('.future,[data-cropped]').count(), 0)
    await page.click(button)
  }
  await page.click(button)
  assert.equal((await metrics()).error, 0)
  await page.click('[data-range="day"]')
  console.log(hours + '-hour zoom, manual panning, resize, refresh and range reset passed')
}

import { budgetsForTier, setDeviceTierOverrideForTests, type DeviceTier } from '@permitzip/bim-viewer-3d/light'
import { printedWindow } from '../src/editor/views-sheets/PrintedPdfLayer'
import { backgroundForFrom, clearViewBackgroundCache, pruneViewBackgroundCache } from '../src/editor/views-sheets/view-backgrounds'

describe('memory and speed performance budgets across hardware tiers', () => {
  afterEach(() => {
    setDeviceTierOverrideForTests(null)
    clearViewBackgroundCache()
  })

  it('bounds ARCH D (36x24) raster bitmap memory across 100%-800% zoom and 1x-3x DPR for every device tier', () => {
    const pageW = 2592 // 36 in * 72 pt/in
    const pageH = 1728 // 24 in * 72 pt/in
    const tiers: readonly DeviceTier[] = ['constrained', 'standard', 'workstation']

    for (const tier of tiers) {
      const budgets = budgetsForTier(tier)
      const t0 = performance.now()
      let samples = 0

      for (const widthPx of [900, 1800, 3600, 7200, 14400, 24000]) {
        const heightPx = (widthPx * pageH) / pageW
        const visible = {
          x0: Math.max(0, widthPx * 0.35),
          y0: Math.max(0, heightPx * 0.35),
          x1: Math.min(widthPx, widthPx * 0.35 + 1440),
          y1: Math.min(heightPx, heightPx * 0.35 + 900),
        }
        for (const rawDpr of [1, 1.5, 2, 3]) {
          const ratio = Math.min(rawDpr, budgets.printedPdfMaxDpr)
          const win = printedWindow(pageW, pageH, widthPx, ratio, visible, {
            wholePagePixels: budgets.printedPdfWholePagePixels,
            maxPixels: budgets.printedPdfMaxPixels,
          })
          const px = win.canvasW * win.canvasH
          const isWhole = win.placement.width === 1 && win.placement.height === 1
          // Whole-page renders stay within the whole-page ceiling; zoomed tiles stay within maxPixels.
          if (isWhole) expect(px).toBeLessThanOrEqual(budgets.printedPdfWholePagePixels)
          expect(px).toBeLessThanOrEqual(budgets.printedPdfMaxPixels)
          samples++
        }
      }

      const elapsedMs = performance.now() - t0
      expect(samples).toBe(24)
      // Generous ceiling so shared 2-core CI runners with parallel Jest GC pauses never flake.
      expect(elapsedMs).toBeLessThan(250)
    }
  })

  it('enforces tier-specific view-background LRU caps and reclaims non-active cuts under heap pressure', async () => {
    setDeviceTierOverrideForTests('constrained')
    const constrainedMax = budgetsForTier('constrained').viewBackgroundCacheMax
    expect(constrainedMax).toBe(8)
    expect(budgetsForTier('constrained').viewBackgroundWarmMax).toBe(0)

    let calls = 0
    const port = {
      cut: jest.fn(async () => {
        calls++
        return {
          ok: true,
          status: 200,
          json: async () => ({ backgrounds: [], skipped: [] }),
          text: async () => '',
        }
      }),
    }

    // Request 14 distinct cuts; only the 8 most recent should stay resident on constrained hardware.
    for (let i = 0; i < 14; i++) {
      await backgroundForFrom(port, 'proj-demo', { kind: 'plan', level: `L${i}`, cutHeightMm: 1200, levelElevationMm: i * 3000 } as never, `cut-${i}`)
    }
    expect(calls).toBe(14)

    // Re-requesting the newest cut hits the cache with zero network traffic.
    await backgroundForFrom(port, 'proj-demo', { kind: 'plan', level: 'L13', cutHeightMm: 1200, levelElevationMm: 39000 } as never, 'cut-13')
    expect(calls).toBe(14)

    // Re-requesting the oldest evicted cut re-fetches cleanly.
    await backgroundForFrom(port, 'proj-demo', { kind: 'plan', level: 'L0', cutHeightMm: 1200, levelElevationMm: 0 } as never, 'cut-0')
    expect(calls).toBe(15)

    // Heap-pressure pruning evicts everything except the active sheet's cut keys.
    const keep = new Set(['proj-demo|cut-13'])
    const evicted = pruneViewBackgroundCache(keep)
    expect(evicted).toBe(constrainedMax - 1)
  })
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keywordResearch } from './keyword-research.mjs'

test('off-product negatives preserve brand and converting query variants', () => {
  const dir = mkdtempSync(join(tmpdir(), 'negative-protection-'))
  try {
    const pilot = { sku: 'kit', asin: 'TESTASIN01', protectedBrandTerms: ['example brand'] }
    const owned = { ids: { campaignId: 'pilot' }, profile: 'profile' }
    const rows = [
      ['Example-Brand vibrating roller', 0], ['electric roller', 0],
      ['electric-roller', 1], ['electric paint roller', 0]
    ].map(([term, promotedOrders]) => ({term, clicks: 1, promotedOrders}))
    const ownerSearch = { campaignId: 'pilot', profile: 'profile', sku: 'kit', rows }
    const report = keywordResearch(join(dir, 'job'), {ownerPilot: pilot}, {ownerSearch}, owned, '2026-12-28')
    assert.deepEqual(report.negativeExact, ['electric paint roller'])
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
})

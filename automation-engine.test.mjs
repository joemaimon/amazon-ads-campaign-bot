import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildShadowPlan, simulatePlan } from './automation-engine.mjs'

const date = '2026-12-28', capturedAt = date + 'T14:00:00Z'
const config = { accountName: 'Example', expectedAccountName: 'Example', accountId: 'test-account', adsProfileId: 'test-profile', campaignAllowlist: ['c1', 'c2'], maxBidReduction: .1, cooldownDays: 7, targetMaturityDays: 9 }
const campaign = campaignId => ({ campaignId, adGroupId: '', targetId: '', campaignState: 'ENABLED', budget: '10', biddingStrategy: 'down only', placementAdjustments: '[]' })
const target = (campaignId, targetId) => ({ campaignId, adGroupId: 'g', targetId, targetState: 'ENABLED', bid: '1.00', sku: 'verified-sku', mappingVerified: 'yes' })
const rec = (campaign, target, spend) => ({ asOf: date, from: '2026-12-06', through: '2026-12-19', campaign, group: 'g', target, sku: 'verified-sku', name: campaign, spend, reasons: [], action: 'Reduce bid', candidate: 'Reduce bid', bid: 1, proposedBid: .9, margin: { cpa: 5 }, rule: 'Verified excess spend' })
const report = () => ({ asOf: date, status: 'Succeeded', settings: { capturedAt, rows: [campaign('c1'), campaign('c2'), target('c1','1'), target('c1','2'), target('c1','3'), target('c2','4'), target('c2','5')] }, recommendations: [rec('c1','1',50),rec('c1','2',40),rec('c1','3',30),rec('c2','4',20),rec('c2','5',10)] })
const opts = { asOf: date, profile: config.adsProfileId, account: config.accountId }

test('shadow selection ranks spend and enforces daily and per-campaign caps', () => {
  const r = report(), plan = buildShadowPlan(r, config)
  assert.equal(plan.productionWrites, false)
  assert.deepEqual(plan.selections.map(x => x.target), ['1','2','4'])
  assert.equal(plan.deferred.length, 2)
  const simulation = simulatePlan(plan, r.settings, opts)
  assert.equal(simulation.results.filter(x => x.status === 'Simulated').length, 3)
  assert.equal(r.settings.rows[2].bid, '1.00')
  assert.equal(simulation.snapshot.rows[2].bid, '0.90')
  assert.equal(simulation.journal.length, 3)
  const retry = simulatePlan(plan, r.settings, { ...opts, journal: simulation.journal })
  assert.ok(retry.results.every(x => x.status === 'Skipped'))
  assert.equal(retry.journal.length, 3)
})

test('fail closed on incomplete evidence, pause, unapproved campaign, stale or immature data', () => {
  const r = report()
  assert.equal(buildShadowPlan({ ...r, status: 'Incomplete data' }, config).selections.length, 0)
  assert.equal(buildShadowPlan(r, config, { paused: true }).selections.length, 0)
  assert.equal(buildShadowPlan(r, { ...config, campaignAllowlist: [] }).selections.length, 0)
  assert.equal(buildShadowPlan({ ...r, settings: { ...r.settings, capturedAt: '2026-12-27T14:00:00Z' } }, config).selections.length, 0)
  const immature = { ...r, recommendations: [{ ...r.recommendations[0], through: date }] }
  assert.equal(buildShadowPlan(immature, config).selections.length, 0)
  const withheld = { ...r, recommendations: [{ ...r.recommendations[0], action: 'Withheld', reasons: ['Missing costs','Missing mapping'] }] }
  assert.equal(buildShadowPlan(withheld, config).evidenceQueue.length, 2)
})

test('simulation rechecks identity, stop switch, bid drift, cooldown and reduction limit', () => {
  const r = report(), plan = buildShadowPlan(r, config)
  assert.ok(simulatePlan(plan, r.settings, { ...opts, profile: 'wrong' }).results.every(x => x.status === 'Skipped'))
  assert.ok(simulatePlan(plan, r.settings, { ...opts, paused: true }).results.every(x => x.status === 'Skipped'))
  const drift = structuredClone(r.settings); drift.rows[2].bid = '0.95'
  assert.match(simulatePlan(plan, drift, opts).results[0].reasons.join(' '), /drift/)
  const prior = [{ actionId: 'prior', asOf: '2026-12-25', campaign: 'c1', group: 'g', target: '1' }]
  assert.match(simulatePlan(plan, r.settings, { ...opts, journal: prior }).results[0].reasons.join(' '), /cooldown/)
  const unsafe = structuredClone(plan); unsafe.selections[0].newBid = .5
  assert.match(simulatePlan(unsafe, r.settings, opts).results[0].reasons.join(' '), /Unsafe/)
})

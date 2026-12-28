import { createHash } from 'node:crypto'

// This module has no network access or production execution adapter. All changes
// returned by simulatePlan affect only a cloned in-memory settings snapshot.
const MAX_DAILY = 3
const MAX_PER_CAMPAIGN = 2
const MAX_REDUCTION = 0.10
const COOLDOWN = 7
const DAY = 86400000
const id = (campaign, group, target) => JSON.stringify([campaign, group, target])
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const dayET = stamp => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(stamp))
const validDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
const finite = value => typeof value === 'number' && Number.isFinite(value)
const enabled = value => String(value).toLowerCase() === 'enabled'
const money = value => Math.round(value * 100) / 100
const snapshotIndex = snapshot => new Map((snapshot?.rows ?? []).map(row => [id(row.campaignId, row.adGroupId, row.targetId), row]))
const fingerprint = (campaign, target) => hash([campaign, target])
const evidencePriority = reason => /SKU costs|economics/.test(reason) ? 0 : /single-SKU|Halo/.test(reason) ? 1 : /inventory|active offer/.test(reason) ? 2 : /history|context|settings/.test(reason) ? 3 : /allowlist/.test(reason) ? 4 : 5

export function buildShadowPlan(report, config, { paused = false } = {}) {
  const recommendations = report.recommendations ?? []
  const index = snapshotIndex(report.settings)
  const blockers = new Map()
  for (const r of recommendations) {
    for (const reason of new Set(r.reasons ?? [])) {
      const row = blockers.get(reason) ?? { reason, targets: 0, campaigns: new Set() }
      row.targets++; row.campaigns.add(r.campaign); blockers.set(reason, row)
    }
  }
  const evidenceQueue = [...blockers.values()].map(row => ({ reason: row.reason, targets: row.targets, campaigns: row.campaigns.size }))
    .sort((a, b) => evidencePriority(a.reason) - evidencePriority(b.reason) || b.targets - a.targets || a.reason.localeCompare(b.reason))
  const campaignQueue = [...Map.groupBy(recommendations.filter(r => r.action === 'Withheld'), r => r.campaign).values()].map(rows => ({
    campaign: rows[0].campaign, name: rows[0].name, targets: rows.length,
    maxTargetSpend: Math.max(0, ...rows.map(r => finite(r.spend) ? r.spend : 0)),
    topTarget: [...rows].sort((a, b) => b.spend - a.spend)[0].target,
    blockers: [...new Set(rows.flatMap(r => r.reasons ?? []))]
  })).sort((a, b) => b.maxTargetSpend - a.maxTargetSpend)
  const controls = { maxDaily: MAX_DAILY, maxPerCampaign: MAX_PER_CAMPAIGN, maxReduction: Math.min(config.maxBidReduction ?? MAX_REDUCTION, MAX_REDUCTION), cooldownDays: Math.max(config.cooldownDays ?? COOLDOWN, COOLDOWN) }
  const globalBlocks = []
  if (paused) globalBlocks.push('Automation pause switch is active')
  if (report.status !== 'Succeeded') globalBlocks.push('Monitor has unresolved data gaps; shadow only')
  if (!validDay(report.asOf) || !Number.isFinite(Date.parse(report.settings?.capturedAt)) || dayET(report.settings.capturedAt) !== report.asOf) globalBlocks.push('Settings are not verified for the report day')
  if (!config.adsProfileId || !config.accountId || !config.accountName || config.accountName !== config.expectedAccountName) globalBlocks.push('Configured account identity is missing or unexpected')
  const selections = [], deferred = [], counts = new Map(), seen = new Set()
  // Rank by mature observed spend, not hypothetical savings. All downstream
  // checks are additional to monitor.mjs's verified-economics eligibility.
  for (const r of [...recommendations].sort((a, b) => b.spend - a.spend)) {
    if (r.action !== 'Reduce bid' || r.candidate !== 'Reduce bid' || r.reasons?.length || !finite(r.proposedBid)) continue
    const key = id(r.campaign, r.group, r.target)
    const target = index.get(key), campaign = index.get(id(r.campaign, '', ''))
    const reasons = [...globalBlocks]
    if (!config.campaignAllowlist?.includes(r.campaign)) reasons.push('Not allowlisted')
    if (!target || !campaign || !enabled(target.targetState) || !enabled(campaign.campaignState) || target.mappingVerified !== 'yes' || !r.sku || target.sku !== r.sku || Number(target.bid) !== r.bid) reasons.push('Current settings or mapping mismatch')
    if (!finite(r.bid) || r.bid <= 0 || r.proposedBid <= 0 || r.proposedBid >= r.bid || r.proposedBid < r.bid * (1 - controls.maxReduction) - 1e-8) reasons.push('Unsafe bid reduction')
    if (!validDay(r.through) || !validDay(r.from) || r.asOf !== report.asOf || r.from > r.through || Date.parse(report.asOf) - Date.parse(r.through) < (config.targetMaturityDays ?? 9) * DAY) reasons.push('Target window not mature')
    if (!r.margin || !finite(r.margin.cpa) || r.margin.cpa <= 0) reasons.push('Verified positive acquisition allowance missing')
    if (seen.has(key)) reasons.push('Duplicate target')
    if (selections.length >= MAX_DAILY || (counts.get(r.campaign) ?? 0) >= MAX_PER_CAMPAIGN) reasons.push('Daily or campaign action limit reached')
    seen.add(key)
    if (reasons.length) { deferred.push({ campaign: r.campaign, group: r.group, target: r.target, reasons }); continue }
    const action = { campaign: r.campaign, name: r.name, group: r.group, target: r.target, sku: r.sku,
      oldBid: r.bid, newBid: r.proposedBid, spend: money(r.spend), from: r.from, through: r.through, rule: r.rule,
      settingsFingerprint: fingerprint(campaign, target) }
    action.actionId = hash([config.adsProfileId, report.asOf, key, action.oldBid, action.newBid])
    selections.push(action); counts.set(r.campaign, (counts.get(r.campaign) ?? 0) + 1)
  }
  return { version: 1, mode: 'SHADOW_ONLY', productionWrites: false, asOf: report.asOf, profile: config.adsProfileId,
    account: config.accountId, capturedAt: report.settings?.capturedAt ?? null, controls, globalBlocks,
    reviewed: recommendations.length, withheld: recommendations.filter(r => r.action === 'Withheld').length,
    status: globalBlocks.length ? 'Blocked' : selections.length ? 'Simulation ready' : 'No eligible reductions', selections, deferred, evidenceQueue, campaignQueue }
}

export function simulatePlan(plan, snapshot, { asOf, profile, account, journal = [], paused = false } = {}) {
  const rows = structuredClone(snapshot?.rows ?? []), nextJournal = structuredClone(journal), results = []
  const index = snapshotIndex({ rows })
  const errors = []
  if (paused) errors.push('Pause switch active')
  if (plan.mode !== 'SHADOW_ONLY' || plan.productionWrites !== false || plan.status !== 'Simulation ready' || plan.globalBlocks?.length) errors.push('Plan not simulation-ready')
  if (!validDay(asOf) || asOf !== plan.asOf || profile !== plan.profile || account !== plan.account) errors.push('Date or account mismatch')
  if (!Number.isFinite(Date.parse(snapshot?.capturedAt)) || !validDay(asOf) || dayET(snapshot.capturedAt) !== asOf || Date.parse(snapshot.capturedAt) < Date.parse(plan.capturedAt)) errors.push('Stale settings snapshot')
  if (plan.selections.length > MAX_DAILY || [...Map.groupBy(plan.selections, a => a.campaign).values()].some(group => group.length > MAX_PER_CAMPAIGN)) errors.push('Action limits exceeded')
  for (const a of plan.selections) {
    const target = index.get(id(a.campaign, a.group, a.target)), campaign = index.get(id(a.campaign, '', ''))
    const reasons = [...errors]
    if (nextJournal.some(j => j.actionId === a.actionId)) reasons.push('Duplicate action')
    if (nextJournal.some(j => j.campaign === a.campaign && j.group === a.group && j.target === a.target && Date.parse(asOf) - Date.parse(j.asOf) <= COOLDOWN * DAY)) reasons.push('Target cooldown')
    if (nextJournal.filter(j => j.asOf === asOf).length >= MAX_DAILY || nextJournal.filter(j => j.asOf === asOf && j.campaign === a.campaign).length >= MAX_PER_CAMPAIGN) reasons.push('Daily journal limit reached')
    if (!target || !campaign || !enabled(target.targetState) || !enabled(campaign.campaignState) || fingerprint(campaign, target) !== a.settingsFingerprint || Number(target.bid) !== a.oldBid) reasons.push('Settings drift; refresh required')
    if (!finite(a.oldBid) || !finite(a.newBid) || a.newBid <= 0 || a.newBid >= a.oldBid || a.newBid < a.oldBid * (1 - MAX_REDUCTION) - 1e-8) reasons.push('Unsafe bid reduction')
    if (reasons.length) { results.push({ actionId: a.actionId, status: 'Skipped', reasons }); continue }
    target.bid = a.newBid.toFixed(2)
    nextJournal.push({ actionId: a.actionId, asOf, campaign: a.campaign, group: a.group, target: a.target, oldBid: a.oldBid, newBid: a.newBid, mode: 'SIMULATED' })
    results.push({ actionId: a.actionId, status: 'Simulated', oldBid: a.oldBid, newBid: a.newBid })
  }
  return { mode: 'SIMULATED', productionWrites: false, errors, results, journal: nextJournal, snapshot: { ...snapshot, rows } }
}

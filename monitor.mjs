import { readRoyalty } from './royalty.mjs'
import { keywordResearch, planSearchPromotion } from './keyword-research.mjs'
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync } from 'node:fs'
import { basename, join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readCsv } from './csv.mjs'
import { buildShadowPlan } from './automation-engine.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const parent = dirname(root)
const config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const isoDay = date => new Date(date).toISOString().slice(0, 10)
const easternDay = date => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(date)
export const shift = (date, days) => isoDay(Date.parse(date) + days * 86400000)
const distance = (start, end) => (Date.parse(end) - Date.parse(start)) / 86400000
const isDay = date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(Date.parse(date)) && isoDay(date) === date
const requireDay = date => { if (!isDay(date)) throw new Error('Invalid report date: ' + date); return date }
const division = (a, b) => b > 0 ? a / b : null
const cents = n => Math.round(n * 100) / 100
const id = v => v?.replace(/^="([^"]+)"$/, '$1') ?? ''
const key = (...parts) => JSON.stringify(parts)
const within = (date, from, through) => date >= from && date <= through
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0)
const scope = (source, from, through) => source && from >= source.from && through <= source.through && from <= through
const subset = (source, from, through) => source.rows.filter(row => within(row.day, from, through))
const maturity = (today, days) => shift(today, -days)
const normalize = value => (value ?? '').trim().toLowerCase()
const hasData = value => value !== undefined && value !== ''
const advertisingCharge = /advertis|sponsored (?:products|brands|display)|cost per click/i

function num(value, label, signed = false) {
  const cleaned = String(value ?? '').replace(/[$,]/g, '').trim().replace(/^\((.+)\)$/, '-$1')
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned) || !Number.isFinite(Number(cleaned)) || (!signed && Number(cleaned) < 0)) {
    throw new Error('Invalid ' + label + ' value: ' + value)
  }
  return Number(cleaned)
}

function dateFromReport(value) {
  if (isDay(value)) return value
  const parts = value?.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/)
  if (parts) return requireDay([parts[3].length === 2 ? '20' + parts[3] : parts[3],
    parts[1].padStart(2, '0'), parts[2].padStart(2, '0')].join('-'))
  if (/^[A-Za-z]{3} \d{1,2}, \d{4}$/.test(value) && Number.isFinite(Date.parse(value + ' UTC'))) {
    return isoDay(value + ' UTC')
  }
  throw new Error('Expected a report day, found ' + value)
}

function adsDay(row) {
  if (row.Date) return dateFromReport(row.Date)
  const [start, end = start] = (row['Date range'] ?? '').split(' - ')
  const day = dateFromReport(start)
  if (dateFromReport(end) !== day) throw new Error('Select daily granularity for recurring monitoring exports')
  return day
}

function unique(rows, field, label) {
  const values = new Map()
  for (const row of rows) {
    const value = field(row)
    if (!value || values.has(value)) throw new Error(label + ': missing or duplicate identifier ' + value)
    values.set(value, row)
  }
  return values
}

function loadSource(folder, entry, today, fields, convert, options = {}) {
  if (!entry) return null
  if (!entry.file || entry.file !== basename(entry.file)) throw new Error('Batch files must be in the batch folder')
  if (options.snapshot) {
    const date = new Date(entry.capturedAt)
    if (!Number.isFinite(date.getTime()) || !/(Z|[+-]\d{2}:\d{2})$/.test(entry.capturedAt) ||
        easternDay(date) > today || date.getTime() > Date.now()) throw new Error('Invalid snapshot timestamp')
  } else if (requireDay(entry.from) > requireDay(entry.through) || entry.through > today) {
    throw new Error('Invalid coverage for ' + entry.file)
  }
  const rows = readCsv(join(folder, entry.file), fields, options.allowEmpty, options.headerMarker).map(row => convert(row, entry))
  if (!options.snapshot && rows.some(row => !within(row.sourceDay ?? row.day, entry.from, entry.through))) {
    throw new Error(entry.file + ': rows outside declared coverage')
  }
  return { ...entry, rows }
}

const adColumns = ['Campaign ID', 'Campaign name', 'Advertiser account ID', 'Advertiser account name',
  'Budget currency', 'Total cost', 'Clicks', 'Purchases', 'Sales']

function metrics(row) {
  if (id(row['Advertiser account ID']) !== config.accountId ||
      row['Advertiser account name'] !== config.accountName || row['Budget currency'] !== 'USD') {
    throw new Error('Unexpected Amazon Ads account or currency')
  }
  const campaign = id(row['Campaign ID'])
  if (!campaign) throw new Error('Campaign ID missing')
  return { campaign, name: row['Campaign name'],
    spend: num(row['Total cost'], 'spend'), sales: num(row.Sales, 'attributed sales'),
    impressions: row.Impressions?.trim() ? num(row.Impressions, 'impressions') : null,
    clicks: num(row.Clicks, 'clicks'), purchases: num(row.Purchases, 'purchases') }
}

function historyRow(row, entry) {
  if (!entry.campaignId) throw new Error('Amazon History requires the report campaign ID in batch.json')
  const value = row['Date and time']
  const native = value.match(/^([A-Za-z]{3} \d{1,2}, \d{4})[ ,at]+(\d{1,2}:\d{2}(?::\d{2})?)\s*(AM|PM)(?:\s+(PST|PDT|EST|EDT|UTC))?$/i)
  let sourceDay, at
  if (native) {
    const zone = { PST: '-08:00', PDT: '-07:00', EST: '-05:00', EDT: '-04:00', UTC: '+00:00' }
    const offset = zone[native[4]?.toUpperCase()] ?? entry.offset
    if (!/^[+-]\d\d:\d\d$/.test(offset ?? '')) throw new Error('Set the offset shown for Amazon History')
    sourceDay = dateFromReport(native[1])
    const [hour, minute, second = '00'] = native[2].split(':')
    const h = Number(hour) % 12 + (native[3].toUpperCase() === 'PM' ? 12 : 0)
    at = new Date(sourceDay + 'T' + String(h).padStart(2, '0') + ':' + minute + ':' + second + offset)
  } else if (/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    sourceDay = requireDay(value.slice(0, 10)); at = new Date(value)
  }
  if (!at || !Number.isFinite(at.getTime())) throw new Error('Unrecognized Amazon history timestamp: ' + value)
  return { at: at.toISOString(), day: easternDay(at), sourceDay, campaign: id(entry.campaignId),
    target: id(row['Target ID']), level: row['Change level'], field: row['Change type'],
    before: row.From, after: row.To, actor: row['Changed by'] || 'Unknown', source: entry.file }
}

function financeSource(folder, entry, today) {
  const reference = readCsv(join(parent, 'CAMPAIGN-Review', 'SKU-Contribution.csv'),
    ['SKU', 'Cost group', 'Unit cost assumption USD'])
  const costs = new Map(reference.map(row => [row.SKU, row]))
  const native = loadSource(folder, entry, today, ['date/time', 'type', 'sku', 'marketplace', 'quantity',
    'product sales', 'total'], row => {
    const posted = row['date/time'].match(/^([A-Za-z]{3} \d{1,2}, \d{4}) /)
    if (!posted || (row.marketplace && normalize(row.marketplace) !== 'amazon.com')) {
      throw new Error('Expected posted dates and the US Seller Central marketplace')
    }
    const type = normalize(row.type)
    const cost = costs.get(row.sku)
    const sale = type === 'order'
    const unknown = sale && !cost
    const landed = cost ? num(cost['Unit cost assumption USD'], 'audit unit cost') : 0
    const royalty = cost ? readRoyalty(cost) : 0
    const net = type === 'transfer' || advertisingCharge.test(row.description ?? '') ? 0 : num(row.total, 'posted net activity', true)
    const cogs = sale ? num(row.quantity, 'order units') * landed : 0
    const license = sale ? num(row['product sales'], 'posted product sales', true) * royalty : 0
    return { day: dateFromReport(posted[1]), preAds: net - cogs - license, unknown, net, cogs, license }
  }, { headerMarker: '"date/time","settlement id"', allowEmpty: true })
  const byDay = Map.groupBy(native.rows, row => row.day)
  const rows = []
  for (let day = native.from; day <= native.through; day = shift(day, 1)) {
    const entries = byDay.get(day) ?? []
    rows.push({ day, netPosted: sum(entries, 'net'), preAds: sum(entries, 'preAds'),
      unknown: entries.filter(row => row.unknown).length,
      evidence: 'Amazon US posted finance + audit cost and royalty assumptions' })
  }
  return { ...native, rows, basis: 'Estimated from posted finance and audit cost assumptions' }
}

export function reconcileFinance(api, manual) {
  if (!api || !manual) return null
  const reference = new Map(manual.rows.filter(row => Number.isFinite(row.netPosted))
    .map(row => [row.day, row.netPosted]))
  const from=api.from> manual.from ? api.from : manual.from
  const through=api.through<manual.through ? api.through : manual.through
  if(from>through) return null
  const expectedDays=distance(from,through)+1
  const overlap = api.rows.filter(row => within(row.day,from,through) && Number.isFinite(row.netPosted) && reference.has(row.day))
  if (!overlap.length) return null
  const apiTotal = cents(sum(overlap, 'netPosted'))
  const exportTotal = cents(overlap.reduce((total, row) => total + reference.get(row.day), 0))
  const daysMatched = overlap.filter(row => Math.abs(cents(row.netPosted - reference.get(row.day))) <= 0.01).length
  return { from, through, expectedDays, days: overlap.length, daysMatched,
    apiTotal, exportTotal, difference: cents(apiTotal - exportTotal), reconciled: daysMatched === expectedDays && new Set(overlap.map(row=>row.day)).size===expectedDays }
}

function loadBatch(folder, today, previous) {
  const manualPath = join(folder, 'batch.json')
  const apiPath = join(folder, 'api-batch.json')
  const manual = existsSync(manualPath) ? json(manualPath) : {}
  const api = existsSync(apiPath) ? json(apiPath) : {}
  const batch = { ...api, ...manual }
  for (const source of ['campaign', 'targets', 'sales']) {
    if (api[source] && (!manual[source] || api[source].through > manual[source].through ||
        (api[source].through === manual[source].through && api[source].from < manual[source].from))) {
      batch[source] = api[source]
    }
  }
  const campaign = loadSource(folder, batch.campaign, today, [...adColumns, 'Ad product'], row =>
    ({ ...metrics(row), day: adsDay(row), product: row['Ad product'] }), { allowEmpty: batch.campaign?.origin === 'Amazon Ads API' })
  const spec=api.ownerSpend
  const ownerSpend=spec?.profile===config.adsProfileId && spec.campaignId===config.ownerPilot?.approvedCampaignId ?
    loadSource(folder,spec,today,[...adColumns,'Ad product'],row=>{
      const r=metrics(row)
      if(r.campaign!==spec.campaignId || row['Ad product']!=='Sponsored Products') throw Error('Owner spend report scope mismatch')
      return {...r,day:adsDay(row),product:row['Ad product']}
    },{allowEmpty:true}) : null
  if(ownerSpend) unique(ownerSpend.rows,r=>r.day,'Owner campaign spend')
  if (campaign) unique(campaign.rows, r => key(r.day, r.campaign), 'Campaign performance')

  const targets = loadSource(folder, batch.targets, today,
    [...adColumns, 'Target ID', 'Targeting', 'Ad group ID', 'Sales (halo)', 'Purchases (halo)'], (row, spec) => {
      if (spec.adProduct !== 'Sponsored Products' || (row['Ad product'] && row['Ad product'] !== spec.adProduct)) {
        throw new Error('The target export must be scoped to Sponsored Products')
      }
      return { ...metrics(row), day: adsDay(row), target: id(row['Target ID']), group: id(row['Ad group ID']),
        label: row.Targeting, promotedUnits: row['Units (promoted)'] ? num(row['Units (promoted)'], 'same-SKU units') : null, haloSales: num(row['Sales (halo)'], 'halo sales'),
        haloPurchases: num(row['Purchases (halo)'], 'halo purchases') }
    }, { allowEmpty: true })
  if (targets) unique(targets.rows, r => r.target && r.group && key(r.day, r.campaign, r.group, r.target), 'Target performance')

  const sales = loadSource(folder, batch.sales, today, ['Date', 'Ordered Product Sales'], row =>
    ({ day: dateFromReport(row.Date), ordered: num(row['Ordered Product Sales'], 'ordered sales') }))
  if (sales) unique(sales.rows, r => r.day, 'Seller sales')
  if (batch.finance && batch.contribution) throw new Error('Choose one finance input per batch')
  const apiFinance = loadSource(folder, batch.apiFinance, today,
    ['date', 'netPosted', 'preAdsContribution', 'unknownCostOrders', 'issue'], row => ({
      day: requireDay(row.date), netPosted: num(row.netPosted, 'net posted finance', true),
      preAds: hasData(row.preAdsContribution) ? num(row.preAdsContribution, 'pre-ad contribution', true) : null,
      unknown: num(row.unknownCostOrders, 'unknown SKU costs'), issue: row.issue
    }))
  if (apiFinance) unique(apiFinance.rows, row => row.day, 'SP-API posted finance')
  let manualFinance = batch.finance ? financeSource(folder, batch.finance, today) :
    loadSource(folder, batch.contribution, today, ['date', 'preAdsContribution', 'evidence'], row => {
    if (!row.evidence) throw new Error('A finance source is required for each day')
    return { day: requireDay(row.date), preAds: num(row.preAdsContribution, 'pre-ad contribution', true), evidence: row.evidence }
  })
  const pilotFolder = join(root, 'inputs', config.pilotStart)
  const referenceManifest = join(pilotFolder, 'batch.json')
  const pilotFinanceEntry = !manualFinance && folder !== pilotFolder && existsSync(referenceManifest) ?
    json(referenceManifest).finance : null
  if (pilotFinanceEntry && pilotFinanceEntry.through <= today) {
    manualFinance = financeSource(pilotFolder, pilotFinanceEntry, today)
  }
  const reconciliation = reconcileFinance(apiFinance, manualFinance)
  const contribution = manualFinance ?? apiFinance
  if (contribution) unique(contribution.rows, r => r.day, 'Seller contribution')

  const settings = loadSource(folder, batch.settings, today,
    ['campaignId', 'adGroupId', 'targetId', 'targetState', 'bid', 'sku', 'asin', 'budget', 'campaignState',
      'biddingStrategy', 'placementAdjustments', 'negatives', 'mappingVerified'], row => {
      if (!row.campaignId || Boolean(row.targetId) !== Boolean(row.adGroupId)) throw new Error('Invalid settings entity IDs')
      return { ...row, campaignId: id(row.campaignId), targetId: id(row.targetId), adGroupId: id(row.adGroupId) }
    }, { snapshot: true })
  if (settings) {
    if (!settings.scope?.trim()) throw new Error('Declare the settings snapshot scope')
    unique(settings.rows, settingKey, 'Settings')
  }

  const stock = loadSource(folder, batch.stock, today, ['sku', 'asin', 'sellable', 'daysCover', 'offerActive', 'evidence'], row =>
    ({ ...row, sellable: num(row.sellable, 'sellable units'),
      daysCover: hasData(row.daysCover) ? num(row.daysCover, 'days of stock') : null }),
  { snapshot: true, allowEmpty: batch.stock?.origin === 'Selling Partner API' })
  if (stock) unique(stock.rows, r => r.sku, 'Inventory')

  const context = loadSource(folder, batch.context, today, ['date', 'sku', 'campaignId', 'kind', 'detail'], row =>
    ({ ...row, day: requireDay(row.date) }), { allowEmpty: true })

  const history = (batch.history ?? []).map(entry => loadSource(folder, entry, today,
    ['Change level', 'Change type', 'From', 'To', 'Changed by', 'Date and time'], historyRow, { allowEmpty: true }))
  const currentEvents = history.flatMap(item => item.rows).map(event =>
    ({ ...event, actorClass: (batch.agencyActors ?? []).some(actor => normalize(actor) === normalize(event.actor)) &&
      normalize(event.actor) !== 'unknown' ? 'Agency' : event.actor === 'Unknown' ? 'Unknown' : 'Named actor, agency unverified' }))
  const events = [...new Map([...previous.flatMap(report => report.events), ...currentEvents].map(event =>
    [key(event.at, event.campaign, event.target, event.level, event.field, event.before, event.after, event.actor), event])).values()]
  const campaignIds = new Set((campaign?.rows ?? []).map(row => row.campaign))
  const historyComplete = batch.historyComplete === true && campaignIds.size > 0 &&
    [...campaignIds].every(campaignId => history.some(item =>
      id(item.campaignId) === campaignId && scope(item, shift(today, -1), shift(today, -1))))
  return { campaign, ownerSpend, targets, sales, contribution, manualFinance, apiFinance, reconciliation,
    settings, stock, context, history, events,
    historyComplete, feedIssues: api.issues ?? [] }
}

const settingKey = row => key(row.campaignId, row.adGroupId, row.targetId)

export function compareSnapshots(before, after) {
  if (!before || !after || before.scope !== after.scope || before.capturedAt === after.capturedAt ||
    Date.parse(before.capturedAt) >= Date.parse(after.capturedAt)) return []
  const old = unique(before.rows, settingKey, 'Previous settings')
  const current = unique(after.rows, settingKey, 'Current settings')
  const changes = []
  for (const [entity, row] of current) {
    const original = old.get(entity)
    const fields = ['targetState', 'bid', 'sku', 'asin', 'budget', 'campaignState', 'biddingStrategy',
      'placementAdjustments', 'negatives']
    for (const field of original ? fields : ['First observed']) {
      if (original && original[field] === row[field]) continue
      changes.push({ campaign: row.campaignId, target: row.targetId, field, before: original?.[field] ?? '',
        after: row[field] ?? 'Present', actor: 'Unknown', since: before.capturedAt, observedAt: after.capturedAt })
    }
  }
  for (const [entity, row] of old) {
    if (!current.has(entity)) changes.push({ campaign: row.campaignId, target: row.targetId, field: 'Missing from snapshot',
      before: 'Present', after: 'Missing', actor: 'Unknown', since: before.capturedAt, observedAt: after.capturedAt })
  }
  return [...new Map(changes.map(change => [key(change.campaign, change.target, change.field, change.before, change.after), change])).values()]
}

export function economics(row, today, maxAge = config.costReviewAgeDays) {
  const components = ['price', 'discountAllowance', 'refundAllowance', 'referral', 'fba', 'landed',
    'royaltyRate', 'otherUnitCost', 'keepPerUnit']
  if (!row || row.status !== 'verified' || !row.evidence || !isDay(row.verifiedOn) ||
      !within(row.verifiedOn, shift(today, -maxAge), today) || components.some(field => !hasData(row[field]))) return null
  const [price, discount, refund, referral, fba, landed, royalty, other, hold] = components.map(field => num(row[field], field))
  const revenue = price - discount
  if (revenue <= 0 || royalty > 1) return null
  const margin = revenue - refund - referral - fba - landed - price * royalty - other
  const cpa = Math.max(0, margin - hold)
  return { revenue, margin, breakEvenACOS: margin / revenue, targetACOS: cpa / revenue, cpa }
}

export function ownerPilotReview(pilot, data, today) {
  if (!pilot) return null
  const pending = { name: pilot.name, sku: pilot.sku, campaignId: pilot.campaignId, start: pilot.startDate, status: 'Draft awaiting launch' }
  if (!pilot.campaignId || !pilot.startDate) return pending
  const start = requireDay(pilot.startDate)
  const reportedEnd = data.campaign?.through
  const end = pilot.endDate && reportedEnd > pilot.endDate ? pilot.endDate : reportedEnd
  if (!end || !scope(data.campaign, start, end) || end >= today) return { ...pending, status: 'Awaiting complete campaign period' }
  const rows = subset(data.campaign, start, end).filter(r => r.campaign === pilot.campaignId && r.product === 'Sponsored Products')
  if (!rows.length) return { ...pending, status: 'Waiting for campaign ID in reporting', diagnosis: 'No campaign activity row in the covered period. Verify delivery eligibility, stock and Featured Offer before adjusting bids.' }
  const spend = cents(sum(rows, 'spend'))
  const matureEnd = [end, data.targets?.through ?? '', maturity(today, config.targetMaturityDays)].sort()[0]
  const targets = scope(data.targets, start, matureEnd) ? subset(data.targets, start, matureEnd).filter(r => r.campaign === pilot.campaignId) : []
  const matureSpend = cents(sum(rows.filter(r => r.day <= matureEnd), 'spend'))
  const matched = targets.length > 0 && Math.abs(sum(targets, 'spend') - matureSpend) < 0.02 &&
    sum(targets, 'purchases') === sum(rows.filter(r => r.day <= matureEnd), 'purchases') && targets.every(r => r.haloPurchases <= r.purchases)
  const promotedOrders = matched ? sum(targets, 'purchases') - sum(targets, 'haloPurchases') : null
  const clicks = sum(rows, 'clicks')
  const cpc = division(spend, clicks)
  const impressions = rows.every(row => Number.isFinite(row.impressions)) ? sum(rows, 'impressions') : null
  const matureClicks = sum(rows.filter(row => row.day <= matureEnd), 'clicks')
  let diagnosis
  if (spend >= pilot.reviewSpendUSD) diagnosis = 'Spend checkpoint reached. Review mature pilot product purchases before another test.'
  else if (!clicks) diagnosis = impressions > 0 ? 'Shown with no clicks. Review the thumbnail, title and displayed price.' :
    'No clicks recorded. Check impressions, ad eligibility, Featured Offer and stock before considering a bid change.'
  else if (!matched) diagnosis = 'Clicks recorded. Wait for reconciled seven-day purchase attribution.'
  else if (!promotedOrders) diagnosis = 'No mature pilot product purchases yet. Check mature spend against the target before interpreting conversion.'
  else diagnosis = 'Mature pilot product CPA is $' + (matureSpend / promotedOrders).toFixed(2) + '. Compare with the operating CPA ceiling in the profit review.'
  if (pilot.endDate && end === pilot.endDate && spend < pilot.workingTargetCPA) diagnosis += ' Test ended with less than one target CPA of spend; evidence is limited.'
  return { ...pending, campaignId: pilot.campaignId, cpc, impressions, ctr: division(clicks, impressions),
    requiredConversion: cpc === null ? null : division(cpc, pilot.workingTargetCPA),
    matureConversion: matched ? division(promotedOrders, matureClicks) : null, diagnosis, status: spend >= pilot.reviewSpendUSD ? 'Spend checkpoint reached; owner review' : 'Tracking',
    start, through: end, spend, clicks: sum(rows, 'clicks'), matureThrough: matched ? matureEnd : null, promotedOrders,
    matureSpend: matched ? matureSpend : null,
    matureUnits: matched && targets.every(r => Number.isSafeInteger(r.promotedUnits) && r.promotedUnits >= r.purchases - r.haloPurchases) ? sum(targets, 'promotedUnits') : null,
    haloOrders: matched ? sum(targets, 'haloPurchases') : null, costPerPromotedPurchase: promotedOrders > 0 ? cents(matureSpend / promotedOrders) : null }
}

export function pilotDecision(p, pilot, owned, api, cost, today) {
  const start = owned.startDate, end = shift(start, 6), review = shift(end, config.targetMaturityDays)
  const spendKnown = Number.isFinite(p.spend)
  const checkpointLabel = 'Campaign checkpoint $' + pilot.reviewSpendUSD.toFixed(2) + '. '
  const exposure = spendKnown ? '$' + Math.max(0, pilot.reviewSpendUSD - p.spend).toFixed(2) +
    ' remaining to the reported-spend checkpoint through ' + p.through + '. Reported overshoot $' +
    Math.max(0, p.spend - pilot.reviewSpendUSD).toFixed(2) + '.' : 'Spend through the first complete pilot reporting day is pending.'
  const budget = api.ownerBudget
  const flag = budget?.profile === owned.profile && budget.asOf === today ? budget.optedOut : null
  const budgetText = typeof flag === 'boolean' ? ' Amazon daily budget increase opt-out is ' + (flag ? 'on.' : 'off.') :
    ' Account daily budget increase setting is unverified.'
  const scenarios = [1.25, 2].map(multiplier => '$' + (pilot.dailyBudgetUSD * multiplier).toFixed(2))
  const budgetExposure = ' At the authorized budget, the 25% and 100% increase scenarios are ' +
    scenarios.join(' and ') + ' for one day. Actual unreported spend is unknown.'
  const settlement = api.ownerSettlement
  const sample = settlement?.sku === pilot.sku && settlement.asin === pilot.asin && settlement.from === start &&
    settlement.through <= end && settlement.through < today && settlement.units > 0 && Number.isFinite(settlement.net) && Number.isFinite(settlement.principal) ? settlement : null
  const value = field => cost?.asin === pilot.asin && cost[field]?.trim() && Number.isFinite(Number(cost[field])) ? Number(cost[field]) : null
  const landed = value('landed'), royalty = value('royaltyRate'), reserve = value('keepPerUnit')
  const allowance = economics(cost,today) ? value('refundAllowance') : null
  const other = economics(cost,today) ? value('otherUnitCost') : null
  const beforeReturns = sample && landed !== null && royalty !== null ? (sample.net - sample.principal * royalty) / sample.units - landed : null
  const unitMargin = beforeReturns !== null && allowance !== null && other !== null ? beforeReturns - allowance - other : null
  const model = cost?.sku === pilot.sku && cost.asin === pilot.asin ? economics(cost,today) : null
  // Use one kit per purchase for bidding. Additional units and halo sales cannot fund a higher bid.
  const verifiedRoom = model ? Math.max(0, Math.min(model.cpa, unitMargin === null ? model.cpa : unitMargin - reserve)) : null
  const targetCPA = Math.min(pilot.workingTargetCPA, verifiedRoom ?? pilot.workingTargetCPA)
  const total = margin => Number.isFinite(margin) && Number.isSafeInteger(p.matureUnits) && Number.isFinite(p.matureSpend) ?
    cents(p.matureUnits * margin - p.matureSpend) : null
  const estimated = total(unitMargin), preliminary = total(beforeReturns)
  const asMoney = n => '$' + n.toFixed(2)
  let profit = sample ? 'Posted pilot product sample through ' + sample.through + ': ' + sample.units + ' units, ' +
    asMoney(sample.principal / sample.units) + ' average item price, ' + asMoney(sample.net / sample.units) +
    ' net per unit after posted item adjustments.' : 'Pilot-period pilot product settlement sample pending.'
  if (landed !== null) profit += ' Modeled landed cost ' + asMoney(landed) + ' per kit.'
  profit += verifiedRoom === null ? ' Using the provisional ' + asMoney(targetCPA) + ' pilot CPA ceiling until kit economics are verified.' :
    ' Operating CPA ceiling ' + asMoney(targetCPA) + ' using one kit per purchase and a ' + asMoney(reserve) + ' retained-per-unit reserve.'
  if (beforeReturns !== null) profit += ' Estimated contribution before ads, returns and other costs ' + asMoney(beforeReturns) + '/unit.'
  profit += allowance === null ? ' Return allowance unverified.' : ' Return allowance ' + asMoney(allowance) + '/unit.'
  if (preliminary !== null) profit += ' Mature attributed contribution after media, before returns and other costs: ' + asMoney(preliminary) + '.'
  profit += estimated === null ? ' Retained contribution after allowances pending.' : ' Estimated retained contribution after media: ' + asMoney(estimated) +
    (p.matureUnits > 0 ? ' (' + asMoney(estimated / p.matureUnits) + '/advertised unit).' : '.')
  const complete = p.through === end && p.matureThrough === end && today >= review
  const profitGoal = unitMargin !== null && reserve !== null && p.matureUnits > 0 ? reserve * p.matureUnits : null
  let keyword = 'Awaiting full attribution. Scheduled final review ' + review + '.'
  if (today >= review && !complete) keyword = 'Inconclusive. Complete reconciled pilot attribution is missing.'
  if (complete) keyword = !p.promotedOrders ? (p.spend > 0 && p.spend >= targetCPA ? 'Stop this test. No mature pilot product purchases.' : 'Inconclusive. Limited delivery and no pilot product purchases.') :
    'Mature cost per pilot product purchase ' + asMoney(p.costPerPromotedPurchase) + '. ' +
    (p.costPerPromotedPurchase > targetCPA ? 'Above the operating CPA ceiling. Review before repeating.' :
      estimated === null || profitGoal === null ? 'CPA target met. Await verified retained contribution before repeating.' :
      estimated >= profitGoal ? 'CPA and retained contribution targets met. Eligible for a small repeat test.' : 'CPA target met, retained contribution below goal.')
  const check = owned.lastSettingsCheck
  const valid = check?.campaignId === owned.ids.campaignId && check.sku === pilot.sku && check.day <= today && check.day >= start
  let bot = valid ? 'Last Amazon settings check ' + check.at + ': ' + check.state + ', bid ' + asMoney(check.bid) +
    ', daily budget ' + asMoney(check.budget) + '. ' + (check.withinLimits ? 'Settings within pilot limits.' : 'Settings drift detected.') :
    'Launch is recorded. Awaiting a timestamped settings readback for this scorecard.'
  if (owned.pending) bot += ' Amazon change awaiting reconciliation.'
  if (owned.reportingHold) bot += ' Stale reporting triggered a hold on ' + owned.reportingHold + '.'
  if (today > end) bot += valid && check.day > end && check.state === 'PAUSED' ? ' Post-test pause observed.' : ' Post-test stop verification pending.'
  return { profit, keyword, bot, exposure: checkpointLabel + exposure + (today <= end || !spendKnown || p.through < end ? ' Later spend may still post.' : '') + budgetText + budgetExposure,
    targetCPA, verifiedRoom, preliminaryContribution:preliminary, estimatedContribution:estimated, refundAllowance:allowance, finalReview:review }
}

export function reconcileOwnerTargets(campaign,targets,owned,from,through) {
  if (!through || !scope(campaign,from,through) || !scope(targets,from,through)) return false
  const campaigns=subset(campaign,from,through).filter(r=>r.campaign===owned.ids.campaignId && r.product==='Sponsored Products')
  const rows=subset(targets,from,through).filter(r=>r.campaign===owned.ids.campaignId)
  if(!campaigns.length || !rows.length || rows.some(r=>r.group!==owned.ids.adGroupId || r.haloPurchases>r.purchases)) return false
  const byDay=Map.groupBy(rows,r=>r.day)
  for(const row of campaigns){
    const day=byDay.get(row.day) ?? []
    if(Math.abs(cents(sum(day,'spend'))-row.spend)>0.011 || sum(day,'purchases')!==row.purchases || sum(day,'clicks')!==row.clicks) return false
    byDay.delete(row.day)
  }
  return byDay.size===0
}

function totals(rows) {
  const spend = sum(rows, 'spend'), sales = sum(rows, 'sales'), purchases = sum(rows, 'purchases')
  const clicks = sum(rows, 'clicks')
  return { spend, sales, purchases, clicks, acos: division(spend, sales), roas: division(sales, spend),
    cpc: division(spend, clicks), cvr: division(purchases, clicks) }
}

function campaignComparison(data, current, prior) {
  if (current?.spend == null || prior?.spend == null) return []
  return [...Map.groupBy(subset(data.campaign, prior.from, current.through), row => row.campaign).values()]
    .map(rows => ({ name: rows.at(-1).name, campaign: rows[0].campaign,
      prior: totals(rows.filter(row => within(row.day, prior.from, prior.through))),
      current: totals(rows.filter(row => within(row.day, current.from, current.through))) }))
    .sort((a, b) => b.current.spend - a.current.spend)
}

function agencyFee(from, through) {
  let total = 0
  for (let day = from; day <= through; day = shift(day, 1)) {
    const d = new Date(day)
    total += config.monthlyAgencyFee / new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  }
  return total
}

function period(data, from, through) {
  if (from > through) return null
  const adsCovered = scope(data.campaign, from, through)
  const days = distance(from, through) + 1
  const ad = adsCovered ? totals(subset(data.campaign, from, through)) :
    { spend: null, sales: null, clicks: null, purchases: null, acos: null, roas: null, cpc: null, cvr: null }
  const seller = scope(data.sales, from, through) ? subset(data.sales, from, through) : []
  const finance = scope(data.manualFinance, from, through) ? data.manualFinance :
    data.reconciliation?.reconciled ? data.apiFinance : null
  const fees = scope(finance, from, through) ? subset(finance, from, through) : []
  const observedApi = scope(data.apiFinance, from, through) ? subset(data.apiFinance, from, through) : []
  const ordered = seller.length === days ? sum(seller, 'ordered') : null
  const preAds = fees.length === days && fees.every(row => row.preAds !== null) ? sum(fees, 'preAds') : null
  const posted = fees.length === days && fees.every(row => row.netPosted != null) ? sum(fees, 'netPosted') : null
  const apiPosted = observedApi.length === days ? sum(observedApi, 'netPosted') : null
  const retainer = agencyFee(from, through)
  if (!adsCovered && ordered === null && preAds === null && posted === null && apiPosted === null) return null
  return { from, through, ...ad, ordered, preAds, posted, apiPosted, retainer, tacos: adsCovered ? division(ad.spend, ordered) : null,
    financeBasis: fees.length === days ? finance.basis ?? 'Reconciled pre-ad contribution input' : null,
    unknownCostOrders: fees.length === days ? fees.reduce((count, row) => count + (row.unknown ?? 0), 0) : null,
    afterMedia: preAds === null || !adsCovered ? null : preAds - ad.spend,
    afterAgency: preAds === null || !adsCovered ? null : preAds - ad.spend - retainer,
    profitGap: preAds === null || !adsCovered ? null : Math.max(0, ad.spend + retainer - preAds),
    mediaHeadroom: preAds === null ? null : Math.max(0, preAds - retainer) }
}

function historyCovers(data, campaign, from, through) {
  return data.history.some(item => id(item.campaignId) === campaign && scope(item, from, through))
}

export function decide(performance, margin, rules = config) {
  if (margin.cpa <= 0) return { action: 'Review contribution', rule: 'No allowable acquisition cost' }
  if (performance.purchases === 0 && performance.sales === 0) {
    if (performance.spend >= rules.reduceCPA * margin.cpa) return { action: 'Reduce bid', rule: 'Zero purchases at reduction threshold' }
    if (performance.spend >= rules.reviewCPA * margin.cpa) return { action: 'Review traffic', rule: 'Zero purchases at review threshold' }
  }
  if (performance.purchases > 0 && performance.acos !== null &&
      performance.acos >= margin.targetACOS * rules.highACOSMultiplier &&
      (performance.purchases >= rules.reducePurchaseMinimum || performance.spend > rules.reduceSpendCPA * margin.cpa)) {
    return { action: 'Reduce bid', rule: 'ACOS above SKU target with sufficient evidence' }
  }
  if (performance.purchases >= rules.scalePurchaseMinimum && performance.acos !== null &&
      performance.acos <= margin.targetACOS * rules.scaleACOSMultiplier && margin.margin > 0) {
    return { action: 'Review scaling', rule: 'Mature ACOS below SKU target' }
  }
  return { action: 'Hold', rule: 'No pilot threshold reached' }
}

function recommendations(data, today, margins, diffs, channel) {
  const end = maturity(today, config.targetMaturityDays)
  const primary = shift(end, 1 - config.primaryDays), fallback = shift(end, 1 - config.fallbackDays)
  if (!scope(data.targets, primary, end)) return []
  const campaignTypes = new Map((data.campaign?.rows ?? []).map(row => [row.campaign, row.product]))
  const settings = new Map((data.settings?.rows ?? []).map(row => [settingKey(row), row]))
  const stock = new Map((data.stock?.rows ?? []).map(row => [row.sku, row]))
  const groups = Map.groupBy(subset(data.targets, scope(data.targets, fallback, end) ? fallback : primary, end),
    row => key(row.campaign, row.group, row.target))
  return [...groups].map(([entity, rows]) => {
    const [first] = rows
    const recent = rows.filter(row => row.day >= primary)
    const useFallback = scope(data.targets, fallback, end) && sum(recent, 'purchases') < config.reducePurchaseMinimum
    const selected = useFallback ? rows : recent
    if (!selected.length) return null
    const start = useFallback ? fallback : primary
    const m = totals(selected)
    const snapshot = settings.get(entity)
    const campaignSetting = settings.get(key(first.campaign, '', ''))
    const sku = snapshot?.sku ?? ''
    const skuRow = margins.get(sku)
    const margin = economics(skuRow, today)
    const inventory = stock.get(sku)
    const candidate = margin ? decide(m, margin) : { action: 'Review evidence', rule: 'Verified SKU economics unavailable' }
    const why = []
    if (data.targets.through < shift(today, -config.maxReportLagDays)) why.push('Target export is stale')
    if (!config.campaignAllowlist.includes(first.campaign) || campaignTypes.get(first.campaign) !== 'Sponsored Products') why.push('Campaign outside verified Sponsored Products allowlist')
    if (!snapshot || snapshot.mappingVerified !== 'yes' || !skuRow || skuRow.asin !== snapshot.asin) why.push('Verified single-SKU mapping missing')
    if (sum(selected, 'haloSales') > 0 || sum(selected, 'haloPurchases') > 0) why.push('Halo attribution needs SKU-level review')
    if ((m.sales > 0) !== (m.purchases > 0)) why.push('Attributed sales and purchase counts disagree')
    if (!margin) why.push('Verified current SKU costs and allowances missing')
    if (!inventory?.evidence || inventory.asin !== snapshot?.asin || inventory.offerActive !== 'yes' ||
      inventory.sellable <= 0 || !within(easternDay(new Date(data.stock.capturedAt)), shift(today, -config.maxStockAgeDays), today)) {
      why.push('Fresh sellable inventory and active offer unavailable')
    }
    if (!snapshot || easternDay(new Date(data.settings.capturedAt)) !== today || !campaignSetting?.biddingStrategy ||
      !hasData(campaignSetting.placementAdjustments) || normalize(campaignSetting.campaignState) !== 'enabled' ||
      normalize(snapshot.targetState) !== 'enabled' || !/^\d+(?:\.\d+)?$/.test(snapshot.bid) || Number(snapshot.bid) <= 0) {
      why.push('Same-day settings, enabled state, base bid or bidding controls unavailable')
    }
    const latest = shift(today, -config.cooldownDays)
    if (!historyCovers(data, first.campaign, latest, shift(today, -1))) why.push('Recent campaign history coverage missing')
    const relevantEvents = data.events.filter(event => event.campaign === first.campaign &&
      (!event.target || event.target === first.target))
    if (relevantEvents.some(event => within(event.day, latest, today)) ||
      diffs.some(change => change.campaign === first.campaign && (!change.target || change.target === first.target))) {
      why.push('Recent settings change or observed drift within cooldown')
    }
    if (snapshot && relevantEvents.some(event => Date.parse(event.at) > Date.parse(data.settings.capturedAt))) why.push('History is newer than the settings capture')
    if (!scope(data.context, start, today)) why.push('Price, promotion, stock and listing context unavailable')
    if (data.context?.rows.some(row => within(row.day, start, today) && (!row.sku || row.sku === sku) &&
      (!row.campaignId || row.campaignId === first.campaign))) why.push('Review overlapping business changes')
    if (candidate.action === 'Review scaling' && (!(inventory?.daysCover >= config.scaleStockDays) ||
        !(channel?.afterAgency > 0) || channel.tacos === null || channel.unknownCostOrders > 0)) {
      why.push('Scaling requires sufficient stock and positive matched channel contribution with cost coverage')
    }
    const bid = /^\d+(?:\.\d+)?$/.test(snapshot?.bid ?? '') ? Number(snapshot.bid) : null
    const proposed = candidate.action === 'Reduce bid' && !why.length ?
      Math.ceil(bid * 100 * (1 - config.maxBidReduction) - 1e-8) / 100 : null
    const roundedBid = proposed !== null && proposed > 0 && proposed < bid ? proposed : null
    if (proposed !== null && roundedBid === null) why.push('Bid reduction rounds to current bid or below one cent')
    const conservativeCVR = m.clicks >= 20 && m.purchases <= m.clicks ? Math.max(0,
      (m.cvr + 1.96 ** 2 / (2 * m.clicks) - 1.96 * Math.sqrt((m.cvr * (1 - m.cvr) + 1.96 ** 2 / (4 * m.clicks)) / m.clicks)) /
      (1 + 1.96 ** 2 / m.clicks)) : null
    return { asOf: today, from: start, through: end, campaign: first.campaign, name: first.name, group: first.group,
      target: first.target, label: first.label, sku, ...m, margin, conservativeCVR,
      targetCPC: margin && conservativeCVR !== null ? margin.cpa * conservativeCVR : null,
      candidate: candidate.action, action: why.length ? 'Withheld' : candidate.action, rule: candidate.rule,
      bid, proposedBid: roundedBid, reasons: why }
  }).filter(Boolean).sort((a, b) => b.spend - a.spend)
}

function eventOutcomes(data, previous, today, start, end) {
  return data.events.filter(event => within(event.day, start, end)).map(event => {
    const after = shift(event.day, 7), before = shift(event.day, -7)
    const mature = after <= maturity(today, config.campaignMaturityDays)
    const covered = mature && scope(data.campaign, before, after)
    const rows = covered ? data.campaign.rows.filter(row => row.campaign === event.campaign) : []
    const snapshot = [...previous].reverse().find(report => report.asOf < event.day)
    const previews = (snapshot?.recommendations ?? []).filter(row => row.campaign === event.campaign &&
      (event.target ? row.target === event.target : true) && !['Hold', 'Withheld'].includes(row.action))
    const otherEvents = data.events.filter(other => other !== event && other.campaign === event.campaign &&
      within(other.day, before, after)).length
    const contextEvents = (data.context?.rows ?? []).filter(other => within(other.day, before, after) &&
      (!other.campaignId || other.campaignId === event.campaign)).length
    return { ...event, beforePerformance: covered ? totals(rows.filter(row => within(row.day, before, shift(event.day, -1)))) : null,
      afterPerformance: covered ? totals(rows.filter(row => within(row.day, shift(event.day, 1), after))) : null,
      outcomeStatus: covered ? 'Observed campaign comparison' : mature ? 'Missing campaign coverage' : 'Waiting for mature outcomes',
      previews: previews.map(row => row.target + ' ' + row.action), previewAsOf: snapshot?.asOf ?? null, otherEvents, contextEvents }
  })
}

function snapshotsBefore(today) {
  const output = join(root, 'outputs')
  return readdirSync(output).filter(name => /^daily-\d{4}-\d{2}-\d{2}\.json$/.test(name) &&
    name.slice(6, 16) < today).sort().map(name => json(join(output, name)))
}

function snapshotFor(today) {
  const path = join(root, 'outputs', 'daily-' + today + '.json')
  return existsSync(path) ? json(path) : null
}

function auditBaseline() {
  const review = join(parent, 'CAMPAIGN-Review')
  const find = (stem, label) => {
    const names = readdirSync(parent).filter(name => name.startsWith(stem) && name.endsWith('.csv'))
    if (names.length !== 1) throw new Error('Expected one audit export for ' + label)
    return join(parent, names[0])
  }
  const campaignPath = find('Campaign', 'campaign')
  const campaigns = readCsv(campaignPath, [...adColumns, 'Ad product', 'Date range'])
    .map(row => ({ ...metrics(row), product: row['Ad product'], dates: row['Date range'] }))
  unique(campaigns, r => r.campaign, 'Audit campaign export')
  const monthly = readCsv(join(review, 'Monthly-Profitability.csv'),
    ['Month', 'Ordered sales USD', 'Estimated contribution before ads and retainer USD', 'Ad spend used USD',
      'Assumed retainer USD', 'Estimated contribution after media and retainer USD', 'Basis'])
    .map(row => ({ month: row.Month, ordered: num(row['Ordered sales USD'], 'ordered sales'),
      preAds: num(row['Estimated contribution before ads and retainer USD'], 'contribution', true),
      spend: num(row['Ad spend used USD'], 'media'), retainer: num(row['Assumed retainer USD'], 'fee'),
      afterAgency: num(row['Estimated contribution after media and retainer USD'], 'after-fee contribution', true), basis: row.Basis }))
  const aggregate = totals(campaigns)
  const financeSpend = sum(monthly, 'spend')
  if (Math.abs(financeSpend - aggregate.spend) > 0.12) throw new Error('Historical media does not reconcile to the audit')
  const auditTargets = readCsv(find('Targeting', 'targeting'), [...adColumns, 'Target ID', 'Targeting'])
    .filter(row => id(row['Target ID'])).map(row => ({ ...metrics(row), target: id(row['Target ID']), label: row.Targeting }))
  const zeroPurchaseTargets = [...Map.groupBy(auditTargets, row => key(row.campaign, row.target)).values()]
    .map(rows => ({ ...totals(rows), campaign: rows[0].name, label: rows[0].label, target: rows[0].target }))
    .filter(row => row.purchases === 0 && row.sales === 0 && row.spend > 0).sort((a, b) => b.spend - a.spend)
  const baseline = { ...aggregate, ordered: sum(monthly, 'ordered'), preAds: sum(monthly, 'preAds'),
    afterAgency: sum(monthly, 'afterAgency'), retainer: sum(monthly, 'retainer'), campaigns, monthly,
    zeroPurchaseTargets, file: basename(campaignPath) }
  return { ...baseline, tacos: division(baseline.spend, baseline.ordered) }
}

function writeAtomic(path, body) {
  const temp = path + '.' + process.pid + '.tmp'
  writeFileSync(temp, body, 'utf8')
  renameSync(temp, path)
}

const html = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const money = n => n == null ? 'Unavailable' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n)
const pct = n => n == null ? 'Unavailable' : (100 * n).toFixed(2) + '%'
const table = (headers, rows, empty = 'No rows available.') => rows.length ?
  '<div class="scroll"><table><thead><tr>' + headers.map(value => '<th scope="col">' + html(value) + '</th>').join('') +
  '</tr></thead><tbody>' + rows.map(values => '<tr>' + values.map(value => '<td>' + html(value) + '</td>').join('') +
  '</tr>').join('') + '</tbody></table></div>' : '<p>' + html(empty) + '</p>'

function render(report, weekly = false) {
  const b = report.audit, w = report.windows
  const performance = table(['Period', 'Spend', 'Ad sales', 'ACOS', 'Total sales', 'TACOS', 'Scored net posted', 'API net posted (comparison only)', 'Before media', 'After media', 'After media + fee',
    'Gap to break-even', 'Finance basis'], Object.entries(w).map(([label, p]) =>
    [label + (p ? ' · ' + p.from + ' to ' + p.through : ''), money(p?.spend), money(p?.sales), pct(p?.acos),
      money(p?.ordered), pct(p?.tacos), money(p?.posted), money(p?.apiPosted), money(p?.preAds), money(p?.afterMedia), money(p?.afterAgency), money(p?.profitGap),
      p?.financeBasis ?? 'Unavailable']))
  const moves = table(['Date (ET)', 'Campaign ID', 'Target ID', 'Change', 'From', 'To', 'Actor', 'Source'], report.events
    .filter(event => within(event.day, report.pilotStart, report.asOf))
    .map(event => [event.day, event.campaign, event.target, event.field, event.before, event.after,
      event.actorClass === 'Agency' ? event.actor + ' (agency)' : event.actor, event.source]), 'No Amazon history events imported for the pilot period.')
  const diffs = table(['Campaign ID', 'Target ID', 'Setting', 'From', 'To', 'Actor', 'Observed interval'], report.diffs
    .map(row => [row.campaign, row.target, row.field, row.before, row.after, row.actor, row.since + ' to ' + row.observedAt]),
  'No settings differences available from comparable captures.')
  const roadmap = table(['Campaign / target', 'Window', 'SKU', 'Spend', 'Purchases', 'ACOS', 'Target ACOS', 'Preview',
    'Current → proposed bid', 'Evidence / blockers'], report.recommendations
    .slice(0, weekly ? 20 : 100).map(row => [row.name + ' · ' + row.label + ' · ' + row.target,
      row.from + ' to ' + row.through, row.sku, money(row.spend), row.purchases, pct(row.acos), pct(row.margin?.targetACOS),
      row.action === 'Withheld' ? row.action + ' · ' + row.candidate : row.action,
      money(row.bid) + ' → ' + money(row.proposedBid), [row.rule, ...row.reasons].join(' · ')]),
  'Mature target data is unavailable for this run.')
  const results = table(['Change date', 'Campaign', 'Action', 'Comparable preview', 'Prior 7-day ACOS',
    'Next 7-day ACOS', 'Outcome', 'Other changes'], report.outcomes.map(row => [row.day, row.campaign, row.field,
      row.previews.join(', ') || 'None with sufficient evidence', pct(row.beforePerformance?.acos), pct(row.afterPerformance?.acos),
      row.outcomeStatus, row.otherEvents + row.contextEvents]))
  const campaignTrends = table(['Campaign', 'Current spend', 'Prior spend', 'Current ACOS', 'Prior ACOS', 'Current ad sales'],
    report.campaignTrends.slice(0, 20).map(row => [row.name, money(row.current.spend), money(row.prior.spend),
      pct(row.current.acos), pct(row.prior.acos), money(row.current.sales)]))
  const historicalTargets = table(['Campaign', 'Target', 'Target ID', 'Spend'], b.zeroPurchaseTargets.slice(0, 10)
    .map(row => [row.campaign, row.label, row.target, money(row.spend)]))
  const coverage = table(['Input', 'Source', 'Coverage', 'Rows'], Object.entries(report.coverage)
    .map(([input, entry]) => [input, entry?.origin ?? 'Unavailable',
      entry?.capturedAt ?? (entry ? entry.from + ' to ' + entry.through : ''), entry?.rowCount]))
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CAMPAIGN Ads Monitoring</title>' +
    '<style>:root{color-scheme:light;--ink:#182523;--line:#d8e1db;--paper:#f4f6f1}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 system-ui,sans-serif}main{max-width:1280px;margin:auto;padding:32px 20px 56px}h1{font-size:clamp(30px,5vw,50px);line-height:1.1;margin:0}h2{margin-top:0;font-size:21px}section{background:#fff;border:1px solid var(--line);border-radius:12px;padding:18px;margin:16px 0}.scroll{overflow:auto}table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--line);vertical-align:top}th{background:#edf3eb}p{margin:10px 0}a{color:#21594a}li+li{margin-top:4px}</style><main>' +
    '<header><h1>CAMPAIGN Ads Monitoring</h1><p>' + html((weekly ? 'Weekly scorecard' : 'Daily report') +
      ' · ' + report.asOf + ' ET · Read-only preview · ' + report.status) + '</p><p>Pilot ' +
      html(report.pilotStart + ' through ' + report.pilotEnd) + '</p></header><section><h2>Decision summary</h2><p>' +
    html(report.summary) + '</p>' + (report.gaps.length ? '<ul>' + report.gaps.map(gap => '<li>' + html(gap) + '</li>').join('') + '</ul>' : '') +
    '</section><section><h2>Amazon channel profitability</h2><p>Seller contribution uses posted finance activity and deducts campaign media once. The agency fee is prorated by calendar day. Recent ad sales can change as attribution matures.</p>' +
    performance + '<p>Historical audit through December 7, with differing source cutoffs · ' + money(b.ordered) +
      ' ordered sales · ' + money(b.spend) + ' media · ' + pct(b.acos) + ' ACOS · ' + pct(b.tacos) +
      ' TACOS · ' + money(b.afterAgency) + ' estimated contribution after media and retainer.</p></section>' +
    '<section><h2>Campaign performance · mature weeks</h2>' + campaignTrends + '</section>' +
    (report.ownerPilot?.keywords ? '<section><h2>Keyword research and trials</h2>' +
      table(['Exact candidate','Evidence','ASINs','Historical clicks (best available scope)','Spend','Promoted orders','Test eligible'],
        report.ownerPilot.keywords.candidates.map(r=>[r.term,r.sources.join(', '),r.asins.join(', '),r.clicks,money(r.spend),r.orders,r.eligible?'Yes':'No'])) +
      table(['Historical shopper search','Advertised SKU(s) in overlapping reports','Clicks','Spend','Promoted purchases','Cost per promoted purchase'],
        [...(report.ownerPilot.keywords.productHistory ?? [])].filter(r=>r.orders>0).sort((a,b)=>b.orders-a.orders).slice(0,40).map(r=>
          [r.term,r.products.map(p=>p.sku).join(', '),r.clicks,money(r.spend),r.orders,money(r.spend/r.orders)])) +
      table(['Tested keyword','Clicks','Spend','Mature spend','Mature promoted orders'],report.ownerPilot.keywords.trials.map(r=>
        [r.term,r.clicks,money(r.spend),money(r.matureSpend),r.matureOrders ?? 'Pending']), 'Pilot keyword results pending.') + '</section>' : '') +
    (report.ownerPilot?.decision ? '<section><h2>pilot product pilot decision</h2>' +
      table(['Measure', 'Finding'], ['profit','exposure','keyword','bot'].map(key => [key, report.ownerPilot.decision[key]])) + '</section>' : '') +
    (report.ownerPilot?.searchComparison ? '<section><h2>pilot product shopper searches</h2>' +
      '<p>Other Sponsored Products spend is matched to each search on the dates the pilot received clicks. Campaign names identify overlap. Purchase counts can change until attribution matures.</p>' +
      table(['Search', 'Pilot click dates', 'Clicks', 'Pilot spend', 'pilot product purchases to date', 'Mature purchases', 'Other spend', 'Other campaigns'],
        (report.ownerPilot.searchComparison.rows ?? []).map(r => [r.term, r.dates.join(', '), r.clicks, money(r.spend), r.promotedOrders,
          r.matureOrders ?? 'Pending', money(r.otherSpend), r.otherCampaigns.join(', ') || 'None']),
        report.ownerPilot.searchComparison.rows == null ? 'Search report pending. ' + (report.ownerPilot.searchComparison.rowsIssue ?? '') :
          'Amazon reported no clicked pilot searches in the covered period.') + '</section>' : '') +
    '<section><h2>Input coverage</h2>' + coverage + '</section>' +
    '<section><h2>Amazon campaign history</h2>' + moves + '</section><section><h2>Settings changes between captures</h2>' +
      diffs + '</section><section><h2>Rules preview</h2>' + roadmap + '</section>' +
    (weekly ? '<section><h2>Pilot coverage</h2><p>' +
      html(report.scorecard.readyRuns + ' complete runs across ' + report.scorecard.pilotRuns + ' recorded pilot days. ' +
        report.scorecard.agencyEvents + ' confirmed agency events. ' + report.scorecard.withheld +
        ' current target decisions withheld. ' + money(report.scorecard.matureZeroPurchaseSpend) +
        ' spent on targets with zero purchases in the latest mature target week.') + '</p></section>' +
      '<section><h2>Changes and observed outcomes</h2><p>Campaign-level before-and-after comparisons are observational. Price, promotions, inventory, listing edits and multiple changes can affect the same window.</p>' + results + '</section>' : '') +
    (report.status === 'Historical baseline' ? '<section><h2>Historical targets with spend and zero attributed purchases</h2><p>Aggregated audit export. Use this list to prioritize review once mature daily target data and verified SKU margins are available.</p>' +
      historicalTargets + '</section><section><h2>Historical channel results</h2>' +
      table(['Month', 'Sales', 'Media', 'Est. after media + fee', 'Basis'],
        b.monthly.map(row => [row.month, money(row.ordered), money(row.spend), money(row.afterAgency), row.basis])) + '</section>' : '') +
    '</main></html>'
}

function run(today, auditOnly) {
  requireDay(today)
  mkdirSync(join(root, 'outputs'), { recursive: true })
  const previous = snapshotsBefore(today)
  const folder = join(root, 'inputs', today)
  const earlierToday = snapshotFor(today)
  const historyRuns = earlierToday ? [...previous, earlierToday] : previous
  const empty = { events: historyRuns.at(-1)?.events ?? [], history: [] }
  const hasBatch = existsSync(join(folder, 'batch.json')) || existsSync(join(folder, 'api-batch.json'))
  const data = !auditOnly && hasBatch ? loadBatch(folder, today, historyRuns) : empty
  const priorSettings = [...historyRuns].reverse().find(run => run.settings)?.settings
  const diffs = [...new Map([...(earlierToday?.diffs ?? []), ...compareSnapshots(priorSettings, data.settings)]
    .map(change => [key(change.campaign, change.target, change.field, change.before, change.after,
      change.observedAt), change])).values()]
  const end = maturity(today, config.campaignMaturityDays)
  const monday = shift(config.pilotStart, -((new Date(config.pilotStart).getUTCDay() + 6) % 7))
  const baselineEnd = shift(monday, -1)
  const pilotEnd = shift(config.pilotStart, config.pilotDays - 1)
  const last = shift(today, -1)
  const recentEnd = data.campaign?.through && data.campaign.through < last ? data.campaign.through : last
  const recent = {
    current: period(data, shift(recentEnd, -6), recentEnd),
    prior: period(data, shift(recentEnd, -13), shift(recentEnd, -7))
  }
  const reviewCutoff = config.agencyDecisionThrough ?? pilotEnd
  const matureReviewEnd = [end, reviewCutoff, pilotEnd].sort()[0]
  const agencyReview = {
    from: config.pilotStart, cutoff: reviewCutoff,
    mature: period(data, config.pilotStart, matureReviewEnd),
    throughCutoffMaturesOn: shift(reviewCutoff, config.campaignMaturityDays),
    monthlyFee: config.monthlyAgencyFee
  }
  const snapshotRows = readCsv(join(root, 'sku-economics.csv'), ['sku', 'asin', 'status', 'verifiedOn', 'evidence'])
  const margins = unique(snapshotRows, row => row.sku, 'SKU economics')
  const windows = {
    'Most recent complete day (provisional ad sales)': period(data, last, last),
    'Current mature week': period(data, shift(end, -6), end),
    'Previous mature week': period(data, shift(end, -13), shift(end, -7)),
    [baselineEnd <= end ? 'Four complete weeks before pilot' : 'Four complete weeks before pilot (provisional ad sales)']:
      period(data, shift(baselineEnd, -27), baselineEnd),
    'Mature pilot to date': period(data, config.pilotStart, end < pilotEnd ? end : pilotEnd)
  }
  const current = windows['Current mature week']
  const prior = windows['Previous mature week']
  const provisional = windows['Most recent complete day (provisional ad sales)']
  const preview = recommendations(data, today, margins, diffs, current)
  const campaignTrends = campaignComparison(data, current, prior)
  const gaps = [...(data.feedIssues ?? [])]
  if (provisional?.spend == null) gaps.push('A campaign export covering ' + last + ' has not been imported.')
  if (current?.spend == null || prior?.spend == null) gaps.push('Two mature weekly campaign windows are required for a trend.')
  if (!current || current.ordered === null || current.afterAgency === null || !prior || prior.afterAgency === null ||
      !provisional || provisional.ordered === null || provisional.afterAgency === null) {
    gaps.push('Same-period Seller Central sales and posted contribution are needed for TACOS and after-fee profitability.')
  }
  if (Object.entries(windows).find(([label]) => label.startsWith('Four complete weeks'))?.[1]?.spend == null) {
    gaps.push('Four-week baseline campaign coverage is pending.')
  }
  if (!data.historyComplete) gaps.push('Account-wide Amazon history coverage is unconfirmed.')
  if (!data.settings) gaps.push('A settings snapshot is needed to compare bids, budgets, states and negatives.')
  if (!preview.length) gaps.push('No mature target rows available for the preview.')
  if (preview.some(row => row.action === 'Withheld')) gaps.push('Some target decisions are withheld for missing evidence or recent changes.')
  if (Math.max(...Object.values(windows).map(window => window?.unknownCostOrders ?? 0)) > 0) {
    gaps.push('Some posted orders have unmatched SKU costs. Review estimates before using them for bid decisions.')
  }
  const financeIssues = new Set((data.apiFinance?.rows ?? []).flatMap(row => row.issue ? row.issue.split('; ') : []))
  for (const issue of financeIssues) gaps.push(issue + '. Affected SP-API contribution windows are withheld.')
  const reconciliation = data.reconciliation
  if (reconciliation && !reconciliation.reconciled) {
    gaps.push('API posted finance and the Seller Central export differ by ' + money(reconciliation.difference) +
      ' across ' + reconciliation.days + ' overlapping days (' + reconciliation.from + ' to ' + reconciliation.through +
      '). Profitability uses the Seller Central export where it covers the full window.')
  } else if (data.apiFinance && !reconciliation) {
    gaps.push('A matching Seller Central transaction export is needed to reconcile SP-API finance before it can score contribution.')
  }
  const actions = preview.filter(row => !['Hold', 'Withheld'].includes(row.action))
  let summary = 'A matched week-over-week profitability comparison is pending.'
  if (current?.afterAgency != null && prior?.afterAgency != null) {
    const delta = cents(current.afterAgency - prior.afterAgency)
    summary = 'After-fee contribution ' + (delta === 0 ? 'was flat' : (delta > 0 ? 'improved ' : 'declined ') + money(Math.abs(delta))) +
      ' week over week to ' + money(current.afterAgency) + '.'
  }
  if (actions.length) summary += ' ' + actions.length + ' preview items merit review.'
  else if (!gaps.length) summary += ' No action needed.'
  const audit = auditBaseline()
  const status = auditOnly ? 'Historical baseline' : gaps.length ? 'Incomplete data' : 'Succeeded'
  const pilotRuns = previous.filter(row => within(row.asOf, config.pilotStart, pilotEnd))
  const inPilot = !auditOnly && within(today, config.pilotStart, pilotEnd)
  const targetEnd = maturity(today, config.targetMaturityDays), targetStart = shift(targetEnd, -6)
  const zeroPurchaseSpend = scope(data.targets, targetStart, targetEnd) ?
    [...Map.groupBy(subset(data.targets, targetStart, targetEnd), row => key(row.campaign, row.group, row.target)).values()]
      .map(totals).filter(row => row.purchases === 0 && row.sales === 0).reduce((total, row) => total + row.spend, 0) : null
  const scorecard = { pilotRuns: pilotRuns.length + Number(inPilot),
    readyRuns: pilotRuns.filter(row => row.status === 'Succeeded').length + Number(inPilot && status === 'Succeeded'),
    agencyEvents: data.events.filter(row => row.actorClass === 'Agency' && within(row.day, config.pilotStart, pilotEnd)).length,
    withheld: preview.filter(row => row.action === 'Withheld').length, matureZeroPurchaseSpend: zeroPurchaseSpend,
    matureTargetWeek: zeroPurchaseSpend === null ? null : { from: targetStart, through: targetEnd } }
  const report = { status, asOf: today, pilotStart: config.pilotStart, pilotEnd, summary, gaps, audit, windows, scorecard,
    agencyReview, recent: { ...recent, campaignTrends: campaignComparison(data, recent.current, recent.prior) },
    businessChanges: data.context?.rows ?? [],
    settings: data.settings ?? earlierToday?.settings ?? null,
    events: data.events ?? [], diffs, recommendations: preview, campaignTrends, reconciliation,
    outcomes: eventOutcomes(data, previous, today, config.pilotStart, pilotEnd),
    coverage: Object.fromEntries(['campaign', 'targets', 'sales', 'contribution', 'apiFinance', 'settings', 'stock', 'context'].map(name => {
      const entry = data[name]
      return [name, entry ? { file: entry.file, from: entry.from, through: entry.through,
        capturedAt: entry.capturedAt, rowCount: entry.rows.length, origin: entry.origin ?? 'CSV export' } : null]
    })) }
  const output = join(root, 'outputs'), daily = auditOnly ? 'audit-' : 'daily-'
  if (!auditOnly) {
    const registryFile = join(root, 'logs', 'owner-pilot-registry.json')
    const owned = existsSync(registryFile) ? json(registryFile) : null
    const registered = owned && owned.name === config.ownerPilot?.name && owned.profile === config.adsProfileId
    const ownerSource=registered && data.ownerSpend?.from<=owned.startDate &&
      data.ownerSpend.through>=(data.campaign?.through ?? '') ? data.ownerSpend : data.campaign
    report.ownerPilot = ownerPilotReview(registered ? { ...config.ownerPilot, campaignId: owned.ids.campaignId, startDate: owned.startDate, endDate: owned.history?.filter(e => e.id === owned.ids.campaignId && e.body?.endDate).at(-1)?.body.endDate } : config.ownerPilot, {...data,campaign:ownerSource}, today)
    const apiBatch = existsSync(join(folder, 'api-batch.json')) ? json(join(folder, 'api-batch.json')) : {}
    if (registered && owned.startDate) report.ownerPilot.decision = pilotDecision(report.ownerPilot, config.ownerPilot,
      owned, apiBatch, margins.get(config.ownerPilot.sku), today)
    if (registered && owned.startDate) {
      if (report.ownerPilot.cpc != null)
        report.ownerPilot.requiredConversion = division(report.ownerPilot.cpc, report.ownerPilot.decision.targetCPA)
      report.ownerPilot.keywords=keywordResearch(root,config,apiBatch,owned,today)
      const trial = data.targets?.rows.filter(r=>r.campaign===owned.ids.campaignId && r.day>=owned.startDate &&
        r.day<=shift(owned.startDate,6)) ?? []
      report.ownerPilot.keywords.targetThrough=data.targets?.through
      report.ownerPilot.keywords.reconciled=reconcileOwnerTargets(ownerSource,data.targets,owned,owned.startDate,report.ownerPilot.through)
      if (!report.ownerPilot.keywords.reconciled) report.ownerPilot.keywords.issues.push('Keyword performance edits await matching campaign and target totals.')
      report.ownerPilot.keywords.approvedCount=config.ownerPilot.testKeywords?.length
      report.ownerPilot.keywords.verifiedCount=owned.bookVerified?.count ?? null
      report.ownerPilot.keywords.trials = [...Map.groupBy(trial,r=>r.target).values()].map(rows=>{
        const mature=rows.filter(r=>r.day<=maturity(today,config.targetMaturityDays))
        return {id:rows[0].target, term:rows[0].label, clicks:sum(rows,'clicks'), spend:cents(sum(rows,'spend')),
          promotedOrders:sum(rows,'purchases')-sum(rows,'haloPurchases'),matureSpend:mature.length ? cents(sum(mature,'spend')) : null, matureOrders:mature.length ?
            sum(mature,'purchases')-sum(mature,'haloPurchases') : null}
      })
      const research=report.ownerPilot.keywords
      if(research.reconciled){
        const leaders=research.trials.filter(t=>t.spend>0).sort((a,b)=>b.spend-a.spend)
        const lead=leaders[0]
        research.trafficSummary=leaders.length+' of '+research.approvedCount+' approved targets recorded spend through '+report.ownerPilot.through+'.' +
          (lead ? ' Largest share: '+lead.term+' at '+pct(division(lead.spend,report.ownerPilot.spend))+'.' : '')
      }
      if (owned.retiredKeywords?.length || config.ownerPilot.testKeywords) report.ownerPilot.decision.keyword+=' Grade each target separately after attribution; campaign totals combine all targets.'
    }
    const business = apiBatch.ownerBusiness
    if (registered && owned.startDate) {
      const search = apiBatch.ownerSearch
      const research = report.ownerPilot.keywords
      report.ownerPilot.searchComparison = search?.profile === owned.profile && search.campaignId === owned.ids.campaignId &&
        search.sku === config.ownerPilot.sku && search.from === owned.startDate && search.through < today ? search : { rows: null }
      const offer=data.stock?.rows.find(r=>r.sku===config.ownerPilot.sku && r.asin===config.ownerPilot.asin)
      const offerReady=offer?.sellable>0 && offer.offerActive==='yes' && offer.evidence &&
        within(easternDay(new Date(data.stock.capturedAt)),shift(today,-config.maxStockAgeDays),today)
      research.promotion=planSearchPromotion(report.ownerPilot,config.ownerPilot,owned,today,config.targetMaturityDays,offerReady)
      if(owned.searchPromotion){
        const test=owned.searchPromotion, registeredTarget=owned.keywordBook?.[test.term]
        const delivery=research.reconciled && research.trials.find(r=>r.id===registeredTarget?.id)
        research.promotion.test={...test,state:registeredTarget?.state??'Awaiting readback',
          clicks:delivery?.clicks??null,reportedSpend:delivery?.spend??null,matureOrders:delivery?.matureOrders??null}
      }
    }
    if (registered && business?.sku === config.ownerPilot.sku && business.asin === config.ownerPilot.asin)
      report.ownerPilot.business = business.windows
    if (registered && owned.ids.campaignId && !owned.startDate) report.ownerPilot.status = 'Created on Amazon; launch pending'
    report.automation = buildShadowPlan(report, config, { paused: existsSync(join(root, 'PAUSE-AUTOMATION')) })
    writeAtomic(join(output, 'shadow-' + today + '.json'), JSON.stringify(report.automation, null, 2))
  }
  writeAtomic(join(output, daily + today + '.html'), render(report))
  writeAtomic(join(output, (auditOnly ? 'audit-weekly-' : 'weekly-') + today + '.html'), render(report, true))
  writeAtomic(join(output, daily + today + '.json'), JSON.stringify(report, null, 2))
  if (!auditOnly && today === easternDay(new Date())) writeAtomic(join(output, 'dashboard.html'), render(report, true))
  writeAtomic(join(output, 'monitor-status.json'), JSON.stringify({ date: today, status: report.status, gaps }, null, 2))
  return report
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const date = process.argv[2] ? process.argv[2] : easternDay(new Date())
  try {
    const r = run(date, process.argv.includes('--audit'))
    console.log(JSON.stringify({ date, status: r.status, gaps: r.gaps, historicalSpend: cents(r.audit.spend),
      historicalAfterFee: cents(r.audit.afterAgency), proposals: r.recommendations.length }))
    process.exitCode = r.status === 'Incomplete data' ? 2 : 0
  } catch (error) {
    console.error(error.message)
    const output = join(root, 'outputs')
    mkdirSync(output, { recursive: true })
    writeAtomic(join(output, 'monitor-status.json'), JSON.stringify({ date, status: 'Failed', detail: error.message }, null, 2))
    process.exitCode = 1
  }
}


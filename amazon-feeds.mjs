import { readRoyalty } from './royalty.mjs'
import { catalogListings, listingSample } from './keyword-research.mjs'
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'
import { readCsv } from './csv.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const adsHost = 'https://advertising-api.amazon.com'
const sellerHost = 'https://sellingpartnerapi-na.amazon.com'
const us = 'ATVPDKIKX0DER'
const shift = (day, n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10)
const dateIn = (time, zone) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(time))
const money = (value, label) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Missing or invalid ' + label)
  return value
}
const usd = (value, label) => {
  if (value?.currencyCode !== 'USD') throw new Error('Expected USD for ' + label)
  return money(value.currencyAmount ?? value.amount, label)
}
const key = (...parts) => JSON.stringify(parts)
const object = path => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
const isoAmount = amount => amount.toFixed(8).replace(/0+$/, '').replace(/\.$/, '')
const rowSet = (value, label) => {
  if (!Array.isArray(value)) throw new Error('Missing ' + label + ' response rows')
  return value
}

const reportSpecs = [
  { id: 'spCampaigns', product: 'SPONSORED_PRODUCTS', label: 'Sponsored Products', purchases: 'purchases7d', sales: 'sales7d' },
  { id: 'sbCampaigns', product: 'SPONSORED_BRANDS', label: 'Sponsored Brands', purchases: 'purchases', sales: 'sales' },
  { id: 'sdCampaigns', product: 'SPONSORED_DISPLAY', label: 'Sponsored Display', purchases: 'purchases', sales: 'sales' },
  { id: 'spTargeting', product: 'SPONSORED_PRODUCTS', label: 'Sponsored Products', purchases: 'purchases7d', sales: 'sales7d',
    extra: ['adGroupId', 'keywordId', 'keyword', 'targeting', 'attributedSalesSameSku7d', 'purchasesSameSku7d', 'unitsSoldSameSku7d'] }
]

const adFields = ['Date', 'Campaign ID', 'Campaign name', 'Advertiser account ID', 'Advertiser account name',
  'Budget currency', 'Total cost', 'Clicks', 'Purchases', 'Sales', 'Ad product']

function csv(folder, file, fields, rows) {
  const quote = value => '"' + String(value ?? '').replaceAll('"', '""') + '"'
  const lines = [fields, ...rows].map(row => row.map(quote).join(','))
  atomic(join(folder, file), lines.join('\r\n') + '\r\n')
  return file
}

function atomic(path, value) {
  const temporary = path + '.' + process.pid + '.tmp'
  writeFileSync(temporary, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8')
  renameSync(temporary, path)
}

function readCredentials(file, credentialText) {
  const values = new Map()
  for (const ln of (credentialText ?? readFileSync(file, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const pair = ln.match(/^([A-Z0-9_]+)\s*=(.*)$/)
    if (!pair) continue
    if (values.has(pair[1])) throw new Error('Duplicate credential field ' + pair[1])
    values.set(pair[1], pair[2].trim().replace(/^(")(.*)\1$|^(')(.*)\3$/, '$2$4'))
  }
  return values
}

class ApiError extends Error {
  constructor(label, status, payload) {
    super(label + ' returned HTTP ' + status)
    this.status = status
    this.payload = payload
  }
}

async function request(url, label, options = {}, { binary = false, fetcher = fetch } = {}) {
  let response
  try {
    response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) })
  } catch (error) {
    const code = error.cause?.code
    const detail = ['ENOTFOUND', 'EAI_AGAIN', 'EACCES', 'ECONNREFUSED', 'ETIMEDOUT'].includes(code) ? ' (' + code + ')' : ''
    throw new Error(label + ' could not reach Amazon' + detail)
  }
  if (!response.ok) {
    let payload
    try { payload = await response.json() } catch { /* Some errors have no JSON body. */ }
    throw new ApiError(label, response.status, payload)
  }
  if (binary) return Buffer.from(await response.arrayBuffer())
  try { return JSON.parse(await response.text(), numericIdReviver) }
  catch { throw new Error(label + ' returned invalid JSON') }
}

function numericIdReviver(name, value, context) {
  if ((name.endsWith('Id') || name === 'profileId') && typeof value === 'number') {
    return context?.source ?? String(value)
  }
  return value
}

async function download(url, label, fetcher) {
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.username || target.password ||
      !/(^|\.)amazonaws\.com$|(^|\.)amazon\.com$|(^|\.)cloudfront\.net$/.test(target.hostname)) {
    throw new Error(label + ' returned an unexpected download host')
  }
  const bytes = await request(target, label + ' download', {}, { binary: true, fetcher })
  try {
    const decoded = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes
    return JSON.parse(decoded.toString('utf8'), numericIdReviver)
  } catch { throw new Error(label + ' could not decode the report document') }
}

async function login(values, prefix, fetcher) {
  const requireField = suffix => {
    const name = prefix + suffix
    const value = values.get(name)
    if (!value) throw new Error('Missing credential field ' + name)
    return value
  }
  const clientId = requireField('CLIENT_ID')
  const result = await request('https://api.amazon.com/auth/o2/token', 'Login with Amazon', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId,
      client_secret: requireField('CLIENT_SECRET'), refresh_token: requireField('REFRESH_TOKEN') })
  }, { fetcher })
  if (!result.access_token) throw new Error(prefix + 'token exchange returned no access token')
  return { clientId, token: result.access_token }
}

function adsClient({ token, clientId }, profile, fetcher) {
  return (path, label, { body, media = 'application/json', unscoped = false, method } = {}) => request(adsHost + path, label, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { Authorization: 'Bearer ' + token, 'Amazon-Advertising-API-ClientId': clientId,
      ...(unscoped ? {} : { 'Amazon-Advertising-API-Scope': profile }), Accept: media,
      ...(body ? { 'Content-Type': media } : {}) },
    body: body ? JSON.stringify(body) : undefined
  }, { fetcher })
}

export async function ownerAdsClient(config, credentialText) {
  const auth = await login(readCredentials(null, credentialText), 'AMAZON_ADS_', fetch)
  const ads = adsClient(auth, config.adsProfileId, fetch)
  const profiles = await ads('/v2/profiles', 'Owner pilot profile check', { unscoped: true })
  if (!profiles.some(p => String(p.profileId) === config.adsProfileId && p.countryCode === 'US' &&
    p.currencyCode === 'USD' && config.accountName && p.accountInfo?.name === config.accountName)) throw new Error('Owner pilot profile mismatch')
  return ads
}

function sellerClient({ token }, fetcher) {
  return (path, label, { query, body } = {}) => request(sellerHost + path + (query ? '?' + new URLSearchParams(query) : ''), label, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-amz-access-token': token, 'User-Agent': 'CAMPAIGN-Reporting-Monitor/1.0 (Language=Node.js)',
      'x-amz-date': new Date().toISOString().replace(/[-:]|\.\d{3}/g, ''),
      ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  }, { fetcher })
}

async function pages(get, extract, limit = 250) {
  const result = []
  const seen = new Set()
  let token
  for (let index = 0; index < limit; index++) {
    const page = extract(await get(token))
    result.push(...rowSet(page.rows, 'paginated'))
    token = page.token
    if (!token) return result
    if (seen.has(token)) throw new Error('Amazon repeated a pagination token')
    seen.add(token)
  }
  throw new Error('Amazon pagination exceeded the page limit')
}

function reportRanges(from, through) {
  const result = []
  for (let next = from; next <= through; next = shift(result.at(-1).through, 1)) {
    const limit = shift(next, 29)
    result.push({ from: next, through: limit < through ? limit : through })
  }
  return result
}

function cacheRead(folder, name) {
  const path = join(folder, name + '.json')
  return existsSync(path) ? object(path) : null
}

async function queueReport(folder, name, { create, poll, convert, fetcher, needsRefresh }) {
  const ticketFile = join(folder, name + '-ticket.json')
  const dataFile = join(folder, name + '-rows.json')
  const cached = cacheRead(folder, name + '-rows')
  let ticket = object(ticketFile)
  const due = ticket.retryAt && Date.now() >= ticket.retryAt && ticket.attempts < 2
  const repairFailedReport = ticket.terminalFailure && process.env.CAMPAIGN_REPAIR_PASS==='1'
  if (cached !== null && !due && !ticket.replacing && !repairFailedReport) return cached
  if (!ticket.id || due || repairFailedReport) {
    ticket = { id: await create(), attempts: (ticket.attempts ?? 0) + 1, replacing: cached !== null }
    if (!ticket.id) throw new Error(name + ' request had no report ID')
    atomic(ticketFile, ticket)
  }
  const { status, url } = await poll(ticket.id)
  if (['PENDING', 'PROCESSING', 'IN_QUEUE', 'IN_PROGRESS'].includes(status)) return cached
  if (!['COMPLETED', 'DONE'].includes(status) || !url) {
    if (['FAILURE', 'FAILED', 'CANCELLED', 'FATAL'].includes(status)) {
      atomic(ticketFile, { ...ticket, terminalFailure:true, retryAt: ticket.retryAt ?? Date.now() + 60 * 60 * 1000 })
    }
    throw new Error(name + ' report status was ' + (status ?? 'unknown'))
  }
  const rows = convert(await download(url, name, fetcher))
  atomic(dataFile, rows)
  const retryAt = needsRefresh?.(rows) ? Date.now() + 60 * 60 * 1000 : null
  atomic(ticketFile, { id: ticket.id, attempts: ticket.attempts, retryAt })
  return rows
}

const shopperSearchSpec = {
  id: 'spSearchTerm', product: 'SPONSORED_PRODUCTS', group: 'searchTerm',
  columns: ['date', 'campaignId', 'campaignName', 'adGroupId', 'searchTerm', 'clicks', 'cost', 'purchasesSameSku7d']
}

export function compareShopperSearches(rows, ids, matureThrough) {
  const terms = new Map()
  for (const row of rows) {
    if (String(row.campaignId) !== ids.campaignId || !row.clicks) continue
    if (String(row.adGroupId) !== ids.adGroupId) throw new Error('Unexpected pilot ad group in search report')
    const term = row.searchTerm.trim().toLowerCase()
    if (!terms.has(term)) terms.set(term, { term, clicks: 0, spend: 0, promotedOrders: 0, matureClicks: 0,
      matureOrders: 0, matureSpend: 0, otherSpend: 0, otherCampaigns: new Set(), days: new Set() })
    const match = terms.get(term)
    match.clicks += row.clicks
    match.spend += row.cost
    match.promotedOrders += row.purchasesSameSku7d
    match.days.add(row.date)
    if (row.date <= matureThrough) {
      match.matureClicks += row.clicks
      match.matureSpend += row.cost
      match.matureOrders += row.purchasesSameSku7d
    }
  }
  for (const row of rows) {
    const match = terms.get(row.searchTerm.trim().toLowerCase())
    if (!match || String(row.campaignId) === ids.campaignId || !match.days.has(row.date) || row.cost <= 0) continue
    match.otherSpend += row.cost
    match.otherCampaigns.add(row.campaignName + ' (' + row.campaignId + ')')
  }
  return Array.from(terms.values(), ({ days, otherCampaigns, ...row }) => ({ ...row,
    dates: [...days].sort(), otherCampaigns: [...otherCampaigns].sort(),
    matureOrders: row.matureClicks ? row.matureOrders : null })).sort((a,b) => b.spend - a.spend || a.term.localeCompare(b.term))
}

function adsReport(ads, folder, spec, range, config, fetcher) {
  const label = spec.id + '-' + range.from + (spec.sku ? '-' + range.through + '-' + spec.sku : '')
  const columns = spec.columns ?? (spec.sku ? ['date', 'campaignId', 'advertisedSku', 'advertisedAsin', 'cost'] : ['date', 'campaignId', 'campaignName', 'cost', 'clicks', spec.purchases, spec.sales, ...(spec.extra ?? []), ...(spec.id === 'spCampaigns' ? ['impressions'] : [])])
  return queueReport(folder, label, {
    create: async () => {
      const body = { name: 'CAMPAIGN ' + label, startDate: range.from, endDate: range.through,
        configuration: { adProduct: spec.product, reportTypeId: spec.id, groupBy: [spec.group ?? (spec.sku ? 'advertiser' : spec.extra ? 'targeting' : 'campaign')],
          columns, timeUnit: 'DAILY', format: 'GZIP_JSON' } }
      try {
        const report = await ads('/reporting/reports', label, { body, media: 'application/vnd.createasyncreportrequest.v3+json' })
        return report.reportId
      } catch (error) {
        if (error.status === 425) {
          const duplicate = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.exec(String(error.payload?.detail ?? ''))
          if (duplicate) return duplicate[0]
        }
        throw error
      }
    },
    poll: id => ads('/reporting/reports/' + encodeURIComponent(id), label + ' status'),
    convert: report => rowSet(report, label).map(row => {
      if (spec.id === 'spSearchTerm') {
        if (!row.campaignId || !row.campaignName || !row.adGroupId || !row.searchTerm?.trim() ||
            !row.date || row.date < range.from || row.date > range.through ||
            !Number.isInteger(row.clicks) || row.clicks < 0 || !Number.isInteger(row.purchasesSameSku7d) ||
            row.purchasesSameSku7d < 0 || money(row.cost, 'search spend') < 0) throw new Error(label + ' returned invalid search data')
        return row
      }
      if (spec.sku) {
        if (!row.campaignId || !row.advertisedSku || !row.advertisedAsin || !row.date || row.date < range.from || row.date > range.through)
          throw new Error(label + ' returned incomplete product identifiers or dates')
        return [row.advertisedSku, row.advertisedAsin, money(row.cost, 'product spend')]
      }
      if (!row.campaignId || !row.campaignName || !row.date || row.date < range.from || row.date > range.through) {
        throw new Error(label + ' returned an invalid campaign or date')
      }
      const sales = money(row[spec.sales], spec.sales)
      const purchases = money(row[spec.purchases], spec.purchases)
      const base = [row.date, row.campaignId, row.campaignName, config.accountId, config.accountName, 'USD',
        isoAmount(money(row.cost, 'cost')), money(row.clicks, 'clicks'), purchases, isoAmount(sales), spec.label]
      if (!spec.extra) return [...base, row.impressions ?? '']
      if (!row.keywordId || !row.adGroupId) throw new Error(label + ' target IDs are missing')
      const ownSales = money(row.attributedSalesSameSku7d, 'same-SKU sales')
      const ownPurchases = money(row.purchasesSameSku7d, 'same-SKU purchases')
      if (ownSales > sales + 0.01 || ownPurchases > purchases) throw new Error(label + ' same-SKU attribution exceeds total')
      return [...base, row.keywordId, row.keyword || row.targeting || String(row.keywordId), row.adGroupId,
        isoAmount(Math.max(0, sales - ownSales)), Math.max(0, purchases - ownPurchases), row.unitsSoldSameSku7d ?? '']
    }),
    fetcher
  })
}

function sellerSales(seller, folder, range, fetcher, pilot) {
  const label = 'sales-traffic-' + range.from + (pilot ? '-' + range.through + '-' + pilot.sku : '')
  return queueReport(folder, label, {
    create: async () => (await seller('/reports/2021-06-30/reports', label, {
      body: { reportType: 'GET_SALES_AND_TRAFFIC_REPORT', marketplaceIds: [us],
        dataStartTime: range.from + 'T00:00:00Z', dataEndTime: range.through + 'T23:59:59Z',
        reportOptions: { dateGranularity: 'DAY', asinGranularity: 'SKU' } }
    })).reportId,
    poll: async reportId => {
      const report = await seller('/reports/2021-06-30/reports/' + encodeURIComponent(reportId), label + ' status')
      if (report.processingStatus !== 'DONE') return { status: report.processingStatus }
      const doc = await seller('/reports/2021-06-30/documents/' + encodeURIComponent(report.reportDocumentId), label + ' document')
      return { status: 'DONE', url: doc.url }
    },
    convert: document => {
      const spec = document.reportSpecification
      if (spec?.reportType !== 'GET_SALES_AND_TRAFFIC_REPORT' || spec.marketplaceIds?.length !== 1 ||
        spec.marketplaceIds[0] !== us) throw new Error(label + ' returned an unexpected report scope')
      if (spec.reportOptions?.dateGranularity !== undefined && spec.reportOptions.dateGranularity !== 'DAY') {
        throw new Error(label + ' report is not daily')
      }
      if (pilot) {
        const days = new Set(rowSet(document.salesAndTrafficByDate, label).map(row => row.date))
        for (let day = range.from; day <= range.through; day = shift(day, 1)) {
          if (!days.has(day)) throw new Error('Seller Central has incomplete daily coverage')
        }
        if (spec.reportOptions?.asinGranularity !== 'SKU' || spec.dataStartTime?.slice(0, 10) !== range.from ||
            spec.dataEndTime?.slice(0, 10) !== range.through) throw new Error('Seller Central period or SKU scope differs')
        const matches = rowSet(document.salesAndTrafficByAsin, label).filter(row => row.sku === pilot.sku)
        if (matches.length !== 1 || matches[0].childAsin !== pilot.asin) throw new Error('pilot product SKU and ASIN unconfirmed in period')
        return [[range.through, money(matches[0].salesByAsin?.unitsOrdered, 'units ordered')]]
      }
      return rowSet(document.salesAndTrafficByDate, label).filter(row => row.date >= range.from && row.date <= range.through)
        .map(row => [row.date, isoAmount(usd(row.salesByDate?.orderedProductSales, 'ordered sales'))])
    },
    fetcher,
    needsRefresh: rows => !rows.some(row => row[0] === range.through)
  })
}

function settingsRows(campaigns, targets, keywords, adRows, negativeRows) {
  const adsByGroup = Map.groupBy(adRows.filter(row => row.state === 'ENABLED'), ad => key(ad.campaignId, ad.adGroupId))
  const negatives = Map.groupBy(negativeRows.filter(row => row.state === 'ENABLED'), row => key(row.campaignId))
  const campaignRows = campaigns.map(c => [c.campaignId, '', '', '', '', '', '', c.budget?.budget, c.state,
    c.dynamicBidding?.strategy, JSON.stringify((c.dynamicBidding?.placementBidding ?? [])
      .map(p => [p.placement, p.percentage]).sort()), JSON.stringify((negatives.get(key(c.campaignId)) ?? [])
      .map(n => key(n.adGroupId ?? '', n.keywordText ?? n.expression ?? '', n.matchType ?? '')).sort()), ''])
  const targetRows = [...targets, ...keywords].map(t => {
    const ads = adsByGroup.get(key(t.campaignId, t.adGroupId)) ?? []
    const products = new Map(ads.map(ad => [key(ad.sku, ad.asin), ad]))
    const single = products.size === 1 ? [...products.values()][0] : null
    return [t.campaignId, t.adGroupId, t.targetId ?? t.keywordId, t.state, t.bid,
      single?.sku, single?.asin, '', '', '', '', '', single?.sku && single?.asin ? 'yes' : 'no']
  })
  return [...campaignRows, ...targetRows]
}

async function snapshotSettings(ads, folder) {
  const cached = cacheRead(folder, 'settings')
  if (cached) return cached
  const list = (resource, media, field = resource) => pages(nextToken =>
    ads('/sp/' + resource + '/list', 'Sponsored Products ' + resource, {
      media: 'application/vnd.' + media + '.v3+json', body: {
        maxResults: 100, stateFilter: { include: ['ENABLED', 'PAUSED', 'ARCHIVED'] }, ...(nextToken ? { nextToken } : {})
      }
    }), page => ({ rows: page[field], token: page.nextToken }))
  const campaigns = await list('campaigns', 'spcampaign')
  const targets = await list('targets', 'sptargetingclause', 'targetingClauses')
  const keywords = await list('keywords', 'spkeyword')
  const productAds = await list('productAds', 'spproductad')
  const negativeKeywords = await list('negativeKeywords', 'spnegativekeyword')
  const campaignNegativeKeywords = await list('campaignNegativeKeywords', 'spcampaignnegativekeyword')
  const negativeTargets = await list('negativeTargets', 'spnegativetargetingclause', 'negativeTargetingClauses')
  const campaignNegativeTargets = await list('campaignNegativeTargets', 'spcampaignnegativetargetingclause', 'campaignNegativeTargetingClauses')
  const snapshot = { at: new Date().toISOString(), rows: settingsRows(campaigns, targets, keywords, productAds,
    [...negativeKeywords, ...campaignNegativeKeywords, ...negativeTargets, ...campaignNegativeTargets]) }
  atomic(join(folder, 'settings.json'), snapshot)
  return snapshot
}

async function snapshotStock(seller, folder) {
  const cached = cacheRead(folder, 'stock')
  if (cached) return cached
  const rows = await pages(nextToken => seller('/fba/inventory/v1/summaries', 'US FBA inventory', {
    query: { details: 'true', granularityType: 'Marketplace', granularityId: us, marketplaceIds: us, ...(nextToken ? { nextToken } : {}) }
  }), page => ({ rows: page.payload?.inventorySummaries, token: page.pagination?.nextToken }))
  const skus = new Map()
  for (const row of rows) {
    if (!row.sellerSku || !row.asin) throw new Error('FBA inventory is missing a SKU or ASIN')
    const quantity = money(row.inventoryDetails?.fulfillableQuantity, 'FBA fulfillable quantity')
    const sku = skus.get(row.sellerSku)
    if (sku && sku.asin !== row.asin) throw new Error('FBA returned conflicting ASINs for a SKU')
    skus.set(row.sellerSku, { asin: row.asin, quantity: (sku?.quantity ?? 0) + quantity })
  }
  const snapshot = { at: new Date().toISOString(),
    rows: [...skus].map(([sku, row]) => [sku, row.asin, row.quantity, '', 'unknown', 'SP-API FBA fulfillable units']) }
  atomic(join(folder, 'stock.json'), snapshot)
  return snapshot
}

const financeType = value => String(value ?? '').replace(/[^a-z]/gi, '').toLowerCase()
const relatedFinanceIds = (row, name) => (row.relatedIdentifiers ?? [])
  .filter(id => id.relatedIdentifierName === name && id.relatedIdentifierValue)
  .map(id => id.relatedIdentifierValue)

function financeReleaseCopies(transactions) {
  const ids = new Set()
  for (const row of transactions) {
    const status = financeType(row.transactionStatus)
    if (['deferred', 'deferredreleased'].includes(status)) {
      for (const releaseId of relatedFinanceIds(row, 'RELEASE_TRANSACTION_ID')) {
        if (row.transactionId !== releaseId) ids.add(releaseId)
      }
    }
    if (status === 'released' && relatedFinanceIds(row, 'DEFERRED_TRANSACTION_ID').length) ids.add(row.transactionId)
  }
  return ids
}

function productCharge(item) {
  const find = (nodes, type) => (Array.isArray(nodes) ? nodes : [])
    .flatMap(node => type.includes(financeType(node.breakdownType)) ? [node] : find(node.breakdowns, type))
  const charges = find(item.breakdowns, ['productcharges'])
  const principal = charges.flatMap(charge => find(charge.breakdowns, ['ourpriceprincipal', 'principle', 'principal']))
  if (!principal.length) throw new Error('Shipment lacks item principal for royalty')
  return principal.reduce((total, entry) => total + usd(entry.breakdownAmount, 'shipped item principal'), 0)
}

function summarizeFinanceShape(transactions, range) {
  const groups = new Map()
  const seen = new Set()
  for (const row of transactions) {
    if (!row.transactionId || seen.has(row.transactionId)) continue
    seen.add(row.transactionId)
    const marketplace = row.marketplaceDetails?.marketplaceId ?? row.sellingPartnerMetadata?.marketplaceId
    if (marketplace && marketplace !== us) continue
    const day = dateIn(row.postedDate, 'America/Los_Angeles')
    if (day < range.from || day > range.through) continue
    const type = financeType(row.transactionType) || 'unknown'
    const status = financeType(row.transactionStatus) || 'unknown'
    const groupKey = key(day, type, status)
    const group = groups.get(groupKey) ?? { day, type, status, count: 0, total: 0,
      withDeferredLink: 0, withTransferLink: 0, withoutMarketplace: 0 }
    group.count++
    if (row.totalAmount?.currencyCode === 'USD' && Number.isFinite(row.totalAmount.currencyAmount)) {
      group.total += row.totalAmount.currencyAmount
    }
    const identifiers = new Set((row.relatedIdentifiers ?? []).map(id => id.relatedIdentifierName))
    if (identifiers.has('DEFERRED_TRANSACTION_ID') || identifiers.has('RELEASE_TRANSACTION_ID')) group.withDeferredLink++
    if (identifiers.has('TRANSFER_ID') || identifiers.has('DISBURSEMENT_ID')) group.withTransferLink++
    if (!marketplace) group.withoutMarketplace++
    groups.set(groupKey, group)
  }
  return [...groups.values()].map(row => ({ ...row, total: isoAmount(row.total) }))
}

export function financeDays(transactions, costs, range) {
  const days = new Map()
  for (let day = range.from; day <= range.through; day = shift(day, 1)) {
    days.set(day, { net: 0, contribution: 0, issues: new Set(), unknown: 0 })
  }
  const seen = new Set()
  const releaseCopies = financeReleaseCopies(transactions)
  for (const t of transactions) {
    if (!t.transactionId) throw new Error('SP-API finance row has no transaction ID')
    if (seen.has(t.transactionId) || releaseCopies.has(t.transactionId)) continue
    seen.add(t.transactionId)
    const identifier = t.marketplaceDetails?.marketplaceId ?? t.sellingPartnerMetadata?.marketplaceId
    if (identifier && identifier !== us) continue
    const day = days.get(dateIn(t.postedDate, 'America/Los_Angeles'))
    if (!day) continue
    const type = financeType(t.transactionType)
    const description = String(t.description ?? '')
    if (['transfer', 'disbursement', 'transferoffunds'].includes(type) ||
      /advertis|sponsored (?:products|brands|display)|cost per click/i.test(description)) continue
    try {
      const postedAmount = usd(t.totalAmount, 'posted finance total')
      day.net += postedAmount
      day.contribution += postedAmount
      if (!type || /transfer|disbursement|settlement|reserve|balance/.test(type)) {
        day.issues.add('Unclassified cash movement in posted finance')
        continue
      }
      if (type !== 'shipment' && !/^order payment$/i.test(description)) continue
      if (!t.items?.length) throw new Error('Shipment lacks item data')
      for (const item of t.items) {
        const product = item.contexts?.find(c => c.contextType === 'ProductContext')
        const cost = product && costs.get(product.sku)
        if (!cost || !Number.isSafeInteger(product.quantityShipped) || product.quantityShipped < 1) {
          day.unknown++
          throw new Error('Shipment lacks SKU cost or quantity')
        }
        day.contribution -= cost.landed * product.quantityShipped
        if (cost.royalty) day.contribution -= cost.royalty * productCharge(item)
      }
    } catch (error) {
      const shipmentIssues = ['Shipment lacks item data', 'Shipment lacks SKU cost or quantity', 'Shipment lacks item principal for royalty']
      day.issues.add(shipmentIssues.includes(error.message) ? error.message : 'Posted finance includes unverified shipment costs or amounts')
    }
  }
  return [...days].map(([date, entry]) => [date, isoAmount(entry.net),
    entry.issues.size ? '' : isoAmount(entry.contribution), entry.unknown, [...entry.issues].join('; ')])
}

export function pilotSettlement(transactions, pilot, range) {
  const sample = { ...range, sku: pilot.sku, asin: pilot.asin, units: 0, net: 0, principal: 0 }
  const seen = financeReleaseCopies(transactions)
  for (const tx of transactions) {
    if (seen.has(tx.transactionId)) continue
    seen.add(tx.transactionId)
    const day = dateIn(tx.postedDate, 'America/Los_Angeles')
    if (day < range.from || day > range.through || financeType(tx.transactionType) !== 'shipment') continue
    if ((tx.marketplaceDetails?.marketplaceId ?? tx.sellingPartnerMetadata?.marketplaceId) !== us) continue
    for (const item of tx.items ?? []) {
      const product = item.contexts?.find(c => c.contextType === 'ProductContext')
      if (product?.sku !== pilot.sku) continue
      if (!tx.transactionId || (product.asin && product.asin !== pilot.asin) || !Number.isSafeInteger(product.quantityShipped) || product.quantityShipped < 1)
        throw new Error('pilot product settlement identity or quantity needs review')
      const principal = productCharge(item)
      const net = usd(item.totalAmount, 'settled item net')
      if (!(principal > 0 && net < principal)) throw new Error('pilot product item fee coverage needs review')
      sample.units += product.quantityShipped
      sample.principal += principal
      sample.net += net
    }
  }
  return sample
}

async function sellerFinance(seller, folder, range, pilot) {
  const cacheName = pilot ? 'posted-finance-v5-pilot' : 'posted-finance-v4'
  const cached = cacheRead(folder, cacheName)
  if (cached) return cached
  const transactions = await pages(nextToken => seller('/finances/2024-06-19/transactions', 'Seller Central Finances', {
    query: { marketplaceId: us, postedAfter: shift(range.from, -1) + 'T00:00:00Z',
      postedBefore: shift(range.through, 1) + 'T08:00:00Z', ...(nextToken ? { nextToken } : {}) }
  }), page => ({ rows: page.payload?.transactions, token: page.payload?.nextToken }))
  const costRows = readCsv(join(dirname(root), 'CAMPAIGN-Review', 'SKU-Contribution.csv'),
    ['SKU', 'Unit cost assumption USD', 'Cost group'])
  const costs = new Map(costRows.map(row => [row.SKU,
    { landed: row['Unit cost assumption USD'].trim() ? money(Number(row['Unit cost assumption USD']), 'audit unit cost') : null,
      royalty: readRoyalty(row) }]).filter(([, row]) => row.landed !== null))
  const rows = financeDays(transactions, costs, range)
  atomic(join(folder, 'finance-shape.json'), summarizeFinanceShape(transactions, range))
  let settlement = null
  if (pilot) {
    try { settlement = pilotSettlement(transactions, pilot, {from: pilot.startDate, through: range.through < pilot.endDate ? range.through : pilot.endDate}) }
    catch (error) { settlement = { issue: error.message } }
  }
  const result = pilot ? { rows, settlement } : rows
  atomic(join(folder, cacheName + '.json'), result)
  return result
}

export async function refresh({ today, config, folder, credentialFile, credentialText, ownerRegistry, fetcher = fetch,
  authenticate = login, settings = snapshotSettings, stock = snapshotStock, finance = sellerFinance }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || shift(today, 0) !== today) throw new Error('Invalid API batch date')
  const values = readCredentials(credentialFile, credentialText)
  const work = join(folder, 'api-work')
  mkdirSync(work, { recursive: true })
  const manifest = {}
  const issues = []
  const pendingReports = []
  const attempt = async (label, fn, report = false) => {
    try {
      const value = await fn()
      if (value === null && report) pendingReports.push(label)
      return value
    } catch (error) { issues.push(label + ': ' + error.message); return null }
  }
  const last = shift(today, -1)
  const offset = (new Date(config.pilotStart).getUTCDay() + 6) % 7
  const baselineStart = shift(config.pilotStart, -offset - 28)
  const rolling = shift(today, -55)
  const oldest = shift(today, -60)
  const from = baselineStart < rolling && baselineStart >= oldest ? baselineStart : rolling
  const sellerRanges = reportRanges(from, last)
  const adsToken = await attempt('Amazon Ads', () => authenticate(values, 'AMAZON_ADS_', fetcher))
  const spToken = await attempt('Selling Partner API', () => authenticate(values, 'AMAZON_SP_API_', fetcher))
  const pilot = config.ownerPilot
  const started = ownerRegistry?.startDate
  const pilotEnd = ownerRegistry?.history?.filter(entry => entry.id === ownerRegistry.ids?.campaignId && entry.body?.endDate).at(-1)?.body.endDate
  const windows = []
  if (pilot && started && pilotEnd && ownerRegistry.name === pilot.name && ownerRegistry.profile === config.adsProfileId && last >= started) {
    const through = last < pilotEnd ? last : pilotEnd
    const days = Math.round((Date.parse(through) - Date.parse(started)) / 86400000) + 1
    windows.push({ from: shift(started, -days), through: shift(started, -1) }, { from: started, through })
    manifest.ownerBusiness = { sku: pilot.sku, asin: pilot.asin, windows }
  }
  async function diagnostic(window, field, read) {
    try { window[field] = await read() } catch (error) { window[field] = null; window[field + 'Issue'] = error.message }
  }
  if (adsToken) {
    const ads = adsClient(adsToken, config.adsProfileId, fetcher)
    const profiles = await attempt('Ads profile', () => ads('/v2/profiles', 'Ads profiles', { unscoped: true }))
    const selected = Array.isArray(profiles) && profiles.find(p => String(p.profileId) === config.adsProfileId)
    if (!selected || selected.countryCode !== 'US' || selected.currencyCode !== 'USD' ||
        selected.accountInfo?.name !== config.accountName) {
      issues.push('The configured advertiser US/USD Ads profile could not be verified')
    } else {
      const profileLast = shift(dateIn(Date.now(), selected.timezone ?? 'America/Los_Angeles'), -1)
      const through = profileLast < last ? profileLast : last
      for (const window of windows.filter(w => w.through <= through)) {
        await diagnostic(window, 'spSpend', async () => {
          const rows = await adsReport(ads, work, { id: 'spAdvertisedProduct', product: 'SPONSORED_PRODUCTS', sku: pilot.sku }, window, config, fetcher)
          if (!rows) return null
          return rows.filter(([sku, asin]) => sku === pilot.sku && asin === pilot.asin).reduce((total, row) => total + row[2], 0)
        })
      }
      if (started && ownerRegistry.name === pilot?.name && ownerRegistry.profile === config.adsProfileId) {
        const suggestionsFor = async asin => {
          const name='keyword-suggestions-'+asin
          const cached=cacheRead(work,name)
          if(cached) return cached
          const result=await ads('/sp/targets/keywords/recommendations','Keyword recommendations by ASIN',{
            media:'application/vnd.spkeywordsrecommendation.v4+json',body:{recommendationType:'KEYWORDS_FOR_ASINS',
              asins:[asin],targets:[],maxRecommendations:50,sortDimension:'CONVERSIONS'}})
          const raw=rowSet(result.keywordTargetList,'keyword recommendations')
          const terms=raw.map(r=>r.keyword ?? r.keywordText).filter(t=>typeof t==='string' && t.trim())
          if(raw.length && !terms.length) throw Error('Amazon keyword response needs verification')
          atomic(join(work,name+'.json'),terms)
          return terms
        }
        manifest.relatedKeywords={}
        const recent=cacheRead(join(dirname(folder),shift(today,-1),'api-work'),'keyword-listings') ?? []
        const related=[...new Set([...recent.map(r=>r.asin),...listingSample(root).map(r=>r.asin)])].filter(asin=>asin!==pilot.asin)
        for(const asin of related.slice(0,3)){
          const row=manifest.relatedKeywords[asin]={asOf:today}
          await diagnostic(row,'terms',()=>suggestionsFor(asin))
        }
        manifest.keywordSuggestions = {asOf:today, asin:pilot.asin}
        await diagnostic(manifest.keywordSuggestions,'terms',()=>suggestionsFor(pilot.asin))
        manifest.ownerBudget = { profile: config.adsProfileId, asOf: today }
        await diagnostic(manifest.ownerBudget, 'optedOut', async () => {
          const flags = await ads('/accountBudgets/featureFlags', 'Average daily budget settings', {media:'application/vnd.accountBudgetFeatureFlags.v1+json'})
          const flag = flags.isOptedOutForAverageDailyBudgetIncrease ?? flags.featureFlags?.isOptedOutForAverageDailyBudgetIncrease
          if (typeof flag !== 'boolean') throw new Error('Budget setting unavailable')
          return flag
        })
      }
      const current = windows.at(-1)
      if (current && current.through <= through && ownerRegistry.ids?.adGroupId && ownerRegistry.ids?.campaignId) {
        const search = manifest.ownerSearch = { profile: selected.profileId.toString(), campaignId: ownerRegistry.ids.campaignId,
          sku: pilot.sku, from: current.from, through: current.through, matureThrough: shift(today, -config.targetMaturityDays) }
        await diagnostic(search, 'rows', async () => {
          const rows = await adsReport(ads, work, shopperSearchSpec, current, config, fetcher)
          return rows && compareShopperSearches(rows, ownerRegistry.ids, search.matureThrough)
        })
      }
      const ranges = reportRanges(from, through)
      const completed = new Map()
      for (const spec of reportSpecs) {
        const rows = []
        let complete = true
        for (const range of ranges) {
          const page = await attempt(spec.id + ' ' + range.from, () => adsReport(ads, work, spec, range, config, fetcher), true)
          if (page === null) { complete = false; continue }
          rows.push(...page)
        }
        if (complete) completed.set(spec.id, rows)
        else issues.push(spec.id + ' report coverage is pending')
      }
      if (ownerRegistry?.ids?.campaignId && ownerRegistry.profile===config.adsProfileId &&
          ownerRegistry.name===pilot?.name && completed.has('spCampaigns')){
        const id=ownerRegistry.ids.campaignId
        const rows=completed.get('spCampaigns').filter(row=>String(row[1])===id)
        manifest.ownerSpend={campaignId:id,profile:ownerRegistry.profile,from,through,origin:'Amazon Ads API',
          file:csv(folder,'api-owner-campaign.csv',[...adFields,'Impressions'],rows.map(row=>row.length===adFields.length?[...row,'']:row))}
      }
      const supported = reportSpecs.filter(spec => !spec.extra)
      if (supported.every(spec => completed.has(spec.id))) {
        manifest.campaign = { file: csv(folder, 'api-campaign.csv', [...adFields, 'Impressions'],
          supported.flatMap(spec => completed.get(spec.id).map(row => row.length === adFields.length ? [...row, ''] : row))), from, through, origin: 'Amazon Ads API' }
      }
      if (completed.has('spTargeting')) {
        manifest.targets = { file: csv(folder, 'api-targets.csv', [...adFields, 'Target ID', 'Targeting', 'Ad group ID',
          'Sales (halo)', 'Purchases (halo)', 'Units (promoted)'], completed.get('spTargeting').map(row => row.length === adFields.length + 5 ? [...row, ''] : row)), from, through,
          adProduct: 'Sponsored Products', origin: 'Amazon Ads API' }
      }
      const snapshot = await attempt('Ads settings', () => settings(ads, work))
      if (snapshot) manifest.settings = { file: csv(folder, 'api-settings.csv', ['campaignId', 'adGroupId', 'targetId',
        'targetState', 'bid', 'sku', 'asin', 'budget', 'campaignState', 'biddingStrategy', 'placementAdjustments',
        'negatives', 'mappingVerified'], snapshot.rows), capturedAt: snapshot.at, scope: 'advertiser US Sponsored Products API',
        origin: 'Amazon Ads API' }
    }
  }
  if (spToken) {
    const seller = sellerClient(spToken, fetcher)
    if (pilot && ownerRegistry?.profile === config.adsProfileId && ownerRegistry.name === pilot.name) {
      manifest.keywordCatalog = { asOf: today, marketplace: us }
      await diagnostic(manifest.keywordCatalog,'listings',async () => {
        const cached = cacheRead(work,'keyword-listings')
        if (cached) return cached
        const listings = await catalogListings(seller, us, pilot)
        if (!listings.length) throw Error('Catalog listings pending')
        atomic(join(work,'keyword-listings.json'),listings)
        return listings
      })
    }
    const rows = []
    let complete = true
    for (const window of windows) {
      await diagnostic(window, 'units', async () => (await sellerSales(seller, work, window, fetcher, pilot))?.[0]?.[1] ?? null)
    }
    for (const range of sellerRanges) {
      const page = await attempt('Sales and Traffic ' + range.from, () => sellerSales(seller, work, range, fetcher), true)
      if (page === null) { complete = false; continue }
      rows.push(...page)
    }
    if (complete && rows.length) {
      const ordered = new Set(rows.map(row => row[0]))
      let first = last, through = last
      while (through >= from && !ordered.has(through)) through = shift(through, -1)
      first = through
      while (first > from && ordered.has(shift(first, -1))) first = shift(first, -1)
      manifest.sales = { file: csv(folder, 'api-sales.csv', ['Date', 'Ordered Product Sales'],
        rows.filter(row => row[0] >= first && row[0] <= through)), from: first, through, origin: 'Selling Partner API' }
      if (through < last) issues.push('Latest Seller Central sales day is still pending')
    } else issues.push('Seller Central Sales and Traffic report coverage is pending')
    const inventory = await attempt('FBA inventory', () => stock(seller, work))
    if (inventory) manifest.stock = { file: csv(folder, 'api-stock.csv', ['sku', 'asin', 'sellable', 'daysCover',
      'offerActive', 'evidence'], inventory.rows), capturedAt: inventory.at, origin: 'Selling Partner API' }
    const financeLast = shift(dateIn(Date.now(), 'America/Los_Angeles'), -1)
    const through = financeLast < last ? financeLast : last
    const posted = await attempt('Finances', () => finance(seller, work, { from, through }, windows.length ? {...pilot, startDate: started, endDate: pilotEnd} : null))
    if (posted?.settlement) manifest.ownerSettlement = posted.settlement
    if (posted) manifest.apiFinance = { file: csv(folder, 'api-posted-finance.csv', ['date', 'netPosted', 'preAdsContribution',
      'unknownCostOrders', 'issue'], posted.rows ?? posted), from, through, origin: 'Selling Partner API', basis: 'Estimated from posted SP-API transactions and audit SKU costs' }
  }
  manifest.pendingReports = pendingReports
  manifest.issues = [...new Set(issues)]
  atomic(join(folder, 'api-batch.json'), manifest)
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const today = process.argv[2]
  const path = process.argv[3] || process.env.AMAZON_CREDENTIAL_FILE
  try {
    const args = { today, ownerRegistry: object(join(root, 'logs', 'owner-pilot-registry.json')), config: object(join(root, 'config.json')), folder: join(root, 'inputs', today),
      credentialFile: path, credentialText: path === '--stdin' ? readFileSync(0, 'utf8') : undefined }
    let manifest = await refresh(args)
    for (let elapsed = 0; manifest.pendingReports.length && elapsed < 5 && process.env.CAMPAIGN_REPAIR_PASS!=='1'; elapsed++) {
      await wait(50000)
      manifest = await refresh(args)
    }
    const sources = Object.keys(manifest).filter(key => key !== 'issues' && key !== 'pendingReports')
    console.log(JSON.stringify({ date: today, sources, issues: manifest.issues, pendingReports: manifest.pendingReports }))
    process.exitCode = manifest.issues.length ? 2 : 0
  } catch (error) {
    console.error('Amazon refresh: ' + error.message)
    process.exitCode = 1
  }
}

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readCsv } from './csv.mjs'

const normal = text => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const relevant = term => /\b(?:foam roller|recovery (?:kit|set)|massage roller|muscle roller)\b/.test(term)
const offProduct = term => /\b(?:paint|hair curlers?|electric|vibrating|motorized|36 inch|36in)\b/.test(term)
const kit = term => /\b(?:kit|set|bundle|5 in 1)\b/.test(term)
const safe = term => relevant(term) && !offProduct(term) && term.length <= 75 && term.split(' ').length <= 10
const allowedWord = /^(?:5|in|1|foam|roller|rollers|recovery|workout|massage|muscle|deep|tissue|kit|set|bundle|for|athletes|exercise|fitness|stretching|mobility|stick|ball|with|and|13|inch|back|legs|myofascial|release)$/
const dollars = value => Math.round(value * 100) / 100

export function listingPhrases(text) {
  const words = normal(text).split(' '), result = new Set()
  for (let i = 0; i < words.length; i++) {
    for (let size = 2; size <= 7 && i + size <= words.length; size++) {
      const span = words.slice(i,i + size), term = span.join(' ')
      if (!span.every(w => allowedWord.test(w)) || !safe(term)) continue
      if (/^(?:5 in 1 |deep tissue |muscle |massage |workout |fitness |exercise |mobility |foam |recovery )/.test(term) &&
          /(?:roller|rollers|kit|set|bundle)$/.test(term) && !/\b(?:with|and|for)$/.test(term)) result.add(term)
    }
  }
  return [...result]
}

export async function catalogListings(seller, market, pilot) {
  const base = '/catalog/2022-04-01/items'
  const query = {marketplaceIds:market, includedData:'summaries,attributes'}
  const own = await seller(base + '/' + pilot.asin, 'pilot product listing', {query})
  if (own.asin !== pilot.asin) throw Error('Catalog returned the wrong pilot product ASIN')
  const rows = [own]
  for (const keywords of ['foam roller recovery kit','5 in 1 foam roller set']) {
    const page = await seller(base, 'Comparable roller kits', {query:{...query,keywords,pageSize:10}})
    if (!Array.isArray(page.items)) throw Error('Catalog search incomplete')
    rows.push(...page.items)
  }
  const result = new Map()
  for (const item of rows) {
    const summary = item.summaries?.find(r=>r.marketplaceId===market)
    const title = summary?.itemName ?? ''
    if (!item.asin || !title || (item.asin !== pilot.asin && (!/foam roller/i.test(title) || !kit(normal(title))))) continue
    const bullets = (item.attributes?.bullet_point ?? []).filter(r=>r.marketplace_id===market && typeof r.value==='string')
    result.set(item.asin,{asin:item.asin, title, phrases:[...new Set([title,...bullets.map(r=>r.value)].flatMap(listingPhrases))]})
  }
  return [...result.values()]
}

export function listingSample(root) {
  const file=join(root,'owner-campaign','listing-sample.csv')
  return existsSync(file) ? readCsv(file,['date','seed','asin','phrases']) : []
}

export function historicalProducts(products,searches,account) {
  const group=r=>JSON.stringify([r['Campaign ID'],r['Ad group ID']])
  const scoped=r=>r['Advertiser account ID'] === '="'+account+'"' && r['Budget currency']==='USD' && r['Campaign ID'] && r['Ad group ID']
  const groups=Map.groupBy(products.filter(scoped),group)
  const totals=new Map()
  const period=text=>text.split(' - ').map(v=>Date.parse(v+' UTC'))
  for (const row of searches.filter(scoped)) {
    const all=groups.get(group(row)) ?? []
    const [from,to]=period(row['Date range'])
    if (!Number.isFinite(from) || !Number.isFinite(to) || from>to || !all.length) continue
    const compatible=all.filter(r=>{const [a,b]=period(r['Date range']);return a<=to && b>=from})
    if (!compatible.some(r=>{const [a,b]=period(r['Date range']);return a<=from && b>=to})) continue
    if (compatible.some(r=>!r['Advertised product SKU'] || !r['Advertised product ID'] || r['Advertised product marketplace']!=='AMAZON.COM')) continue
    const pairs=new Map(compatible.map(r=>[JSON.stringify([r['Advertised product SKU'],r['Advertised product ID']]),{sku:r['Advertised product SKU'],asin:r['Advertised product ID']}]))
    const term=row['Search term'].trim().toLowerCase(), key=JSON.stringify([term,[...pairs.keys()].sort()])
    if (!totals.has(key)) totals.set(key,{term,products:[...pairs.values()],clicks:0,spend:0,orders:0})
    const out=totals.get(key)
    for (const [field,column] of [['clicks','Clicks'],['spend','Total cost'],['orders','Purchases (promoted)']]) {
      const value=row[column]
      if (!value || !Number.isFinite(Number(value)) || Number(value)<0) throw Error('Invalid historical search '+column)
      out[field]+=Number(value)
    }
  }
  return [...totals.values()].map(r=>({...r,spend:dollars(r.spend)}))
}

export function keywordResearch(root, config, api, owned, today) {
  const pilot=config.ownerPilot, terms=new Map(), issues=[]
  function get(text) {
    const term=normal(text)
    if (!safe(term)) return null
    if (!terms.has(term)) terms.set(term,{term,sources:new Set(),asins:new Set(),clicks:0,spend:0,orders:0})
    return terms.get(term)
  }
  const historical=join(root,'..','Search_term.csv')
  const productExport=join(root,'..','Advertised_product.csv')
  const productHistory=[]
  if (existsSync(historical) && existsSync(productExport)) {
    const products=readCsv(productExport,['Campaign ID','Ad group ID','Advertised product SKU','Advertised product ID','Date range'])
    const searches=readCsv(historical,['Campaign ID','Ad group ID','Search term','Date range','Purchases (promoted)','Total cost','Clicks'])
    productHistory.push(...historicalProducts(products,searches,config.accountId))
    for (const r of productHistory) {
      if (!r.products.every(p=>(p.sku === pilot.sku || (pilot.familySkuPrefix && p.sku.startsWith(pilot.familySkuPrefix))))) continue
      const item=get(r.term)
      if (!item) continue
      const exact=r.products.length===1 && r.products[0].sku===pilot.sku && r.products[0].asin===pilot.asin
      if (!exact && r.products.length===1) continue
      item.sources.add(exact?'Historical pilot product search':'Historical mixed-kit search')
      item.history??={product:{clicks:0,spend:0,orders:0},family:{clicks:0,spend:0,orders:0}}
      const bucket=exact?item.history.product:item.history.family
      bucket.clicks+=r.clicks;bucket.spend+=r.spend;bucket.orders+=r.orders
    }
    for (const item of terms.values()) {
      if (!item.history) continue
      const basis=item.history.product.clicks>0?item.history.product:item.history.family
      Object.assign(item,basis)
    }
  } else issues.push('Historical search or advertised-product export unavailable')
  if (existsSync(productExport)) {
    for (const row of readCsv(productExport,['Advertised product name','Advertised product ID','Advertised product SKU'])) {
      if (row['Advertised product ID']!==pilot.asin || row['Advertised product SKU']!==pilot.sku || row['Budget currency']!=='USD' ||
          row['Advertiser account ID']!=='="'+config.accountId+'"') continue
      for (const phrase of listingPhrases(row['Advertised product name'])) {
        const item=get(phrase); item.sources.add('Amazon advertised-product listing'); item.asins.add(pilot.asin)
      }
    }
  }
  if (api.keywordSuggestions?.asin===pilot.asin && Array.isArray(api.keywordSuggestions.terms)) {
    for (const term of api.keywordSuggestions.terms) get(term)?.sources.add('Amazon ASIN keyword recommendation')
  } else issues.push('Amazon ASIN keyword recommendations pending')
  const imports=join(root,'owner-campaign','keyword-imports')
  const oldest=new Date(Date.parse(today)-30*86400000).toISOString().slice(0,10)
  if (existsSync(imports)) for (const name of readdirSync(imports)) {
    const match=/^US-([A-Z0-9]{10})-(\d{4}-\d{2}-\d{2})\.csv$/i.exec(name)
    if (!match || match[2]<oldest || match[2]>today) continue
    try {
      for (const row of readCsv(join(imports,name),['Keyword Phrase','Search Volume'])) {
        const item=get(row['Keyword Phrase'])
        if (!item) continue
        const volume=row['Search Volume'].replaceAll(',','')
        item.sources.add('Imported reverse-ASIN export')
        item.vendorEvidence??=[]
        item.vendorEvidence.push({asin:match[1],date:match[2],rank:row['Organic Rank'] || null,
          estimatedMonthlySearches:/^\d+$/.test(volume)?Number(volume):null})
      }
    } catch {issues.push('Could not read keyword import '+name)}
  }
  for (const row of listingSample(root)) {
    if (row.date>today || row.date<oldest) continue
    for (const term of row.phrases.split('|')) {
      const item=get(term)
      if (item) {item.sources.add('Amazon US listing sample '+row.date);item.asins.add(row.asin)}
    }
  }
  for (const [asin,response] of Object.entries(api.relatedKeywords ?? {})) {
    for (const term of response.terms ?? []) {
      const item=get(term)
      if (item) { item.sources.add('Amazon suggested for comparable ASIN '+asin); item.recommendedFor??=[];item.recommendedFor.push(asin) }
    }
  }
  const catalog=api.keywordCatalog
  for (const listing of catalog?.listings ?? []) for (const phrase of listing.phrases) {
    const item=get(phrase)
    if (item) {item.sources.add('Catalog listing');item.asins.add(listing.asin)}
  }
  if (!catalog?.listings?.length) issues.push(catalog?.listingsIssue ?? 'Live catalog listing sample pending')
  for (const modifier of ['5 in 1','workout recovery','deep tissue','mobility']) {
    for (const noun of ['foam roller kit','foam roller set']) get(modifier+' '+noun)?.sources.add('Generated product-fit idea')
  }
  const search=api.ownerSearch
  const negativeExact=[]
  const provenSearches=new Set(productHistory.filter(row=>row.orders>0 &&
    row.products.some(product=>product.sku===pilot.sku && product.asin===pilot.asin)).map(row=>normal(row.term)))
  const brands=(pilot.protectedBrandTerms ?? []).map(normal).filter(Boolean)
  if (search && search.campaignId===owned.ids.campaignId && search.profile===owned.profile && search.sku===pilot.sku) {
    for (const row of search.rows ?? []) {
      if (row.promotedOrders>0 || row.matureOrders>0) provenSearches.add(normal(row.term))
    }
    for (const row of search.rows ?? []) {
      const term=normal(row.term), item=get(term)
      if (item) {item.sources.add('Pilot search');item.pilotMatureOrders=row.matureOrders;item.pilotClicks=row.clicks}
      const protectedSearch=provenSearches.has(term) || brands.some(brand=>(' '+term+' ').includes(' '+brand+' '))
      if (!protectedSearch && offProduct(term) && !/\b(no|non|without|manual|alternative)\b/.test(term) &&
          row.clicks>0 && row.promotedOrders===0) negativeExact.push(term)
    }
  }
  const comparable=new Set([...(catalog?.listings ?? []).filter(r=>kit(normal(r.title))).map(r=>r.asin),
    ...listingSample(root).filter(r=>r.date>=oldest && r.date<=today && kit(normal(r.seed)) && kit(normal(r.phrases))).map(r=>r.asin)])
  comparable.delete(pilot.asin)
  const competitorIdeas=[]
  for(const item of terms.values()){
    if(!kit(item.term) || pilot.testKeywords?.includes(item.term)) continue
    const latest=new Map()
    for(const row of item.vendorEvidence ?? []){
      if(comparable.has(row.asin) && (!latest.has(row.asin) || latest.get(row.asin).date<row.date)) latest.set(row.asin,row)
    }
    const ranked=[...latest.values()].filter(r=>Number.isInteger(Number(r.rank)) && Number(r.rank)>0)
    if(ranked.length) competitorIdeas.push({term:item.term,competitors:ranked.length,
      bestRank:Math.min(...ranked.map(r=>Number(r.rank))),volume:Math.max(...ranked.map(r=>r.estimatedMonthlySearches??0)),evidence:ranked})
  }
  competitorIdeas.sort((a,b)=>b.competitors-a.competitors || a.bestRank-b.bestRank || b.volume-a.volume || a.term.localeCompare(b.term))
  const candidates=[...terms.values()].map(item=>({...item,spend:dollars(item.spend),sources:[...item.sources],asins:[...item.asins],
    cpa:item.orders ? dollars(item.spend/item.orders) : null,
    eligible:kit(item.term) && item.term.split(' ').every(w=>allowedWord.test(w)) &&
      ((item.orders>0 && item.spend/item.orders<=pilot.workingTargetCPA) || (item.pilotMatureOrders??0)>0 ||
       (item.clicks===0 && (((item.recommendedFor?.length??0)>0 && item.asins.size>=1) || (item.sources.has('Amazon ASIN keyword recommendation') &&
         (item.sources.has('Catalog listing') || item.sources.has('Imported reverse-ASIN export')))))) &&
      item.term!==pilot.keyword && item.term!==owned.activeKeyword && !(owned.retiredKeywords??[]).some(k=>k.term===item.term)
  })).sort((a,b)=>Number(b.eligible)-Number(a.eligible) || (b.pilotMatureOrders??0)-(a.pilotMatureOrders??0) ||
    (b.history?.product?.orders??0)-(a.history?.product?.orders??0) || b.orders-a.orders || b.asins.length-a.asins.length || a.term.localeCompare(b.term))
  return {asOf:today,sku:pilot.sku,campaignId:owned.ids.campaignId,candidates,competitorIdeas,negativeExact,issues,productHistory,
    next:candidates.find(r=>r.eligible)?.term ?? null}
}

export function planSearchPromotion(p, pilot, owned, today, maturityDays, offerReady) {
  const hold=status=>({status,candidates:[]})
  const search=p.searchComparison, goal=p.decision?.targetCPA
  const cutoff=new Date(Date.parse(today)-maturityDays*86400000).toISOString().slice(0,10)
  if (!Array.isArray(search?.rows) || !p.keywords?.reconciled || search.profile!==owned.profile ||
      search.campaignId!==owned.ids.campaignId || search.sku!==pilot.sku || search.from!==owned.startDate ||
      search.through!==p.through || search.matureThrough!==cutoff) return hold('Waiting for matching shopper-search and target reports.')
  if (cutoff<search.from) return hold('Waiting for the first mature shopper-search date.')
  const totals=search.rows.reduce((sum,row)=>({clicks:sum.clicks+row.clicks,spend:sum.spend+row.spend,
    matureSpend:sum.matureSpend+row.matureSpend,orders:sum.orders+(row.matureOrders??0)}),{clicks:0,spend:0,matureSpend:0,orders:0})
  if (totals.clicks!==p.clicks || totals.orders!==p.promotedOrders || !Number.isFinite(p.matureSpend) ||
      !(Math.abs(totals.spend-p.spend)<0.02 && Math.abs(totals.matureSpend-p.matureSpend)<0.02))
    return hold('Waiting for shopper-search spend, clicks and mature purchases to reconcile.')
  if (p.decision?.verifiedRoom==null || !(goal>0) || !Number.isFinite(p.spend)) return hold('Waiting for verified SKU advertising room and spend.')
  const known=new Set([...(pilot.testKeywords??[]),...(owned.negativeTerms??[]),...Object.keys(owned.keywordBook??{})].map(normal))
  const candidates=[]
  for(const row of search.rows){
    const term=normal(row.term)
    if(term!==row.term || known.has(term) || !safe(term) || !kit(term) || !term.split(' ').every(word=>allowedWord.test(word)) ||
        !Number.isSafeInteger(row.matureClicks) || row.matureClicks<10 || !Number.isSafeInteger(row.matureOrders) ||
        row.matureOrders<3 || row.matureOrders>row.matureClicks || !Number.isFinite(row.matureSpend) || row.matureSpend<=0 ||
        row.otherSpend!==0 || row.matureSpend>goal*row.matureOrders) continue
    const bid=Math.floor(100*Math.min(pilot.newKeywordBidUSD,pilot.openingBidUSD,goal*row.matureOrders/row.matureClicks))/100
    if(bid>=0.02) candidates.push({term,bid,spendLimit:Math.min(goal,pilot.dailyBudgetUSD),orders:row.matureOrders,
      clicks:row.matureClicks,spend:dollars(row.matureSpend),cpa:dollars(row.matureSpend/row.matureOrders)})
  }
  candidates.sort((a,b)=>b.orders-a.orders || a.cpa-b.cpa || a.term.localeCompare(b.term))
  const end=new Date(Date.parse(owned.startDate)+6*86400000).toISOString().slice(0,10)
  if(!candidates.length) return hold('No new kit search meets the mature purchase, cost and overlap rules.')
  if (!offerReady) return {status:'Qualified search held for fresh stock and an active offer.',candidates}
  const eligible=pilot.searchPromotionEnabled===true && !owned.searchPromotion && today<end &&
    search.through===new Date(Date.parse(today)-86400000).toISOString().slice(0,10) &&
    p.spend>=0 && p.spend+pilot.dailyBudgetUSD<=pilot.reviewSpendUSD
  return {status:eligible?'Ready for one exact test inside the pilot.':'Qualified for review outside the available test window or spend allocation.',
    candidates,ready:eligible}
}

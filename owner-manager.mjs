import { maintainBook } from './keyword-book.mjs'
import { trialAction, runKeywordAction } from './keyword-trials.mjs'
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerAdsClient } from './amazon-feeds.mjs'
import { setTimeout as delay } from 'node:timers/promises'
const root = dirname(fileURLToPath(import.meta.url))
const kinds = [
  ['campaigns','campaignId','spcampaign'],
  ['adGroups','adGroupId','spadgroup'],
  ['productAds','adId','spproductad'],
  ['keywords','keywordId','spkeyword']
]
const dayAfter = (d,n) => new Date(Date.parse(d)+86400000*n).toISOString().slice(0,10)
const stamp = () => new Date().toISOString()
const read = path => JSON.parse(readFileSync(path,'utf8'))
function atomic(path, value) {
  const tmp = path+'.'+process.pid+'.tmp'
  writeFileSync(tmp, JSON.stringify(value,null,2))
  renameSync(tmp,path)
}
export function verifyRegisteredPilot(config,state) {
  const approved=config.ownerPilot.approvedCampaignId
  if (!approved || state?.ids?.campaignId!==approved || state.name!==config.ownerPilot.name ||
      state.profile!==config.adsProfileId || /bm/i.test(state.name)) throw Error('Owner campaign registry does not match the approved pilot')
}
export async function manage({config, state, save, ads, today, report, paused, checksOnly=false}) {
  const pilot=config.ownerPilot, mode=pilot.managementMode
  if (!['provision-paused','manage-active'].includes(mode)) return 'Waiting for authorization'
  if (state.profile !== config.adsProfileId || state.name !== pilot.name) throw Error('Owner registry mismatch')
  const activeTerm=state.activeKeyword ?? pilot.keyword
  if (/bm/i.test(pilot.name) || /bm/i.test(state.name)) throw Error('BM campaign is read-only')
  // Re-read the parent immediately before every write, including recovery and child keyword operations.
  async function verifyParent() {
    const campaignId=state.ids.campaignId
    if (!campaignId) return
    const page=await ads('/sp/campaigns/list','Verify owner campaign before edit',{method:'POST',
      media:'application/vnd.spcampaign.v3+json',body:{campaignIdFilter:{include:[campaignId]},
        stateFilter:{include:['ENABLED','PAUSED','ARCHIVED']},maxResults:100}})
    const rows=page.campaigns
    if (page.nextToken || rows?.length!==1 || String(rows[0].campaignId)!==campaignId ||
        !rows[0].name || /bm/i.test(rows[0].name) || rows[0].name!==pilot.name || rows[0].state==='ARCHIVED')
      throw Error('Owner edit blocked: live campaign ID or title outside pilot scope')
    return rows[0]
  }
  const launch = mode === 'manage-active'
  const groupName='pilot product | Exact'
  const api = async (i,suffix,body,method='POST') => {
    const [resource,,type]=kinds[i]
    if (!suffix) await verifyParent()
    return ads('/sp/'+resource+suffix,'Pilot '+resource,{body,method,media:'application/vnd.'+type+'.v3+json'})
  }
  const list = async (i,raw=false) => {
    const [resource]=kinds[i], rows=[], tokens=new Set()
    let nextToken
    do {
      const filter = state.ids.campaignId ? {campaignIdFilter:{include:[state.ids.campaignId]}} : {nameFilter:{include:[pilot.name],queryTermMatchType:'EXACT_MATCH'}}
      const page=await api(i,'/list',{...filter,stateFilter:{include:['ENABLED','PAUSED','ARCHIVED']},maxResults:100,...(nextToken?{nextToken}:{})})
      if (!Array.isArray(page[resource])) throw Error('Incomplete Amazon readback')
      rows.push(...page[resource])
      nextToken=page.nextToken
      if(nextToken && tokens.has(nextToken)) throw Error('Repeated pagination token')
      tokens.add(nextToken)
    } while(nextToken)
    if(i!==3 || raw) return rows
    if(pilot.testKeywords && !state.keywordAction) return rows.filter(row=>String(row.keywordId)===state.ids.keywordId)
    return rows.filter(row=>{
      const old=state.retiredKeywords?.find(r=>r.id===String(row.keywordId))
      if(old && old.term===row.keywordText && row.state==='PAUSED' && String(row.adGroupId)===state.ids.adGroupId) return false
      const job=state.keywordAction
      if(job?.type==='rotate' && job.submitted && row.keywordText===job.term && row.matchType==='EXACT' &&
          String(row.adGroupId)===job.groupId && (!job.newId || job.newId===String(row.keywordId))) return false
      return true
    })
  }
  // Write intent before submission. An uncertain creation stops for reconciliation.
  const acknowledge = (id,returned) => {
    state.ids[id]=returned
    const pending=state.pending
    state.history.push({...pending,id:returned})
    if(!pending.create && pending.resource==='keywords' && pending.body.bid!=null)
      state.lastBidDay=pending.day ?? today
    if(!pending.create && pending.resource==='campaigns' && pending.body.state==='ENABLED')
      state.startDate=pending.day ?? today
    delete state.pending
    save()
  }
  const write = async (i,body,create,beforeBid) => {
    const [resource,id]=kinds[i]
    state.pending={at:stamp(),day:today,resource,body,create,beforeBid}
    save()
    const result=await api(i,'',{[resource]:[body]},create?'POST':'PUT')
    const successes=result[resource]?.success
    if(successes?.length!==1 || result[resource]?.error?.length || !successes[0][id]) throw Error('Amazon did not confirm '+resource+' operation; inspect pending operation')
    const returned=String(successes[0][id])
    if(!create && returned!==state.ids[id]) throw Error('Amazon returned unexpected entity ID')
    acknowledge(id,returned)
  }
  const p=report?.ownerPilot
  const scopedGoal=report?.asOf===today && p && p.campaignId===state.ids.campaignId && p.start===state.startDate && p.sku===pilot.sku
    ? p.decision?.targetCPA : null
  const targetCPA=Number.isFinite(scopedGoal) && scopedGoal>=0 ? Math.min(pilot.workingTargetCPA,scopedGoal) : pilot.workingTargetCPA
  const same=p && p.campaignId===state.ids.campaignId && p.start===state.startDate && Number.isFinite(p.spend)
  const reason=(state.startDate && today>dayAfter(state.startDate,6))?'End of pilot':
    same && p.spend>=pilot.reviewSpendUSD?'Spend checkpoint':
    targetCPA===0?'No verified advertising room after retained-profit reserve':
    state.startDate && today>dayAfter(state.startDate,1) && (!same || p.through!==dayAfter(today,-1))?'Reporting stale':null
  // A broken child read or unresolved child edit must never delay a parent spending stop.
  const stopReason=state.stopIntent?.reason ?? (paused && state.ids.campaignId ? 'Owner stop switch active' : reason)
  if(stopReason && state.ids.campaignId){
    const parent=await verifyParent()
    if(parent.state==='ENABLED' || state.stopIntent){
      state.stopIntent={reason:stopReason,day:today,campaignId:state.ids.campaignId};save()
      if(parent.state==='ENABLED'){
        const result=await api(0,'',{campaigns:[{campaignId:state.ids.campaignId,state:'PAUSED'}]},'PUT')
        const ok=result.campaigns?.success
        if(ok?.length!==1 || String(ok[0].campaignId)!==state.ids.campaignId || result.campaigns?.error?.length) throw Error('Campaign stop not acknowledged')
      }
      const verified=await verifyParent()
      if(verified.state!=='PAUSED') throw Error('Campaign stop awaiting paused readback')
      state.lastStop={...state.stopIntent,at:stamp(),state:'PAUSED'}
      state.history.push({...state.lastStop,resource:'campaigns',id:state.ids.campaignId,body:{campaignId:state.ids.campaignId,state:'PAUSED'}})
      if(stopReason==='Reporting stale')state.reportingHold=today
      delete state.stopIntent;save()
      if(stopReason==='Reporting stale')throw Error('Campaign paused after stale reporting; refreshing the scorecard is required')
      return stopReason
    }
    if(parent.state==='PAUSED' && !state.pending && !state.reportingHold) return 'Campaign paused'
  }
  if(state.pending){
    const p=state.pending, i=kinds.findIndex(k=>k[0]===p.resource)
    if(i<0 || !p.body || p.create!==false || ![0,3].includes(i))
      throw Error('Previous creation or submission unresolved. Inspect the Amazon entity before retry.')
    const id=kinds[i][1], expected=state.ids[id]
    const rows=await list(i), row=rows.find(r=>String(r[id])===expected)
    if(!expected || String(p.body[id])!==expected || rows.length!==1 || !row ||
       String(row.campaignId)!==state.ids.campaignId ||
       (i===3 && (String(row.adGroupId)!==state.ids.adGroupId || row.keywordText!==activeTerm || row.matchType!=='EXACT')) ||
       (i===0 && row.name!==pilot.name)) throw Error('Pending update ownership could not be verified')
    const matches=i===3 ? Number.isFinite(p.body.bid) && Number(row.bid)===p.body.bid :
      row.state===p.body.state && (!p.body.endDate || row.endDate===p.body.endDate)
    if(matches) acknowledge(id,expected)
    else if(i===3 && Number.isFinite(p.beforeBid) && Number(row.bid)===p.beforeBid && p.body.bid<p.beforeBid && row.state==='ENABLED'){
      // Re-enter all normal checks with a fresh snapshot before any new PUT.
      state.history.push({...p,id:expected,outcome:'Previous bid still present on readback'})
      delete state.pending
      save()
    } else if(i===0 && p.body.state==='PAUSED' && row.state==='ENABLED'){
      await write(0,{campaignId:expected,state:'PAUSED'},false)
    } else throw Error('Pending update differs from current Amazon settings; reconciliation required')
  }
  if(paused && !state.ids.campaignId) return 'Paused before creation'
  let entities=[]
  for(let i=0;i<4;i++){
    const [,id]=kinds[i], rows=await list(i)
    const parents=i?{campaignId:state.ids.campaignId}:{}
    const child=i>1?{adGroupId:state.ids.adGroupId}:{}
    const bodies=[
      {name:pilot.name,state:'PAUSED',targetingType:'MANUAL',startDate:today,budget:{budgetType:'DAILY',budget:pilot.dailyBudgetUSD},dynamicBidding:{strategy:'LEGACY_FOR_SALES'}},
      {...parents,name:groupName,state:'ENABLED',defaultBid:pilot.openingBidUSD},
      {...parents,...child,sku:pilot.sku,state:'ENABLED'},
      {...parents,...child,keywordText:pilot.keyword,matchType:'EXACT',bid:pilot.openingBidUSD,state:'ENABLED'}
    ]
    if(!state.ids[id]){
      if(checksOnly) return 'Setup held until reporting recovers'
      if(rows.length || (i>0 && entities[0].state!=='PAUSED')) throw Error('Unexpected existing entity; owner reconciliation required')
      await write(i,bodies[i],true)
    }
    let current=rows.length?rows:await list(i)
    for(const ms of [500,1500,3000]) {
      if(current.some(row=>String(row[id])===state.ids[id])) break
      await delay(ms)
      current=await list(i)
    }
    const entity=current.find(row=>String(row[id])===state.ids[id])
    if(!entity || current.length!==1) throw Error('Pilot '+kinds[i][0]+' readback: expected ID '+state.ids[id]+', found '+current.length+' rows; ID matched='+Boolean(entity))
    const productMatches = (entity.sku===pilot.sku || (!entity.sku && entity.asin===pilot.asin)) &&
      (!entity.asin || entity.asin===pilot.asin)
    if(entity.state==='ARCHIVED' || (i && String(entity.campaignId)!==state.ids.campaignId) ||
      (i>1 && String(entity.adGroupId)!==state.ids.adGroupId) || (i===0 && entity.name!==pilot.name) ||
      (i===2 && !productMatches) || (i===3 && (entity.keywordText!==activeTerm || entity.matchType!=='EXACT'))) throw Error('Pilot '+kinds[i][0]+' readback mismatch: '+JSON.stringify({state:entity.state,campaignId:entity.campaignId,adGroupId:entity.adGroupId,sku:entity.sku,asin:entity.asin,matchType:entity.matchType}))
    entities.push(entity)
    if(i===0 && paused){
      if(entity.state==='ENABLED') await write(0,{campaignId:state.ids.campaignId,state:'PAUSED'},false)
      return 'Owner stop switch active'
    }
  }
  const [campaign,,,keyword]=entities
  const unexpected = Number(campaign.budget?.budget)!==pilot.dailyBudgetUSD ||
    (state.startDate && campaign.state==='ENABLED' && campaign.endDate!==dayAfter(state.startDate,6)) ||
    campaign.dynamicBidding?.strategy!=='LEGACY_FOR_SALES' ||
    campaign.dynamicBidding?.placementBidding?.some(row=>Number(row.percentage)!==0) ||
    Number(keyword.bid)>pilot.openingBidUSD || entities.slice(1).some((row,i)=>row.state!=='ENABLED' && !(i===2 && (pilot.testKeywords || state.keywordAction?.type==='rotate') && row.state==='PAUSED'))
  state.lastSettingsCheck = { at:stamp(), day:today, campaignId:state.ids.campaignId, sku:pilot.sku,
    bid:Number(keyword.bid), budget:Number(campaign.budget?.budget), state:campaign.state,
    endDate:campaign.endDate ?? null, withinLimits:!unexpected }
  save()
  if(unexpected){
    if(campaign.state==='ENABLED') await write(0,{campaignId:state.ids.campaignId,state:'PAUSED'},false)
    return 'Unexpected owner settings; paused for review'
  }
  if(!launch && campaign.state==='ENABLED'){
    await write(0,{campaignId:state.ids.campaignId,state:'PAUSED'},false)
    return 'Restored paused state'
  }
  if(!launch) return 'Provisioned; spending awaits authorization'
  if(!state.startDate && campaign.state==='PAUSED'){
    if(checksOnly) return 'Launch held until reporting recovers'
    if(state.history.some(x=>x.body?.state==='ENABLED' && x.resource==='campaigns')) throw Error('Previous launch requires reconciliation')
    const endDate=dayAfter(today,6)
    await write(0,{campaignId:state.ids.campaignId,state:'ENABLED',endDate},false)
    state.startDate=today
    save()
    return 'Launched seven-day pilot'
  }
  if(campaign.state!=='ENABLED'){
    if(state.reportingHold && today<=dayAfter(state.startDate,6) && report?.ownerPilot?.spend<pilot.reviewSpendUSD)
      throw Error('Campaign paused after stale reporting; verify data and paused state before resuming')
    if(state.reportingHold && today<=dayAfter(state.startDate,6) && !Number.isFinite(report?.ownerPilot?.spend))
      throw Error('Campaign paused after stale reporting; awaiting a usable scorecard')
    return 'Campaign paused'
  }
  if(checksOnly) return 'Bid held until reporting recovers'
  const action=trialAction({pilot,state,today,report})
  if(pilot.testKeywords && !state.keywordAction && (action?.type!=='negative' || pilot.testKeywords.includes(action.term))) {
    return maintainBook({pilot,targetCPA,state,report,today,save,list:()=>list(3,true),
      submit:(method,keywords)=>api(3,'',{keywords},method)})
  }
  if (action || state.keywordAction) {
    const pending=state.keywordAction
    if (pending?.type==='negative' && !p?.keywords?.negativeExact?.includes(pending.term)) return 'Negative keyword held for fresh evidence review'
    if (!same || report.asOf!==today || p.through!==dayAfter(today,-1) || (pending?.type==='rotate' &&
        (p.spend+pilot.dailyBudgetUSD>pilot.reviewSpendUSD || today>=dayAfter(state.startDate,6)))) return 'Keyword testing held for spend or reporting review'
    const endpoint = async (resource,method,body,suffix='')=>{
      if (!suffix) await verifyParent()
      return ads('/sp/'+resource+suffix,'Owner keyword '+resource,{
      method,body,media:'application/vnd.'+(resource==='keywords'?'spkeyword':'spnegativekeyword')+'.v3+json'})}
    const listKeywords=async resource=>{
      const rows=[], seen=new Set()
      let nextToken
      do {
        const page=await endpoint(resource,'POST',{campaignIdFilter:{include:[state.ids.campaignId]},adGroupIdFilter:{include:[state.ids.adGroupId]},
          stateFilter:{include:['ENABLED','PAUSED','ARCHIVED']},maxResults:100,...(nextToken?{nextToken}:{})},'/list')
        if(!Array.isArray(page[resource]))throw Error('Keyword list incomplete')
        rows.push(...page[resource]); nextToken=page.nextToken
        if(nextToken && seen.has(nextToken))throw Error('Repeated keyword page')
        seen.add(nextToken)
      }while(nextToken)
      return rows
    }
    return runKeywordAction({action,state,pilot,today,save,bid:Number(keyword.bid),list:listKeywords,
      api:(resource,method,body)=>endpoint(resource,method,{[resource]:[body]})})
  }
  if(state.retiredKeywords?.length) return 'Tracking challenger separately until mature'
  if(!same || !p.matureThrough || !Number.isFinite(p.costPerPromotedPurchase) || p.promotedOrders<3 || p.costPerPromotedPurchase<=pilot.workingTargetCPA) return 'Holding settings'
  if(state.lastBidDay && today<dayAfter(state.lastBidDay,7)) return 'Bid cooldown'
  const bid=Math.ceil(Number(keyword.bid)*90-1e-8)/100
  if(!(bid>0 && bid<Number(keyword.bid))) return 'Holding bid'
  await write(3,{keywordId:state.ids.keywordId,bid},false,Number(keyword.bid))
  state.lastBidDay=today
  save()
  return 'Reduced owned keyword bid'
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const config=read(join(root,'config.json')), pilot=config.ownerPilot
    const path=join(root,'logs','owner-pilot-registry.json')
    const state=existsSync(path)?read(path):{name:pilot.name,profile:config.adsProfileId,ids:{},history:[]}
    verifyRegisteredPilot(config,state)
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date())
    const daily=join(root,'outputs','daily-'+today+'.json')
    const ads=await ownerAdsClient(config,readFileSync(0,'utf8'))
    const checksOnly=process.argv.includes('--checks-only')
    console.log(await manage({config,state,ads,today,save:()=>atomic(path,state),report:existsSync(daily)&&!process.argv.includes('--no-scorecard')?read(daily):null,paused:existsSync(join(root,'PAUSE-AUTOMATION')),checksOnly}))
  }catch(e){console.error(e.message);process.exitCode=1}
}

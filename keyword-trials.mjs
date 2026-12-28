const norm = s => String(s ?? '').trim().toLowerCase()
const datePlus = (d,n) => new Date(Date.parse(d)+n*86400000).toISOString().slice(0,10)

export function trialAction({pilot,state,today,report}) {
  const p=report?.ownerPilot, research=p?.keywords
  if (report?.asOf!==today || research?.asOf!==today || research?.campaignId!==state.ids.campaignId ||
      research.sku!==pilot.sku || p.campaignId!==state.ids.campaignId || p.start!==state.startDate ||
      p.through!==datePlus(today,-1) || !Number.isFinite(p.spend) || p.spend<0 ||
      p.spend>=pilot.reviewSpendUSD || today>datePlus(state.startDate,6)) return null
  const current=state.activeKeyword ?? pilot.keyword
  const negatives=(research.negativeExact ?? []).filter(t=>t!==current && t!==research.next && !pilot.testKeywords?.includes(t) && !state.negativeTerms?.includes(t))
  if (negatives.length) return {type:'negative',term:negatives[0]}
  if (state.retiredKeywords?.length || today<datePlus(state.startDate,3) || today>=datePlus(state.startDate,6) ||
      p.spend+pilot.dailyBudgetUSD>pilot.reviewSpendUSD || !research.next || !research.candidates.some(c=>c.term===research.next && c.eligible)) return null
  const tested=research.trials.find(t=>t.id===state.ids.keywordId)
  const idle=p.impressions>0 && p.clicks===0 && p.spend===0
  const loss=tested && tested.matureOrders===0 && tested.matureSpend>=pilot.workingTargetCPA
  return idle || loss ? {type:'rotate',term:research.next} : null
}

// Save intent before submitting a creation. Re-read ambiguous results before adopting an ID.
export async function runKeywordAction({action, state, pilot, today, list, api, save, bid}) {
  let job=state.keywordAction
  if (!job) {
    if (!action) return null
    job=state.keywordAction={...action,previous:state.ids.keywordId,from:state.activeKeyword??pilot.keyword,
      campaignId:state.ids.campaignId,groupId:state.ids.adGroupId,bid:Math.min(bid,pilot.openingBidUSD)}
    save()
  }
  if (!['negative','rotate'].includes(job.type) || !job.term || job.campaignId!==state.ids.campaignId || job.groupId!==state.ids.adGroupId || job.previous!==state.ids.keywordId) throw Error('Keyword operation ownership mismatch')
  const negative=job.type==='negative', resource=negative?'negativeKeywords':'keywords', id='keywordId'
  const matchType=negative?'NEGATIVE_EXACT':'EXACT'
  const scope={campaignId:job.campaignId,adGroupId:job.groupId}
  const get=async()=> (await list(resource)).filter(r=>String(r.campaignId)===job.campaignId && String(r.adGroupId)===job.groupId)
  let rows=await get()
  const candidate=()=>rows.filter(r=>norm(r.keywordText)===job.term && r.matchType===matchType && r.state!=='ARCHIVED')
  if (candidate().length>1) throw Error('Duplicate candidate keyword requires reconciliation')
  if (!candidate().length) {
    if (job.submitted) throw Error('Keyword creation pending Amazon readback')
    job.submitted=true; save()
    const body={...scope,keywordText:job.term,matchType,state:negative?'ENABLED':'PAUSED',...(negative?{}:{bid:job.bid})}
    const result=await api(resource,'POST',body)
    const ok=result[resource]?.success
    if (ok?.length!==1 || result[resource]?.error?.length || !ok[0][id]) throw Error('Keyword creation unconfirmed')
    job.newId=String(ok[0][id]);save()
    rows=await get()
  }
  const created=candidate()
  if (created.length!==1 || (job.newId && String(created[0][id])!==job.newId)) throw Error('Candidate ID readback mismatch')
  if (!negative && !job.submitted) throw Error('Challenger already exists outside the registry')
  job.newId=String(created[0][id]);save()
  if (negative) {
    if (created[0].state!=='ENABLED') throw Error('Negative keyword is not enabled')
    state.negativeTerms=[...new Set([...(state.negativeTerms??[]),job.term])]
  } else {
    const previous=rows.find(r=>String(r.keywordId)===job.previous)
    if (!previous || norm(previous.keywordText)!==job.from || previous.matchType!=='EXACT' || Number(created[0].bid)!==job.bid) throw Error('Keyword trial identity or bid drift')
    if (previous.state==='ENABLED' && created[0].state==='ENABLED') throw Error('Two active trial keywords require review')
    if (previous.state==='ENABLED') {
      await api(resource,'PUT',{keywordId:job.previous,state:'PAUSED'})
      rows=await get()
    }
    if (rows.find(r=>String(r.keywordId)===job.previous)?.state!=='PAUSED') throw Error('Original keyword pause awaiting verification')
    if (candidate()[0]?.state==='PAUSED') {
      await api(resource,'PUT',{keywordId:job.newId,state:'ENABLED'})
      rows=await get()
    }
    if (rows.filter(r=>r.state==='ENABLED').length!==1 || candidate()[0]?.state!=='ENABLED') throw Error('Challenger activation awaiting verification')
    state.retiredKeywords=[...(state.retiredKeywords??[]),{term:job.from,id:job.previous,end:today}]
    state.ids.keywordId=job.newId;state.activeKeyword=job.term;state.lastBidDay=today
  }
  state.history.push({at:new Date().toISOString(),day:today,resource,action:job.type,from:job.from,term:job.term,id:job.newId})
  delete state.keywordAction;save()
  return negative?'Verified negative exact: '+job.term:'Verified exact challenger: '+job.term
}

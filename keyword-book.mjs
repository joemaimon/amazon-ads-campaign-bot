const shift=(date,days)=>new Date(Date.parse(date)+days*86400000).toISOString().slice(0,10)
const normalized=text=>String(text).trim().toLowerCase()
const queryWords=text=>normalized(text).replace(/[^a-z0-9]+/g,' ').trim()

export function validateBook(rows,state,pilot) {
  const terms=new Set(), ids=new Set()
  for (const row of rows) {
    const term=normalized(row.keywordText), id=String(row.keywordId)
    if (!id || !row.keywordId || ids.has(id) || terms.has(term) || row.matchType!=='EXACT' ||
        !['ENABLED','PAUSED'].includes(row.state) || String(row.campaignId)!==state.ids.campaignId ||
        String(row.adGroupId)!==state.ids.adGroupId || (!pilot.testKeywords.includes(term) && term!==state.searchPromotion?.term) ||
        !(Number(row.bid)>0 && Number(row.bid)<=pilot.openingBidUSD) ||
        (state.keywordBook?.[term] && state.keywordBook[term].id!==id))
      throw Error('Keyword inventory differs from approved owner test. Reconcile before editing.')
    terms.add(term);ids.add(id)
  }
  return new Map(rows.map(r=>[normalized(r.keywordText),r]))
}

export async function maintainBook({pilot,targetCPA=pilot.workingTargetCPA,state,report,today,list,listNegatives,submit,save}) {
  const desired=pilot.testKeywords
  if (!Array.isArray(desired) || !desired.length || new Set(desired).size!==desired.length ||
      !desired.includes(pilot.keyword) || desired.some(t=>normalized(t)!==t || !t)) throw Error('Invalid approved keyword roster')
  let book=validateBook(await list(),state,pilot)
  state.keywordBook??={}
  const remember=()=>{
    for(const [term,row] of book) state.keywordBook[term]={...state.keywordBook[term],id:String(row.keywordId),state:row.state,bid:Number(row.bid)}
    save()
  }
  const reconcile=()=>{
    const pending=state.bookPending
    if(!pending) return
    const unfinished=[]
    for(const item of pending.items){
      const row=book.get(item.term)
      if(!row || (item.id && String(row.keywordId)!==item.id) ||
          (item.bid!=null && Number(row.bid)!==item.bid) || row.state!==item.state) {unfinished.push(item);continue}
      state.history.push({at:new Date().toISOString(),day:pending.day,resource:'keywords',action:pending.method,term:item.term,
        id:String(row.keywordId),state:item.state,bid:Number(row.bid),reason:item.reason})
      if(pending.method==='PUT') state.keywordBook[item.term].lastEdit=pending.day
    }
    if(unfinished.length) state.bookPending={...pending,items:unfinished}
    else delete state.bookPending
    save()
    if(unfinished.length) throw Error('Keyword request awaiting Amazon readback; duplicate submission withheld')
  }
  state.bookVerified={count:book.size,at:new Date().toISOString()}
  remember();reconcile()
  const p=report?.ownerPilot, research=p?.keywords
  if(report?.asOf!==today || research?.campaignId!==state.ids.campaignId || research.sku!==pilot.sku || research.asOf!==today)
    return 'Keyword roster held pending current owner scorecard'
  const submitAndVerify=async(method,items)=>{
    state.bookPending={method,day:today,items};save()
    const result=await submit(method,items.map(item=>method==='POST' ? {
      campaignId:state.ids.campaignId,adGroupId:state.ids.adGroupId,keywordText:item.term,matchType:'EXACT',bid:item.bid,state:item.state
    } : {keywordId:item.id,state:item.state,...(item.bid==null?{}:{bid:item.bid})}))
    const errors=result?.keywords?.error ?? []
    // Only explicitly rejected entries can be retried. Unknown outcomes require readback.
    const failed=new Set(errors.map(e=>e.index).filter(i=>Number.isInteger(i)&&i>=0&&i<items.length))
    state.bookPending.items=items.filter((_,i)=>!failed.has(i));save()
    book=validateBook(await list(),state,pilot);state.bookVerified={count:book.size,at:new Date().toISOString()};remember();reconcile()
    if(method==='POST' && failed.size===1 && items.length===1 && failed.has(0) &&
        items[0].term===state.searchPromotion?.term && !book.has(items[0].term)){
      delete state.searchPromotion
      save()
    }
    if(errors.length) throw Error('Amazon rejected '+errors.length+' keyword entries; see the next repair pass')
  }
  const missing=desired.filter(term=>!book.has(term))
  if(missing.length){
    if(missing.some(term=>state.keywordBook[term])) throw Error('Previously verified keyword missing from Amazon')
    await submitAndVerify('POST',missing.map(term=>({term,state:'ENABLED',bid:term===pilot.keyword?pilot.openingBidUSD:Math.min(pilot.newKeywordBidUSD,pilot.openingBidUSD),reason:'Approved multi-keyword test'})))
  }
  const fresh=research.reconciled===true && p.through===shift(today,-1) && p.start===state.startDate && p.campaignId===state.ids.campaignId &&
    research.targetThrough>=p.through && Number.isFinite(p.spend)
  if(!fresh) return 'Verified '+book.size+' exact targets; awaiting fresh per-keyword results'
  const edits=[]
  for(const row of research.trials ?? []){
    const term=normalized(row.term),live=book.get(term)
    if(!live || String(live.keywordId)!==row.id || live.state!=='ENABLED')continue
    const item={term,id:row.id,state:'ENABLED'}
    if(term===state.searchPromotion?.term && row.spend>=state.searchPromotion.spendLimit){
      edits.push({...item,state:'PAUSED',reason:'Promoted exact test reached its reported spend checkpoint'})
    }else if(row.spend>=targetCPA && row.promotedOrders===0){
      edits.push({...item,state:'PAUSED',reason:'Reported spend reached $'+targetCPA.toFixed(2)+' without a reported promoted order; review after attribution'})
    }else if(row.matureOrders>=3 && row.matureSpend/row.matureOrders>targetCPA &&
        (!state.keywordBook[term].lastEdit || today>=shift(state.keywordBook[term].lastEdit,7))){
      const bid=Math.ceil(Number(live.bid)*90-1e-8)/100
      if(bid>0 && bid<Number(live.bid)) edits.push({...item,bid,reason:'Mature promoted CPA above $'+targetCPA.toFixed(2)})
    }
  }
  if(edits.length)await submitAndVerify('PUT',edits)
  const plan=research.promotion
  const winner=plan?.candidates?.[0]
  if (pilot.searchPromotionEnabled===true && plan?.ready===true && winner && !state.searchPromotion &&
      p.sku===pilot.sku && p.decision?.verifiedRoom>0 && today<shift(state.startDate,6) &&
      p.spend>=0 && p.spend+pilot.dailyBudgetUSD<=pilot.reviewSpendUSD &&
      !state.negativeTerms?.includes(winner.term) &&
      winner.spendLimit>0 && winner.spendLimit<=Math.min(targetCPA,pilot.dailyBudgetUSD) &&
      winner.bid>=0.02 && winner.bid<=Math.min(pilot.openingBidUSD,pilot.newKeywordBidUSD)){
    const term=queryWords(winner.term)
    const existing=[...book.values()].find(row=>queryWords(row.keywordText)===term)
    if(existing) return 'Harvest held: existing '+existing.state.toLowerCase()+' exact keyword '+existing.keywordId
    const negatives=await listNegatives()
    for(const row of negatives){
      const negative=queryWords(row.keywordText)
      if(!negative || (row.matchType==='NEGATIVE_PHRASE' ? (' '+term+' ').includes(' '+negative+' ') : term===negative))
        return 'Harvest held: destination '+row.matchType.toLowerCase()+' keyword '+row.keywordText
    }
    state.searchPromotion={...winner,day:today}
    await submitAndVerify('POST',[{term:winner.term,bid:winner.bid,state:'ENABLED',reason:'Profitable mature shopper search promoted to exact'}])
    return 'Verified promoted exact keyword: '+winner.term
  }
  return 'Verified '+book.size+' exact targets; '+edits.length+' performance edits'
}

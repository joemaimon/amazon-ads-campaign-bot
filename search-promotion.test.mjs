import assert from 'node:assert/strict'
import test from 'node:test'
import {keywordResearch,planSearchPromotion} from './keyword-research.mjs'
import {maintainBook} from './keyword-book.mjs'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

test('promotion respects maturity and expiry; eligible test is independently bid, read back and stopped once',async()=>{
  const term='workout recovery kit', today='2026-12-31'
  const pilot={keyword:'foam roller',testKeywords:['foam roller'],sku:'kit',workingTargetCPA:8,
    openingBidUSD:.75,newKeywordBidUSD:.50,dailyBudgetUSD:5,reviewSpendUSD:35,searchPromotionEnabled:true}
  const state={ids:{campaignId:'c',adGroupId:'g'},profile:'profile',startDate:'2026-12-28',history:[]}
  const evidence={term,clicks:12,spend:3,matureClicks:12,matureSpend:3,matureOrders:3,otherSpend:0}
  const search={campaignId:'c',profile:'profile',sku:'kit',from:state.startDate,through:'2026-12-30',matureThrough:'2026-12-29',rows:[evidence]}
  const research={asOf:today,campaignId:'c',sku:'kit',reconciled:true,targetThrough:search.through,trials:[]}
  const p={sku:'kit',campaignId:'c',start:state.startDate,through:search.through,spend:3,clicks:12,matureSpend:3,promotedOrders:3,
    keywords:research,decision:{verifiedRoom:8,targetCPA:8},searchComparison:search}
  const plan=()=>planSearchPromotion(p,pilot,state,today,2,true)
  search.matureThrough='2026-12-22'
  assert.match(planSearchPromotion(p,pilot,state,today,9,true).status,/first mature/)
  search.matureThrough='2026-12-29'
  evidence.otherSpend=1;assert.equal(plan().candidates.length,0);evidence.otherSpend=0
  p.promotedOrders=2;assert.match(plan().status,/reconcile/);p.promotedOrders=3
  assert.equal(planSearchPromotion(p,pilot,state,today,2,false).ready,undefined)
  assert.equal(planSearchPromotion(p,pilot,state,'2027-01-07',9,true).ready,false)
  research.promotion=plan();assert.equal(research.promotion.ready,true)
  const rows=[{campaignId:'c',adGroupId:'g',keywordText:'foam roller',keywordId:'1',state:'ENABLED',matchType:'EXACT',bid:.75}]
  const writes=[]
  const args={pilot,state,today,report:{asOf:today,ownerPilot:p},list:async()=>structuredClone(rows),save(){},
    submit:async(method,items)=>{
      writes.push(method)
      if(method==='POST') rows.push({...items[0],keywordId:'2'})
      else Object.assign(rows.find(r=>r.keywordId===items[0].keywordId),items[0])
      return {keywords:{error:[]}}
    }}
  const source=structuredClone(rows[0])
  rows[0].state='PAUSED'
  research.promotion.candidates[0]={...research.promotion.candidates[0],term:source.keywordText}
  assert.match(await maintainBook(args),/existing paused exact keyword 1/)
  Object.assign(rows[0],source)
  research.promotion=plan()
  for(const negative of [{keywordText:'Recovery',matchType:'NEGATIVE_PHRASE'}, {keywordText:'Workout-Recovery Kit',matchType:'NEGATIVE_EXACT'}]){
    args.listNegatives=async()=>[negative]
    assert.match(await maintainBook(args),/Harvest held: destination/)
  }
  args.listNegatives=async()=>{throw Error('Incomplete negative page')}
  await assert.rejects(maintainBook(args),/Incomplete negative page/)
  assert.deepEqual(writes,[])
  assert.equal(state.searchPromotion,undefined)
  args.listNegatives=async()=>[{keywordText:'recovery',matchType:'NEGATIVE_EXACT'}]
  await maintainBook(args);await maintainBook(args)
  assert.deepEqual(rows[0],source)
  assert.deepEqual(writes,['POST']);assert.equal(rows[1].bid,.50)
  research.trials=[{term,id:'2',spend:5,promotedOrders:1}]
  await maintainBook(args);await maintainBook(args)
  assert.deepEqual(writes,['POST','PUT']);assert.equal(rows[1].state,'PAUSED')
})

test('competitor research counts distinct recent kit ASINs and skips standalone rollers',()=>{
  const root=mkdtempSync(join(tmpdir(),'kit-research-'))
  try{
    const dir=join(root,'owner-campaign','keyword-imports');mkdirSync(dir,{recursive:true})
    for(const asin of ['B000000001','B000000002','B000000003'])
      writeFileSync(join(dir,'US-'+asin+'-2026-12-28.csv'),'Keyword Phrase,Search Volume,Organic Rank\nworkout recovery kit,300,7\n')
    const listings=['B000000001','B000000002','B000000003'].map((asin,i)=>({asin,title:i===2?'Foam Roller':'Recovery Kit',phrases:[]}))
    const research=keywordResearch(root,{ownerPilot:{asin:'own',sku:'kit'}},{keywordCatalog:{listings}},{ids:{}},'2026-12-28')
    assert.equal(research.competitorIdeas[0].competitors,2);assert.equal(research.competitorIdeas[0].volume,300)
  }finally{rmSync(root,{recursive:true,force:true})}
})

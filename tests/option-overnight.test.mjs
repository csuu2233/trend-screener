import test from 'node:test'
import assert from 'node:assert/strict'
import {DAY,HOUR} from '../site/option-engine.mjs'
import {nextDayExpiry,splitOptionBudget,recommendOvernightCall} from '../site/option-overnight.mjs'
import {recommendCoveredCall} from '../site/option-plan.mjs'
import {buildOptionAction} from '../site/option-action.mjs'

const now=Date.UTC(2026,11,2,12),expiry=nextDayExpiry(now)
const iso=ts=>new Date(ts).toISOString()
const calendar={verifiedAt:iso(now-HOUR),verifiedUntil:iso(now+DAY),coverageUntil:iso(now+20*DAY),events:[]}
function bars(step,phase=0) {
  const end=Math.floor(now/step)*step
  return Array.from({length:250},(_,i)=>{
    const close=100+3*Math.sin((i+phase)*Math.PI/4)
    return {open:close,high:close+1,low:close-1,close,end:end-(249-i)*step-1}
  })
}
const q=bars(HOUR/4)
q[248]={...q[248],open:102,high:104,low:101,close:103}
q[249]={...q[249],open:103,high:104,low:101,close:102}
const input={dailyBars:bars(DAY),fourHourBars:bars(4*HOUR),hourlyBars:bars(HOUR),quarterlyBars:q,
  serverTime:now,candleTime:now,quarterlyTime:now,indexPrice:102,indexTime:now,eventCalendar:calendar,strategyETH:1,availableETH:1}
const call={id:'tomorrow-call',type:'C',strike:110,expiry,delta:.12,bid:.005,ask:.0055,
  bidSize:100,askSize:100,contractETH:.1,forward:102,iv:.55,greeksTime:now,quoteTime:now,tickSize:'0.0001',lotSize:1,minSize:1,
  bands:[{minPx:'0',maxPx:'0.005',tickSz:'0.0001'},{minPx:'0.005',maxPx:'1',tickSz:'0.0005'}]}
const atm={...call,id:'tomorrow-atm',type:'P',strike:102,iv:.55}
const later={...call,id:'regular-call',expiry:now+7*DAY}
const chain=[call,atm,later,{...atm,id:'regular-atm',expiry:later.expiry}]
const rec=(extra={})=>recommendOvernightCall({...input,optionChain:chain,...extra})
const action=(plan)=>buildOptionAction({plan,serverTime:now,config:plan.config,optionChain:chain})
const event=at=>({name:'FOMC',source:'https://www.federalreserve.gov/',verifiedAt:iso(now-HOUR),at:iso(at)})

test('Beijing next calendar day at 16:00, not nearest or fixed 24h',()=>{
  assert.equal(expiry,Date.UTC(2026,11,3,8))
  const beforeMidnight=Date.UTC(2026,11,2,15,59,59),atMidnight=Date.UTC(2026,11,2,16)
  assert.equal(nextDayExpiry(beforeMidnight),expiry)
  assert.equal(nextDayExpiry(atMidnight),expiry+DAY)
})
test('shared budget and unused ETH split do not double-count; explicit zero disables overnight allocation',()=>{
  const x=splitOptionBudget(10,3,10)
  assert.equal(x.regular.strategyETH,9)
  assert.equal(x.overnight.strategyETH,1)
  assert.ok(x.regular.availableETH+x.overnight.availableETH<=3)
  assert.equal(splitOptionBudget(10,undefined,0).overnight.strategyETH,0)
  assert.equal(splitOptionBudget(10,12,100).overnight.strategyETH,2)
  assert.equal(splitOptionBudget(10,undefined,undefined).percent,10)
})
test('independent daily decision, exact actual expiry and executable quantity stays at zero until human review',()=>{
  const plan=rec()
  assert.equal(plan.trend.rejection,true)
  assert.equal(plan.status,'READY_FOR_REVIEW',JSON.stringify(plan.checks.filter(c=>c.status!=='PASS')))
  assert.equal(plan.selected.id,call.id)
  assert.ok(action(plan).notional<=input.availableETH)
  assert.equal(action(plan).executionContracts,0)
  assert.ok(plan.checks.some(c=>c.name==='隔天单期净权利金'&&c.status==='PASS'))
  const missing=rec({optionChain:[later,{...atm,expiry:later.expiry}]})
  assert.equal(missing.selected,undefined)
  assert.equal(missing.observation,undefined)
  assert.match(missing.reason,/次日/)
  const regular=recommendCoveredCall({...input,optionChain:chain})
  assert.notEqual(regular.selected?.id,call.id)
})
test('short data loss, stale calendar, breakout, or expensive spread block preparation without affecting regular analysis',()=>{
  const breakout=q.with(249,{...q.at(-1),open:105,close:110,high:111})
  for(const extra of [
    {quarterlyBars:[]},{quarterlyTime:now+HOUR},{eventCalendar:null},{quarterlyBars:breakout},
    {optionChain:[{...call,bid:.005,ask:.01},atm]},
    {optionChain:[{...call,strike:103},atm]},
    {optionChain:[{...call,bid:.0001,ask:.0001},atm]},
    {optionChain:[{...call,quoteTime:now-120001},atm]},
    {availableETH:0},{strategyETH:0}
  ]){
    const plan=rec(extra)
    assert.equal(plan.selected,undefined,JSON.stringify(extra))
    assert.equal(action(plan).contracts,0)
  }
  assert.equal(recommendCoveredCall({...input,quarterlyBars:[],optionChain:chain}).trend.state,
    recommendCoveredCall({...input,optionChain:chain}).trend.state)
})
test('the entire daily holding window blocks events, an event after expiry does not',()=>{
  assert.equal(rec({eventCalendar:{...calendar,events:[event(expiry-HOUR)]}}).status,'PAUSE')
  assert.equal(rec({eventCalendar:{...calendar,events:[event(expiry+HOUR)]}}).status,'READY_FOR_REVIEW')
  assert.equal(rec({eventCalendar:{...calendar,coverageUntil:iso(expiry-HOUR)}}).selected,undefined)
})

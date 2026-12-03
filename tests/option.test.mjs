import test from 'node:test'
import assert from 'node:assert/strict'
import {analyzeTrend,classifyTrend,DAY,HOUR} from '../site/option-engine.mjs'
import {recommendCoveredCall,premium,coveredContracts} from '../site/option-plan.mjs'
import {mergeChain,optionClient} from '../site/option-market.mjs'
import {buildOptionAction,optionPrice,settlementLossETH} from '../site/option-action.mjs'

const now=Date.UTC(2026,11,2,12)
function bars(step,phase=0,clock=now){
  const end=Math.floor(clock/step)*step
  return Array.from({length:250},(_,i)=>{
    const close=100+3*Math.sin((i+phase)*Math.PI/4)
    return {open:close,high:close+1,low:close-1,close,end:end-(249-i)*step-1}
  })
}
const market={dailyBars:bars(DAY),fourHourBars:bars(4*HOUR),hourlyBars:bars(HOUR),indexPrice:100,indexTime:now,serverTime:now}
const date=ts=>new Date(ts).toISOString()
const calendar={verifiedAt:date(now-1000),verifiedUntil:date(now+DAY),coverageUntil:date(now+20*DAY),events:[]}
const call={id:'verified-call',type:'C',strike:110,expiry:now+10*DAY,delta:.15,bid:.005,ask:.0055,
  bidSize:100,contractETH:.1,forward:100,iv:.55,greeksTime:now,quoteTime:now,tickSize:'0.0001',lotSize:1,minSize:1,
  bands:[{minPx:'0',maxPx:'0.005',tickSz:'0.0001'},{minPx:'0.005',maxPx:'1',tickSz:'0.0005'}]}
const atm={...call,id:'atm',type:'P',strike:100,iv:.5}
const rec=(extra={})=>recommendCoveredCall({...market,eventCalendar:calendar,optionChain:[call,atm],...extra})
test('trend states, risk priority and timeframe conflict',()=>{
  const cases=[
    ['STRONG_BULL',{four:'BULL',strength:25,daily:'BEAR'}],['STRONG_BEAR',{four:'BEAR',strength:25}],
    ['BULL_RANGE',{four:'BULL'}],['BEAR_RANGE',{four:'BEAR'}],['SIDEWAYS',{}],
    ['WAIT',{daily:'BULL',four:'BEAR'}],['DATA_INVALID',{strength:NaN}]
  ]
  for(const [state,data] of cases)assert.equal(classifyTrend({daily:'FLAT',four:'FLAT',strength:15,flat:true,...data}),state)
  const breakout=market.fourHourBars.with(249,{...market.fourHourBars.at(-1),close:112,high:113})
  assert.equal(rec({fourHourBars:breakout}).status,'WAIT_TREND')
  assert.equal(analyzeTrend({...market,fourHourBars:breakout}).state,'STRONG_BULL')
})
test('ATR, resistance and bear rebound filter',()=>{
  const neutral=analyzeTrend(market);assert.equal(neutral.state,'SIDEWAYS')
  assert.equal(neutral.resistance,104);assert.equal(neutral.support,96);assert.ok(neutral.atr>=2)
  const down={fourHourBars:bars(4*HOUR,5),indexPrice:100}
  assert.equal(rec(down).status,'WAIT_REBOUND')
  assert.equal(rec({...down,indexPrice:103,hourlyBars:bars(HOUR,0)}).status,'READY_FOR_REVIEW')
})
test('selects one legitimate Call using ATM forward strike and ETH fee cap',()=>{
  const result=rec()
  assert.equal(result.status,'READY_FOR_REVIEW');assert.equal(result.selected.id,'verified-call')
  assert.equal(result.atmIV,.5);assert.ok(result.ratio>1.1)
  assert.equal(result.selected.contracts,10);assert.equal(coveredContracts(.99,.1),9)
  assert.equal(premium(.1,.005,10).net,.0047)
  assert.ok(Math.abs(premium(.1,.001,10).fee-.00007)<1e-12)
  assert.equal(result.selected.closeTarget,.002)
  assert.equal(rec({optionChain:[call,{...atm,iv:.3}]}).status,'WAIT_VOLATILITY')
  assert.equal(rec({optionChain:[call,{...atm,iv:.33}]}).status,'CAUTIOUS')
})
test('blocks imminent and expiry-window events, flags absent coverage',()=>{
  const event=offset=>({name:'CPI',at:date(now+offset),source:'https://www.bls.gov/',verifiedAt:date(now-500)})
  for(const offset of [HOUR,3*DAY])assert.equal(rec({eventCalendar:{...calendar,events:[event(offset)]}}).status,'WAIT_EVENT')
  assert.equal(rec({eventCalendar:null}).status,'CAUTIOUS')
  assert.equal(rec({eventCalendar:{...calendar,verifiedUntil:date(now-1)}}).status,'CAUTIOUS')
})
test('filters DTE, strike, delta, book, expiry and corrupt/missing candles',()=>{
  for(const changes of [{expiry:now+6*DAY},{strike:101},{delta:.30},{ask:.0065},{bidSize:0}])
    assert.equal(rec({optionChain:[{...call,...changes},atm]}).status,'NO_CONTRACT')
  assert.equal(rec({optionChain:[{...call,quoteTime:now-120001},atm]}).status,'DATA_INVALID')
  assert.equal(rec({hourlyBars:market.hourlyBars.slice(0,-1),candleTime:now+HOUR}).status,'DATA_INVALID')
  assert.equal(rec({optionChain:[],indexPrice:NaN}).minStrike>100,true)
})
test('CM only, uses ctMult and deltaBS, rejects UM and suspension',()=>{
  const spec={instId:'ETH-USD-TEST-C',instType:'OPTION',instFamily:'ETH-USD',settleCcy:'ETH',ctType:'inverse',
    ctValCcy:'ETH',ctVal:'1',ctMult:'0.1',state:'live',optType:'C',stk:'110',expTime:String(now+10*DAY)}
  const result=mergeChain([spec,{...spec,instFamily:'ETH-USD_UM'},{...spec,state:'suspend'}],
    [{instId:spec.instId,delta:'.9',deltaBS:'.15'}],[],[])
  assert.equal(result.length,1);assert.equal(result[0].contractETH,.1);assert.equal(result[0].delta,.15)
})
test('OKX restriction preserves Binance trend data using one request per interval',async()=>{
  const paths=[]
  const client=optionClient(async target=>{
    if(target==='./events.json')return Response.json(calendar)
    const u=new URL(target);paths.push(u.pathname)
    if(u.hostname==='www.okx.com')return new Response('',{status:451})
    if(u.pathname.endsWith('/time'))return Response.json({serverTime:now})
    const step={'1d':DAY,'4h':4*HOUR,'1h':HOUR}[u.searchParams.get('interval')]
    return Response.json(bars(step).map(b=>[b.end-step+1,b.open,b.high,b.low,b.close,0,b.end]))
  },()=>now)
  await client.load((key,output)=>{
    assert.equal(key,'ETH');assert.match(output.optionError,/451/)
    assert.equal(output.dailyBars.length,250);assert.equal(output.optionChain,undefined)
  })
  assert.equal(paths.filter(p=>p==='/api/v3/klines').length,3)
})

test('action plan covers waiting, strong trends, rebound, IV and actual screening counts',()=>{
  const action=p=>buildOptionAction({...market,plan:p,eventCalendar:calendar})
  for(const [status,expected] of [['WAIT_TREND','WAIT_TREND'],['WAIT_EVENT','WAIT_EVENT'],
    ['WAIT_VOLATILITY','WAIT_IV'],['NO_CONTRACT','WAIT_CONTRACT'],['DATA_INVALID','REFRESH']]){
    const plan={status,trend:{state:'SIDEWAYS',hv:.55}}
    const result=action(plan)
    assert.equal(result.action,expected)
    assert.ok(result.nextAction)
  }
  for(const state of ['STRONG_BULL','STRONG_BEAR'])
    assert.equal(action({status:'WAIT_TREND',trend:{state}}).action,'PAUSE')
  const rebound=action(rec({fourHourBars:bars(4*HOUR,5),indexPrice:100}))
  assert.equal(rebound.action,'WAIT_PRICE')
  assert.equal(rebound.entryConditions.rebound.upper,104)
  assert.ok(rebound.entryConditions.rebound.changePct>0)
  const missed=rec({optionChain:[{...call,delta:.23},atm]})
  assert.equal(missed.diagnostics.length,8)
  assert.deepEqual(missed.diagnostics.find(d=>d.name==='Delta'),
    {name:'Delta',required:'0.1–0.2',before:1,after:0,actual:'0.23'})
  const iv=action(rec({optionChain:[call,{...atm,iv:.3}]}))
  assert.equal(iv.action,'WAIT_IV')
  assert.equal(iv.entryConditions.minimumIV,iv.entryConditions.hv)
})

test('limit precision, lot sizing, take profit and stale/public account boundaries',()=>{
  const plan=rec()
  const action=(overrides={})=>buildOptionAction({...market,plan,eventCalendar:calendar,...overrides})
  assert.equal(optionPrice(call,.0051),null)
  assert.equal(optionPrice(call,.0059,true),.0055)
  assert.equal(optionPrice(call,.00005,true),null)
  assert.equal(optionPrice({...call,bands:[]},.005),null)
  const ready=action({availableETH:.99})
  assert.equal(ready.action,'SELL_CALL')
  assert.equal(ready.order.contracts,9)
  assert.equal(ready.income.contracts,10)
  assert.equal(ready.takeProfit.price,.002)
  assert.equal(action({plan:{...plan,selected:{...plan.selected,bidSize:2}}}).order.depthLimited,true)
  assert.equal(action({plan:rec({eventCalendar:null})}).action,'WAIT_VERIFICATION')
  assert.equal(action({plan:{...plan,selected:{...plan.selected,bands:[]}}}).action,'WAIT_VERIFICATION')
  assert.equal(action({serverTime:now+120001}).action,'REFRESH')
  assert.equal(action().exitConditions.holdingDelta,null)
  assert.equal(action({holdingId:'actual',optionChain:[{...call,id:'actual',delta:.30}]}).exitConditions.deltaRisk,true)
  assert.equal(settlementLossETH(1,100,125),.2)
  assert.equal(settlementLossETH(1,100,100),0)
})

test('rebound wait still computes ATM IV, all filters and real observation parameters',()=>{
  const bearish={fourHourBars:bars(4*HOUR,5),indexPrice:100}
  const plan=rec(bearish)
  assert.equal(plan.status,'WAIT_REBOUND')
  assert.equal(plan.atmIV,.5)
  assert.equal(plan.ivExpiry,call.expiry)
  assert.ok(plan.ratio>1)
  assert.equal(plan.diagnostics.length,8)
  assert.equal(plan.selected,undefined)
  const action=buildOptionAction({...market,...bearish,plan})
  assert.equal(action.action,'WAIT_PRICE')
  assert.equal(action.contract.id,call.id)
  assert.equal(action.order.price,call.bid)
  assert.equal(action.takeProfit.price,.002)
  assert.equal(action.income.contracts,10)
  const missing=rec({...bearish,optionChain:[{...call,forward:NaN,bid:NaN}, {...atm,forward:NaN}]})
  assert.equal(missing.status,'WAIT_REBOUND')
  assert.ok(missing.missing.some(m=>m.includes('fwdPx')))
  assert.equal(missing.observation,undefined)
})

test('failed book endpoint keeps OKX Greeks and reports the exact failing endpoint',async()=>{
  const id='ETH-USD-TEST-C'
  const client=optionClient(async target=>{
    const path=new URL(target).pathname
    if(path.endsWith('/market/tickers'))return new Response('',{status:503})
    const responses={
      '/api/v5/public/time':[{ts:String(now)}],
      '/api/v5/market/index-tickers':[{instId:'ETH-USD',idxPx:'100',ts:String(now)}],
      '/api/v5/public/instruments':[{instId:id,instType:'OPTION',instFamily:'ETH-USD',settleCcy:'ETH',
        ctType:'inverse',ctValCcy:'ETH',ctVal:'1',ctMult:'0.1',state:'live',optType:'C',stk:'110',expTime:String(call.expiry)}],
      '/api/v5/public/opt-summary':[{instId:id,markVol:'0.5',fwdPx:'100',deltaBS:'0.15',ts:String(now)}]
    }
    return Response.json({code:'0',data:responses[path]??[]})
  },()=>now)
  const data=await client.refreshQuotes()
  assert.match(data.optionErrors[0],/market\/tickers.*503/)
  assert.equal(rec(data).atmIV,.5)
  assert.equal(rec(data).status,'DATA_INVALID')
})

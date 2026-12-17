import test from 'node:test'
import assert from 'node:assert/strict'
import {analyzeTrend,classifyTrend,DAY,HOUR} from '../site/option-engine.mjs'
import {recommendCoveredCall,premium,riskPolicy} from '../site/option-plan.mjs'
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
  bidSize:100,askSize:100,contractETH:.1,forward:100,iv:.55,greeksTime:now,quoteTime:now,tickSize:'0.0001',lotSize:1,minSize:1,
  bands:[{minPx:'0',maxPx:'0.005',tickSz:'0.0001'},{minPx:'0.005',maxPx:'1',tickSz:'0.0005'}]}
const atm={...call,id:'atm',type:'P',strike:100,iv:.5}
const rec=(extra={})=>recommendCoveredCall({...market,eventCalendar:calendar,optionChain:[call,atm],...extra})

const action=plan=>buildOptionAction({plan,optionChain:[call,atm],eventCalendar:calendar,serverTime:now})
test('trend states and strong up pause while IV remains available',()=>{
  const cases=[['STRONG_BULL',{four:'BULL',strength:25,daily:'BEAR'}],['STRONG_BEAR',{four:'BEAR',strength:25}],
    ['BULL_RANGE',{four:'BULL'}],['BEAR_RANGE',{four:'BEAR'}],['SIDEWAYS',{}],['WAIT',{daily:'BULL',four:'BEAR'}]]
  for(const [state,data] of cases)assert.equal(classifyTrend({daily:'FLAT',four:'FLAT',strength:15,flat:true,...data}),state)
  const breakout=market.fourHourBars.with(249,{...market.fourHourBars.at(-1),close:112,high:113})
  const plan=rec({fourHourBars:breakout})
  assert.equal(plan.status,'PAUSE');assert.equal(plan.risk.cap,0);assert.equal(plan.atmIV,.5)
  assert.equal(action(plan).contracts,0)
})
test('weak IV and early price or rebound failure reduce points without blocking the plan',()=>{
  const plan=rec({fourHourBars:bars(4*HOUR,5),hourlyBars:bars(HOUR,4),optionChain:[call,{...atm,iv:.29}]})
  assert.equal(plan.trend.state,'BEAR_RANGE');assert.equal(plan.trend.rebound,false)
  assert.equal(plan.status,'READY_FOR_REVIEW');assert.ok(plan.ratio<1)
  assert.ok(plan.checks.some(c=>c.name==='IV/HV20'&&c.status==='FAIL'))
  assert.ok(plan.checks.some(c=>c.name==='1H 反弹'&&c.status==='FAIL'))
  assert.ok(action(plan).contracts>0);assert.equal(action(plan).executionContracts,0)
})
test('risk caps stack, expiry-before-event is preferred, strong fall needs rebound',()=>{
  const event={name:'FOMC',at:date(now+8*DAY),source:'https://www.federalreserve.gov/',verifiedAt:date(now-500)}
  const cal={...calendar,events:[event]}
  const mixed={state:'WAIT',daily:{side:'BEAR'},four:{side:'BULL',slope:.2},adxHistory:[12,15,19],rebound:true}
  const risk=riskPolicy(mixed,{...cal,events:[{...event,at:date(now+2*DAY)}]},now,now+6*DAY)
  assert.equal(risk.cap,.3);assert.ok(risk.delta[1]<.1)
  assert.equal(riskPolicy({...mixed,state:'STRONG_BEAR',rebound:false},calendar,now,call.expiry).cap,0)
  assert.equal(riskPolicy({...mixed,state:'STRONG_BEAR',rebound:true},calendar,now,call.expiry).cap,.2)
  const one=rec({eventCalendar:cal})
  assert.equal(one.risk.cap,.5);assert.ok(action(one).coverage<=.5)
  const early=call.expiry-4*DAY
  assert.equal(rec({eventCalendar:cal,optionChain:[call,atm,{...call,id:'early',expiry:early},
    {...atm,id:'early-atm',expiry:early}]}).selected.id,'early')
  const soon=rec({eventCalendar:{...cal,events:[{...event,at:date(now+HOUR)}]}})
  assert.equal(soon.status,'PAUSE');assert.equal(action(soon).contracts,0)
})
test('hard fail, unknown calendar, missing and stale data',()=>{
  for(const plan of [rec({marginOK:false}),rec({availableETH:0}),rec({optionChain:[{...call,ask:.007},atm]}),
    rec({optionChain:[{...call,tickSize:undefined},atm]}),rec({eventCalendar:null}),
    rec({optionChain:[{...call,quoteTime:now-120001},atm]}),rec({hourlyBars:[]})]){
    assert.equal(action(plan).contracts,0)
    assert.equal(plan.selected,undefined)
  }
  const unknown=rec({eventCalendar:null})
  assert.equal(unknown.status,'WAIT_VERIFICATION')
  for(const status of ['PASS','FAIL','UNKNOWN','NA'])
    assert.ok([...unknown.checks,...rec({optionChain:[{...call,ask:.007},atm]}).checks].some(i=>i.status===status))
  assert.ok(unknown.checks.every(i=>i.reason&&i.impact))
})
test('quote steps, nominal lot sizing, actual coverage, fees, settlement and late quotes',()=>{
  const plan=rec({strategyETH:10,availableETH:1.29})
  const order=action(plan)
  assert.equal(order.contracts,12);assert.ok(order.notional<=1.29)
  assert.equal(order.executionContracts,0);assert.ok(order.income.net<order.income.gross)
  assert.ok(order.estimatedCloseFee>0);assert.equal(order.target,.002)
  assert.equal(optionPrice(call,.0051),null)
  assert.equal(optionPrice(call,.0059,true),.0055)
  assert.equal(premium(.1,.005,10).net,.0047)
  assert.equal(settlementLossETH(1,100,125),.2)
  assert.equal(buildOptionAction({plan,serverTime:now+120001}).contracts,0)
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
    const step={'1d':DAY,'4h':4*HOUR,'1h':HOUR,'15m':HOUR/4}[u.searchParams.get('interval')]
    return Response.json(bars(step).map(b=>[b.end-step+1,b.open,b.high,b.low,b.close,0,b.end]))
  },()=>now)
  await client.load((key,output)=>{
    assert.equal(key,'ETH');assert.match(output.optionError,/451/)
    assert.equal(output.dailyBars.length,250);assert.equal(output.optionChain,undefined)
  })
  assert.equal(paths.filter(p=>p==='/api/v3/klines').length,4)
})

test('15m feed failure is isolated and does not switch the core candle source',async()=>{
  const requests=[]
  const client=optionClient(async target=>{
    if(target==='./events.json')return Response.json(calendar)
    const u=new URL(target);requests.push(u)
    if(u.hostname!=='data-api.binance.vision')return new Response('',{status:503})
    if(u.pathname.endsWith('/time'))return Response.json({serverTime:now})
    const frame=u.searchParams.get('interval')
    if(frame==='15m')return new Response('',{status:503})
    const step={'1d':DAY,'4h':4*HOUR,'1h':HOUR}[frame]
    return Response.json(bars(step).map(b=>[b.end-step+1,b.open,b.high,b.low,b.close,0,b.end]))
  },()=>now)
  await client.load((_,output)=>{
    assert.equal(output.candleSource,'Binance 现货')
    assert.equal(output.dailyBars.length,250)
    assert.equal(output.hourlyBars.length,250)
    assert.equal(output.quarterlyBars,undefined)
    assert.match(output.quarterlyError,/503/)
  })
  assert.equal(requests.filter(u=>u.hostname==='data-api.binance.vision'&&u.pathname.endsWith('/klines')).length,4)
})

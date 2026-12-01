import test from 'node:test'
import assert from 'node:assert/strict'
import {makePlan,buildTrigger,copyPlan,executionRows,atr14} from '../site/grid-plan.mjs'
import {riskBudget,roundToTick,monitorGrid} from '../site/grid-risk.mjs'
import {validatedQuote,futuresClient,withFutures,quoteMaxAge} from '../site/grid-futures.mjs'
import {freshQuote} from '../site/grid-execution-view.mjs'

const quote={lastPrice:115,markPrice:103,tickSize:'0.05',funding:.0006}
const primary={qty:.1,leverage:3,stressLossUSDT:3,liquidationLow:80,liquidationHigh:140}
const input={state:'BULL_RANGE',dataValid:true,quote,lower:100,upper:120,atr:4,initialMargin:100,
  maxLossUSDT:10,maxLossPct:5,primary}
test('trigger modes, ratios, unsafe status, and decimal tick precision',()=>{
  const params={markPrice:108,lower:100,upper:125,tickSize:'0.05',dataValid:true}
  for(const [state,price] of [['BULL_RANGE',107.5],['BEAR_RANGE',117.5],['SIDEWAYS',112.5]]) {
    const trigger=buildTrigger({...params,state,launchStatus:'WAIT_PRICE'})
    assert.equal(trigger.price,price);assert.equal(trigger.executable,false);assert.equal(trigger.requiresTrendRecheck,true)
  }
  assert.equal(buildTrigger({...params,state:'SIDEWAYS',launchStatus:'READY_FOR_REVIEW'}).mode,'IMMEDIATE')
  for (const overrides of [{dataValid:false},{state:'STRONG_TREND'},{launchStatus:'REJECTED'},{launchStatus:'WAIT_MARKET'}])
    assert.equal(buildTrigger({...params,state:'BULL_RANGE',launchStatus:'READY_FOR_REVIEW',...overrides}).mode,'WAIT')
  assert.equal(roundToTick(.1+.2,'0.05'),.3)
  assert.equal(roundToTick(1.123456789,'0.00000001','up'),1.12345679)
  assert.equal(roundToTick(1.675,'0.05'),1.7)
})
test('price stops for long, short, neutral and both live price references',()=>{
  const plan=makePlan(input)
  assert.equal(plan.status,'READY_FOR_REVIEW');assert.equal(plan.mode,'PRICE')
  assert.deepEqual(plan.variants.PRICE.fields,[['止盈',123],['止损',97]])
  const short=makePlan({...input,state:'BEAR_RANGE',triggerType:'LATEST_PRICE'})
  assert.equal(short.status,'READY_FOR_REVIEW')
  assert.deepEqual(short.variants.PRICE.fields,[['止盈',97],['止损',123]])
  const neutral=makePlan({...input,state:'SIDEWAYS',quote:{...quote,markPrice:110}})
  assert.deepEqual(neutral.variants.PRICE.fields,[['上方终止价',123],['下方终止价',97]])
  assert.equal(makePlan({...input,triggerType:'LATEST_PRICE'}).status,'WAIT_PRICE')
  assert.equal(makePlan({...input,stopType:'LATEST_PRICE',quote:{...quote,lastPrice:124}}).status,'REJECTED')
})
test('budget is the smaller cap, PNL and ROI use positive entry fields and signed calculation',()=>{
  assert.deepEqual(riskBudget(100,8,5),{budget:5,by:'初始保证金比例上限'})
  assert.equal(riskBudget(100,3,5).budget,3)
  for (const preset of ['PNL','ROI']) {
    const plan=makePlan({...input,preset,targetProfitUSDT:12})
    assert.equal(plan.mode,preset)
    assert.deepEqual(plan.variants[preset].fields,[['止盈',12],['止损',5]])
    assert.deepEqual(plan.variants[preset].signed,[12,-5])
  }
  assert.deepEqual(makePlan({...input,initialMargin:200,maxLossUSDT:5,preset:'ROI'}).variants.ROI.signed,[3.75,-2.5])
  assert.equal(atr14(Array(20).fill({high:12,low:8,close:10})),4)
})
test('reject stress loss and liquidation regardless of preset, retry verified low-exposure plan',()=>{
  for(const preset of ['AUTO','PRICE','PNL','ROI']){
    const rejected=makePlan({...input,preset,primary:{...primary,stressLossUSDT:6}})
    assert.equal(rejected.status,'REJECTED')
    assert.equal(rejected.trigger.executable,false)
  }
  assert.equal(makePlan({...input,primary:{...primary,liquidationLow:95}}).status,'REJECTED')
  const resized=makePlan({...input,primary:{...primary,qty:1,stressLossUSDT:20},alternative:{...primary,leverage:2}})
  assert.equal(resized.resized,true);assert.equal(resized.scenario.leverage,2)
})
test('copy includes all fields and uses observation copy for stale or unsafe data',()=>{
  const plan=makePlan({...input,preset:'PNL'})
  const text=copyPlan('BTCUSDT',plan)
  for(const [name] of executionRows(plan)) assert.ok(text.includes(name))
  for(const value of ['待复核执行配置','标记价格','PNL','7.5 USDT','5 USDT']) assert.ok(text.includes(value))
  for(const changes of [{dataValid:false},{state:'STRONG_TREND'},{triggerType:'LATEST_PRICE'}]) {
    const text=copyPlan('BTCUSDT',makePlan({...input,...changes}))
    assert.match(text,/等待观察计划/);assert.doesNotMatch(text,/待复核执行配置/)
  }
})
test('quotes expire, metadata cached, no substitution from spot on 451',async()=>{
  const now=100000000,tick='0.10',symbol='BTCUSDT'
  const last={symbol,price:'115',time:now}, mark={symbol,markPrice:'103',time:now,lastFundingRate:'.0005'}
  const contract=validatedQuote(last,mark,tick,now)
  assert.ok(freshQuote({quote:contract},now));assert.equal(freshQuote({quote:contract},now+quoteMaxAge),null)
  assert.throws(()=>validatedQuote(last,mark,tick,now+quoteMaxAge))
  let metadata=0
  const client=futuresClient(async(url)=>{
    if(url.includes('premiumIndex'))return Response.json([mark])
    if(url.includes('ticker/price'))return Response.json([last])
    metadata++
    return Response.json({symbols:[{symbol,contractType:'PERPETUAL',status:'TRADING',quoteAsset:'USDT',filters:[{filterType:'PRICE_FILTER',tickSize:tick}]}]})
  },()=>now)
  assert.equal((await client.load([symbol]))[symbol].quote.markPrice,103)
  await client.load([symbol]);assert.equal(metadata,1)
  const restricted=futuresClient(async()=>new Response('',{status:451}),()=>now)
  await withFutures({async load(receive){receive(symbol,{data:{price:99}})}},restricted,[symbol]).load((name,row)=>{
    assert.equal(row.data.price,99);assert.equal(row.quote,undefined);assert.match(row.quoteError,/451/)
  })
})
test('running grid checks recorded side, boundaries and manual PNL only',()=>{
  const monitoring=monitorGrid({state:'STRONG_TREND',metrics:{fast:2,slow:3,df:-1,ds:-1},
    quote,previousFunding:.0001,record:{direction:'LONG',stopBottom:102.5,stopTop:130,liquidationLow:102.3,pnl:-5,margin:100}})
  assert.equal(monitoring.messages.length,5)
  assert.equal(monitoring.roi,-5)
  assert.equal(monitorGrid({record:{},quote}).pnl,null)
})

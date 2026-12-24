import test from 'node:test'
import assert from 'node:assert/strict'
import {FRAME_MS,GRID_MODES,requestFrames} from '../site/grid-periods.mjs'
import {gridDecision} from '../site/grid-decision.mjs'
import {entryTrigger,intradaySignal,startWatch,reviewWatch} from '../site/grid-intraday.mjs'
import {refreshControl} from '../site/grid-market.mjs'
import {executionReference} from '../site/grid-execution-view.mjs'
import {okxMarketClient} from '../site/okx-market.mjs'
const now=Date.UTC(2026,11,24,3,0,12)
const frame=(id,drift=0)=>Array.from({length:299},(_,i)=>{
  const step=FRAME_MS[id],center=id==='15m'?100+(i-298)*drift:id==='5m'?100+.85*Math.sin(i*.6):100
  return {open:center,close:center,high:center+.17,low:center-.17,end:Math.floor(now/step)*step-(298-i)*step-1}
})
const frames=(dir=1)=>Object.fromEntries(requestFrames(GRID_MODES.intraday).map(id=>[id,frame(id,.04*dir)]))
const rules={tickSize:'0.01',stepSize:'0.001',minQty:.001,minNotional:1}
const quote=p=>({markPrice:p,lastPrice:p,at:now,oldestAt:now,expiresAt:now+120000,funding:.0001,nextFundingAt:now+3600000})
const run=(p=100,dir=1,extra={},opts={})=>gridDecision({baseSymbol:'ETHUSDT',exchangeRules:rules,
  futuresCandles:frames(dir),quote:quote(p),...extra},{now,mode:'intraday',...opts})

test('intraday uses 15m / 5m / 1m, background is 1h and ready avoids a redundant trigger',()=>{
  const d=run()
  assert.deepEqual(requestFrames(d.mode),['5m','15m','1m','1h'])
  assert.equal(d.executionStatus,'ACCOUNT_REVIEW')
  assert.equal(d.referencePlan.executionSettings.trigger.mode,'IMMEDIATE')
  assert.ok(d.referencePlan.recommendation.net>=.2)
  assert.equal(Object.fromEntries(executionReference(d).fields).网格触发,'否')
  assert.ok(d.checklist[0][1].some(x=>x.name==='1H趋势背景'))
})
test('the nearest valid edge is rounded inwards, bounded by ATR; distant prices cannot cause chasing',()=>{
  const d=run(100.2),t=d.referencePlan.executionSettings.trigger,r=d.referencePlan.recommendation
  assert.equal(t.mode,'WAIT_PRICE')
  assert.equal(t.direction,'DOWN')
  assert.ok(t.price<=r.lower+.55*(r.upper-r.lower)&&t.price>r.lower+.3*(r.upper-r.lower))
  assert.equal(t.executable,false)
  const p={lower:90,upper:110,atr:2,entryZone:[.45,.85],tickSize:'0.25',stops:{bottom:88,top:112}}
  const up=entryTrigger(p,98,{waiting:true})
  assert.equal(up.price,99.25)
  assert.equal(up.direction,'UP')
  assert.equal(entryTrigger(p,90,{waiting:true}).mode,'WAIT')
  assert.equal(entryTrigger({...p,entryZone:[.3,.7]},105,{waiting:true}).price,103.75)
})
test('first spike warns, two closed minutes confirm, wick and failed breakout do not confirm',()=>{
  const m=frame('1m'),f=frame('5m')
  assert.equal(intradaySignal(m,f,100.8).warning,true)
  m.at(-1).high=100.9
  assert.equal(intradaySignal(m,f,100).confirmed,false)
  m.at(-1).close=100.6
  assert.equal(intradaySignal(m,f,100.6).confirmed,false)
  Object.assign(m.at(-2),{high:100.9,close:100.7})
  assert.equal(intradaySignal(m,f,100.6).confirmed,true)
  const d=run(100,1,{futuresCandles:{...frames(),'1m':m}})
  assert.equal(d.executionStatus,'SAFETY_PAUSED')
  assert.equal(d.referencePlan.executionSettings.trigger.mode,'WAIT')
  m.at(-1).close=100
  assert.equal(intradaySignal(m,f,100).confirmed,false)
  Object.assign(f.at(-1),{low:97,close:97.5})
  assert.equal(intradaySignal(m,f,100).side,-1)
})
test('old or missing prices, funding, insufficient budget and fallback cannot issue live entries',()=>{
  for(const d of [run(100,1,{quote:{...quote(100),oldestAt:now-45000}}),
    run(100,1,{quote:{...quote(100),funding:NaN}}),run(100,1,{},{preferences:{capital:1}}),
    run(100,1,{quote:null,reference:{...quote(100),candles:frames()}}),
    run(100,1,{futuresCandles:{...frames(),'1m':[]}})]){
    assert.notEqual(d.executionStatus,'ACCOUNT_REVIEW')
    assert.equal(d.referencePlan.executionSettings.trigger.mode,'WAIT')
  }
})
test('a tracked trigger has a fixed timeout and never self-renews, active plan tests original stop first',()=>{
  const waiting=run(100.2),w=startWatch(waiting,now)
  assert.equal(reviewWatch(w,waiting,now+15000).deadline,now+180000)
  const expired=reviewWatch(w,waiting,now+180000)
  assert.equal(expired.closed,true)
  assert.equal(reviewWatch(expired,run(),now+181000),expired)
  assert.match(reviewWatch(w,run(),now+15000).message,/穿过/)
  const active=startWatch(run(),now)
  assert.match(reviewWatch(active,run(active.bottom-.01),now+15000).message,/终止边界/)
  assert.equal(reviewWatch(active,run(100,-1),now+15000).closed,true)
})
test('poll every 15s, reuse closed candles, respect minute boundaries and pause in background',async()=>{
  let clock=now,timer,visible=true
  const loads=[]
  const ctl=refreshControl({client:{retryAt:0,async load(_,opts){loads.push(opts.full)}},
    visible:()=>visible,paint:()=>{},now:()=>clock,atBoundary:60000,grace:5000,pollMs:()=>15000,
    schedule:(run,delay)=>(timer={run,delay}),cancel:()=>{timer=null}})
  ctl.activate(true)
  await timer.run()
  assert.equal(timer.delay,15000)
  for(let i=0;i<3;++i){clock+=timer.delay;await timer.run()}
  assert.equal(timer.delay,8000)
  assert.deepEqual(loads,[true,false,false,false])
  visible=false;ctl.activate(true)
  assert.equal(timer,null)
})
test('OKX intraday obtains 1m candles and refreshes the quote without reloading unchanged candles',async()=>{
  let calls=[]
  const client=okxMarketClient(async input=>{
    const url=new URL(input),instId='ETH-USDT-SWAP',tag=url.searchParams.get('bar')?.toLowerCase()
    if(tag)calls.push(tag)
    const data=tag?frame(tag).reverse().map(b=>[b.end+1-FRAME_MS[tag],b.open,b.high,b.low,b.close,0,0,0,'1']):
      [{instId,ts:now,last:100,markPx:100,fundingRate:'.0001',fundingTime:now+3600000}]
    return Response.json({code:'0',data})
  },()=>now)
  const get=()=>client.swapRows(['ETHUSDT'],{mode:'intraday',full:false})
  const rows=await get()
  assert.equal(rows.ETHUSDT.candles['1m'].length,299)
  assert.equal(rows.ETHUSDT.funding,.0001)
  assert.equal(calls.length,4)
  await get()
  assert.equal(calls.length,4)
})

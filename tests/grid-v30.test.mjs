import assert from 'node:assert/strict'
import test from 'node:test'
import {GRID_MODES,FRAME_MS} from '../site/grid-periods.mjs'
import {gridDecision} from '../site/grid-decision.mjs'
import {refreshControl} from '../site/grid-market.mjs'
import {okxMarketClient} from '../site/okx-market.mjs'
import {executionReference,exitReference} from '../site/grid-execution-view.mjs'
import {fundingProjection} from '../site/grid-funding.mjs'

const start=2000*86400000
const rules={tickSize:'0.01',stepSize:'0.001',minQty:.001,minNotional:1}
const series=(frame,now,center=()=>100)=>Array.from({length:299},(_,i)=>{
  const step=FRAME_MS[frame],p=center(i)
  return {end:Math.floor(now/step)*step-(298-i)*step-1,open:p,close:p,low:p-.2,high:p+.2}
})
const frames=(now,side=0)=>Object.fromEntries(['5m','15m','1h','4h'].map(frame=>
  [frame,series(frame,now,frame==='1h'?i=>100+side*.04*(i-298):()=>100)]))

for(const [side,direction] of [[1,'LONG'],[-1,'SHORT'],[0,'NEUTRAL']])test('short mode keeps correct exits in '+direction,()=>{
  const quote={markPrice:100,lastPrice:100,expiresAt:start+60000,funding:.0004,nextFundingAt:start+3600000}
  const decision=gridDecision({futuresCandles:frames(start,side),quote,exchangeRules:rules},{now:start,mode:'short'})
  assert.equal(decision.referencePlan.recommendation.direction,direction)
  assert.ok(decision.referencePlan.recommendation.count<=40)
  assert.equal(decision.labels.trend,'1H')
  assert.equal(decision.labels.environment,'15m')
  assert.equal(decision.labels.structure,'5m')
  const fields=Object.fromEntries(executionReference(decision).fields)
  assert.match(fields.建议运行周期,/12 小时/)
  assert.equal(fields.止盈止损终止时平仓,'建议开启')
  assert.deepEqual(Object.keys(Object.fromEntries(exitReference(decision).fields)),['PNL 止盈','PNL 止损','ROI 止盈','ROI 止损'])
  if(side===0){assert.ok(fields.停止最高价格&&fields.停止最低价格);assert.equal(fields.止盈价格,undefined)}
  else assert.equal(Number.parseFloat(fields.止盈价格)>Number.parseFloat(fields.止损价格),side>0)
})

test('OKX 5m cache updates only newly closed frames and supports switching back to standard',async()=>{
  let now=start+40000, calls=[]
  const client=okxMarketClient(async input=>{
    const u=new URL(input),id='ETH-USDT-SWAP'
    if(u.pathname.endsWith('/time'))return Response.json({code:'0',data:[{ts:String(now)}]})
    if(u.pathname.endsWith('/mark-price'))return Response.json({code:'0',data:[{instId:id,ts:String(now),markPx:'100'}]})
    if(u.pathname.endsWith('/tickers'))return Response.json({code:'0',data:[{instId:id,ts:String(now),last:'100'}]})
    if(u.pathname.endsWith('/funding-rate'))return Response.json({code:'0',data:[{fundingRate:'0.001',fundingTime:String(now+3600000)}]})
    const frame=u.searchParams.get('bar').toLowerCase(),step=FRAME_MS[frame]
    calls.push(frame)
    return Response.json({code:'0',data:series(frame,now).reverse().map(b=>[
      String(b.end-step+1),b.open,b.high,b.low,b.close,0,0,0,'1'])})
  },()=>now)
  const {'ETHUSDT':ref}=await client.swapRows(['ETHUSDT'],{mode:'short'})
  assert.deepEqual(new Set(calls),new Set(['1h','4h','15m','5m']))
  assert.equal(gridDecision({reference:ref,baseSymbol:'ETHUSDT'},{now,mode:'short'}).marketSource,'OKX 永续')
  now+=300000;calls=[]
  await client.swapRows(['ETHUSDT'],{mode:'short',full:false})
  assert.deepEqual(calls,['5m'])
  calls=[]
  await client.swapRows(['ETHUSDT'],{mode:'standard',full:false})
  assert.deepEqual(calls,[])
  assert.equal(GRID_MODES.short.reverseHours,4)
})

test('short funding uses adverse costs and preserves unknown rates',()=>{
  let result=fundingProjection({funding:-.0002,nextFundingAt:start+3600000,fundingInterval:8*3600000},'币安',
    start,12,8)
  assert.equal(result.periods,2)
  assert.equal(result.reserve,.0004)
  result=fundingProjection(null,'OKX',start,12,8)
  assert.equal(result.rate,null)
})

test('refresh controller follows the selected close interval and passes the mode to the client',async()=>{
  let now=start+31000,mode='short',activeTimer
  const loaded=[]
  const ctl=refreshControl({client:{retryAt:0,async load(_,options){loaded.push(options.mode)}},
    visible:()=>true,paint:()=>{},now:()=>now,atBoundary:()=>FRAME_MS[GRID_MODES[mode].structure],
    grace:()=>GRID_MODES[mode].ingestionGraceMs,loadOptions:()=>({mode}),
    schedule:(run,delay)=>(activeTimer={run,delay}),cancel:()=>{activeTimer=null}})
  ctl.activate(true)
  await activeTimer.run()
  assert.equal(activeTimer.delay,299000)
  mode='standard'
  ctl.switchMode()
  await Promise.resolve()
  assert.deepEqual(loaded,['short','standard'])
  assert.ok(activeTimer.delay>0)
})

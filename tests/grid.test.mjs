import test from 'node:test'
import assert from 'node:assert/strict'
import {classifyGrid,ema,adx,analyze} from '../site/grid-engine.mjs'
import {closed,hour,marketClient,refreshControl} from '../site/grid-market.mjs'
const base={valid:true,fast:10,slow:9,df:1,ds:1,slope:0,history:[10,11,12],previous:'FLAT'}
for(const [state,overrides] of [
  ['BULL_RANGE',{}],['BEAR_RANGE',{slow:11,df:-1,ds:-1}],
  ['SIDEWAYS',{df:0,slope:-0.10}],['WAIT',{df:0,slope:.10000001}],
  ['WAIT',{df:0,history:[18,19,20]}],['WAIT',{history:[23,24,25]}],
  ['STRONG_TREND',{previous:'BEAR',history:[24,25,26]}],
  ['TREND_INVALID',{previous:'BEAR'}],['WAIT',{history:[26,26,27]}],
  ['DATA_INVALID',{ds:NaN}]
]) test(state+JSON.stringify(overrides),()=>assert.equal(classifyGrid({...base,...overrides}).state,state))
test('compound risk reasons',()=>assert.equal(classifyGrid({...base,previous:'BEAR',history:[24,25,26]}).risks.length,2))
test('SMA seed and Wilder reference (Python ta.trend.ADXIndicator)',()=>{
  assert.deepEqual(ema([1,2,3,6],3),[null,null,2,4])
  const bars=Array.from({length:300},(_,i)=>{const close=100+i%9-i%5+i*.17;return {close,high:close+2,low:close-1}})
  const values=adx(bars)
  ;[18.946269266949948,13.476794080992676,12.971658389620858,12.708810894003166].forEach((v,i)=>assert.ok(Math.abs(v-values[[27,40,100,299][i]])<1e-8))
  assert.equal(adx(Array(300).fill({high:5,low:5,close:5})).at(-1),0)
  assert.throws(()=>analyze([],[]))
})
const rows=(step,start=0)=>Array.from({length:300},(_,i)=>{const t=start+i*step;return [t,'2','3','1','2',0,t+step-1]})
test('closed bars, aligned cutoff, gap, duplicate, disorder, freshness and OHLC',()=>{
  const cutoff=1200*hour+hour/2
  for (const step of [hour,4*hour]) {
    const data=rows(step,1200*hour-299*step)
    assert.equal(closed(data,step,cutoff).at(-1).end,1200*hour-1)
    for(const invalid of [data.slice(0,10),data.slice(0,-4),data.toReversed(),[...data,data.at(-1)],data.toSpliced(22,1),data.with(2,[...data[2].slice(0,2),0,...data[2].slice(3)])])
      assert.throws(()=>closed(invalid,step,cutoff))
  }
})
test('shared cutoff, isolated failures and Retry-After',async()=>{
  const now=1200*hour,received={},urls=[]
  const client=marketClient(async url=>{
    urls.push(url)
    if(url.endsWith('/time'))return Response.json({serverTime:now})
    const p=new URL(url).searchParams
    assert.equal(+p.get('endTime'),now)
    if(p.get('symbol')==='ETHUSDT')return new Response('',{status:429,headers:{'Retry-After':'10'}})
    const step=p.get('interval')==='1h'?hour:4*hour
    return Response.json(rows(step,now-300*step))
  },()=>now)
  await client.load((k,v)=>received[k]=v)
  assert.ok(received.BTCUSDT.data)
  assert.match(received.ETHUSDT.error,/429/)
  assert.equal(client.retryAt,now+10000)
  await assert.rejects(client.load(()=>{}))
  assert.equal(urls.length,5)
})
test('timeout signal aborts fetch',async()=>{
  const client=marketClient((url,{signal})=>new Promise((resolve,reject)=>{signal.onabort=()=>reject(signal.reason)}),Date.now,10)
  const keepAlive=setTimeout(()=>{},1000)
  try{await assert.rejects(client.load(()=>{}),{name:'TimeoutError'})}finally{clearTimeout(keepAlive)}
})
test('timer lifecycle, manual deduplication and historical fallback',async()=>{
  let visible=true,clock=1e10,timer,pending,rowsSeen,calls=0
  const client={retryAt:0,load(cb){calls++;return new Promise(r=>{pending=()=>{cb('BTCUSDT',calls===1?{data:{price:1},at:clock}:{error:'offline'});r()}})}}
  const ctl=refreshControl({client,visible:()=>visible,now:()=>clock,paint:r=>rowsSeen=r,
    schedule:(fn,delay)=>(timer={fn,delay}),cancel:()=>timer=null})
  ctl.activate(true);assert.equal(timer.delay,0)
  const first=timer.fn();await ctl.refresh();assert.equal(calls,1);pending();await first
  assert.equal(timer.delay,1800000)
  visible=false;ctl.activate(true);assert.equal(timer,null)
  visible=true;clock+=1800001;ctl.activate(true);assert.equal(timer.delay,0)
  const second=timer.fn();pending();await second
  assert.equal(rowsSeen.BTCUSDT.error,'offline');assert.equal(rowsSeen.BTCUSDT.data.price,1)
  ctl.activate(false);assert.equal(timer,null)
})
test('closed 15m refresh preserves the 30m full-fetch schedule',async()=>{
  const quarter=hour/4
  let clock=20*hour+90000,timer
  const calls=[]
  const ctl=refreshControl({client:{retryAt:0,async load(_,options){calls.push(options.full)}},
    visible:()=>true,now:()=>clock,paint:()=>{},
    schedule:(fn,delay)=>(timer={fn,delay}),cancel:()=>timer=null,atBoundary:quarter})
  ctl.activate(true)
  await timer.fn()
  assert.equal(timer.delay,quarter)
  clock+=quarter
  await timer.fn()
  assert.equal(timer.delay,quarter)
  clock+=quarter
  await timer.fn()
  assert.deepEqual(calls,[true,false,true])
  await ctl.refresh()
  assert.deepEqual(calls,[true,false,true,true])
})

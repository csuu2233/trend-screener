import assert from 'node:assert/strict'
import test from 'node:test'
import {gridDecision} from '../site/grid-decision.mjs'
import {reversalSignals} from '../site/grid-reversal.mjs'

const q=900000
const tail=[100,99.95,100.05,100,98,96,94,94.3,94.45,94.8,94.6,94.55,94.65,95.15,95.2,94.1,93.8]
function fixture(side=1) {
  const values=[...Array.from({length:320*16},(_,i)=>100+.9*Math.sin(i*Math.PI/4)),...tail]
  const bars=values.map((p,i)=>{
    const close=side===1?p:200-p
    return {end:(i+1)*q-1,open:close,close,low:close-.01,high:close+.01}
  })
  const roll=(size,portion)=>Array.from({length:Math.floor(portion.length/size)},(_,i)=>{
    const b=portion.slice(i*size,(i+1)*size)
    return {end:b.at(-1).end,open:b[0].open,close:b.at(-1).close,high:Math.max(...b.map(x=>x.high)),low:Math.min(...b.map(x=>x.low))}
  })
  return n=>{
    const selected=bars.slice(0,320*16+n)
    return {h:roll(4,selected).slice(-300),f:roll(16,selected).slice(-300),q:selected.slice(-300)}
  }
}
function rowAt(side,n) {
  const {h,f,q}=fixture(side)(n)
  const now=q.at(-1).end+1
  return {now,row:{quote:{markPrice:q.at(-1).close,expiresAt:now+10000},
    exchangeRules:{tickSize:'0.01',stepSize:'0.01',minQty:.01,minNotional:1},
    futuresBars1h:h,futuresBars4h:f,futuresBars15m:q}}
}
for(const side of [1,-1])test('shock, closed-pivot confirmation and exit · '+side,()=>{
  const wait=side===1?'等待超跌企稳':'等待超涨受阻'
  for(const n of [9,12,13]) {
    const {row,now}=rowAt(side,n)
    const d=gridDecision(row,{now})
    assert.equal(d.action,wait)
    assert.equal(d.plan,null)
    if(n===12)assert.equal(reversalSignals(row.futuresBars1h,row.futuresBars15m).observation.level,undefined)
  }
  const {row,now}=rowAt(side,14)
  const d=gridDecision(row,{now})
  assert.equal(d.action,side===1?'逆势反弹做多网格':'逆势回落做空网格')
  assert.equal(d.signal.confirmed.at,now-1)
  assert.equal(d.plan.recommendation.direction,side===1?'LONG':'SHORT')
  assert.equal(d.plan.riskEstimate.capital,90)
  assert.equal(d.plan.riskEstimate.budget,7.5)
  assert.ok(d.plan.recommendation.leverage<=2)
  assert.equal(d.checklist[1][1].find(x=>x.name==='15m结构突破').status,'PASS')
  const broken=rowAt(side,16)
  assert.match(gridDecision(broken.row,{now:broken.now}).next,/复核退出/)
})
test('funds and data safety never fall back to chasing the opposite grid',()=>{
  const {row,now}=rowAt(1,14)
  const low=gridDecision(row,{now,preferences:{capital:3}})
  assert.equal(low.action,'行情或账户条件待核验')
  assert.equal(low.plan.riskEstimate.passed,false)
  assert.equal(low.plan.executionSettings.trigger.executable,false)
  assert.equal(low.checklist[2][1].find(x=>x.name==='投入保证金').status,'FAIL')
  for(const broken of [{...row,exchangeRules:null},{...row,futuresBars15m:null},
    {...row,quote:{...row.quote,expiresAt:now}}]) {
    const d=gridDecision(broken,{now})
    assert.equal(d.action,'行情或账户条件待核验')
    assert.equal(d.plan,null)
  }
})

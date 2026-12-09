import assert from 'node:assert/strict'
import test from 'node:test'
import {gridDecision} from '../site/grid-decision.mjs'
import {generateTheoreticalGrid} from '../site/grid-theoretical-plan.mjs'
import {executionReference} from '../site/grid-execution-view.mjs'
import {roundToTick} from '../site/grid-risk.mjs'

const now=1800*86400000
const rules={tickSize:'0.10',stepSize:'0.001',minQty:.001,minNotional:50}
const rulesEntry={rules,source:'币安永续已核验快照'}
const series=(step,center,width)=>Array.from({length:250},(_,i)=>{
  const p=center(i)
  return {end:now-(250-i-1)*step-1,open:p,close:p,low:p-width,high:p+width}
})
const layer=(step,width=0)=>series(step,()=>100,width)
const okx=(width=0)=>({baseSymbol:'BTCUSDT',quoteError:'HTTP 451',reference:{
  instId:'BTC-USDT-SWAP',markPrice:100,lastPrice:100,expiresAt:now+60000,
  quarterly:layer(900000,width),hourly:layer(3600000,width),fourHour:layer(14400000,width)
}})

test('flat price and zero ATR still yield complete, tick-aligned neutral theory',()=>{
  const decision=gridDecision(okx(),{now,rulesEntry})
  assert.equal(decision.planTier,'THEORETICAL')
  assert.equal(decision.riskLevel,'HIGH')
  const p=decision.referencePlan.recommendation
  const result=executionReference(decision)
  assert.equal(result.tier,'理论降级方案')
  assert.match(result.text,/基于OKX行情计算的币安参考参数/)
  for(const n of [p.lower,p.upper,p.stops.bottom,p.stops.top,decision.referencePlan.executionSettings.trigger.price])
    assert.equal(roundToTick(n,rules.tickSize),n)
  assert.equal(p.direction,'NEUTRAL')
  assert.ok(p.stops.bottom<p.lower&&p.upper<p.stops.top)
  assert.ok(Number.isInteger(p.count)&&p.count>=4)
  assert.equal(p.orderQty,null)
  assert.ok(result.riskFields.some(([name,value])=>name==='单格净收益'&&value.endsWith('%')))
})

test('theory remains directional and keeps stop and take on correct sides',()=>{
  for(const [state,direction] of [['BULL_RANGE','LONG'],['BEAR_RANGE','SHORT']]){
    const plan=generateTheoreticalGrid({state,marketData:{kind:'PERPETUAL',markPrice:100,hourly:layer(3600000,.5)},
      levels:{support:95,resistance:105},targetRules:rules,currency:'USDC'})
    assert.equal(plan.recommendation.direction,direction)
    const fields=Object.fromEntries(plan.executionSettings.variants.PRICE.fields)
    assert.equal(fields.止损<fields.止盈,direction==='LONG')
    assert.equal(plan.executionSettings.trigger.executable,false)
  }
})

test('public live price with missing K-lines yields theory while unknown specifications leave size unknown',()=>{
  const decision=gridDecision({reference:{markPrice:100,expiresAt:now+60000}},{now})
  assert.equal(decision.planTier,'THEORETICAL')
  assert.equal(decision.riskRating,'高风险')
  assert.equal(decision.referencePlan.riskEstimate.stressLoss,null)
  assert.equal(decision.referencePlan.recommendation.orderQty,null)
  assert.match(decision.next,/部分周期K线缺失/)
  assert.match(executionReference(decision).text,/精度及资金待核验/)
})

test('extreme capital shortfall keeps prices without a suggested order quantity',()=>{
  const decision=gridDecision(okx(1),{now,rulesEntry,preferences:{capital:1,maxLossPct:.1}})
  assert.ok(decision.referencePlan)
  assert.equal(decision.riskRating,'极高风险')
  assert.equal(decision.startupAdvice,'不建议立即启动')
  const details=Object.fromEntries(executionReference(decision).riskFields)
  assert.match(details.每格订单数量,/暂不建议数量/)
  assert.ok(Number.parseFloat(details.估算最大压力损失)>0)
})

test('trend conflict with valid prices preserves one neutral reference',()=>{
  const row=okx(1)
  row.reference.fourHour=series(14400000,i=>i<249?100+i*.015:102.735,1)
  const decision=gridDecision(row,{now,rulesEntry})
  assert.equal(decision.regime,'等待确认')
  assert.equal(decision.referencePlan.recommendation.direction,'NEUTRAL')
  assert.equal(decision.startupAdvice,'不建议立即启动')
})

test('no verified price or undependable candles cannot generate a new plan',()=>{
  const row=okx()
  row.reference.expiresAt=now
  row.reference.quarterly.at(-1).close=999
  row.reference.hourly.at(-1).close=999
  row.reference.fourHour.at(-1).close=999
  const decision=gridDecision(row,{now,rulesEntry})
  assert.equal(decision.referencePlan,null)
  assert.equal(executionReference(decision),null)
  assert.match(decision.next,/缺少可核验/)
})

test('a low-profit candidate is retained as a reference while the standard algorithm rejects it',()=>{
  const row=okx(.05)
  row.reference.hourly=series(3600000,i=>100+.24*Math.sin(i*Math.PI/4),.05)
  row.reference.fourHour.at(-6).low=99.5
  row.reference.fourHour.at(-6).high=100.5
  const decision=gridDecision(row,{now})
  assert.ok(decision.referencePlan)
  assert.equal(decision.planTier,'RISK_REFERENCE')
  assert.ok(decision.referencePlan.recommendation.net<.2)
  assert.equal(decision.startupAdvice,'不建议立即启动')
  assert.ok(decision.checklist.flatMap(([,items])=>items).some(item=>item.name==='网格利润'&&item.status==='FAIL'))
})

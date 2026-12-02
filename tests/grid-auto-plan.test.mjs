import test from 'node:test'
import assert from 'node:assert/strict'
import {generateAutoPlan} from '../site/grid-auto-plan.mjs'
import {recommendationFields} from '../site/grid-execution-view.mjs'

const bars=Array.from({length:250},(_,i)=>{
  const close=100+8*Math.sin(i*Math.PI/12)
  return {close,low:close-1,high:close+1}
})
const rules={tickSize:'0.01',stepSize:'0.001',minQty:.001,minNotional:1}
const fixture={futuresBars1h:bars,futuresBars4h:bars,exchangeRules:rules,
  quote:{markPrice:100,lastPrice:106},spotBars:{hourly:bars,fourHour:bars,rules}}
const plan=(state='BULL_RANGE',options={})=>generateAutoPlan({...fixture,state,...options})
for (const [state,side] of [['BULL_RANGE','LONG'],['BEAR_RANGE','SHORT'],['SIDEWAYS','NEUTRAL']])
  test('automatic '+side+' without account inputs',()=>{
    const p=plan(state)
    assert.equal(p.recommendation.direction,side)
    assert.equal(p.launchStatus,'READY_FOR_REVIEW')
    assert.equal(p.accountVerification,'待币安复核')
    assert.equal(p.executionSettings.mode,'PRICE')
    assert.equal(p.executionSettings.trigger.mode,'IMMEDIATE')
    assert.ok(p.riskEstimate.stressLoss<=15)
    assert.ok(p.recommendation.count>=4)
    const [top,bottom]=p.executionSettings.variants.PRICE.fields
    assert.equal(top[1]>bottom[1],side!=='SHORT')
  })
test('price source, observation trigger and three stop modes',()=>{
  const p=plan('BULL_RANGE',{preferences:{triggerType:'LATEST_PRICE',stopMode:'PNL',stopType:'LATEST_PRICE'}})
  assert.equal(p.launchStatus,'WAIT_PRICE')
  assert.equal(p.executionSettings.trigger.priceType,'LATEST_PRICE')
  assert.equal(p.executionSettings.trigger.direction,'DOWN')
  assert.ok(p.executionSettings.trigger.price>p.recommendation.lower)
  assert.equal(p.executionSettings.mode,'PNL')
  assert.equal(p.executionSettings.stopType,'LATEST_PRICE')
  assert.deepEqual(p.executionSettings.variants.PNL.fields,[['止盈',22.5],['止损',15]])
  assert.deepEqual(p.executionSettings.variants.ROI.fields,[['止盈',7.5],['止损',5]])
})
test('spot-only candidate, capital updates, minimum-order rejection, strong trend and stale data',()=>{
  const fallback=plan('BULL_RANGE',{quote:null})
  assert.equal(fallback.dataStatus,'SPOT_REFERENCE')
  assert.equal(fallback.executionSettings.trigger.executable,false)
  assert.ok(fallback.recommendation.orderQty)
  const bigger=plan('BULL_RANGE',{preferences:{capital:600}})
  assert.equal(bigger.riskEstimate.budget,30)
  assert.ok(bigger.recommendation.investment>fallback.recommendation.investment)
  const small=plan('BULL_RANGE',{preferences:{capital:1}})
  assert.equal(small.launchStatus,'RISK_REJECTED')
  assert.ok(small.recommendation)
  assert.ok(!small.executionSettings.trigger.executable)
  assert.equal(plan('STRONG_TREND').launchStatus,'WAIT_MARKET')
  assert.equal(plan('DATA_INVALID').launchStatus,'DATA_INVALID')
})
test('provided account minimum and liquidation values can reject delivery',()=>{
  const p=plan('BULL_RANGE',{account:{minimum:900,low:98,feePct:.02}})
  assert.equal(p.launchStatus,'RISK_REJECTED')
  assert.ok(p.recommendation)
  assert.ok(!p.executionSettings.trigger.executable)
})

test('compact card compares spacing modes and omits blocked or irrelevant fields',()=>{
  const larger=bars.map(b=>{const close=100+(b.close-100)*1.5;return {close,low:close-1,high:close+1}})
  const neutral=plan('SIDEWAYS',{futuresBars1h:larger,futuresBars4h:larger})
  const fields=Object.fromEntries(recommendationFields(neutral))
  assert.equal(fields.网格模式,'等差')
  assert.equal(Object.fromEntries(recommendationFields(plan())).网格模式,'等比')
  assert.ok(fields.停止最低价格&&fields.停止最高价格)
  assert.equal(fields.止盈价格,undefined)
  assert.equal(fields.触发价格,undefined)
  const waiting=Object.fromEntries(recommendationFields(plan('BULL_RANGE',{quote:{markPrice:106,lastPrice:100}})))
  assert.equal(waiting.网格触发,'是')
  assert.ok(waiting.触发价格)
  for(const blocked of [plan('STRONG_TREND'),plan('DATA_INVALID'),plan('BULL_RANGE',{preferences:{minRangeATR:1000}})])
    assert.equal(recommendationFields(blocked),null)
})

test('funding risk rejection keeps the candidate and its price trigger separate',()=>{
  const lowBudget=plan('BULL_RANGE',{quote:{markPrice:106,lastPrice:100},preferences:{maxLossPct:.01}})
  assert.equal(lowBudget.launchStatus,'RISK_REJECTED')
  assert.equal(lowBudget.marketSuitable,true)
  assert.equal(lowBudget.executionSettings.trigger.executable,false)
  const risk=lowBudget.riskEstimate
  assert.ok(risk.minimumInvestment<=risk.capital)
  assert.ok(risk.stressLoss>risk.budget)
  assert.deepEqual(risk.failures,['估算压力损失高于当前风险预算'])
  const fields=Object.fromEntries(recommendationFields(lowBudget))
  assert.equal(fields.网格触发,'是')
  assert.ok(fields.触发价格&&fields.止盈价格&&fields.止损价格)
  const lowCapital=plan('BULL_RANGE',{preferences:{capital:.01}})
  assert.ok(lowCapital.riskEstimate.minimumInvestment>lowCapital.riskEstimate.capital)
  assert.ok(lowCapital.riskEstimate.failures.includes('估算最低投入金额高于当前实验本金'))
  assert.equal(Object.fromEntries(recommendationFields(lowCapital)).网格触发,'否')
})

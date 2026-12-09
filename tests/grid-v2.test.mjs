import assert from 'node:assert/strict'
import test from 'node:test'
import {gridDecision} from '../site/grid-decision.mjs'
import {executionReference} from '../site/grid-execution-view.mjs'
import {reversalSignals,reversalRange} from '../site/grid-reversal.mjs'

const q=900000
const tail=[100,99.95,100.05,100,98,96,94,94.3,94.45,94.8,94.6,94.55,94.65,95.15,95.2,94.1,93.8]
function fixture(side=1,extra=[]) {
  const values=[...Array.from({length:320*16},(_,i)=>100+.9*Math.sin(i*Math.PI/4)),...tail,...extra]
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
  for(const n of [9,12,13]) {
    const {row,now}=rowAt(side,n)
    const d=gridDecision(row,{now})
    assert.ok(d.referencePlan)
    assert.equal(d.strategy,'顺势')
    assert.equal(d.startupAdvice,'不建议立即启动')
    assert.ok(['HIGH','EXTREME'].includes(d.riskLevel))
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
  const ended=gridDecision(broken.row,{now:broken.now})
  assert.ok(ended.ended?.endedAt)
  assert.doesNotMatch(ended.next,/复核退出/)
})
test('funds and data safety never fall back to chasing the opposite grid',()=>{
  const {row,now}=rowAt(1,14)
  const low=gridDecision(row,{now,preferences:{capital:3}})
  assert.equal(low.action,'行情或账户条件待核验')
  assert.equal(low.plan.riskEstimate.passed,false)
  assert.equal(low.plan.executionSettings.trigger.executable,false)
  assert.equal(low.checklist[2][1].find(x=>x.name==='投入保证金').status,'FAIL')
  const theoretical=gridDecision({...row,exchangeRules:null},{now})
  assert.equal(theoretical.executionStatus,'RULES_UNVERIFIED')
  assert.ok(theoretical.plan.recommendation.theoretical)
  for(const broken of [{...row,futuresBars15m:null},
    {...row,quote:{...row.quote,expiresAt:now}}]) {
    const d=gridDecision(broken,{now})
    assert.ok(d.referencePlan)
    assert.equal(d.startupAdvice,'不建议立即启动')
  }
})

function backup(side,symbol) {
  const {row,now}=rowAt(side,14)
  const reference={hourly:row.futuresBars1h,fourHour:row.futuresBars4h,quarterly:row.futuresBars15m,
    markPrice:row.quote.markPrice,lastPrice:row.quote.markPrice,expiresAt:row.quote.expiresAt}
  const rulesEntry={source:'币安永续已核验快照',rules:row.exchangeRules}
  return {row:{baseSymbol:symbol,quoteError:'451',reference},now,rulesEntry}
}
for(const [side,symbol,target] of [[1,'BTCUSDT','BTCUSDC'],[-1,'ETHUSDT','ETHUSDT']]) {
  test('OKX creates Binance trend and reversal reference parameters for '+target,()=>{
    const {row,now,rulesEntry}=backup(side,symbol)
    const reversal=gridDecision(row,{now,targetSymbol:target,rulesEntry})
    assert.equal(reversal.targetExchange,'Binance')
    assert.equal(reversal.targetSymbol,target)
    assert.equal(reversal.marketSource,'OKX 永续')
    assert.equal(reversal.strategy,'逆势')
    assert.equal(reversal.executionStatus,'REFERENCE_ONLY')
    assert.equal(reversal.plan.executionSettings.trigger.executable,false)
    assert.equal(reversal.plan.riskEstimate.budget,7.5)
    assert.ok(reversal.checklist.flatMap(([,checks])=>checks).some(c=>c.name==='币安目标标记价'&&c.status==='UNKNOWN'))
    for(const label of ['最低价格','最高价格','网格数量','估算保证金','建议杠杆','估算最大压力损失'])
      assert.match(executionReference(reversal).text,new RegExp(label))
    assert.match(executionReference(reversal).text,/基于OKX行情计算的币安参考参数/)
    assert.match(executionReference(reversal).text,new RegExp(target))

    const sideways={...row.reference,
      hourly:row.reference.hourly.map((b,i)=>{
        const close=100+.25*Math.sin(i*Math.PI/4)
        return {...b,open:close,close,high:close+1,low:close-1}
      }),
      fourHour:row.reference.fourHour.map(b=>({...b,open:100,close:100,high:101,low:99})),
      quarterly:row.reference.quarterly.map(b=>({...b,open:100,close:100,high:100.1,low:99.9})),
      markPrice:100,lastPrice:100
    }
    // Widen the older 4H structure so the original minimum range/ATR requirement is met.
    sideways.fourHour.at(-6).low=94
    sideways.fourHour.at(-6).high=106
    const trend=gridDecision({...row,reference:sideways},{now,targetSymbol:target,rulesEntry})
    assert.equal(trend.strategy,'顺势')
    assert.equal(trend.plan?.recommendation.direction,'NEUTRAL')
    assert.equal(trend.executionStatus,'REFERENCE_ONLY')
  })
}

test('manual Binance mark rechecks the existing range and flags material difference',()=>{
  const {row,now,rulesEntry}=backup(1,'BTCUSDT')
  const baseline=gridDecision(row,{now,rulesEntry})
  const manualMark={symbol:'BTCUSDT',price:110,expiresAt:now+1000}
  const checked=gridDecision(row,{now,rulesEntry,manualMark})
  assert.equal(checked.executionStatus,'REASSESS_REQUIRED')
  assert.equal(checked.targetPrice,110)
  assert.equal(checked.price,row.reference.markPrice)
  assert.ok(checked.priceDiff>.1)
  assert.equal(checked.review.inside,false)
  assert.equal(checked.review.boundaryReady,false)
  assert.ok(checked.review.stressLoss>baseline.plan.riskEstimate.stressLoss)
  assert.equal(checked.plan.executionSettings.trigger.executable,false)
  for(const name of ['lower','upper','stops'])assert.deepEqual(checked.plan.recommendation[name],baseline.plan.recommendation[name])
  assert.match(executionReference(checked).text,/目标标记价复核未通过/)
  const unrelated=gridDecision(row,{now,rulesEntry,targetSymbol:'BTCUSDC',manualMark})
  assert.equal(unrelated.targetPrice,null)
})

test('failed refresh suppresses a previously valid candidate',()=>{
  const {row,now,rulesEntry}=backup(1,'BTCUSDT')
  const prior=gridDecision(row,{now,rulesEntry})
  assert.ok(prior.plan)
  const failed=gridDecision({...row,error:'行情刷新失败'},{now,rulesEntry})
  assert.equal(failed.plan,null)
  assert.equal(executionReference(failed),null)
})

function directionalMarket(side,accelerating) {
  const now=320*16*q
  const bars=(step,build)=>Array.from({length:300},(_,i)=>{
    const [close,width]=build(i)
    return {end:now-(299-i)*step-1,open:close,close,low:close-width,high:close+width}
  })
  const hourly=bars(4*q,i=>[100+.2*Math.sin(i*Math.PI/4)+(i===299?side*1.5:0)+
    (accelerating&&i>=294?side*.35*(i-293)**2:0),1])
  const fourHour=bars(16*q,i=>[100+side*(i-299)*.035,i===294?6:1])
  const quarterly=bars(q,i=>[100+.05*Math.sin(i),.1])
  const reference={hourly,fourHour,quarterly,markPrice:side===1?105:95,lastPrice:100,expiresAt:now+10000}
  const rulesEntry={source:'币安永续快照',rules:{tickSize:'0.01',stepSize:'0.01',minQty:.01,minNotional:1}}
  return {row:{baseSymbol:'BTCUSDT',reference},now,rulesEntry}
}
for(const side of [1,-1]) {
  test('directional extreme keeps full trend reference with a waiting trigger · '+side,()=>{
    const {row,now,rulesEntry}=directionalMarket(side,false)
    const decision=gridDecision(row,{now,rulesEntry})
    assert.equal(decision.over,side===1?'超涨':'超跌')
    assert.equal(decision.action,side===1?'等待回调做多':'等待反弹做空')
    assert.equal(decision.entryStatus,'WAIT_PRICE')
    assert.equal(decision.referencePlan.executionSettings.trigger.mode,'WAIT_PRICE')
    assert.ok(executionReference(decision).fields.some(([name])=>name==='触发价格'))
    assert.match(decision.next,/15m结构/)
  })

  test('accelerating market retains no opposite launch even with an active warning · '+side,()=>{
    const {row,now,rulesEntry}=directionalMarket(side,true)
    const decision=gridDecision(row,{now,rulesEntry})
    assert.equal(decision.regime,side===1?'强势上涨':'强势下跌')
    assert.equal(decision.over,side===1?'超涨':'超跌')
    assert.equal(decision.finalDecision.priority,'P0')
    assert.equal(decision.referencePlan.recommendation.direction,side===1?'LONG':'SHORT')
    assert.equal(decision.riskLevel,'EXTREME')
    assert.equal(decision.startupAdvice,'不建议立即启动')
    assert.match(decision.next,/强度回落/)
  })
}
test('a new reversal event does not inherit an old exit instruction',()=>{
  const {h,q:quarterly}=fixture(1,[89,86,82,81,80])(22)
  const s=reversalSignals(h,quarterly)
  assert.ok(s.event)
  assert.ok(s.completed)
  assert.notEqual(s.event.id,s.completed.id)
  assert.ok(s.completed.endedAt>s.completed.startedAt)
  assert.ok(s.event.startedAt>=s.completed.endedAt)
})

test('a confirmed structure without an unreached target does not fabricate a reversal range',()=>{
  const event={side:1,extreme:94,confirmed:{level:95,atr:.5,target:undefined}}
  assert.equal(reversalRange({event}),null)
})

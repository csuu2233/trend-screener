import assert from 'node:assert/strict'
import test from 'node:test'
import {gridDecision} from '../site/grid-decision.mjs'
import {executionReference} from '../site/grid-execution-view.mjs'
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
  const theoretical=gridDecision({...row,exchangeRules:null},{now})
  assert.equal(theoretical.executionStatus,'RULES_UNVERIFIED')
  assert.ok(theoretical.plan.recommendation.theoretical)
  for(const broken of [{...row,futuresBars15m:null},
    {...row,quote:{...row.quote,expiresAt:now}}]) {
    const d=gridDecision(broken,{now})
    assert.equal(d.action,'行情或账户条件待核验')
    assert.equal(d.plan,null)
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
    assert.match(executionReference(reversal).text,/基于OKX永续行情计算 · 币安网格参考参数/)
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

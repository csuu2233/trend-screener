import assert from 'node:assert/strict'
import test from 'node:test'
import {selectGridStrategy,reversalPayoff} from '../site/grid-strategy-selector.mjs'

const candidate=(entryReady=true,riskPassed=true)=>({reference:{},entryReady,riskPassed,reason:'等待顺势价格'})
const decide=(overrides={})=>selectGridStrategy({
  marketState:'BULL_RANGE',trendPlan:candidate(),reversalPlan:null,reversalSignal:{side:-1},
  marketRisk:{reason:null},...overrides
})

for(const [marketState,side] of [['BULL_RANGE',-1],['BEAR_RANGE',1]]) {
  test('a stretched market retains the trend preparation with an unconfirmed opposite warning: '+marketState,()=>{
    const decision=decide({marketState,trendPlan:candidate(false),reversalSignal:{side}})
    assert.deepEqual([decision.main,decision.priority,decision.entryStatus],['trend','P3','WAIT_PRICE'])
  })
}

test('unconfirmed warnings do not preempt a ready trend',()=>{
  assert.equal(decide({reversalPlan:candidate()}).priority,'P1')
  assert.equal(decide({trendPlan:null,reversalPlan:null}).main,null)
})

test('a confirmed reversal fills in only when trend entry is unavailable',()=>{
  const reversalSignal={side:-1,confirmed:{at:1}}
  assert.equal(decide({reversalSignal,reversalPlan:candidate()}).main,'trend')
  assert.equal(decide({trendPlan:candidate(false),reversalSignal,reversalPlan:candidate()}).priority,'P2')
  assert.equal(decide({trendPlan:candidate(false),reversalSignal,reversalPlan:candidate(false)}).priority,'P3')
})

test('strong trends, persistent shocks and capital failures stop execution',()=>{
  for(const marketState of ['STRONG_BULL','STRONG_BEAR'])
    assert.equal(decide({marketState,marketRisk:{reason:'持续强趋势'},reversalPlan:candidate()}).priority,'P0')
  assert.equal(decide({marketRisk:{reason:'连续异常'}}).entryStatus,'PAUSED')
  const bad=decide({trendPlan:candidate(true,false),reversalPlan:candidate(true,false),reversalSignal:{confirmed:{}}})
  assert.equal(bad.priority,'P0')
  assert.equal(bad.entryStatus,'RISK_BLOCKED')
})

test('profit-space check mirrors the directional stop and target and rejects reached targets',()=>{
  const recommendation={direction:'LONG',stops:{bottom:90,top:115}}
  assert.equal(reversalPayoff({recommendation},100),1.5)
  assert.ok(reversalPayoff({recommendation},110)<1.5)
  assert.equal(reversalPayoff({recommendation},115),0)
  recommendation.direction='SHORT'
  assert.equal(reversalPayoff({recommendation},105),1.5)
  assert.equal(reversalPayoff(null,100),null)
})

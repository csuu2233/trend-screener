export const GRID_SELECTION=Object.freeze({minReversalPayoff:1.5,sustainedShockBars:2,rangeBottom:.20,rangeTop:.80})

export function reversalPayoff(plan,price) {
  const p=plan?.recommendation
  if(!p||!Number.isFinite(price)||p.direction==='NEUTRAL')return null
  const long=p.direction==='LONG'
  const reward=long?p.stops.top-price:price-p.stops.bottom
  const loss=long?price-p.stops.bottom:p.stops.top-price
  return loss>0?Math.max(0,reward)/loss:0
}

export function selectGridStrategy({marketState,trendPlan,reversalPlan,reversalSignal,marketRisk}) {
  const trend=trendPlan?.reference, reversal=reversalPlan?.reference
  const paused=marketRisk.reason
  if(paused)return {priority:'P0',main:trend?'trend':null,
    entryStatus:'PAUSED',reason:paused}
  if(trendPlan?.entryReady&&trendPlan.riskPassed===true)
    return {priority:'P1',main:'trend',entryStatus:'READY',reason:'顺势环境、入场位置及估算资金条件通过。'}
  if(reversalSignal?.confirmed&&reversalPlan?.entryReady&&reversalPlan.riskPassed===true&&
      !['STRONG_BULL','STRONG_BEAR','STRONG_TREND'].includes(marketState))
    return {priority:'P2',main:'reversal',entryStatus:'READY',reason:'顺势暂不适合入场，15m逆势结构、收益空间及资金条件通过。'}
  if(trendPlan?.riskPassed===false||reversalPlan?.riskPassed===false&&!trend) {
    return {priority:'P0',main:trend?'trend':reversal?'reversal':null,entryStatus:'RISK_BLOCKED',
      reason:'当前候选的估算资金风险未通过，暂停启动。'}
  }
  if(trend)return {priority:'P3',main:'trend',entryStatus:trendPlan.entryReady?'VERIFY_RISK':'WAIT_PRICE',
    reason:trendPlan.entryReady?'顺势结构成立，等待币安交易规格及资金风险核验。':trendPlan.reason}
  if(reversal)return {priority:'P4',main:'reversal',entryStatus:reversalPlan.entryReady?'VERIFY_RISK':'WAIT_PRICE',
    reason:reversalPlan.entryReady?'逆势结构与空间已成立，等待币安交易规格及资金风险核验。':reversalPlan.reason}
  return {priority:'P4',main:null,entryStatus:'OBSERVE',reason:(reversalSignal?reversalPlan?.reason:trendPlan?.reason)||'等待有效结构。'}
}

import {DAY,HOUR,OPTION_CONFIG,analyzeTrend} from './option-engine.mjs'
const positive=x=>Number.isFinite(x)&&x>0
export const fresh=(ts,now,c=OPTION_CONFIG)=>Number.isFinite(ts)&&ts<=now+10000&&now-ts<=c.maxQuoteAgeMs
export function premium(contractETH,bid,contracts,c=OPTION_CONFIG) {
  const notional=contracts*contractETH
  const gross=notional*bid, fee=notional*Math.min(c.feeRate,c.feePremiumCap*bid)
  return {gross,fee,net:gross-fee,netPct:100*(gross-fee)/notional}
}
export function coveredContracts(eth,contractETH) {
  return Math.floor(eth/contractETH+Number.EPSILON*(eth/contractETH)*2)
}

export function eventRisk(calendar,now,until) {
  const nearby=(calendar?.events??[]).filter(e=>e.name&&e.source?.startsWith('https://')&&
    Number.isFinite(Date.parse(e.verifiedAt))&&Date.parse(e.verifiedAt)<=now&&
    Date.parse(e.at)>=now&&Date.parse(e.at)<=until)
  const verified=Date.parse(calendar?.verifiedAt)
  const covered=verified<=now&&now<=Date.parse(calendar?.verifiedUntil)&&until<=Date.parse(calendar?.coverageUntil)
  return {nearby,covered}
}

export function recommendCoveredCall(input) {
  const {optionChain=[],indexPrice,indexTime,eventCalendar,serverTime,candleTime=serverTime,config:c=OPTION_CONFIG}=input
  const trend=analyzeTrend({...input,serverTime:candleTime},c)
  const shortEvents=eventRisk(eventCalendar,serverTime,serverTime+c.eventBlackoutHours*HOUR)
  const delta={BULL_RANGE:c.bullishDelta,BEAR_RANGE:c.bearishDelta,SIDEWAYS:c.sidewaysDelta}[trend.state]
  const maxDTE=trend.state==='BULL_RANGE'?c.bullishMaxDTE:c.maxDTE
  const indexValid=positive(indexPrice)&&fresh(indexTime,serverTime,c)
  const spotPrice=input.hourlyBars?.at(-1)?.close
  const minStrike=positive(trend.resistance)&&positive(indexValid?indexPrice:spotPrice)?
    Math.max(indexValid?indexPrice:spotPrice,trend.resistance+c.resistanceBufferATR*trend.atr):null
  const result=(status,reason,more={})=>({status,reason,trend,delta,minDTE:c.minDTE,maxDTE,minStrike,
    event:shortEvents,indexPrice:indexValid?indexPrice:null,...more})
  if(trend.state==='DATA_INVALID')return result('DATA_INVALID','现货已收盘K线不足、过期或指标异常')
  if(!delta)return result('WAIT_TREND',trend.state==='STRONG_BULL'?'4H强势上涨或已突破，暂停新增Call。':
    trend.state==='STRONG_BEAR'?'4H强势下跌或已跌破，等待反弹。':'趋势尚未确认或日线与4H冲突。')
  if(shortEvents.nearby.length)return result('WAIT_EVENT','未来24小时内有已核验重大事件。')
  if(!positive(trend.resistance))return result('WAIT_TREND','尚无可核验的4H上方压力。')
  if(!indexValid||!optionChain.length)return result('DATA_INVALID','OKX指数或期权链不可用，保留趋势参考。')
  if(trend.state==='BEAR_RANGE'&&!(trend.rebound&&indexPrice<trend.resistance&&
      trend.resistance-indexPrice<=c.nearResistanceATR*trend.atr))return result('WAIT_REBOUND','等待1H反弹，且指数接近但未越过4H压力位。')
  if(!positive(trend.hv))return result('DATA_INVALID','HV20无有效正值，无法比较隐含波动率。')
  const calls=optionChain.filter(o=>o.type==='C'&&(o.expiry-serverTime)/DAY>=c.minDTE&&(o.expiry-serverTime)/DAY<=maxDTE)
  if(!calls.length)return result('NO_CONTRACT','期限内没有正常交易的 ETH CM 看涨合约。')
  const expiries=new Map()
  for(const option of optionChain) {
    if(!positive(option.iv)||!positive(option.forward)||!fresh(option.greeksTime,serverTime,c))continue
    const match=expiries.get(option.expiry)
    const distance=Math.abs(option.strike-option.forward)
    if(!match||distance<match.distance||distance===match.distance&&option.strike<match.strike)
      expiries.set(option.expiry,{distance,strike:option.strike,options:[option]})
    else if(option.strike===match.strike) match.options.push(option)
  }
  const ivFor=expiry=>{
    const atm=expiries.get(expiry)?.options
    if(atm?.length)return {atmIV:atm.reduce((n,o)=>n+o.iv,0)/atm.length}
    return {}
  }
  const stats=iv=>({...iv,ratio:iv.atmIV/trend.hv})
  const expected=calls.toSorted((a,b)=>Math.abs((a.expiry-serverTime)/DAY-c.preferredDTE)-Math.abs((b.expiry-serverTime)/DAY-c.preferredDTE))
  const indicative=stats(ivFor(expected.find(o=>expiries.has(o.expiry))?.expiry))
  if(!calls.some(o=>fresh(o.quoteTime,serverTime,c)&&fresh(o.greeksTime,serverTime,c)))
    return result('DATA_INVALID','目标期限内的报价或Greeks已过期。',indicative)
  if(!Number.isFinite(indicative.ratio))return result('DATA_INVALID','目标期限缺少可核验的ATM IV或远期价格。')
  if(!calls.some(o=>ivFor(o.expiry).atmIV/trend.hv>=c.minIVHVRatio))
    return result('WAIT_VOLATILITY','目标期限的ATM IV/HV低于1.0。',indicative)
  const candidates=[]
  let eventExcluded=0
  for(const o of calls) {
    if(!(o.strike>indexPrice&&o.strike>=minStrike&&o.delta>=delta[0]&&o.delta<=delta[1]))continue
    if(!fresh(o.quoteTime,serverTime,c)||!fresh(o.greeksTime,serverTime,c)||
       ![o.bid,o.bidSize,o.ask,o.contractETH,o.iv,o.forward].every(positive)||o.ask<o.bid)continue
    const spread=200*(o.ask-o.bid)/(o.ask+o.bid), contracts=coveredContracts(1,o.contractETH)
    if(!contracts||spread>c.maxSpreadPct)continue
    const gain=premium(o.contractETH,o.bid,contracts,c)
    const volatility=stats(ivFor(o.expiry))
    if(gain.netPct<c.minNetPremiumPct||!(volatility.ratio>=c.minIVHVRatio))continue
    const event=eventRisk(eventCalendar,serverTime,o.expiry)
    if(event.nearby.length){eventExcluded++;continue}
    candidates.push({...o,...volatility,event,spread,contracts,gain,dte:(o.expiry-serverTime)/DAY,
      closeTarget:o.bid*(1-c.takeProfitPct/100)})
  }
  if(!candidates.length)return result(eventExcluded?'WAIT_EVENT':'NO_CONTRACT',
    eventExcluded?'已排除存续期内有重大事件的合约。':'没有同时满足行权价、Delta、波动率、价差和净权利金的Call。',indicative)
  const mid=(delta[0]+delta[1])/2
  candidates.sort((a,b)=>Number(b.event.covered)-Number(a.event.covered)||
    Math.abs(a.delta-mid)-Math.abs(b.delta-mid)||Math.abs(a.dte-c.preferredDTE)-Math.abs(b.dte-c.preferredDTE)||
    b.strike-a.strike||a.spread-b.spread||b.gain.netPct-a.gain.netPct)
  const selected=candidates[0]
  const caution=!selected.event.covered||selected.ratio<c.preferredIVHVRatio||trend.state==='BULL_RANGE'||selected.bidSize<selected.contracts
  const reason=!selected.event.covered?'事件风险待核验。':selected.ratio<c.preferredIVHVRatio?'IV/HV介于1.0和1.1，谨慎观察。':
    selected.bidSize<selected.contracts?'买一数量不足以覆盖每1 ETH的估算张数。':
    trend.state==='BULL_RANGE'?'震荡偏多，仅观察低Delta虚值Call。':'趋势和合约过滤通过，待账户及人工复核。'
  return result(caution?'CAUTIOUS':'READY_FOR_REVIEW',reason,{selected,event:selected.event,
    strikeRange:[Math.min(...candidates.map(o=>o.strike)),Math.max(...candidates.map(o=>o.strike))],
    atmIV:selected.atmIV,ratio:selected.ratio})
}

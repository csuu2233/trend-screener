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
  const ivExpiry=expected.find(o=>expiries.has(o.expiry))?.expiry
  const indicative={...stats(ivFor(ivExpiry)),ivExpiry}
  const ivByExpiry=[...new Set(calls.map(o=>o.expiry))].sort((a,b)=>a-b)
    .map(expiry=>({expiry,...stats(ivFor(expiry))}))
  const diagnostics=[]
  let candidates=optionChain.filter(o=>o.type==='C')
  const show=n=>Number.isFinite(n)?Number(n.toFixed(4)).toString():'缺失'
  const near=(rows,value,target)=>rows.map(value).filter(Number.isFinite)
    .sort((a,b)=>Math.abs(a-target)-Math.abs(b-target))[0]
  function filter(name,required,check,measure,unit=''){
    const before=candidates
    candidates=before.filter(check)
    const actual=before.length && measure?measure(before):null
    diagnostics.push({name,required,before:before.length,after:candidates.length,actual:actual==null?null:show(actual)+unit})
  }
  const dte=o=>(o.expiry-serverTime)/DAY
  const spread=o=>200*(o.ask-o.bid)/(o.ask+o.bid)
  const valid=o=>fresh(o.quoteTime,serverTime,c)&&fresh(o.greeksTime,serverTime,c)&&
    [o.bid,o.bidSize,o.ask,o.contractETH,o.iv,o.forward].every(positive)&&o.ask>=o.bid
  const net=o=>premium(o.contractETH,o.bid,1,c).netPct
  const ratio=o=>ivFor(o.expiry).atmIV/trend.hv
  filter('到期期限',c.minDTE+'–'+maxDTE+'天',o=>dte(o)>=c.minDTE&&dte(o)<=maxDTE,r=>near(r,dte,c.preferredDTE),'天')
  filter('行权价','至少 '+show(minStrike)+' USD，且高于指数',o=>o.strike>=minStrike&&o.strike>indexPrice,
    r=>near(r,o=>o.strike,minStrike),' USD')
  filter('Delta',delta.join('–'),o=>o.delta>=delta[0]&&o.delta<=delta[1],
    r=>near(r,o=>o.delta,(delta[0]+delta[1])/2))
  filter('IV/HV','至少 '+c.minIVHVRatio,o=>ratio(o)>=c.minIVHVRatio,r=>Math.max(...r.map(ratio).filter(Number.isFinite)))
  filter('报价有效性','120秒内且买卖盘有效',valid,r=>Math.min(...r.map(o=>(serverTime-o.quoteTime)/1000).filter(Number.isFinite)),'秒')
  filter('买卖价差','不超过 '+c.maxSpreadPct+'%',o=>spread(o)<=c.maxSpreadPct,r=>Math.min(...r.map(spread)),'%')
  filter('最低净权利金','至少 '+c.minNetPremiumPct+'%',o=>net(o)>=c.minNetPremiumPct&&coveredContracts(1,o.contractETH)>0,
    r=>Math.max(...r.map(net)),'%')
  const blockedEvents=new Map()
  filter('重大事件','存续期内无已知重大事件',o=>{
    const event=eventRisk(eventCalendar,serverTime,o.expiry)
    for(const item of event.nearby)blockedEvents.set(item.at+item.name,item)
    return !event.nearby.length
  })
  candidates=candidates.map(o=>{
    const contracts=coveredContracts(1,o.contractETH)
    return {...o,...stats(ivFor(o.expiry)),event:eventRisk(eventCalendar,serverTime,o.expiry),spread:spread(o),
      contracts,gain:premium(o.contractETH,o.bid,contracts,c),dte:dte(o),closeTarget:o.bid*(1-c.takeProfitPct/100)}
  })
  if(calls.length&&!calls.some(o=>fresh(o.quoteTime,serverTime,c)&&fresh(o.greeksTime,serverTime,c)))
    return result('DATA_INVALID','目标期限内的报价或 Greeks 已过期。',{...indicative,diagnostics})
  if(calls.length&&!Number.isFinite(indicative.ratio))
    return result('DATA_INVALID','目标期限缺少可核验的 ATM IV 或远期价格。',{diagnostics})
  if(calls.length&&!calls.some(o=>ratio(o)>=c.minIVHVRatio))
    return result('WAIT_VOLATILITY','目标期限的 ATM IV/HV 低于 '+c.minIVHVRatio+'。',{...indicative,diagnostics,ivByExpiry})
  if(!candidates.length){
    const failure=diagnostics.find(d=>d.before&&!d.after)
    const events=[...blockedEvents.values()].sort((a,b)=>Date.parse(a.at)-Date.parse(b.at))
    return result(events.length?'WAIT_EVENT':'NO_CONTRACT',
      failure?failure.name+'未通过筛选。':'没有合格 Call。',{...indicative,diagnostics,
        event:{...shortEvents,nearby:events}})
  }
  const mid=(delta[0]+delta[1])/2
  candidates.sort((a,b)=>Number(b.event.covered)-Number(a.event.covered)||
    Math.abs(a.delta-mid)-Math.abs(b.delta-mid)||Math.abs(a.dte-c.preferredDTE)-Math.abs(b.dte-c.preferredDTE)||
    b.strike-a.strike||a.spread-b.spread||b.gain.netPct-a.gain.netPct)
  const selected=candidates[0]
  const caution=!selected.event.covered||selected.ratio<c.preferredIVHVRatio||trend.state==='BULL_RANGE'||selected.bidSize<selected.contracts
  const reason=!selected.event.covered?'事件风险待核验。':selected.ratio<c.preferredIVHVRatio?'IV/HV介于1.0和1.1，谨慎观察。':
    selected.bidSize<selected.contracts?'买一数量不足以覆盖每1 ETH的估算张数。':
    trend.state==='BULL_RANGE'?'震荡偏多，仅观察低Delta虚值Call。':'趋势和合约过滤通过，待账户及人工复核。'
  return result(caution?'CAUTIOUS':'READY_FOR_REVIEW',reason,{selected,diagnostics,event:selected.event,
    strikeRange:[Math.min(...candidates.map(o=>o.strike)),Math.max(...candidates.map(o=>o.strike))],
    atmIV:selected.atmIV,ratio:selected.ratio,ivExpiry:selected.expiry})
}

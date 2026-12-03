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
  const needRebound=trend.state==='BEAR_RANGE'
  const reboundReady=needRebound&&indexValid&&positive(trend.resistance)&&trend.rebound&&
    indexPrice<trend.resistance&&trend.resistance-indexPrice<=c.nearResistanceATR*trend.atr
  const hvValid=positive(trend.hv)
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
  const stats=iv=>({...iv,ratio:hvValid&&positive(iv.atmIV)?iv.atmIV/trend.hv:undefined})
  const expected=calls.toSorted((a,b)=>Math.abs((a.expiry-serverTime)/DAY-c.preferredDTE)-Math.abs((b.expiry-serverTime)/DAY-c.preferredDTE))
  const ivExpiry=expected.find(o=>expiries.has(o.expiry))?.expiry??[...expiries.keys()]
    .filter(expiry=>expiry>serverTime)
    .sort((a,b)=>Math.abs(a-serverTime-c.preferredDTE*DAY)-Math.abs(b-serverTime-c.preferredDTE*DAY))[0]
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
  filter('行权价','至少 '+show(minStrike)+' USD，且高于指数',o=>indexValid&&positive(minStrike)&&o.strike>=minStrike&&o.strike>indexPrice,
    r=>near(r,o=>o.strike,minStrike),' USD')
  const mid=delta?(delta[0]+delta[1])/2:null
  filter('Delta',delta?.join('–')??'等待趋势确认',o=>!!delta&&o.delta>=delta[0]&&o.delta<=delta[1],
    r=>mid==null?undefined:near(r,o=>o.delta,mid))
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
  function prepare(o){
    const contracts=coveredContracts(1,o.contractETH)
    return {...o,...stats(ivFor(o.expiry)),event:eventRisk(eventCalendar,serverTime,o.expiry),spread:spread(o),
      contracts,gain:premium(o.contractETH,o.bid,contracts,c),dte:dte(o),closeTarget:o.bid*(1-c.takeProfitPct/100)}
  }
  candidates=candidates.map(prepare)
  candidates.sort((a,b)=>Number(b.event.covered)-Number(a.event.covered)||
    Math.abs(a.delta-mid)-Math.abs(b.delta-mid)||Math.abs(a.dte-c.preferredDTE)-Math.abs(b.dte-c.preferredDTE)||
    b.strike-a.strike||a.spread-b.spread||b.gain.netPct-a.gain.netPct)
  const selected=candidates[0]
  // Rank only real, current, out-of-the-money quotes for observation.
  const observable=calls.filter(o=>valid(o)&&indexValid&&o.strike>indexPrice&&coveredContracts(1,o.contractETH)>0)
  const observation=selected??observable.sort((a,b)=>{
    const score=o=>Number(positive(minStrike)&&o.strike>=minStrike)+Number(!!delta&&o.delta>=delta[0]&&o.delta<=delta[1])+
      Number(ratio(o)>=c.minIVHVRatio)+Number(spread(o)<=c.maxSpreadPct)+Number(net(o)>=c.minNetPremiumPct)
    return score(b)-score(a)||Math.abs(dte(a)-c.preferredDTE)-Math.abs(dte(b)-c.preferredDTE)||a.id.localeCompare(b.id)
  }).slice(0,1).map(prepare)[0]
  const missing=[]
  if(!indexValid)missing.push('OKX 指数 idxPx 或时间戳 ts 缺失或过期')
  if(!optionChain.length)missing.push('OKX ETH CM 合约列表缺失')
  const sample=calls.length?calls:optionChain
  if(sample.length){
    if(!sample.some(o=>positive(o.iv)))missing.push('Greeks markVol 缺失')
    if(!sample.some(o=>positive(o.forward)))missing.push('Greeks fwdPx 缺失')
    if(!sample.some(o=>fresh(o.greeksTime,serverTime,c)))missing.push('Greeks ts 缺失或过期')
    if(!sample.some(o=>fresh(o.quoteTime,serverTime,c)))missing.push('买卖盘 ts 缺失或过期')
    if(!sample.some(o=>positive(o.bid)))missing.push('买一 bidPx 缺失或为零')
    if(!sample.some(o=>positive(o.bidSize)))missing.push('买一数量 bidSz 缺失或为零')
    if(!sample.some(o=>positive(o.ask)))missing.push('卖一 askPx 缺失或为零')
    if(!sample.some(o=>Number.isFinite(o.delta)))missing.push('Greeks deltaBS 缺失')
    if(!expiries.size)missing.push('没有同时具备有效 markVol、fwdPx 和 Greeks ts 的到期日')
  }
  const events=[...new Map([...shortEvents.nearby,...blockedEvents.values(),...(observation?.event.nearby??[])]
    .map(e=>[e.at+e.name,e])).values()].sort((a,b)=>Date.parse(a.at)-Date.parse(b.at))
  const canQuote=calls.some(o=>fresh(o.quoteTime,serverTime,c)&&fresh(o.greeksTime,serverTime,c))
  const marketChecks=[
    ['4H / 日线方向',!!delta],['4H 有效压力',positive(trend.resistance)],
    ['偏空反弹与价格区间',needRebound?(indexValid?!!reboundReady:null):'不适用'],
    ['指数与报价时效',!indexValid?null:observation?valid(observation):canQuote],
    ['预选合约到期范围',observation?dte(observation)>=c.minDTE&&dte(observation)<=maxDTE:null],
    ['预选合约行权价',observation&&positive(minStrike)?observation.strike>=minStrike:null],
    ['预选合约 Delta',observation&&delta?observation.delta>=delta[0]&&observation.delta<=delta[1]:null],
    ['ATM IV/HV 达标',!hvValid?null:observation?
      (Number.isFinite(observation.ratio)?observation.ratio>=c.minIVHVRatio:null):
      ivByExpiry.some(o=>Number.isFinite(o.ratio))?calls.some(o=>ratio(o)>=c.minIVHVRatio):null],
    ['预选合约买卖价差',observation?observation.spread<=c.maxSpreadPct:null],
    ['预选合约净权利金',observation?observation.gain.netPct>=c.minNetPremiumPct:null],
    ['近24小时重大事件',shortEvents.nearby.length?false:shortEvents.covered?true:null],
    ['预选合约存续期事件',observation?.event.nearby.length?false:observation?.event.covered?true:null],
    ['合约硬性筛选',!!selected]
  ]
  const result=(status,reason,more={})=>({status,reason,trend,delta,minDTE:c.minDTE,maxDTE,minStrike,
    event:{nearby:events,covered:observation?.event.covered??shortEvents.covered},indexPrice:indexValid?indexPrice:null,
    ...indicative,...(positive(observation?.atmIV)?{atmIV:observation.atmIV,ratio:observation.ratio,ivExpiry:observation.expiry}:{}),
    ivByExpiry,diagnostics,marketChecks,missing,observation,...more})
  if(trend.state==='DATA_INVALID')return result('DATA_INVALID','现货已收盘K线不足、过期或指标异常')
  if(!delta)return result('WAIT_TREND',trend.state==='STRONG_BULL'?'4H强势上涨或已突破，暂停新增Call。':
    trend.state==='STRONG_BEAR'?'4H强势下跌或已跌破，等待反弹。':'趋势尚未确认或日线与4H冲突。')
  if(shortEvents.nearby.length)return result('WAIT_EVENT','未来24小时内有已核验重大事件。')
  if(!positive(trend.resistance))return result('WAIT_TREND','尚无可核验的4H上方压力。')
  if(!indexValid||!optionChain.length)return result('DATA_INVALID','OKX 指数或期权链不可用。')
  if(needRebound&&!reboundReady)return result('WAIT_REBOUND','等待1H反弹，且指数接近但未越过4H压力位。')
  if(!hvValid)return result('DATA_INVALID','HV20 无有效正值，无法比较隐含波动率。')
  if(calls.length&&!canQuote)return result('DATA_INVALID','目标期限内的报价或 Greeks 已过期。')
  if(calls.length&&!ivByExpiry.some(o=>positive(o.atmIV)))return result('DATA_INVALID','目标期限缺少可核验的 ATM IV 或远期价格。')
  if(calls.length&&!calls.some(o=>ratio(o)>=c.minIVHVRatio))
    return result('WAIT_VOLATILITY','目标期限的 ATM IV/HV 低于 '+c.minIVHVRatio+'。')
  if(!selected){
    const failure=diagnostics.find(d=>d.before&&!d.after)
    return result(blockedEvents.size?'WAIT_EVENT':'NO_CONTRACT',
      failure?failure.name+'未通过筛选。':'没有合格 Call。')
  }
  const caution=!selected.event.covered||selected.ratio<c.preferredIVHVRatio||trend.state==='BULL_RANGE'||selected.bidSize<selected.contracts
  const reason=!selected.event.covered?'事件风险待核验。':selected.ratio<c.preferredIVHVRatio?'IV/HV介于1.0和1.1，谨慎观察。':
    selected.bidSize<selected.contracts?'买一数量不足以覆盖每1 ETH的估算张数。':
    trend.state==='BULL_RANGE'?'震荡偏多，仅观察低Delta虚值Call。':'趋势和合约过滤通过，待账户及人工复核。'
  return result(caution?'CAUTIOUS':'READY_FOR_REVIEW',reason,{selected,event:selected.event,
    strikeRange:[Math.min(...candidates.map(o=>o.strike)),Math.max(...candidates.map(o=>o.strike))],
    atmIV:selected.atmIV,ratio:selected.ratio,ivExpiry:selected.expiry})
}

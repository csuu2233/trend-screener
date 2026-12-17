import {DAY,HOUR,OPTION_CONFIG,analyzeTrend} from './option-engine.mjs?v=2.1'
import {positive,floorLots,optionPrice,check,scoreOpportunity} from './option-score.mjs?v=2.1'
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


export function riskPolicy(trend,calendar,now,expiry,c=OPTION_CONFIG) {
  const day=trend.daily?.side, four=trend.four?.side
  const conflict=['BULL','BEAR'].includes(day)&&['BULL','BEAR'].includes(four)&&day!==four
  const profile=c.profiles[trend.state]??(conflict&&trend.state==='WAIT'?c.profiles.CONFLICT:null)
  const adx=trend.adxHistory??[]
  const rising=adx.length===3 && adx[0]<adx[1] && adx[1]<adx[2] &&
    (four==='BULL'||(trend.four?.slope>0&&trend.rebound===true))
  const immediate=eventRisk(calendar,now,now+c.eventBlackoutHours*HOUR)
  const term=eventRisk(calendar,now,expiry??now+c.eventBlackoutHours*HOUR)
  const distant=term.nearby.filter(e=>Date.parse(e.at)>now+c.eventBlackoutHours*HOUR)
  const halt=trend.state==='STRONG_BULL'||!!trend.up||!!immediate.nearby.length||
    (trend.state==='STRONG_BEAR'&&!trend.rebound)||!profile
  const base=profile?.coverage??0
  const cap=halt?0:Math.min(base,conflict?c.conflictCap:1,rising?c.risingCap:1,distant.length?c.eventCap:1)
  const delta=profile&&distant.length?[profile.delta[0],profile.delta[0]+c.eventDeltaFactor*(profile.delta[1]-profile.delta[0])]:profile?.delta
  const eventNames=events=>events.map(e=>e.name).join('、')
  const checks=[
    check('趋势状态','风险',trend.state==='DATA_INVALID'?null:!!profile&&!trend.up,conflict?'日线与4H冲突':trend.state,
      '强涨及向上突破暂停','按市场状态指定备兑比例、Delta 和期限。',profile?'基础额度 '+base*100+'%。':'暂停新增或等待确认。'),
    check('日线 / 4H 方向冲突','风险',day&&four?!conflict:null,[day,four].filter(Boolean).join(' / '),'不冲突',
      '日线与4H方向相反时限制敞口。','冲突时上限 '+c.conflictCap*100+'%。'),
    check('ADX 上升与上涨风险','风险',adx.length===3?!rising:null,adx.join(' → '),'无持续上升与上涨信号',
      'ADX连续上升且4H偏多，或均线上升并有1H反弹。','触发时上限 '+c.risingCap*100+'%。'),
    check('强跌后的止跌或反弹','风险',trend.state==='STRONG_BEAR'?Boolean(trend.rebound):'NA',
      trend.rebound?'1H反弹已确认':'1H反弹未确认','强跌须先确认反弹','强跌时沿用1H收盘回升确认。','未确认时暂停新增。'),
    check(c.shortCycle?'隔天持有期内重大事件':'未来24小时事件','风险',immediate.nearby.length?false:immediate.covered?true:null,eventNames(immediate.nearby)||null,
      '无已知重大事件','按核验日历判断。','有事件时等待公布后重评。'),
    check('到期前重大事件','风险',expiry==null?'NA':distant.length?false:term.covered?true:null,eventNames(distant)||null,
      '存续期间无已知重大事件','优先筛选事件前到期合约。','远期事件限制额度至 '+c.eventCap*100+'%，并下调 Delta 上限；日历缺失时仅观察。')
  ]
  return {profile,cap,base,delta,dte:profile?.dte,halt,immediate,term,distant,conflict,rising,checks}
}

export function recommendCoveredCall(input,{trendOverride,extraChecks=()=>[]}={}) {
  const {optionChain=[],indexPrice,indexTime,eventCalendar,serverTime,candleTime=serverTime,
    strategyETH,availableETH,marginOK,config:c=OPTION_CONFIG}=input
  const capital=strategyETH??c.strategyETH
  const trend=trendOverride??analyzeTrend({...input,serverTime:candleTime},c)
  const indexOK=positive(indexPrice)&&fresh(indexTime,serverTime,c)
  const shortRisk=riskPolicy(trend,eventCalendar,serverTime,null,c)
  const expiries=new Map()
  for(const o of optionChain) {
    if(!positive(o.iv)||!positive(o.forward)||!fresh(o.greeksTime,serverTime,c))continue
    const distance=Math.abs(o.strike-o.forward), match=expiries.get(o.expiry)
    if(!match||distance<match.distance||distance===match.distance&&o.strike<match.strike)
      expiries.set(o.expiry,{distance,strike:o.strike,values:[o.iv]})
    else if(o.strike===match.strike)match.values.push(o.iv)
  }
  const statsFor=expiry=>{
    const iv=expiries.get(expiry)?.values
    const atmIV=iv?.length?iv.reduce((a,b)=>a+b,0)/iv.length:null
    return {atmIV,ratio:positive(trend.hv)&&positive(atmIV)?atmIV/trend.hv:null}
  }
  const finite=n=>Number.isFinite(n)?Number(n.toFixed(4)):null
  function evaluate(o) {
    const dte=(o.expiry-serverTime)/DAY
    const risk=riskPolicy(trend,eventCalendar,serverTime,o.expiry,c)
    const quoteOK=fresh(o.quoteTime,serverTime,c), greeksOK=fresh(o.greeksTime,serverTime,c)&&
      Number.isFinite(o.delta)&&o.delta>=0&&o.delta<=1&&positive(o.iv)&&positive(o.forward)
    const bookOK=[o.bid,o.bidSize,o.ask,o.askSize].every(positive)&&o.ask>=o.bid
    const spread=bookOK?200*(o.ask-o.bid)/(o.ask+o.bid):null
    const precision=positive(o.lotSize)&&positive(o.minSize)&&positive(o.contractETH)&&optionPrice(o,o.bid)!=null
    const gain=positive(o.bid)&&positive(o.contractETH)?premium(o.contractETH,o.bid,1,c):null
    const weekly=gain&&positive(dte)?gain.netPct*7/dte:null
    const netAfterReservePct=gain&&positive(o.ask)?gain.netPct-100*premium(o.contractETH,o.ask,1,c).fee/o.contractETH:null
    const vol=statsFor(o.expiry)
    const quality=scoreOpportunity({trend,price:indexOK?indexPrice:null,strike:o.strike,ratio:vol.ratio,spread,weekly,premiumPct:netAfterReservePct},c)
    const inDTE=!!risk.dte&&dte>=risk.dte[0]&&dte<=risk.dte[1]
    const inDelta=!!risk.delta&&o.delta>=risk.delta[0]-1e-12&&o.delta<=risk.delta[1]+1e-12
    const riskOK=inDTE&&inDelta&&!risk.halt
    const coverage=risk.cap*quality.multiplier
    const available=Number.isFinite(availableETH)?Math.max(0,availableETH):null
    const maxCovered=positive(capital)?Math.min(capital*coverage,available??Infinity):0
    const quantity=precision?floorLots(maxCovered/o.contractETH,o.lotSize):0
    const hard=[
      ['真实有效的 ETH 趋势',trend.state!=='DATA_INVALID',trend.state,'连续已收盘K线','K线不足、过期或指标异常时核验现货。'],
      ['OKX 指数、期权报价及 Greeks',indexOK&&quoteOK&&greeksOK,finite(indexPrice),'新鲜的 idxPx、盘口和 BS Delta / IV / 远期',
        [!indexOK?'指数缺失或过期':null,!quoteOK?'报价缺失或过期':null,!greeksOK?'Greeks 缺失、异常或过期':null].filter(Boolean).join('；')||'行情时间已核对。'],
      ['合约状态与类型',o.type==='C',o.id,'正常交易的 ETH CM Call','合约规格由公开接口校验。'],
      ['买卖盘价格及数量',bookOK,bookOK?o.bid+' / '+o.ask+' ETH · '+o.bidSize+' / '+o.askSize+'张':null,'双边价格和数量为正，卖一 ≥ 买一','缺盘口或盘口异常时重新取价。'],
      ['买卖价差',spread==null?null:spread<=c.maxSpreadPct,finite(spread),'≤ '+c.maxSpreadPct+'%','价差过大时等待盘口收窄。'],
      ['行权价高于指数',indexOK?o.strike>indexPrice:null,o.strike,indexOK?'> '+indexPrice+' USD':'指数待核验','只考虑价外 Call。'],
      ['开仓净权利金',gain?gain.net>0:null,gain?gain.netPct.toFixed(4)+'%':null,'高于 0','按买一扣估算开仓费。'],
      ['交易精度及最小下单量',precision?(coverage>0?quantity>=o.minSize:'NA'):null,precision?o.lotSize+'张步长 / '+o.minSize+'张起':null,
        '核验分段价格步长及最小订单量','检查价格精度及风险调整后的可备兑张数。'],
      ['可用ETH全额名义覆盖',available==null?null:available>0&&(!precision||available>=o.minSize*o.contractETH),available,'未占用 ETH 覆盖计划张数',
        '估算使用手填上限，实际资产和已有 Call 敞口须复核。'],
      ['实际账户保证金',marginOK===false?false:null,null,'OKX 账户保证金充足','公开行情无法核验保证金。']
    ].map(([name,pass,actual,required,why])=>check(name,'硬性',pass,actual,required,why,
      pass===false?'已确认失败，禁止执行。':pass==null?'待核验，暂不执行。':pass==='NA'?'无拟下单数量。':'通过本项检查。'))
    const additional=extraChecks({o,trend,indexPrice:indexOK?indexPrice:null,vol,netAfterReservePct,risk})
    const publicOK=[...hard.slice(0,8),...additional].every(item=>item.status==='PASS'||item.status==='NA')
    const failure=hard.some(item=>item.status==='FAIL')
    const checks=[...hard,...additional,...risk.checks,

      check('风险调整后的 Delta','风险',risk.delta?inDelta:null,finite(o.delta),risk.delta?.join('–'),'按趋势与事件调整。','超出范围仅观察。'),
      check('风险调整后的期限','风险',risk.dte?inDTE:null,finite(dte),risk.dte?risk.dte.join('–')+'天':'等待趋势','按趋势选择期限。','超出范围仅观察。'),...quality.checks]
    return {...o,dte,...vol,spread,weekly,netAfterReservePct,risk,quality,coverage,quantity,checks,riskOK,publicOK,failure,
      observationOK:quoteOK&&greeksOK&&bookOK,
      eligible:publicOK&&!failure&&riskOK&&quantity>=o.minSize&&risk.term.covered&&quality.multiplier>0}
  }
  const all=optionChain.filter(o=>o.type==='C'&&o.expiry>serverTime).map(evaluate)
  const order=(a,b)=>(b.quality.score??-1)-(a.quality.score??-1)||a.delta-b.delta||a.spread-b.spread||a.dte-b.dte||(c.shortCycle?b.netAfterReservePct-a.netAfterReservePct:b.weekly-a.weekly)
  const eligible=all.filter(o=>o.eligible)
  const beforeEvent=eligible.filter(o=>!o.risk.distant.length)
  const selected=(beforeEvent.length?beforeEvent:eligible).sort(order)[0]
  const observation=selected??all.filter(o=>o.observationOK).sort((a,b)=>
    Number(b.riskOK)-Number(a.riskOK)||Number(b.publicOK)-Number(a.publicOK)||order(a,b))[0]
  const risk=observation?.risk??shortRisk
  const nearestExpiry=[...expiries.keys()].filter(t=>t>serverTime).sort((a,b)=>a-b)[0]
  const ivExpiry=observation?.expiry??nearestExpiry
  const diagnostics=[['实时 Call',all.length],['公开硬性条件',all.filter(o=>o.publicOK).length],
    ['Delta / 期限和风险',all.filter(o=>o.publicOK&&o.riskOK).length],['可准备方案',eligible.length]]
  const checks=observation?.checks??[
    check('ETH 趋势','硬性',trend.state!=='DATA_INVALID',trend.state,'有效收盘K线','趋势数据不足时刷新。','缺失时仅观察。'),
    check('OKX 指数与期权链','硬性',null,indexOK?indexPrice:null,'新鲜指数、盘口及 Greeks','当前无可核验的实时预选合约。','等待刷新。'),
    check('实际账户保证金','硬性',marginOK===false?false:null,null,'保证金充足','在 OKX 核验。','未核验时暂不执行。'),...risk.checks]
  const result=(status,reason)=>({status,reason,trend,selected,observation,risk,checks,diagnostics,capital,
    indexPrice:indexOK?indexPrice:null,event:risk.term,ivExpiry,...statsFor(ivExpiry),
    nextEvent:risk.immediate.nearby[0]??risk.term.nearby[0]})
  if(trend.state==='DATA_INVALID'||!indexOK||!all.length)return result('DATA_INVALID','趋势、指数或 OKX 期权链无法核验。')
  if(risk.halt)return result('PAUSE',risk.immediate.nearby.length?'未来24小时存在重大事件。':
    trend.state==='STRONG_BEAR'?'强势下跌，等待1H反弹。':trend.state==='STRONG_BULL'||trend.up?'强势上涨或确认突破。':'趋势条件不足。')
  if(marginOK===false||Number.isFinite(availableETH)&&availableETH<=0)return result('WAIT_VERIFICATION','账户保证金或可用 ETH 未通过。')
  if(selected)return result('READY_FOR_REVIEW','符合公开行情和策略条件，实际资产及保证金待核验。')
  if(!observation)return result('WAIT_CONTRACT','暂无盘口和 Greeks 均有效的真实期权。')
  if(!observation.risk.term.covered||observation.quality.score==null)
    return result('WAIT_VERIFICATION','事件覆盖或必要评分数据待核验。')
  if(!observation.riskOK||!observation.publicOK)return result('WAIT_CONTRACT','没有同时通过公开条件及风险调整范围的合约。')
  if(observation.quality.multiplier===0)return result('WAIT_CONTRACT','综合评分低于50分，等待更好的机会。')
  return result('WAIT_CONTRACT','没有满足风险额度和最小下单量的合约。')
}


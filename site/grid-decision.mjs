import {analyze,direction,ema,GRID_CONFIG as config} from './grid-engine.mjs?v=3.0'
import {generateAutoPlan,AUTO_PLAN_DEFAULTS as defaults} from './grid-auto-plan.mjs?v=3.0'
import {indicators,reversalSignals,reversalRange,structureLevels,REVERSAL_CONFIG as r} from './grid-reversal.mjs?v=3.0'

import {intradaySignal,entryTrigger} from './grid-intraday.mjs?v=3.1'
import {buildTrigger} from './grid-plan.mjs?v=2.1'
import {GRID_SELECTION,selectGridStrategy,reversalPayoff} from './grid-strategy-selector.mjs'
import {generateTheoreticalGrid} from './grid-theoretical-plan.mjs'
import {FRAME_MS,gridModeConfig,requiredFrames,frameLabel} from './grid-periods.mjs?v=3.1'
import {fundingProjection} from './grid-funding.mjs'
import {TARGET_SYMBOLS} from './grid-binance-rules.mjs'

const trendActions={BULL_RANGE:'顺势做多网格',BEAR_RANGE:'顺势做空网格',SIDEWAYS:'中性网格'}
const notReady='行情或账户条件待核验'
const pause='暂停启动网格'
const fmt=value=>Number.isFinite(value)?String(+value.toFixed(4)):'—'
const pct=value=>Number.isFinite(value)?fmt(value*100)+'%':'—'
const riskLevels={LOW:'低风险',MEDIUM:'中风险',HIGH:'高风险',EXTREME:'极高风险'}
const severeBudgetMultiple=2
const zone={BULL_RANGE:[.15,.55],BEAR_RANGE:[.45,.85],SIDEWAYS:[.30,.70]}
const positive=x=>Number.isFinite(x)&&x>0
const validBars=(bars,step,now,grace)=>Array.isArray(bars)&&bars.length>=config.minClosedCandles&&
  bars.at(-1).end<now&&bars.at(-1).end>=Math.floor((now-grace)/step)*step-1&&
  bars.every((b,i)=>Number.isSafeInteger(b.end)&&(b.end+1)%step===0&&(!i||b.end===bars[i-1].end+step)&&
    [b.open,b.high,b.low,b.close].every(positive)&&b.low<=Math.min(b.open,b.close)&&b.high>=Math.max(b.open,b.close))
const safeCheck=(actual,pass)=>actual==null?'UNKNOWN':pass?'PASS':'FAIL'
const check=(name,status,actualValue,requiredValue,reason,impact)=>({name,status,actualValue,requiredValue,reason,impact})
const opt=(name,value,threshold)=>check(name,value==null?'NA':value?'PASS':'FAIL',
  value==null?'—':value?'已确认':'未确认',threshold,'至少一项辅助条件通过','单项未通过不阻止候选')

function targetReview(candidate,state,price) {
  const p=candidate.recommendation, risk=candidate.riskEstimate
  const [min,max]=p.entryZone
  const position=(price-p.lower)/(p.upper-p.lower)
  const inside=p.reversal?position>0&&position<1:position>=min&&position<=max
  const trigger=buildTrigger({state,markPrice:price,lower:p.lower,upper:p.upper,tickSize:p.tickSize,
    launchStatus:inside?'READY_FOR_REVIEW':'WAIT_PRICE',dataValid:true,theoretical:p.theoretical})
  const boundaryReady=[price,trigger.price??price].every(ref=>ref>p.stops.bottom&&ref<p.stops.top)
  const high=Math.max(p.upper,price), low=Math.min(p.lower,price)
  const stressUnit=Math.max(p.direction!=='SHORT'?high-p.lowStress:0,p.direction!=='LONG'?p.highStress-low:0)+
    Math.max(p.highStress,price)*(2*(p.takerFee+p.slippageRate)+(p.fundingReserve??0))
  const quantity=p.orderQty??p.minimumOrderQty, leverage=p.leverage??p.sizingLeverage
  const sized=positive(quantity)&&positive(leverage)&&risk.passed!=null
  const stressLoss=sized?quantity*p.count*stressUnit:null
  const investment=sized?Math.ceil(quantity*p.count*high/leverage*100)/100:null
  const budgetPass=stressLoss==null?null:stressLoss<=risk.budget&&investment<=risk.capital
  return {price,position,inside,trigger,boundaryReady,stressLoss,investment,budgetPass}
}

export function gridDecision(row,{now=Date.now(),unavailable=false,variant='V3.0',mode:modeId='standard',preferences={},targetSymbol,
  rulesEntry,manualMark}={}) {
  const baseSymbol=row.baseSymbol??'BTCUSDT'
  targetSymbol=TARGET_SYMBOLS.includes(targetSymbol)&&targetSymbol.slice(0,-4)===baseSymbol.slice(0,-4)?targetSymbol:baseSymbol
  const currency=targetSymbol.slice(-4), targetExchange='Binance'
  const asMoney=value=>Number.isFinite(value)?fmt(value)+' '+currency:'—'
  const mode=gridModeConfig(modeId), intraday=mode.id==='intraday', short=mode.id==='short'||intraday
  const frames=requiredFrames(mode)
  const labels=Object.fromEntries(['trend','environment','structure','range'].map(key=>[key,frameLabel(mode[key])]))
  const labelsFor=text=>typeof text==='string'?text.replace(/4H|1H|15m/g,word=>
    ({'4H':labels.trend,'1H':labels.environment,'15m':labels.structure})[word]):text
  const current=q=>q?.expiresAt>now&&positive(q.markPrice)&&(!intraday||
    Number.isFinite(q.at)&&q.at<=now+10000&&now-q.at<mode.quoteAgeMs&&
    (!Number.isFinite(q.oldestAt)||now-q.oldestAt<mode.quoteAgeMs))
  const alt=row.reference
  const sources=[
    {name:'Binance 永续',frames:row.futuresCandles??{'1h':row.futuresBars1h,'4h':row.futuresBars4h,'15m':row.futuresBars15m},quote:row.quote,kind:'PERPETUAL'},
    {name:'OKX 永续',frames:alt?.candles??{'1h':alt?.hourly,'4h':alt?.fourHour,'15m':alt?.quarterly},quote:alt,kind:'PERPETUAL'},
    {name:row.spotSource??'Binance 现货',frames:row.spotCandles??{'1h':row.spotHourly,'4h':row.spotFourHour,'15m':row.spotQuarterly},kind:'SPOT',
      quote:{markPrice:row.spotQuote?.price,lastPrice:row.spotQuote?.price,at:row.at,expiresAt:row.spotQuote?.expiresAt}}
  ].map(source=>{
    const bars=frames.map(frame=>validBars(source.frames[frame],FRAME_MS[frame],now,mode.ingestionGraceMs)?source.frames[frame]:null)
    const live=current(source.quote)
    const close=bars[2]??bars[0]??bars[1]
    const pricePeriod=bars[2]?'15m':bars[0]?'1H':'4H'
    return {...source,bars,live,pricePeriod,complete:bars.every(Boolean),price:live?source.quote.markPrice:close?.at(-1).close}
  })
  const source=sources.find(s=>s.complete&&(s.live||s.kind==='SPOT'))??
    sources.find(s=>s.live)??sources.find(s=>positive(s.price))
  const [h,f,q]=source?.bars??[]
  const marketSource=source?source.name+(!source.live&&source.kind==='PERPETUAL'?'收盘K线':''):'来源待核验'
  const price=source?.price, lastPrice=source?.live?source.quote.lastPrice:price
  const valid=!unavailable&&!row.error&&positive(price)
  const analyzable=valid&&source.complete
  const futures=source?.name==='Binance 永续'&&source.live&&analyzable
  const spotLive=source?.kind==='SPOT'&&source.live
  const base=h&&f?analyze(h,f):null
  const s=h&&q?reversalSignals(h,q,{ratio:FRAME_MS[mode.environment]/FRAME_MS[mode.structure],
    window:mode.reversalWindow,expiryMs:mode.reverseHours*FRAME_MS['1h'],atrPeriod:mode.atrPeriod}):null
  const backgroundBars=mode.background&&source?.frames[mode.background]
  const bg=validBars(backgroundBars,FRAME_MS[mode.background],now,mode.ingestionGraceMs)?
    [ema(backgroundBars.map(b=>b.close),20),ema(backgroundBars.map(b=>b.close),50)]:null
  const background=bg?direction(bg[0].at(-1),bg[1].at(-1),bg[0].at(-1)-bg[0].at(-4),bg[1].at(-1)-bg[1].at(-4)):null
  const moves=short&&q?q.slice(-mode.noiseBars-1).slice(1).map((b,i)=>Math.sign(b.close-q[q.length-mode.noiseBars-1+i].close)).filter(Boolean):[]
  const noise=moves.length>2?moves.slice(1).filter((move,i)=>move!==moves[i]).length/(moves.length-1):null
  const noisy=noise!=null&&noise>=mode.noiseThreshold
  const costPreferences={...(intraday?{minGridCount:2}:{}),...preferences,atrPeriod:mode.atrPeriod,rangeLookbacks:mode.lookbacks,
    targetSpacingATR:mode.targetSpacing,minSpacingATR:mode.minSpacing,maxSpacingATR:mode.maxSpacing,
    maxGridCount:Math.min(preferences.maxGridCount??mode.maxGridCount,mode.maxGridCount)}
  if(short)costPreferences.slippageRate=Math.max(preferences.slippageRate??0,mode.slippageFloor)
  const rules=rulesEntry?.rules??(!rulesEntry&&targetSymbol===baseSymbol?row.exchangeRules:null)
  const rulesSource=rulesEntry?.source??(rules?'币安永续 API':'币安永续规格待核验')
  const manual=manualMark?.symbol===targetSymbol&&manualMark.expiresAt>now&&positive(manualMark.price)
  const officialTarget=row.targetQuotes?.[targetSymbol]??(targetSymbol===baseSymbol?row.quote:null)
  const targetPrice=manual?manualMark.price:current(officialTarget)?officialTarget.markPrice:null
  const targetPriceSource=manual?'手填币安标记价':targetPrice?'币安实时标记价':'币安标记价待核验'
  const directlyComparable=futures&&targetSymbol===baseSymbol&&!manual
  const priceDiff=targetPrice!=null&&positive(price)?(targetPrice-price)/price:null
  const trend=base?.direction??(base?'FLAT':null)
  const state=base?.state==='STRONG_TREND'?({BULL:'STRONG_BULL',BEAR:'STRONG_BEAR',FLAT:'WAIT'})[trend]:
    base?.state==='TREND_INVALID'?'WAIT':base?.state
  const hourly=s?.hourly??(h?.length?indicators(h,mode.atrPeriod).at(-1):null)
  const fourHour=f?.length?indicators(f,mode.atrPeriod).at(-1):null
  const signal=variant==='A'?null:s?.event
  const obs=s?.observation
  const rev=signal?.confirmed?reversalRange(s):null
  const oldFourHour=f?.filter(b=>b.end<=signal?.confirmed?.at)
  const fourHourReversed=signal?.confirmed&&trend===(signal.side===1?'BULL':'BEAR')&&
    oldFourHour?.length>=50&&f.at(-1).end>oldFourHour.at(-1).end&&
    (()=> {
      const closes=oldFourHour.map(b=>b.close)
      const fast=ema(closes,20), slow=ema(closes,50)
      return ![fast.at(-1)-slow.at(-1),fast.at(-1)-fast.at(-4),slow.at(-1)-slow.at(-4)]
        .every(v=>signal.side*v>0)
    })()
  const d=signal?.side===1?'BULL_RANGE':'BEAR_RANGE'
  const rangeBars=short?h:f
  const fundingQuote=current(officialTarget)&&Number.isFinite(officialTarget.funding)?officialTarget:source?.live?source.quote:null
  const fundingSource=fundingQuote===officialTarget?'币安目标永续':source?.name
  const trendFunding=short?fundingProjection(fundingQuote,fundingSource,now,mode.trendReviewHours,mode.fundingIntervalHours):null
  const inverseFunding=short?fundingProjection(fundingQuote,fundingSource,now,mode.reverseHours,mode.fundingIntervalHours):null
  const inputs={targetRules:rules,currency,labels,structureLevels:short?s?.quarterLevels:null,
    stopAtr:short&&positive(s?.quarterly?.atr)?s.quarterly.atr:null,
    fundingReserve:trendFunding?.reserve??0,marketData:{kind:source?.kind??'SPOT',
      hourly:h,fourHour:f,range:rangeBars,markPrice:price,lastPrice:lastPrice??price},locationFilter:variant!=='A'}
  const levels4h=rangeBars?.length?structureLevels(rangeBars):null
  const confirmedRange=trend==='FLAT'&&state==='WAIT'&&base.metrics.history.at(-1)<config.adxRange&&
    Math.abs(base.metrics.slope)<=config.flatThresholdPct&&levels4h?.support<price&&price<levels4h?.resistance
  const trendState=confirmedRange?'SIDEWAYS':state
  const trendReference=generateAutoPlan({...inputs,state:trendState,preferences:costPreferences})
  const trendBounds=trendReference.recommendation
  const original={...defaults,...costPreferences}
  const reverseConfig={...costPreferences,capital:original.capital*r.capitalFraction,maxLossPct:original.maxLossPct*r.lossFraction/r.capitalFraction,
    maxLeverage:Math.min(r.maxLeverage,original.maxLeverage),minGridCount:r.minCount,maxGridCount:mode.reverseMaxCount,
    minRangeATR:0,maxRangeATR:Infinity,stopBufferATR:r.stopATR,
    targetSpacingATR:r.targetSpacing,minSpacingATR:r.minSpacing,maxSpacingATR:r.maxSpacing}
  const reversalReference=rev&&generateAutoPlan({...inputs,state:d,reversal:short?{...rev,atr:hourly?.atr??rev.atr}:rev,fundingReserve:inverseFunding?.reserve??0,preferences:reverseConfig})
  const trendZone=zone[trendState]
  const pos=trendBounds?.position
  const chasing=trendState==='BEAR_RANGE'&&pos<=GRID_SELECTION.rangeBottom?'追空':trendState==='BULL_RANGE'&&pos>=GRID_SELECTION.rangeTop?'追涨':null
  const rangeHint=trendZone&&trendBounds?trendZone.map(x=>fmt(trendBounds.lower+x*(trendBounds.upper-trendBounds.lower))).join('–')+' USDT':null
  const activeReversal=!!signal?.confirmed
  const activeExit=!!(activeReversal&&(fourHourReversed||rev&&(signal.side*(price-signal.confirmed.target)>=0||
    signal.side*(price-signal.extreme)<=-r.stopATR*signal.confirmed.atr)))
  const latestShock=s?.latestShock
  const sustained=variant!=='A'&&latestShock?.count>=GRID_SELECTION.sustainedShockBars
  const strong=['STRONG_BULL','STRONG_BEAR'].includes(state)||base?.state==='STRONG_TREND'
  const pulse=intraday&&analyzable&&source.live?intradaySignal(q,h,price):null
  const marketRisk={level:!valid?'待核验':strong||sustained?'高':signal?'观察':'常规',
    reason:!valid?(row.error||row.quarterError||row.futuresBarsError||row.referenceError||
            '缺少可核验的当前价格或近期15m收盘价，请刷新三路行情。'):
      !analyzable?'部分周期K线缺失，使用'+(source.live?'已核验报价':source.pricePeriod+'收盘价')+'生成理论方案。':
      source.kind==='PERPETUAL'&&!source.live?'永续报价已过期，按有效15m收盘价生成参考。':
      rulesEntry?.unavailable?'币安目标合约当前不可用，暂停启动。':
      pulse?.confirmed?pulse.message:
      strong?'ADX持续上升且处于强趋势环境，等待强度回落并形成有效震荡。':
      sustained?'连续15m异常波动仍在持续，等待波动降温后刷新复核。':null}
  const toCheck=(raw,direction)=>{
    const reference=raw?.recommendation?raw:null
    const rec=reference?.recommendation
    const review=valid&&rec&&targetPrice?targetReview(reference,direction,targetPrice):null
    const risk=reference?.riskEstimate
    const riskPassed=risk?.passed===false||review?.budgetPass===false?false:risk?.passed??null
    const priceReady=!review||review.inside&&review.boundaryReady&&review.trigger.mode!=='WAIT'
    return {reference,review,riskPassed,priceReady}
  }
  const trendPlan=toCheck(trendReference,trendState)
  const trendPositionReady=!!trendBounds?.ready&&trendPlan.priceReady
  const trendWait=trendState==='BULL_RANGE'?'等待回调做多':trendState==='BEAR_RANGE'?'等待反弹做空':'等待进入中性网格区间'
  Object.assign(trendPlan,{entryReady:trendPositionReady,direction:trendBounds?.direction??
    ({BULL_RANGE:'LONG',BEAR_RANGE:'SHORT',SIDEWAYS:'NEUTRAL'})[trendState],
    reason:trendBounds?trendWait+'，观察 '+rangeHint+' 后重新核对趋势与15m结构。':
      trendReference.reasons[0]+'。等待4H方向、1H强度或有效网格区间。',
    exitStatus:!trendActions[trendState]?'ENVIRONMENT_INVALID':trendBounds&&
      (price<=trendBounds.stops.bottom||price>=trendBounds.stops.top)?'TERMINATION_BOUNDARY':'MONITOR',
    invalidation:'4H方向失效、1H ADX越过策略阈值或原价格区间失效时重算。'})

  const reversalPlan=toCheck(reversalReference,d)
  const space=reversalPayoff(reversalReference,price)
  const targetSpace=reversalPayoff(reversalReference,targetPrice)
  const marketSpaceOK=space>=GRID_SELECTION.minReversalPayoff
  const spaceOK=marketSpaceOK&&(targetSpace==null||targetSpace>=GRID_SELECTION.minReversalPayoff)
  const matchingTrend=trendState==='BULL_RANGE'?signal?.side===-1:trendState==='BEAR_RANGE'?signal?.side===1:true
  const neutralRange=trendBounds??(levels4h?.support<levels4h?.resistance?
    {lower:levels4h.support,upper:levels4h.resistance}:null)
  const edgeReady=trendState!=='SIDEWAYS'||!!(signal&&neutralRange&&(signal.side===1?
    signal.extreme<=neutralRange.lower+GRID_SELECTION.rangeBottom*(neutralRange.upper-neutralRange.lower):
    signal.extreme>=neutralRange.lower+GRID_SELECTION.rangeTop*(neutralRange.upper-neutralRange.lower)))
  const reversalWait=signal?.side===1?'等待超跌企稳':'等待超涨受阻'
  const waitStructure=signal?(signal.side===1?'等待15m收盘突破':'等待15m收盘跌破')+
    (obs?.level?' '+fmt(obs.level)+' USDT':'尚待确认的次级结构位')+
    '，且阶段极值 '+fmt(signal.extreme)+' USDT 保持有效。':'等待1H异常波动预警和15m结构确认。'
  const reversalReason=!signal||!activeReversal?waitStructure:activeExit?
    '当前逆势信号已失效或触及终止边界，等待新一轮15m结构。':!rev?
    '当前缺少尚未触及的有效逆势目标，等待新的压力或支撑。':!reversalPlan.reference?
    reversalReference.reasons[0]+'。等待更清晰的逆势区间。':!spaceOK?
    '到止盈的剩余空间不足，等待价格改善或形成新的有效目标。':!matchingTrend||!edgeReady?
    '方向或阶段极值尚未满足当前市场环境的逆势条件。':!reversalPlan.priceReady||!reversalReference.recommendation.ready?
    '价格尚未进入逆势候选区间，复核15m结构与边界。':'15m结构及止盈空间成立。'
  Object.assign(reversalPlan,{entryReady:!!(activeReversal&&rev&&!activeExit&&spaceOK&&matchingTrend&&edgeReady&&
    reversalPlan.priceReady&&reversalReference?.recommendation?.ready),
    exitStatus:activeExit?'ENDED':activeReversal?'MONITOR':'NOT_ACTIVE',
    space, targetSpace,spaceOK,reason:reversalReason,direction:signal?(signal.side===1?'LONG':'SHORT'):null,
    invalidation:'阶段极值或15m突破位失守、到达止盈止损、4H方向转换或'+mode.reverseHours+'小时到期后重算。'})

  const selection=selectGridStrategy({marketState:state,trendPlan,
    reversalPlan:{...reversalPlan,reference:activeExit||!marketSpaceOK||!matchingTrend||!edgeReady?null:reversalPlan.reference},
    reversalSignal:signal,marketRisk})
  const fallbackState=trend==='BULL'?'BULL_RANGE':trend==='BEAR'?'BEAR_RANGE':'SIDEWAYS'
  const selected=selection.main==='reversal'?reversalPlan:selection.main==='trend'?trendPlan:null
  const normal=analyzable&&selected?.reference
  const relaxed=valid&&!normal&&analyzable?generateAutoPlan({...inputs,state:fallbackState,preferences:costPreferences,riskReference:true}):null
  const theory=valid&&!normal&&!relaxed?.recommendation?
    generateTheoreticalGrid({...inputs,state:fallbackState,quarterly:q,levels:levels4h,preferences:costPreferences}):null
  const fallback=relaxed?.recommendation?relaxed:theory
  const candidate=valid?(normal||fallback):null
  const chosen=normal?selected:toCheck(fallback,fallbackState)
  const fallbackUsed=!!candidate&&!normal
  const useReversal=!!normal&&selection.main==='reversal'
  const finalDecision=fallbackUsed?{...selection,main:'trend',reason:marketRisk.reason||
    (trend==='FLAT'?'趋势方向待确认，保留中性参考。':'沿4H主方向保留参考，等待入场条件。')}:selection
  const chosenState=useReversal?d:fallbackUsed?fallbackState:trendState
  const rec=candidate?.recommendation, risk=candidate?.riskEstimate
  const verifiedRules=!!rules
  const review=candidate?chosen.review:null
  const recheckFailed=!!(review&&!directlyComparable&&(!review.inside||
    !review.boundaryReady||review.budgetPass===false||useReversal&&!spaceOK))
  const riskFailed=chosen.riskPassed===false
  const ready=!fallbackUsed&&selection.entryStatus==='READY'&&!riskFailed&&!recheckFailed&&!latestShock&&!noisy
  const funding=useReversal?inverseFunding:trendFunding
  const fundingKnown=!short||funding?.rate!=null
  const planTier=!candidate?null:theory?'THEORETICAL':ready&&directlyComparable&&verifiedRules&&fundingKnown?'STANDARD':'RISK_REFERENCE'
  const extremeBudget=!!risk&&((review?.investment??risk.investment)>risk.capital*severeBudgetMultiple||
    (review?.stressLoss??risk.stressLoss)>risk.budget*severeBudgetMultiple)
  const backgroundConflict=short&&background&&background!=='FLAT'&&
    (rec?.direction==='LONG'&&background==='BEAR'||rec?.direction==='SHORT'&&background==='BULL')
  const riskLevel=!valid?null:strong||sustained||extremeBudget||rulesEntry?.unavailable?'EXTREME':
    noisy||latestShock||riskFailed||recheckFailed||fallbackUsed||!analyzable||selection.entryStatus==='WAIT_PRICE'?'HIGH':
      planTier==='STANDARD'&&!backgroundConflict?'LOW':'MEDIUM'
  const riskRating=riskLevel?riskLevels[riskLevel]:'待核验'
  let action=pause, disposition='暂不启动', next=finalDecision.reason
  if(!valid) {
    action=notReady;disposition='行情待核验'
  } else if(fallbackUsed) {
    action=trend==='BULL'?'等待回调做多':trend==='BEAR'?'等待反弹做空':'等待区间及趋势确认'
    disposition=theory?'理论降级方案 · 不建议立即启动':'风险参考方案 · 不建议立即启动'
    next=finalDecision.reason+' '+candidate.reasons[0]+' 观察 '+asMoney(candidate.executionSettings.trigger.price)+
      '，到价后核对4H方向、完整15m结构及资金风险。'
  } else if(ready) {
    action=useReversal?(signal.side===1?'逆势反弹做多网格':'逆势回落做空网格'):trendActions[trendState]
    disposition=directlyComparable&&fundingKnown?'立即启动候选 · 待账户复核':'币安网格参考参数'
    next='在币安复核 '+targetSymbol+' 的可用资金、最低投入和强平距离。'
  } else if(finalDecision.priority==='P3'&&finalDecision.entryStatus==='WAIT_PRICE') {
    action=trendWait;disposition='暂不启动 · 等待触发'
    next=trendPlan.reason
  } else if(finalDecision.entryStatus==='VERIFY_RISK') {
    action=notReady;disposition='理论参数 · 资金条件待核验'
  } else if(finalDecision.priority==='P4'&&signal&&!activeReversal) {
    action=reversalWait
  }
  if(valid&&candidate&&finalDecision.entryStatus==='PAUSED'&&rangeHint&&!useReversal)
    next+=' 顺势参考区间 '+rangeHint+'，异常解除后重算。'
  if(valid&&riskFailed){
    if(finalDecision.priority==='P0'&&!marketRisk.reason){action=notReady;disposition='资金风险未通过 · 仅供参考'}
    const failures=(fallbackUsed?[chosen]:[trendPlan,reversalPlan]).filter(plan=>plan.riskPassed===false).map(plan=>
      (plan===reversalPlan?'逆势':'顺势')+'：'+(plan.reference?.riskEstimate.failures.join('；')||'按目标价估算后超预算'))
    next+=' '+failures.join('。')+'。'
  }
  if(recheckFailed){
    if(!marketRisk.reason&&!riskFailed)disposition='币安价格复核未通过'
    next+=' 目标标记价影响入场、止盈止损或预算，需重新评估。'
  }
  if(valid&&candidate)next+=' '+(chosen.invalidation??'区间被突破或源行情变化时刷新重算。')
  if(valid&&useReversal&&activeReversal)
    next+=' 逆势观察截止 '+new Date(signal.confirmed.at+mode.reverseHours*FRAME_MS['1h']+8*3600000).toISOString().slice(0,16).replace('T',' ')+'（北京时间）。'
  if(valid)next+=' 请人工确认该标的已有网格，避免重复投入或反向敞口。'
  if(valid&&latestShock&&!sustained&&!ready)next+=' 当前出现'+(latestShock.side===1?'快速下跌':'快速上涨')+'，等待下一根完整15m K线确认。'
  if(valid&&riskLevel==='EXTREME'&&extremeBudget)next+=' 估算投入或压力损失超过预算的两倍。'
  if(valid&&noisy)next+=' 结构周期涨跌方向交替过多，等待噪声回落。'
  if(valid&&backgroundConflict)next+=' 较高周期方向与当前方案相反，额外观察背景风险。'
  if(valid&&short)next+=' 已运行的网格须人工复核，刷新只更新参考参数。'
  const ended=fourHourReversed&&signal?{...signal,endedAt:f.at(-1).end,invalidatedAt:f.at(-1).end,confirmedAt:signal.confirmed.at,endReason:'TREND_CHANGED'}:s?.completed
  const regime=({BULL_RANGE:'震荡偏多',BEAR_RANGE:'震荡偏空',SIDEWAYS:'横盘震荡',STRONG_BULL:'强势上涨',
    STRONG_BEAR:'强势下跌',WAIT:'等待确认'})[state]??'待核验'
  const over=hourly?.rsi==null?'待核验':[
    hourly.rsi<=r.lowRSI||hourly.low<=hourly.lower?'超跌':null,
    hourly.rsi>=r.highRSI||hourly.high>=hourly.upper?'超涨':null].filter(Boolean).join(' / ')||'无'
  const shock=latestShock?(latestShock.side===1?'快速下跌':'快速上涨'):'无当前异常涨跌'
  const stage=signal?(signal.side===1?'止跌':'受阻'):'止跌或受阻'
  const checklist=[
    ['趋势环境',[
      check('4H趋势方向',safeCheck(trend,!!trendActions[state]),regime,'原4H EMA20/50规则','强趋势或方向未定限制顺势网格','顺势筛选'),
      check('1H趋势强度',safeCheck(base?.metrics.history,!!trendActions[state]),base?.metrics.history.map(fmt).join(' → ')??'—',
        state==='SIDEWAYS'?'ADX < 20':'定向 ADX < 25','使用完整1H ADX及变化方向','顺势筛选'),
      check('异常波动',safeCheck(hourly,!sustained),latestShock?shock+' · '+fmt(latestShock.normalized)+'× ATR':shock,
        '|涨跌| < 2×此前1H ATR','同向连续异常才暂停两项策略','预警单独展示，持续异常触发暂停'),
      check('顺势价格位置',safeCheck(pos,trendBounds?.ready),pct(pos)+(chasing?' · '+chasing:''),rangeHint??'有效候选区间',
        '做多15%–55%，做空45%–85%，中性30%–70%','未通过则等待价格')
    ]],
    ['入场条件',[
      check('超买或超卖',safeCheck(hourly,!!signal),over,'RSI ≤30 / ≥70、布林轨触及或异常涨跌',
        '预警触发观察','预警后继续核对结构'),
      check(stage,signal?safeCheck(obs?.held,obs?.held):'NA',signal?asMoney(signal.extreme):'—','三根完整15m未突破阶段极值，且有已确认摆动',
        '阶段极值刷新后重新观察','逆势硬条件'),
      check('15m结构突破',signal?safeCheck(obs?.broken,activeReversal):'NA',asMoney(signal?.confirmed?.level??obs?.level),
        '15m收盘穿越已确认摆动位','摆动位右侧两根已收盘','逆势硬条件'),
      opt('布林带辅助确认',signal?(signal.confirmed?.bandPass??obs?.bandPass):null,'15m收盘回到带内'),
      opt('RSI辅助确认',signal?(signal.confirmed?.rsiPass??obs?.rsiPass):null,'15m RSI 重新穿回阈值'),
      opt('结构或动能辅助确认',signal?(signal.confirmed?signal.confirmed.higher||signal.confirmed.easing:obs?.higher||obs?.easing):null,
        '更高低点/更低高点，或动能减弱'),
      check('策略启动候选',safeCheck(valid?true:null,valid&&ready),disposition,
        '结构、行情源价格条件及资金风险通过','目标合约的价格、交易规格与账户另行复核','决定当前行动')
    ]],
    ['资金及风险',[
      check('区间有效',safeCheck(candidate,!!(rec||candidate?.validRange)),rec?fmt(rec.lower)+'–'+fmt(rec.upper):'—','有效价格边界','区间来自对应周期的支撑与压力','无有效区间则暂缓'),
      check('网格利润',safeCheck(rec,rec?.net>=defaults.minNetGridProfitPct),rec?fmt(rec.net)+'%':'—','最小单格净收益 ≥ '+defaults.minNetGridProfitPct+'%',
        '已扣估算手续费和滑点','无合格网格则暂缓'),
      check('最小订单',safeCheck(rec?.orderQty??rec?.minimumOrderQty,(rec?.orderQty??rec?.minimumOrderQty)>=rec?.minQty&&
        (rec?.orderQty??rec?.minimumOrderQty)*rec?.lower>=rec?.minNotional*(1-1e-10)),
        rec?.orderQty!=null?fmt(rec.orderQty)+' 币 / '+asMoney(rec.orderQty*rec.lower):
        rec?.minimumOrderQty!=null?fmt(rec.minimumOrderQty)+' 币（最小敞口估算）':'待核验',verifiedRules&&rec?fmt(rec.minQty)+' 币 / '+asMoney(rec.minNotional):'目标合约规格待核验',
        '按下限估算最小订单金额','订单规格须核验'),
      check('投入保证金',safeCheck(risk?.investment,(review?.investment??risk?.investment)<=risk?.capital),risk?.investment!=null?asMoney(review?.investment??risk.investment)+' · 估算最低 '+asMoney(risk.minimumInvestment):'—',
        asMoney(risk?.capital),'估算累积敞口所需保证金','超预算则暂缓'),
      check('压力损失',safeCheck(risk?.stressLoss,(review?.stressLoss??risk?.stressLoss)<=risk?.budget),asMoney(review?.stressLoss??risk?.stressLoss),asMoney(risk?.budget),'逐格累积仓位及止损滑点','超预算则暂缓'),
      check('止损及强平距离','UNKNOWN',rec?.orderQty!=null?'最大累积 '+fmt(rec.orderQty*rec.count)+' 币，强平价待核验':'—',
        '以实际强平价复核止损压力边界','公开行情无账户强平价及可用保证金','待人工复核'),
      check('行情有效',analyzable?'PASS':valid?'UNKNOWN':unavailable?'UNKNOWN':'FAIL',
        marketSource,'三个周期的完整收盘K线及有效价格','指标与分析价格采用同一行情来源','缺少有效行情则暂停'),
      check('币安永续交易规格',rulesEntry?.unavailable?'FAIL':verifiedRules?'PASS':'UNKNOWN',rulesSource,targetSymbol,
        rules?.verifiedAt?'规格核验时间 '+rules.verifiedAt:'等待币安永续规格核验','规格缺失时只给理论参数'),
      check('币安目标标记价',targetPrice&&!manual?'PASS':'UNKNOWN',
        targetPrice?asMoney(targetPrice)+' · '+targetPriceSource:'待核验',targetSymbol+' 实时标记价',
        manual?'手填价格用于复核，仍待实时核验':'分析价与目标标记价独立','待核验时仅供参考'),
      check('币安入场位置与触发',safeCheck(review,review?.inside&&review.trigger.mode!=='WAIT'),
        review?pct(review.position)+' · '+(review.trigger.price?asMoney(review.trigger.price):'无需触发'):'待核验',
        '使用目标标记价复核同一网格区间','使用原有入场位置范围','偏差影响入场时重新评估'),
      check('币安止盈止损边界',safeCheck(review,review?.boundaryReady),review?asMoney(review.price):'待核验',
        '当前标记价和触发价均在终止边界内','按原方案边界逐项复核','超出边界则重新评估')
    ]]
  ]
  const strategyStatus=!valid?'DATA_INVALID':rec?'CANDIDATE':signal?'OBSERVE':'WAIT_MARKET'
  const executionStatus=!valid?'DATA_UNVERIFIED':rulesEntry?.unavailable?'TARGET_UNAVAILABLE':
    marketRisk.reason?'SAFETY_PAUSED':!rec?'NOT_SUITABLE':
    recheckFailed?'REASSESS_REQUIRED':riskFailed?'RISK_FAILED':!verifiedRules?'RULES_UNVERIFIED':
    fallbackUsed||!fundingKnown?'REFERENCE_ONLY':!ready?'WAIT_PRICE':!directlyComparable?'REFERENCE_ONLY':'ACCOUNT_REVIEW'
  const legacyTrigger=rec&&!ready&&candidate.executionSettings.trigger.mode==='IMMEDIATE'?
    buildTrigger({state:chosenState,markPrice:targetPrice??price,lower:rec.lower,upper:rec.upper,
      tickSize:rec.tickSize,theoretical:rec.theoretical,launchStatus:'WAIT_PRICE',dataValid:true}):
    review?.boundaryReady&&review.trigger.mode!=='WAIT'&&(ready||review?.trigger.mode==='WAIT_PRICE')?
      review.trigger:candidate?.executionSettings.trigger
  const plannedTrigger=intraday&&rec?entryTrigger(rec,targetPrice??price,{
    immediate:executionStatus==='ACCOUNT_REVIEW',
    waiting:executionStatus==='WAIT_PRICE'&&directlyComparable&&selection.priority==='P3'&&
      !fallbackUsed&&!latestShock&&!noisy&&review?.boundaryReady&&review.budgetPass===true&&risk?.passed===true
  }):legacyTrigger
  if(intraday&&rec) {
    if(plannedTrigger.mode==='WAIT'){
      disposition='仅参考 · 暂不设触发'
      action=marketRisk.reason?pause:'等待重新评估'
      next=plannedTrigger.reason+' '+(marketRisk.reason??'')+' '+(risk?.failures.join('。')??'')
    } else if(plannedTrigger.mode==='WAIT_PRICE') {
      next='标记价'+(plannedTrigger.direction==='DOWN'?'回落':'回升')+'到 '+asMoney(plannedTrigger.price)+' 后重新核对趋势、预算与账户。'
    }
    if(review)review.trigger=plannedTrigger
    if(!directlyComparable&&source?.live)next='仅按行情源估算区间，请用币安目标合约标记价复核。'+next
    if(!source?.live)next='报价失效，仅保留收盘价参考。等待行情更新。'
    const entry=checklist[2][1].find(item=>item.name==='币安入场位置与触发')
    if(entry)entry.actualValue=review?pct(review.position)+' · '+(plannedTrigger.price?asMoney(plannedTrigger.price):plannedTrigger.mode==='WAIT'?'暂缓设置':'无需触发'):'待核验'
  }
  const startupAdvice=intraday&&plannedTrigger?.mode==='WAIT_PRICE'?'等待标记价进入有效区，到价复核':executionStatus==='ACCOUNT_REVIEW'?'价格与预算通过，确认币安账户后再考虑启动':'不建议立即启动'
  if(intraday){
    const item=checklist[1][1].find(x=>x.name==='策略启动候选')
    item.actualValue=disposition
    item.status=executionStatus==='ACCOUNT_REVIEW'?'PASS':!valid?'UNKNOWN':'FAIL'
  }
  const referencePlan=valid&&rec?{...candidate,...(intraday?{recommendation:{...rec,trigger:plannedTrigger}}:{}),executionSettings:{...candidate.executionSettings,
    trigger:{...plannedTrigger,executable:false}}}:null
  if(short){
    checklist[0][1].push(check((intraday?'1H':'4H')+'趋势背景',background?'PASS':'UNKNOWN',
      ({BULL:'偏多',BEAR:'偏空',FLAT:'中性'})[background]??'待核验','仅提示较高周期方向','参与风险观察','不作为普通候选的否决条件'))
    checklist[0][1].push(check('结构噪声',safeCheck(noise,!noisy),pct(noise),'< '+pct(mode.noiseThreshold),
      '相邻非零涨跌方向反复切换','过高时保留参数并暂缓启动'))
    checklist[2][1].push(check('资金费估算',funding?.rate!=null?'PASS':'UNKNOWN',
      funding?.rate!=null?pct(funding.rate)+' × '+funding.periods+'期':'待核验','核对目标合约和下一结算时间',
      funding?.source??'资金费未纳入已知压力损失','缺失时保持参考级别'))
  }
  const runtime=useReversal?'最长 '+mode.reverseHours+' 小时':mode.trendReviewHours?
    mode.trendReviewHours+' 小时后重新评估':'按趋势持续复核'
  if(intraday&&pulse)checklist[0][1].push(check('日内突破',pulse.confirmed?'FAIL':pulse.warning?'UNKNOWN':'PASS',
    pulse.message,'两次同向收盘或5分钟收盘确认','一次越界仅预警，连续确认后暂停新网格','强趋势和止损独立生效'))
  const shownTrend={...trendPlan,reason:labelsFor(trendPlan.reason)}
  const shownReversal={...reversalPlan,reason:labelsFor(reversalPlan.reason)}
  return {pulse,quotedAt:source?.live?(source.quote.oldestAt??source.quote.at):null,action:labelsFor(action),disposition,next:labelsFor(next),mode,labels,background,noise,funding,runtime,riskRewardTarget:original.riskRewardTarget,regime,marketSource,targetExchange,targetSymbol,rulesSource,strategyStatus,
    entryStatus:finalDecision.entryStatus,executionStatus,finalDecision:{...finalDecision,reason:labelsFor(finalDecision.reason)},planTier,riskLevel,riskRating,startupAdvice,marketRisk,trendPlan:shownTrend,reversalPlan:shownReversal,referencePlan,ended,
    targetPrice,targetPriceSource,priceDiff,review,currency,price,trend,shock,over,position:pos,chasing,rangeHint,
    checklist:checklist.map(([title,items])=>[title,items.map(item=>
      item.name.endsWith('趋势背景')||item.name==='结构噪声'||item.name==='资金费估算'?item:
        Object.fromEntries(Object.entries(item).map(([key,value])=>[key,labelsFor(value)])))]),
    variant,signal,activeExit,observation:obs,minReversalPayoff:GRID_SELECTION.minReversalPayoff,
    spotLive,
    levels4h,quarterLevels:s?.quarterLevels,
    hourlyMove:hourly?.move!=null?hourly.move/(hourly.close-hourly.move):undefined,strategy:useReversal?'逆势':'顺势',plan:referencePlan,base,hourly,fourHour,quarterly:s?.quarterly}
}

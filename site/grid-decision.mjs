import {analyze,ema,GRID_CONFIG as config} from './grid-engine.mjs'
import {generateAutoPlan,AUTO_PLAN_DEFAULTS as defaults} from './grid-auto-plan.mjs?v=2.1'
import {quarter,indicators,reversalSignals,reversalRange,structureLevels,REVERSAL_CONFIG as r} from './grid-reversal.mjs?v=2.2'

import {buildTrigger} from './grid-plan.mjs?v=2.1'
import {GRID_SELECTION,selectGridStrategy,reversalPayoff} from './grid-strategy-selector.mjs'
import {TARGET_SYMBOLS} from './grid-binance-rules.mjs'

const trendActions={BULL_RANGE:'顺势做多网格',BEAR_RANGE:'顺势做空网格',SIDEWAYS:'中性网格'}
const notReady='行情或账户条件待核验'
const pause='暂停启动网格'
const fmt=value=>Number.isFinite(value)?String(+value.toFixed(4)):'—'
const pct=value=>Number.isFinite(value)?fmt(value*100)+'%':'—'
const zone={BULL_RANGE:[.15,.55],BEAR_RANGE:[.45,.85],SIDEWAYS:[.30,.70]}
const positive=x=>Number.isFinite(x)&&x>0
const validBars=(bars,step,now)=>Array.isArray(bars)&&bars.length>=config.minClosedCandles&&
  bars.at(-1).end<now&&bars.at(-1).end>=Math.floor((now-config.ingestionGraceMs)/step)*step-1&&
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
    Math.max(p.highStress,price)*2*(p.takerFee+p.slippageRate)
  const stressLoss=risk.passed==null?null:p.orderQty*p.count*stressUnit
  const investment=risk.passed==null?null:Math.ceil(p.orderQty*p.count*high/p.leverage*100)/100
  const budgetPass=stressLoss==null?null:stressLoss<=risk.budget&&investment<=risk.capital
  return {price,position,inside,trigger,boundaryReady,stressLoss,investment,budgetPass}
}

export function gridDecision(row,{now=Date.now(),unavailable=false,variant='V2.2',preferences={},targetSymbol,
  rulesEntry,manualMark}={}) {
  const baseSymbol=row.baseSymbol??'BTCUSDT'
  targetSymbol=TARGET_SYMBOLS.includes(targetSymbol)&&targetSymbol.slice(0,-4)===baseSymbol.slice(0,-4)?targetSymbol:baseSymbol
  const currency=targetSymbol.slice(-4), targetExchange='Binance'
  const asMoney=value=>Number.isFinite(value)?fmt(value)+' '+currency:'—'
  const hour=quarter*4
  const triple=(h,f,q)=>validBars(h,hour,now)&&validBars(f,4*hour,now)&&validBars(q,quarter,now)
  const current=q=>q?.expiresAt>now&&positive(q.markPrice)
  const binanceBars=triple(row.futuresBars1h,row.futuresBars4h,row.futuresBars15m)
  const futures=current(row.quote)&&binanceBars
  const alt=row.reference
  const okxBars=alt&&triple(alt.hourly,alt.fourHour,alt.quarterly)
  const okxLive=okxBars&&current(alt)
  const spotBars=triple(row.spotHourly,row.spotFourHour,row.spotQuarterly)
  const useBinance=futures||!okxLive&&binanceBars&&!spotBars
  const okx=!useBinance&&okxBars&&(okxLive||!spotBars)
  const marketSource=useBinance?(futures?'Binance 永续':'Binance 永续收盘K线'):
    okx?(okxLive?'OKX 永续':'OKX 永续收盘K线'):spotBars?(row.spotSource??'Binance 现货'):'来源待核验'
  const h=useBinance?row.futuresBars1h:okx?alt.hourly:row.spotHourly
  const f=useBinance?row.futuresBars4h:okx?alt.fourHour:row.spotFourHour
  const q=useBinance?row.futuresBars15m:okx?alt.quarterly:row.spotQuarterly
  const valid=!unavailable&&!row.error&&(futures||okxLive||spotBars)
  const base=h?.length>=250&&f?.length>=250?analyze(h,f):null
  const s=h?.length&&q?.length?reversalSignals(h,q):null
  const spotLive=!useBinance&&!okx&&row.spotQuote?.expiresAt>now&&positive(row.spotQuote.price)
  const price=futures?row.quote.markPrice:okx&&okxLive?alt.markPrice:spotLive?row.spotQuote.price:q?.at(-1)?.close
  const lastPrice=futures?row.quote.lastPrice:okx&&okxLive?alt.lastPrice:price
  const rules=rulesEntry?.rules??(!rulesEntry&&targetSymbol===baseSymbol?row.exchangeRules:null)
  const rulesSource=rulesEntry?.source??(rules?'币安永续 API':'币安永续规格待核验')
  const manual=manualMark?.symbol===targetSymbol&&manualMark.expiresAt>now&&positive(manualMark.price)
  const officialTarget=row.targetQuotes?.[targetSymbol]??(targetSymbol===baseSymbol?row.quote:null)
  const targetPrice=manual?manualMark.price:current(officialTarget)?officialTarget.markPrice:null
  const targetPriceSource=manual?'手填币安标记价':targetPrice?'币安实时标记价':'币安标记价待核验'
  const directlyComparable=futures&&targetSymbol===baseSymbol&&!manual
  const priceDiff=targetPrice!=null&&positive(price)?(targetPrice-price)/price:null
  const trend=base?.checks.find(([name,,,pass])=>name==='4H 多头'&&pass)?'BULL':
    base?.checks.find(([name,,,pass])=>name==='4H 空头'&&pass)?'BEAR':base?'FLAT':null
  const state=base?.state==='STRONG_TREND'?({BULL:'STRONG_BULL',BEAR:'STRONG_BEAR',FLAT:'WAIT'})[trend]:
    base?.state==='TREND_INVALID'?'WAIT':base?.state
  const hourly=s?.hourly??(h?.length?indicators(h).at(-1):null)
  const fourHour=f?.length?indicators(f).at(-1):null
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
  const inputs={targetRules:rules,currency,marketData:{kind:futures||okxLive?'PERPETUAL':'SPOT',
    hourly:h,fourHour:f,markPrice:price,lastPrice:lastPrice??price},locationFilter:variant!=='A'}
  const levels4h=f?.length?structureLevels(f):null
  const confirmedRange=trend==='FLAT'&&state==='WAIT'&&base.metrics.history.at(-1)<config.adxRange&&
    Math.abs(base.metrics.slope)<=config.flatThresholdPct&&levels4h?.support<price&&price<levels4h?.resistance
  const trendState=confirmedRange?'SIDEWAYS':state
  const trendReference=generateAutoPlan({...inputs,state:trendState,preferences})
  const trendBounds=trendReference.recommendation
  const original={...defaults,...preferences}
  const reverseConfig={...preferences,capital:original.capital*r.capitalFraction,maxLossPct:original.maxLossPct*r.lossFraction/r.capitalFraction,
    maxLeverage:Math.min(r.maxLeverage,original.maxLeverage),minGridCount:r.minCount,maxGridCount:r.maxCount,
    minRangeATR:0,maxRangeATR:Infinity,stopBufferATR:r.stopATR,
    targetSpacingATR:r.targetSpacing,minSpacingATR:r.minSpacing,maxSpacingATR:r.maxSpacing}
  const reversalReference=rev&&generateAutoPlan({...inputs,state:d,reversal:rev,preferences:reverseConfig})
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
  const marketRisk={level:!valid?'待核验':strong||sustained?'高':signal?'观察':'常规',
    reason:!valid?(row.error||row.quarterError||row.futuresBarsError||row.referenceError||
      ((binanceBars||okxBars)?'永续报价已过期，当前收盘结构仅供观察。':'')||
      '需要三个周期的连续收盘K线及有效行情。请刷新后复核。'):
      rulesEntry?.unavailable?'币安目标合约当前不可用，暂停启动。':
      strong?'ADX持续上升且处于强趋势环境，等待强度回落并形成有效震荡。':
      sustained?'连续15m异常波动仍在持续，等待波动降温后刷新复核。':null}
  const toCheck=(raw,direction)=>{
    const reference=raw?.marketSuitable?raw:null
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
    invalidation:'阶段极值或15m突破位失守、到达止盈止损、4H方向转换或12小时到期后重算。'})

  const finalDecision=selectGridStrategy({marketState:state,trendPlan,
    reversalPlan:{...reversalPlan,reference:activeExit||!marketSpaceOK||!matchingTrend||!edgeReady?null:reversalPlan.reference},
    reversalSignal:signal,marketRisk})
  const useReversal=finalDecision.main==='reversal'
  const chosen=useReversal?reversalPlan:trendPlan
  const candidate=finalDecision.main?chosen.reference:null
  const rec=candidate?.recommendation, risk=candidate?.riskEstimate
  const verifiedRules=!!rules
  const review=candidate?chosen.review:null
  const recheckFailed=!!(review&&!directlyComparable&&(!review.inside||review.inside!==rec?.ready||
    !review.boundaryReady||review.budgetPass===false||useReversal&&!spaceOK))
  const riskFailed=chosen.riskPassed===false
  const ready=finalDecision.entryStatus==='READY'
  let action=pause, disposition='暂不启动', next=finalDecision.reason
  if(!valid) {
    action=notReady;disposition='行情待核验'
  } else if(ready) {
    action=useReversal?(signal.side===1?'逆势反弹做多网格':'逆势回落做空网格'):trendActions[trendState]
    disposition=directlyComparable?'立即启动候选 · 待账户复核':'币安网格参考参数'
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
    const failures=[trendPlan,reversalPlan].filter(plan=>plan.riskPassed===false).map(plan=>
      (plan===trendPlan?'顺势':'逆势')+'：'+(plan.reference?.riskEstimate.failures.join('；')||'按目标价估算后超预算'))
    next+=' '+failures.join('。')+'。'
  }
  if(recheckFailed){
    if(!marketRisk.reason&&!riskFailed)disposition='币安价格复核未通过'
    next+=' 目标标记价影响入场、止盈止损或预算，需重新评估。'
  }
  if(valid&&candidate)next+=' '+chosen.invalidation
  if(valid&&useReversal&&activeReversal)
    next+=' 逆势观察截止 '+new Date(signal.confirmed.at+r.expiryMs+8*3600000).toISOString().slice(0,16).replace('T',' ')+'（北京时间）。'
  if(valid)next+=' 请人工确认该标的已有网格，避免重复投入或反向敞口。'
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
        '结构及行情源价格条件通过','目标合约的价格、交易规格与账户另行复核','决定当前行动')
    ]],
    ['资金及风险',[
      check('区间有效',safeCheck(candidate,!!(rec||candidate?.validRange)),rec?fmt(rec.lower)+'–'+fmt(rec.upper):'—','有效价格边界','区间来自对应周期的支撑与压力','无有效区间则暂缓'),
      check('网格利润',safeCheck(rec,rec?.net>=defaults.minNetGridProfitPct),rec?fmt(rec.net)+'%':'—','最小单格净收益 ≥ '+defaults.minNetGridProfitPct+'%',
        '已扣估算手续费和滑点','无合格网格则暂缓'),
      check('最小订单',safeCheck(rec?.orderQty,rec?.orderQty>=rec?.minQty&&rec?.orderQty*rec?.lower>=rec?.minNotional*(1-1e-10)),
        rec?.orderQty!=null?fmt(rec.orderQty)+' 币 / '+asMoney(rec.orderQty*rec.lower):'待核验',verifiedRules&&rec?fmt(rec.minQty)+' 币 / '+asMoney(rec.minNotional):'目标合约规格待核验',
        '按下限估算最小订单金额','订单规格须核验'),
      check('投入保证金',safeCheck(risk?.investment,(review?.investment??risk?.investment)<=risk?.capital),risk?.investment!=null?asMoney(review?.investment??risk.investment)+' · 估算最低 '+asMoney(risk.minimumInvestment):'—',
        asMoney(risk?.capital),'估算累积敞口所需保证金','超预算则暂缓'),
      check('压力损失',safeCheck(risk?.stressLoss,(review?.stressLoss??risk?.stressLoss)<=risk?.budget),asMoney(review?.stressLoss??risk?.stressLoss),asMoney(risk?.budget),'逐格累积仓位及止损滑点','超预算则暂缓'),
      check('止损及强平距离','UNKNOWN',rec?.orderQty!=null?'最大累积 '+fmt(rec.orderQty*rec.count)+' 币，强平价待核验':'—',
        '以实际强平价复核止损压力边界','公开行情无账户强平价及可用保证金','待人工复核'),
      check('行情有效',valid?'PASS':unavailable?'UNKNOWN':'FAIL',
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
    !ready?'WAIT_PRICE':!directlyComparable?'REFERENCE_ONLY':'ACCOUNT_REVIEW'
  const plannedTrigger=rec&&!ready&&candidate.executionSettings.trigger.mode==='IMMEDIATE'?
    buildTrigger({state:useReversal?d:trendState,markPrice:targetPrice??price,lower:rec.lower,upper:rec.upper,
      tickSize:rec.tickSize,theoretical:rec.theoretical,launchStatus:'WAIT_PRICE',dataValid:true}):
    review?.boundaryReady&&review.trigger.mode!=='WAIT'&&(ready||review?.trigger.mode==='WAIT_PRICE')?
      review.trigger:candidate?.executionSettings.trigger
  const referencePlan=valid&&rec?{...candidate,executionSettings:{...candidate.executionSettings,
    trigger:{...plannedTrigger,executable:false}}}:null
  return {action,disposition,next,regime,marketSource,targetExchange,targetSymbol,rulesSource,strategyStatus,
    entryStatus:finalDecision.entryStatus,executionStatus,finalDecision,marketRisk,trendPlan,reversalPlan,referencePlan,ended,
    targetPrice,targetPriceSource,priceDiff,review,currency,price,trend,shock,over,position:pos,chasing,rangeHint,
    checklist,variant,signal,activeExit,observation:obs,minReversalPayoff:GRID_SELECTION.minReversalPayoff,
    spotLive,
    levels4h,quarterLevels:s?.quarterLevels,
    hourlyMove:hourly?.move!=null?hourly.move/(hourly.close-hourly.move):undefined,strategy:useReversal?'逆势':'顺势',plan:referencePlan,base,hourly,fourHour,quarterly:s?.quarterly}
}

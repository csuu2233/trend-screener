import {analyze,ema,GRID_CONFIG as config} from './grid-engine.mjs'
import {generateAutoPlan,AUTO_PLAN_DEFAULTS as defaults} from './grid-auto-plan.mjs?v=2'
import {quarter,indicators,reversalSignals,reversalRange,structureLevels,REVERSAL_CONFIG as r} from './grid-reversal.mjs?v=2'

const trendActions={BULL_RANGE:'顺势做多网格',BEAR_RANGE:'顺势做空网格',SIDEWAYS:'中性网格'}
const notReady='行情或账户条件待核验'
const pause='暂停启动网格'
const fmt=value=>Number.isFinite(value)?String(+value.toFixed(4)):'—'
const pct=value=>Number.isFinite(value)?fmt(value*100)+'%':'—'
const asMoney=value=>Number.isFinite(value)?fmt(value)+' USDT':'—'
const zone={BULL_RANGE:[.15,.55],BEAR_RANGE:[.45,.85],SIDEWAYS:[.30,.70]}
const validBars=(bars,step,now)=>bars?.length>=config.minClosedCandles&&
  bars.at(-1).end<now&&bars.at(-1).end>=Math.floor((now-config.ingestionGraceMs)/step)*step-1
const safeCheck=(actual,pass)=>actual==null?'UNKNOWN':pass?'PASS':'FAIL'
const check=(name,status,actualValue,requiredValue,reason,impact)=>({name,status,actualValue,requiredValue,reason,impact})
const opt=(name,value,threshold)=>check(name,value==null?'NA':value?'PASS':'FAIL',
  value==null?'—':value?'已确认':'未确认',threshold,'至少一项辅助条件通过','单项未通过不阻止候选')

export function gridDecision(row,{now=Date.now(),unavailable=false,variant='C',preferences={}}={}) {
  const hour=quarter*4
  const triple=(h,f,q)=>validBars(h,hour,now)&&validBars(f,4*hour,now)&&validBars(q,quarter,now)
  const binanceBars=triple(row.futuresBars1h,row.futuresBars4h,row.futuresBars15m)
  const futures=row.quote?.expiresAt>now&&binanceBars
  const alt=row.reference
  const okxBars=alt&&triple(alt.hourly,alt.fourHour,alt.quarterly)
  const okxLive=okxBars&&alt.expiresAt>now
  const spotBars=triple(row.spotHourly,row.spotFourHour,row.spotQuarterly)
  const useBinance=futures||!okxLive&&binanceBars&&!spotBars
  const okx=!useBinance&&okxBars&&(okxLive||!spotBars)
  const observationOnly=okx||useBinance&&!futures
  const marketSource=useBinance?(futures?'Binance 永续':'Binance 永续收盘K线'):
    okx?(okxLive?'OKX 永续':'OKX 永续收盘K线'):row.spotQuarterly?'Binance 现货':'来源待核验'
  const h=useBinance?row.futuresBars1h:okx?alt.hourly:row.spotHourly
  const f=useBinance?row.futuresBars4h:okx?alt.fourHour:row.spotFourHour
  const q=useBinance?row.futuresBars15m:okx?alt.quarterly:row.spotQuarterly
  const valid=!unavailable&&!row.error&&triple(h,f,q)
  const base=h?.length>=250&&f?.length>=250?analyze(h,f):null
  const s=h?.length&&q?.length?reversalSignals(h,q):null
  const price=futures?row.quote.markPrice:okx&&okxLive?alt.markPrice:
    !observationOnly&&row.spotQuote?.expiresAt>now?row.spotQuote.price:q?.at(-1)?.close
  const trend=base?.checks.find(([name,,,pass])=>name==='4H 多头'&&pass)?'BULL':
    base?.checks.find(([name,,,pass])=>name==='4H 空头'&&pass)?'BEAR':base?'FLAT':null
  const state=base?.state==='STRONG_TREND'?({BULL:'STRONG_BULL',BEAR:'STRONG_BEAR',FLAT:'WAIT'})[trend]:
    base?.state==='TREND_INVALID'?'WAIT':base?.state
  const hourly=s?.hourly??(h?.length?indicators(h).at(-1):null)
  const fourHour=f?.length?indicators(f).at(-1):null
  let signal=variant==='C'?s?.event:null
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
  if(fourHourReversed)signal=null
  const d=signal?.side===1?'BULL_RANGE':'BEAR_RANGE'
  const inputs={quote:futures?row.quote:null,exchangeRules:row.exchangeRules,spotPrice:price,
    spotBars:{hourly:h,fourHour:f,rules:row.spotRules},futuresBars1h:futures?h:null,futuresBars4h:futures?f:null,
    locationFilter:variant!=='A'}
  const trendPlan=generateAutoPlan({...inputs,state,preferences})
  const trendBounds=trendPlan.recommendation
  const original={...defaults,...preferences}
  const reverseConfig={...preferences,capital:original.capital*r.capitalFraction,maxLossPct:original.maxLossPct*r.lossFraction/r.capitalFraction,
    maxLeverage:Math.min(r.maxLeverage,original.maxLeverage),minGridCount:r.minCount,maxGridCount:r.maxCount,
    minRangeATR:0,maxRangeATR:Infinity,stopBufferATR:r.stopATR,
    targetSpacingATR:r.targetSpacing,minSpacingATR:r.minSpacing,maxSpacingATR:r.maxSpacing}
  const reversed=rev&&generateAutoPlan({...inputs,state:d,reversal:rev,preferences:reverseConfig})
  const candidate=observationOnly?null:signal?reversed:trendPlan
  const rec=candidate?.recommendation, risk=candidate?.riskEstimate
  const rules=futures?row.exchangeRules:row.spotRules
  const verifiedRules=rules&&[rules.tickSize,rules.stepSize,rules.minQty,rules.minNotional].every(x=>Number.isFinite(+x)&&+x>0)
  const trendZone=zone[state]
  const pos=trendBounds?.position
  const chasing=state==='BEAR_RANGE'&&pos<=.20?'追空':state==='BULL_RANGE'&&pos>=.80?'追涨':null
  const rangeHint=trendZone&&trendBounds?trendZone.map(x=>fmt(trendBounds.lower+x*(trendBounds.upper-trendBounds.lower))).join('–')+' USDT':null
  const activeReversal=!!signal?.confirmed
  const recentExit=variant==='C'&&s?.completed&&s.completed.confirmed.at!==signal?.confirmed?.at?s.completed.exit:null
  const activeExit=!!(activeReversal&&rev&&(signal.side*(price-signal.confirmed.target)>=0||
    signal.side*(price-signal.extreme)<=-r.stopATR*signal.confirmed.atr))
  let action=pause, disposition='暂停', next=candidate?.reasons?.[0]??'等下一根完整15m收盘后复核。'
  if(!valid || (!verifiedRules&&!observationOnly)) {
    action=notReady;disposition='待人工复核'
    next=row.error||row.quarterError||row.futuresBarsError||
      (!valid?'等待三个周期的连续完整K线，或手动刷新。':'交易步长或最小订单规格缺失，请刷新并在币安核验。')
  } else if(signal&&!activeReversal) {
    action=signal.side===1?'等待超跌企稳':'等待超涨受阻'
    next=(signal.side===1?'等待15m收盘突破':'等待15m收盘跌破')+
      (obs?.level?' '+fmt(obs.level)+' USDT':'尚待确认的次级结构位')+
      '，且阶段极值 '+fmt(signal.extreme)+' USDT 保持有效。'
  } else if(observationOnly) {
    action=notReady;disposition=marketSource+' · 仅观察'
    next=okxLive?'基于 OKX 标记价及同源收盘K线观察。币安恢复后重新生成该平台的网格参数。':
      '实时标记价已过期，当前基于已收盘K线观察。刷新并取得币安有效报价后再计算参数。'
  } else if(activeExit) {
    next='价格已到达逆势终止边界，复核已有网格退出。'
  } else if(rec && !risk.passed) {
    action=notReady;disposition='待人工复核';next=risk.failures.join('；')+'。复核资金与风险后重新评估。'
  } else if(rec && candidate.launchStatus==='WAIT_PRICE') {
    action=signal?pause:({BULL_RANGE:'等待回调做多',BEAR_RANGE:'等待反弹做空'})[state]??pause
    disposition='等待触发';next='观察 '+(rangeHint&&!signal?rangeHint:asMoney(candidate.executionSettings.trigger.price))+'，重新检查完整15m结构、趋势和风险。'
  } else if(rec) {
    action=signal?(signal.side===1?'逆势反弹做多网格':'逆势回落做空网格'):trendActions[state]
    disposition=futures?'立即启动候选 · 待账户复核':'现货参考 · 待人工复核'
    next='在币安复核同一 USDT 合约的可用资金、最低投入和强平距离。'
  }
  if(valid&&observationOnly&&signal&&!activeReversal)next+=' 当前为 '+marketSource+'观察，币安参数待刷新。'
  if(activeReversal) next+=' 逆势观察截止 '+new Date(signal.confirmed.at+r.expiryMs+8*3600000).toISOString().slice(0,16).replace('T',' ')+'（北京时间）。'
  if(fourHourReversed)next+=' 4H已形成新方向，复核原逆势网格退出；当前按顺势条件评估。'
  if(recentExit)next+=' '+recentExit+'。如形成新的4H趋势，按当下状态重新评估。'
  const regime=({BULL_RANGE:'震荡偏多',BEAR_RANGE:'震荡偏空',SIDEWAYS:'横盘震荡',STRONG_BULL:'强势上涨',
    STRONG_BEAR:'强势下跌',WAIT:'等待确认'})[state]??'待核验'
  const over=hourly?.rsi==null?'待核验':[
    hourly.rsi<=r.lowRSI||hourly.low<=hourly.lower?'超跌':null,
    hourly.rsi>=r.highRSI||hourly.high>=hourly.upper?'超涨':null].filter(Boolean).join(' / ')||'无'
  const shock=signal?.shock?(signal.side===1?'快速下跌':'快速上涨'):'无活跃异常涨跌'
  const stage=signal?(signal.side===1?'止跌':'受阻'):'止跌或受阻'
  const checklist=[
    ['趋势环境',[
      check('4H趋势方向',safeCheck(trend,!!trendActions[state]),regime,'原4H EMA20/50规则','强趋势或方向未定限制顺势网格','顺势筛选'),
      check('1H趋势强度',safeCheck(base?.metrics.history,!!trendActions[state]),base?.metrics.history.map(fmt).join(' → ')??'—',
        state==='SIDEWAYS'?'ADX < 20':'定向 ADX < 25','使用完整1H ADX及变化方向','顺势筛选'),
      check('异常波动',safeCheck(hourly,!signal?.shock),signal?.shock?shock+' · '+fmt(signal.normalized)+'× ATR':shock,
        '|涨跌| < 2×此前1H ATR','保留最近异常观察状态','活跃异常优先于顺势'),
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
      check('启动候选',safeCheck(valid?true:null,valid&&rec?.ready&&risk?.passed&&!activeExit),disposition,
        '结构、价格及估算资金条件均通过','如有候选仍须复核账户','决定当前行动')
    ]],
    ['资金及风险',[
      check('区间有效',safeCheck(candidate,!!(rec||candidate?.validRange)),rec?fmt(rec.lower)+'–'+fmt(rec.upper):'—','有效价格边界','区间来自对应周期的支撑与压力','无有效区间则暂缓'),
      check('网格利润',safeCheck(rec,rec?.net>=defaults.minNetGridProfitPct),rec?fmt(rec.net)+'%':'—','最小单格净收益 ≥ '+defaults.minNetGridProfitPct+'%',
        '已扣估算手续费和滑点','无合格网格则暂缓'),
      check('最小订单',safeCheck(rec,rec?.orderQty>=rec?.minQty&&rec?.orderQty*rec?.lower>=rec?.minNotional*(1-1e-10)),
        rec?fmt(rec.orderQty)+' 币 / '+asMoney(rec.orderQty*rec.lower):'—',rec?fmt(rec.minQty)+' 币 / '+asMoney(rec.minNotional):'交易所规格',
        '按下限估算最小订单金额','订单规格须核验'),
      check('投入保证金',safeCheck(risk,risk?.investment<=risk?.capital),risk?asMoney(risk.investment)+' · 估算最低 '+asMoney(risk.minimumInvestment):'—',
        asMoney(risk?.capital),'估算累积敞口所需保证金','超预算则暂缓'),
      check('压力损失',safeCheck(risk,risk?.stressLoss<=risk?.budget),asMoney(risk?.stressLoss),asMoney(risk?.budget),'逐格累积仓位及止损滑点','超预算则暂缓'),
      check('止损及强平距离','UNKNOWN',rec?'最大累积 '+fmt(rec.orderQty*rec.count)+' 币，强平价待核验':'—',
        '以实际强平价复核止损压力边界','公开行情无账户强平价及可用保证金','待人工复核'),
      check('行情有效',valid&&futures?'PASS':valid?'UNKNOWN':'FAIL',
        futures?'USDⓈ-M USDT 永续标记价':observationOnly?marketSource+' · 仅观察':valid?'现货参考':'缺失、异常或过期','三个已收盘周期及新鲜合约报价',
        futures?'行情校验通过':row.quoteError||row.quarterError||'等待有效合约行情','异常行情阻止执行')
    ]]
  ]
  const plan=valid&&!activeExit&&rec?{...candidate,executionSettings:{...candidate.executionSettings,
    trigger:{...candidate.executionSettings.trigger,executable:false}}}:null
  return {action,disposition,next,regime,marketSource,price,trend,shock,over,position:pos,chasing,rangeHint,checklist,variant,signal,activeExit,
    spotLive:!futures&&row.spotQuote?.expiresAt>now,
    levels4h:f?.length?structureLevels(f):null,quarterLevels:s?.quarterLevels,
    hourlyMove:hourly?.move!=null?hourly.move/(hourly.close-hourly.move):undefined,strategy:signal?'逆势':'顺势',plan,base,hourly,fourHour,quarterly:s?.quarterly}
}

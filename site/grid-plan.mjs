import {positive,roundToTick,riskBudget,priceStops,checkExposure} from './grid-risk.mjs?v=2.1'

export const EXECUTION_CONFIG = Object.freeze({
  triggerPriceType:'MARK_PRICE',stopPriceType:'MARK_PRICE',stopMode:'AUTO',
  riskRewardTarget:1.5,defaultMaxLossPct:5,isolatedMargin:true,autoAddMargin:false,
  trailingUp:false,trailingDown:false,openPositionOnCreation:false,closeOnTpSl:true,closeOnRisk:true,
  longEntryPosition:.30,shortEntryPosition:.70,neutralEntryPosition:.50
})
const c = EXECUTION_CONFIG
export const directions = Object.freeze({BULL_RANGE:'LONG',BEAR_RANGE:'SHORT',SIDEWAYS:'NEUTRAL'})
export const modeNames = {PRICE:'委托价格',PNL:'PNL',ROI:'ROI'}
export const typeName = type => type === 'LATEST_PRICE' ? '最新价' : '标记价格'
const ratio = {BULL_RANGE:c.longEntryPosition,BEAR_RANGE:c.shortEntryPosition,SIDEWAYS:c.neutralEntryPosition}

export function buildTrigger({state,markPrice,lower,upper,tickSize,launchStatus,dataValid,theoretical=false,priceType=c.triggerPriceType}) {
  const disabled = reason=>({mode:'WAIT',enabled:false,executable:false,price:null,priceType,reason})
  if (!dataValid) return disabled('行情数据无效')
  if (!directions[state] || ['WAIT_MARKET','REJECTED'].includes(launchStatus))
    return disabled('市场状态或风险校验未通过')
  const raw = lower + (upper-lower)*ratio[state]
  const price = theoretical ? raw : roundToTick(raw,tickSize)
  if (!positive(markPrice) || !(price>lower && price<upper)) return disabled('触发价格或区间精度无效')
  if (launchStatus==='READY_FOR_REVIEW')
    return {mode:'IMMEDIATE',enabled:false,executable:true,price:null,priceType,reason:'趋势及价格位置满足启动条件'}
  return {mode:'WAIT_PRICE',enabled:true,executable:false,price,priceType,
    direction:price===markPrice?'AT':price<markPrice?'DOWN':'UP',requiresTrendRecheck:true,
    reason:'观察价格到位后重新验证EMA、ADX及风险'}
}

export function atr14(candles) {
  if (candles.length<=14) return NaN
  let seed=0,atr
  for (let i=1;i<candles.length;i++) {
    const {high,low}=candles[i], prev=candles[i-1].close
    const tr=Math.max(high-low,Math.abs(high-prev),Math.abs(low-prev))
    if (i<=14) seed+=tr
    if (i===14) atr=seed/14
    if (i>14) atr=(13*atr+tr)/14
  }
  return atr
}

export function makePlan(input) {
  const {state,dataValid,quote,lower,upper,atr,initialMargin,maxLossUSDT,maxLossPct,
    targetProfitUSDT,primary,alternative,preset=c.stopMode}=input
  const triggerType=input.triggerType??c.triggerPriceType, stopType=input.stopType??c.stopPriceType
  const triggerRef=triggerType==='LATEST_PRICE'?quote?.lastPrice:quote?.markPrice
  const stopRef=stopType==='LATEST_PRICE'?quote?.lastPrice:quote?.markPrice
  const triggerArgs={state,markPrice:triggerRef,lower,upper,tickSize:quote?.tickSize,dataValid,priceType:triggerType}
  const limits=riskBudget(initialMargin,maxLossUSDT,maxLossPct??c.defaultMaxLossPct)
  const reject=(status,reason)=>({status,reason,limits,trigger:buildTrigger({...triggerArgs,launchStatus:status})})
  const direction=directions[state]
  if (!dataValid || !direction) return reject('WAIT_MARKET',dataValid?'等待可启动的市场结构':'现货或合约行情无法核验或已过期')
  if (![lower,upper,atr,triggerRef,stopRef,quote?.markPrice].every(positive) || lower>=upper || !limits ||
      ![triggerType,stopType].every(type=>['MARK_PRICE','LATEST_PRICE'].includes(type)) ||
      (targetProfitUSDT!=null && !positive(targetProfitUSDT)))
    return reject('REJECTED','核对区间、ATR、正数风险限额、盈利目标和初始保证金')
  const proposed=buildTrigger({...triggerArgs,launchStatus:'WAIT_PRICE'})
  if (!proposed.enabled) return reject('REJECTED',proposed.reason)
  const width=upper-lower
  const lo=direction==='NEUTRAL'?lower+.35*width:lower
  const hi=direction==='NEUTRAL'?lower+.65*width:upper
  const ready=triggerRef>=lo && triggerRef<=hi &&
    (direction==='NEUTRAL'||(direction==='LONG'?triggerRef<=proposed.price:triggerRef>=proposed.price))
  const stops=priceStops({lower,upper,atr,tickSize:quote.tickSize,reference:stopRef,trigger:ready?null:proposed.price,direction})
  if (!stops.valid) return reject('REJECTED','上下终止价须分别低于、高于止盈止损参考价及启用的网格触发价')
  const riskArgs={direction,lower,upper,atr,stops,markPrice:quote.markPrice,budget:limits.budget,initialMargin}
  let scenario=primary||{}, risk=checkExposure(scenario,riskArgs), resized=false
  if (!risk.ok && alternative?.leverage<scenario.leverage && alternative?.qty<scenario.qty) {
    const checked=checkExposure(alternative,riskArgs)
    if (checked.ok) {scenario=alternative;risk=checked;resized=true}
  }
  if (!risk.ok) return {...reject('REJECTED',risk.reason+'。无已通过校验的低杠杆、低仓位方案。'),risk}
  const target=targetProfitUSDT ?? limits.budget*(input.riskRewardTarget ?? c.riskRewardTarget)
  if (!positive(target)) return reject('REJECTED','盈利目标或盈亏比无效')
  const stopLossUSDT=-limits.budget, takeProfitUSDT=target
  const stopLossROI=100*stopLossUSDT/initialMargin, takeProfitROI=100*takeProfitUSDT/initialMargin
  const variants={
    PRICE:{unit:'USDT 价格',fields:stops.fields},
    PNL:{unit:'USDT',signed:[takeProfitUSDT,stopLossUSDT],fields:[['止盈',takeProfitUSDT],['止损',Math.abs(stopLossUSDT)]]},
    ROI:{unit:'%',signed:[takeProfitROI,stopLossROI],fields:[['止盈',takeProfitROI],['止损',Math.abs(stopLossROI)]]}
  }
  const status=ready?'READY_FOR_REVIEW':'WAIT_PRICE'
  const mode=Object.hasOwn(variants,preset)?preset:'PRICE'
  return {status,direction,limits,risk,resized,scenario,mode,variants,lower,upper,initialMargin,stopType,
    reason:resized?'采用已通过校验的低杠杆、低仓位备选方案':preset==='AUTO'?'市场结构清晰且压力损失在预算内':'按所选风控模式，结构与压力校验均通过',
    trigger:buildTrigger({...triggerArgs,launchStatus:status})}
}

export function executionRows(plan) {
  const {trigger,mode,variants,stopType}=plan
  const available=!!variants
  const planned=plan.status==='WAIT_PRICE'
  const off='关闭',on='开启',na='—'
  const settings=[
    ['向上追踪',c.trailingUp,'固定区间'],['向下追踪',c.trailingDown,'固定区间'],
    ['自动追加保证金',c.autoAddMargin,'使用设定的逐仓保证金'],
    ['止盈止损触发时平仓',c.closeOnTpSl,'触发后结束对应仓位'],
    ['创建时开仓',c.openPositionOnCreation,'由网格挂单建立仓位'],
    ['订单失败或触发风险时平仓',c.closeOnRisk,'触发风控后结束对应仓位']
  ]
  const row=(name,enabled,value,reason)=>[name,enabled,value,reason]
  const fields=available?variants[mode].fields.map(([name,value])=>row(name,on,displayNumber(value)+' '+variants[mode].unit,'按主推荐模式填写对应字段'))
    : ['止盈','止损'].map(name=>row(name,na,na,plan.reason))
  return [
    row('保证金模式',on,c.isolatedMargin?'逐仓':'全仓','按初始规则使用逐仓'),
    ...settings.slice(0,3).map(([name,value,reason])=>row(name,value?on:off,value?on:off,reason)),
    row('网格触发',planned?'仅观察':available?off:na,planned?'不勾选 · 到价复核':available?'不勾选':na,trigger.reason),
    row('触发类型',planned?'仅观察':off,available?typeName(trigger.priceType):na,'网格价格参考口径'),
    row('网格触发价格',planned?'仅观察':off,planned?displayNumber(trigger.price)+' USDT '+({UP:'向上',DOWN:'向下',AT:'已到价'}[trigger.direction]):'不适用',trigger.reason),
    row('止盈止损',available?on:na,available?'勾选':na,plan.reason),
    row('止盈止损模式',available?on:na,available?modeNames[mode]:na,plan.reason),
    row('止盈止损触发类型',available?on:na,available?typeName(stopType):na,'所选止盈止损参考价格'),
    ...fields,
    ...settings.slice(3).map(([name,value,reason])=>row(name,value?on:off,value?on:off,reason))
  ]
}
export const displayNumber=value=>Number.isFinite(value)?String(Number(value.toFixed(12))):'—'

export function copyPlan(symbol,plan) {
  const ready=plan.status==='READY_FOR_REVIEW' && plan.trigger.executable
  const lines=[symbol+' · '+(ready?'待复核执行配置':'等待观察计划'),plan.status+' · '+plan.reason]
  if(!ready) lines.push('暂停创建。重新核对行情、EMA、ADX与风险。')
  if(plan.variants) lines.push('方向 '+plan.direction+' | 区间 '+plan.lower+' – '+plan.upper,
    '初始保证金 '+plan.initialMargin+' USDT | 杠杆 '+plan.scenario.leverage+'倍 | 最大持仓量 '+plan.scenario.qty,
    '采用风险预算 '+displayNumber(plan.limits.budget)+' USDT · '+plan.limits.by)
  for(const [name,enabled,value,reason] of executionRows(plan)) lines.push(name+' | '+enabled+' | '+value+' | '+reason)
  return lines.join('\n')
}

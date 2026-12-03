import {DAY,HOUR,OPTION_CONFIG as c} from './option-engine.mjs'
import {eventRisk,fresh,premium} from './option-plan.mjs'

const positive=x=>Number.isFinite(x)&&x>0
const floorLots=(qty,step)=>Math.floor(qty/step+1e-10)*step
const aligned=(price,tick)=>Math.abs(price/tick-Math.round(price/tick))<1e-8

export function optionPrice(contract,price,roundDown=false) {
  if(!positive(price)||!positive(Number(contract.tickSize))||!Array.isArray(contract.bands))return null
  const band=contract.bands.find(row=>price>=Number(row.minPx)&&price<Number(row.maxPx))
  const tick=Number(band?.tickSz)
  if(!positive(tick))return null
  if(!roundDown)return aligned(price,tick)?price:null
  const target=Number(floorLots(price,tick).toFixed(12))
  return target>0&&target<=price+1e-12&&optionPrice(contract,target)!==null?target:null
}
export function settlementLossETH(notional,strike,settlement) {
  return positive(notional)&&positive(strike)&&positive(settlement)
    ? notional*Math.max(settlement-strike,0)/settlement:null
}

function describeContract(contract,availableETH,actualEntryPremium) {
  const price=optionPrice(contract,contract.bid)
  const sizing=positive(contract.lotSize)&&positive(contract.minSize)
  const contracts=sizing&&positive(availableETH)?Number(floorLots(availableETH/contract.contractETH,contract.lotSize).toFixed(10)):0
  const order={type:'限价委托',price,contracts,tickVerified:price!==null,sizingVerified:sizing,quoteTime:contract.quoteTime,bidSize:contract.bidSize,
    depthLimited:contracts>contract.bidSize,minSize:contract.minSize}
  const quotedContracts=sizing?Number(floorLots(1/contract.contractETH,contract.lotSize).toFixed(10)):0
  const income=sizing&&quotedContracts>=contract.minSize?{...premium(contract.contractETH,contract.bid,quotedContracts),
    contracts:quotedContracts}:null
  const entry=positive(actualEntryPremium)?actualEntryPremium:contract.bid
  const takeProfit={price:optionPrice(contract,entry*(1-c.takeProfitPct/100),true),estimated:!positive(actualEntryPremium),
    contractId:contract.id}
  return {contract,order,takeProfit,income}
}

export function buildOptionAction({plan,optionChain=[],indexPrice=plan.indexPrice,hourlyBars=[],
  eventCalendar,serverTime,availableETH=1,actualEntryPremium,holdingId,staleContract}) {
  const {trend,selected}=plan
  const reference=indexPrice??hourlyBars.at(-1)?.close
  const entryConditions={indexPrice,reference,delta:plan.delta,dte:[plan.minDTE,plan.maxDTE],minStrike:plan.minStrike,
    minimumIV:trend.hv*c.minIVHVRatio,preferredIV:trend.hv*c.preferredIVHVRatio,
    atmIV:plan.atmIV,hv:trend.hv,ratio:plan.ratio,diagnostics:plan.diagnostics??[],events:plan.event?.nearby??[]}
  if(trend.state==='BEAR_RANGE'&&positive(trend.resistance)&&positive(trend.atr)) {
    const lower=trend.resistance-c.nearResistanceATR*trend.atr,upper=trend.resistance
    const target=reference<lower?lower:reference>=upper?upper:reference
    entryConditions.rebound={lower,upper,changePct:positive(reference)?100*(target/reference-1):null,confirmed:trend.rebound,
      latest:hourlyBars.at(-1)?.close,previous:hourlyBars.at(-2)?.close}
  }
  const holding=holdingId?optionChain.find(item=>item.id===holdingId):null
  const holdingFresh=holding&&fresh(holding.greeksTime,serverTime)&&fresh(holding.quoteTime,serverTime)
  const exitConditions={
    holdingId,holdingDelta:holdingFresh?holding.delta:null,buyback:holdingFresh?holding.ask:null,
    deltaRisk:!!holdingFresh&&holding.delta>=c.exitDelta,
    trendRisk:trend.state==='STRONG_BULL'||trend.up===true,
    eventRisk:holding?eventRisk(eventCalendar,serverTime,holding.expiry):plan.event,
    expiresSoon:!!holding&&holding.expiry>serverTime&&holding.expiry-serverTime<=DAY
  }
  const contract=selected??plan.observation
  const current=contract&&fresh(contract.quoteTime,serverTime)&&fresh(contract.greeksTime,serverTime)&&contract.expiry>serverTime
  const details=current?describeContract(contract,availableETH,actualEntryPremium):{}
  const output=(action,reason,nextAction,extra={})=>({action,reason,entryConditions,contract:null,order:null,
    income:null,takeProfit:null,exitConditions,nextAction,...details,...extra})
  if(trend.state==='STRONG_BULL'||trend.state==='STRONG_BEAR'){
    const up=trend.state==='STRONG_BULL'
    return output('PAUSE',plan.reason,up?
      '等4H不再强势上涨且未继续突破，再重新通过全部过滤。已有Call立即核对实际Delta和回购成本。':
      '等4H退出强势下跌，按届时市场状态重新制定计划。')
  }
  if(plan.status==='DATA_INVALID')return output('REFRESH',plan.reason,trend.state==='DATA_INVALID'?
    '刷新全部行情并重算已收盘K线。':'刷新期权报价，重新核对指数、买卖盘和 Greeks。',
    current?{}:{contract:staleContract??null})
  if(plan.status==='WAIT_EVENT')return output('WAIT_EVENT',plan.reason,'等所列事件结束，再刷新趋势和期权报价。')
  if(plan.status==='WAIT_TREND')return output('WAIT_TREND',plan.reason,'等下一根4H收盘，重新检查均线方向、ADX与压力位。')
  if(plan.status==='WAIT_REBOUND')return output('WAIT_PRICE',plan.reason,
    '等指数进入观察区间且仍低于压力位，同时确认最新1H收盘高于前一根，4H仍为震荡偏空。到位后刷新并重新筛选。')
  if(plan.status==='WAIT_VOLATILITY')return output('WAIT_IV',plan.reason,
    '等待对应到期日的ATM IV达到最低值，然后重查趋势、事件及合约。')
  if(!selected)return output('WAIT_CONTRACT',plan.reason,'按失败项等待报价或合约变化，保留原有筛选门槛。')
  if(!fresh(selected.quoteTime,serverTime)||!fresh(selected.greeksTime,serverTime)||selected.expiry<=serverTime)
    return output('REFRESH','参考合约报价已过期。','刷新期权报价并重新筛选。',{contract:selected})
  const {order}=details
  if(!selected.event?.covered)return output('WAIT_VERIFICATION','事件风险待核验。',
    '先核验完整存续期的重大事件，当前合约仅供观察。',details)
  if(!order.tickVerified||!order.sizingVerified)return output('WAIT_VERIFICATION','未核验报价步长或最小下单量。',
    '刷新报价或在OKX核对实际交易规则，当前买一仅供参考。',details)
  if(order.contracts<selected.minSize)return output('WAIT_VERIFICATION','可备兑数量低于最小订单量。',
    '核对未占用的可用ETH与合约规格。',details)
  return output('SELL_CALL',trend.state==='BULL_RANGE'?'震荡偏多，谨慎卖出低Delta虚值Call。':
    selected.ratio<c.preferredIVHVRatio?'通过最低IV门槛，谨慎卖出备兑Call。':'备兑Call通过策略筛选，待账户复核。',
    order.depthLimited?'先复核可用ETH，再分批限价。买一深度不足，成交价格及张数以实际订单为准。':
    '核对未占用ETH、保证金和报价时效后，按参考买一价复核限价卖出。',details)
}

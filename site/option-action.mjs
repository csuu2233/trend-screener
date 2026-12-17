import {DAY,OPTION_CONFIG as defaults} from './option-engine.mjs?v=2.1'
import {eventRisk,fresh,premium} from './option-plan.mjs?v=2.1'
import {positive,optionPrice} from './option-score.mjs?v=2.1'

export {optionPrice}
export function settlementLossETH(notional,strike,settlement) {
  return positive(notional)&&positive(strike)&&positive(settlement)
    ? notional*Math.max(settlement-strike,0)/settlement:null
}

export function buildOptionAction({plan,optionChain=[],eventCalendar,serverTime,holdingId,staleContract,marginOK,
  config:c=defaults}) {
  const holding=holdingId?optionChain.find(item=>item.id===holdingId&&item.type==='C'):null
  const actualQuote=holding&&fresh(holding.greeksTime,serverTime,c)&&fresh(holding.quoteTime,serverTime,c)
  const exitConditions={
    holdingId,holdingDelta:actualQuote?holding.delta:null,buyback:actualQuote?holding.ask:null,
    deltaRisk:!!actualQuote&&holding.delta>=c.exitDelta,
    trendRisk:plan.trend.state==='STRONG_BULL'||plan.trend.up===true,
    eventRisk:holding?eventRisk(eventCalendar,serverTime,holding.expiry):plan.event,
    marginRisk:marginOK===false,
    expiresSoon:!!holding&&holding.expiry>serverTime&&holding.expiry-serverTime<=DAY
  }
  const o=plan.selected??plan.observation
  const current=!!o&&fresh(o.quoteTime,serverTime,c)&&fresh(o.greeksTime,serverTime,c)&&o.expiry>serverTime
  const ready=current&&o===plan.selected&&plan.status==='READY_FOR_REVIEW'
  const score=o?.quality.score??null
  const grade=score==null?null:score>=c.opportunity.bands[0][0]?'优先卖出':score>=c.opportunity.bands[1][0]?'正常卖出':
    score>=c.opportunity.bands[2][0]?'谨慎卖出':null
  const action=ready?'待核验 · '+grade:plan.status==='PAUSE'?'暂停交易':
    plan.status==='WAIT_VERIFICATION'||plan.status==='DATA_INVALID'?'待核验':'等待机会'
  const nextAction=ready?'核对策略资金、未占用 ETH 和实际账户保证金，再按新报价复核限价与张数。':
    plan.status==='PAUSE'?(plan.nextEvent?'等所列重大事件结束，再重新评估。':'等趋势退出暂停条件，再刷新全部行情。'):
    plan.status==='DATA_INVALID'?'刷新全部行情，核对接口错误与报价时效。':
    plan.status==='WAIT_VERIFICATION'?'核验标记为待核验的字段，再刷新期权报价。':
    '观察失败条件，等待合约、价格或风险条件改善。'
  const contracts=ready?o.quantity:0
  const notional=contracts*(o?.contractETH??0)
  const income=contracts>0?premium(o.contractETH,o.bid,contracts,c):null
  const target=current?optionPrice(o,o.bid*(1-c.takeProfitPct/100),true):null
  const estimatedCloseFee=notional>0&&positive(target)?premium(o.contractETH,target,contracts,c).fee:null
  return {action,ready,grade,score,risk:plan.risk,coverage:ready?o.coverage:0,contracts,notional,
    executionContracts:0,contract:current?o:staleContract,price:current?optionPrice(o,o.bid):null,current,
    depthLimited:contracts>(o?.bidSize??Infinity),income,estimatedCloseFee,target,exitConditions,nextAction}
}


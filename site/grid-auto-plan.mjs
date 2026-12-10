import {EXECUTION_CONFIG,buildTrigger,directions} from './grid-plan.mjs?v=2.1'
import {priceStops,positive,roundToTick} from './grid-risk.mjs?v=2.1'
import {smooth} from './grid-engine.mjs'

export const AUTO_PLAN_DEFAULTS = Object.freeze({
  capital:300,maxLossPct:5,riskRewardTarget:1.5,preferredLeverage:2,maxLeverage:3,atrPeriod:14,
  rangeLookbacks:Object.freeze([24,48,72]),rangeBufferATR:.25,stopBufferATR:.75,targetSpacingATR:.5,
  minSpacingATR:.25,maxSpacingATR:1,minRangeATR:4,maxRangeATR:16,minGridCount:4,maxGridCount:60,
  minNetGridProfitPct:.20,makerFee:.0002,takerFee:.0005,slippageRate:.0005,
  stopMode:'AUTO',triggerType:'MARK_PRICE',stopType:'MARK_PRICE'
})
const entryZones={LONG:[.15,.55],SHORT:[.45,.85],NEUTRAL:[.30,.70]}
const usable=(bars,min)=>Array.isArray(bars)&&bars.length>=min&&bars.every(b=>
  [b.high,b.low,b.close].every(positive)&&b.low<=b.close&&b.high>=b.close)

function ranges(hourly,fourHour,lookbacks,price,labels) {
  const candidates=lookbacks.filter(n=>hourly.length>=n).map(n=>{
    const window=hourly.slice(-n)
    return [Math.min(...window.map(b=>b.low)),Math.max(...window.map(b=>b.high)),n+'根 '+labels.environment+' 高低点']
  })
  if (usable(fourHour,5)) {
    let support,resistance
    for(let i=fourHour.length-3;i>=2;i--) {
      const b=fourHour[i], adjacent=fourHour.slice(i-2,i+3).filter((_,k)=>k!==2)
      if(support==null&&b.low<price&&adjacent.every(a=>a.low>b.low))support=b.low
      if(resistance==null&&b.high>price&&adjacent.every(a=>a.high<b.high))resistance=b.high
      if(support!=null&&resistance!=null)break
    }
    if(support!=null&&resistance!=null)candidates.push([support,resistance,labels.range+' 双侧确认摆动点'])
  }
  return candidates
}

export function generateAutoPlan({state,spotBars,futuresBars1h,futuresBars4h,quote,spotPrice,exchangeRules,marketData,targetRules,currency='USDT',preferences={},account={},reversal=null,locationFilter=false,riskReference=false,structureLevels,stopAtr,fundingReserve=0,labels={environment:'1H',trend:'4H',structure:'15m'}}) {
  const ruleFees=targetRules?{makerFee:targetRules.makerFee,takerFee:targetRules.takerFee}:null
  const config={...AUTO_PLAN_DEFAULTS,...Object.fromEntries(Object.entries(ruleFees??{}).filter(([,v])=>Number.isFinite(v)&&v>=0)),...preferences}
  const {capital,maxLossPct,riskRewardTarget}=config
  const direction=directions[state]
  const futures=marketData?marketData.kind==='PERPETUAL':usable(futuresBars1h,config.atrPeriod+1)&&usable(futuresBars4h,5)&&!!quote
  const market=futures?'FUTURES':'SPOT_REFERENCE'
  const response={marketState:state,marketSuitable:false,dataStatus:market,accountVerification:'待币安复核',
    recommendation:null,executionSettings:null,riskEstimate:null}
  const result=(launchStatus,reason,extra={})=>({...response,launchStatus,reasons:[reason],...extra})
  const bars=marketData?.hourly??(futures?futuresBars1h:spotBars?.hourly)
  const fourHour=marketData?.fourHour??(futures?futuresBars4h:spotBars?.fourHour)
  const rules=marketData?targetRules:futures?exchangeRules:spotBars?.rules
  const sized=[Number(rules?.tickSize),Number(rules?.stepSize),rules?.minQty,rules?.minNotional].every(positive)
  const theoretical=!(positive(Number(rules?.tickSize))&&Number.isFinite(roundToTick(1,rules.tickSize)))
  const gridPrice=(value,mode)=>theoretical?value:roundToTick(value,rules.tickSize,mode)
  const basis=type=>marketData?(type==='LATEST_PRICE'?marketData.lastPrice:marketData.markPrice):futures?(type==='LATEST_PRICE'?quote.lastPrice:quote.markPrice):spotPrice??bars?.at(-1)?.close
  const price=basis(config.triggerType), stopReference=basis(config.stopType)
  if(state==='DATA_INVALID'||!usable(bars,config.atrPeriod+1)||(!marketData&&!sized)||![price,stopReference].every(positive))
    return result('DATA_INVALID','缺少有效K线、价格或交易步长，无法计算')
  if(!direction)return result('WAIT_MARKET','市场状态不允许启动网格')
  if(![capital,maxLossPct,riskRewardTarget,config.preferredLeverage,config.maxLeverage].every(positive)||maxLossPct>100)
    return result('RISK_REJECTED','检查本金、风险预算和杠杆配置')
  const trueRanges=bars.slice(1).map((b,i)=>Math.max(b.high-b.low,Math.abs(b.high-bars[i].close),Math.abs(b.low-bars[i].close)))
  const atr=reversal?.atr??smooth(trueRanges,config.atrPeriod,1/config.atrPeriod).at(-1)
  if(!positive(atr))return result('DATA_INVALID','ATR 无效，无法计算')
  const {tickSize,stepSize,minQty,minNotional}=rules??{}
  const budget=capital*maxLossPct/100
  const fees=2*config.makerFee+2*config.slippageRate
  const closeCosts=2*(config.takerFee+config.slippageRate)
  const plans=[]
  const candidates=reversal?[[reversal.lower,reversal.upper,labels.structure+' 阶段极值与确认时的 '+labels.environment+' 目标']]:
    ranges(bars,marketData?.range??fourHour,config.rangeLookbacks,price,{...labels,range:labels.range??labels.trend})
  let validRange=false
  for(const [support,resistance,source] of candidates) {
    const lower=gridPrice(support-(reversal?0:config.rangeBufferATR*atr),'down')
    const upper=gridPrice(resistance+(reversal?0:config.rangeBufferATR*atr),'up')
    const width=upper-lower
    if(!(lower>0&&width>=config.minRangeATR*atr&&width<=config.maxRangeATR*atr))continue
    if(!locationFilter&&!(lower<price&&price<upper))continue
    validRange=true
    const position=(price-lower)/width
    const [min,max]=entryZones[direction]
    const ready=reversal?position>0&&position<1:position>=min&&position<=max
    const trigger=buildTrigger({state,markPrice:price,lower,upper,tickSize,
      launchStatus:ready?'READY_FOR_REVIEW':'WAIT_PRICE',dataValid:true,theoretical,priceType:config.triggerType})
    if(trigger.mode==='WAIT')continue
    const stops=priceStops({lower,upper,atr:stopAtr??atr,tickSize,reference:stopReference,trigger:trigger.price,direction,buffer:config.stopBufferATR,theoretical})
    if(reversal) {
      if(direction==='LONG')stops.top=upper
      else stops.bottom=lower
      stops.fields=direction==='LONG'?[['止盈',stops.top],['止损',stops.bottom]]:
        [['止盈',stops.bottom],['止损',stops.top]]
    }
    if(structureLevels&&!reversal) {
      if(positive(structureLevels.support)&&structureLevels.support<lower)
        stops.bottom=Math.min(stops.bottom,gridPrice(structureLevels.support,'down'))
      if(positive(structureLevels.resistance)&&structureLevels.resistance>upper)
        stops.top=Math.max(stops.top,gridPrice(structureLevels.resistance,'up'))
      stops.fields=direction==='LONG'?[['止盈',stops.top],['止损',stops.bottom]]:
        direction==='SHORT'?[['止盈',stops.bottom],['止损',stops.top]]:
          [['上方终止价',stops.top],['下方终止价',stops.bottom]]
    }
    const stopsReady=stops.bottom<stopReference&&stops.top>stopReference
    if(![stops.bottom,stops.top].every(positive)||!(stops.bottom<(trigger.price??stopReference)&&stops.top>(trigger.price??stopReference))||
        (!locationFilter&&!stops.valid))continue
    const lowStress=stops.bottom-atr,highStress=stops.top+atr
    if(lowStress<=0)continue
    const lossPerUnit=Math.max(direction!=='SHORT'?upper-lowStress:0,direction!=='LONG'?highStress-lower:0)+highStress*(closeCosts+fundingReserve)
    for (const gridMode of ['GEOMETRIC','ARITHMETIC']) {
      for(let count=config.minGridCount;count<=config.maxGridCount;count++) {
        const levels=Array.from({length:count+1},(_,i)=>{
          const progress=i/count
          const price=gridMode==='GEOMETRIC'?lower*(upper/lower)**progress:lower+width*progress
          return gridPrice(price)
        })
        const gaps=levels.slice(1).map((v,i)=>v-levels[i])
        if(Math.min(...gaps)<config.minSpacingATR*atr||Math.max(...gaps)>config.maxSpacingATR*atr)continue
        const net=Math.min(...levels.slice(1).map((v,i)=>(v-levels[i])/v-fees))*100
        if(!riskReference&&net<config.minNetGridProfitPct)continue
        const rank=gaps.reduce((s,v)=>s+Math.abs(v/atr-config.targetSpacingATR),0)/count+
          (gridMode==='ARITHMETIC'?.025:0)+(riskReference?Math.max(0,config.minNetGridProfitPct-net):0)
        const structure={lower,upper,source,count,gridMode,net,rank,ready:ready&&stopsReady,
          trigger,stops,lowStress,highStress,position,entryZone:reversal?[0,1]:[min,max],
          reversal:!!reversal}
        if(!sized){plans.push({...structure,leverage:null,orderQty:null,riskOK:null});continue}
        const minimum=roundToTick(Math.max(minQty,minNotional/lower),stepSize,'up')
        for(let leverage=Math.min(3,Math.floor(config.preferredLeverage),Math.floor(config.maxLeverage));leverage>=1;leverage--) {
          const cap=Math.min(capital*leverage/upper,budget/lossPerUnit)/count
          const orderQty=Math.max(minimum,roundToTick(cap,stepSize,'down'))
          const stressLoss=orderQty*count*lossPerUnit
          const investment=Math.ceil(orderQty*count*upper/leverage*100)/100
          const minimumInvestment=Math.ceil(minimum*count*upper/leverage*100)/100
          const riskOK=investment<=capital&&stressLoss<=budget
          plans.push({...structure,leverage,investment,minimumInvestment,orderQty,stressLoss,riskOK,fundingCost:orderQty*count*highStress*fundingReserve})
        }
      }
    }
  }
  const best=plans.sort((a,b)=>Number(b.riskOK)-Number(a.riskOK)||Number(b.ready)-Number(a.ready)||a.rank-b.rank||a.leverage-b.leverage)[0]
  if(!best)return result('WAIT_MARKET','没有同时满足区间、网格间距和每格净收益门槛的候选',{validRange})
  const {stops,trigger}=best
  const profit=budget*riskRewardTarget
  const variants={PRICE:{unit:currency+' 价格',fields:stops.fields},
    PNL:{unit:currency,fields:[['止盈',profit],['止损',budget]]},
    ROI:{unit:'%',fields:[['止盈',profit/capital*100],['止损',maxLossPct]]}}
  const mode=Object.hasOwn(variants,config.stopMode)?config.stopMode:'PRICE'
  const expectedAccount=[account.minimum,account.feePct,...(direction!=='SHORT'?[account.low]:[]),...(direction!=='LONG'?[account.high]:[])]
  const verified=expectedAccount.every(x=>Number.isFinite(x)&&x>=0)&&
    positive(account.minimum)&&(direction==='SHORT'||positive(account.low))&&(direction==='LONG'||positive(account.high))
  const accountRejected=futures&&(
    positive(account.minimum)&&account.minimum>best.investment ||
    account.feePct!=null&&(account.feePct<0||account.feePct/100>config.makerFee) ||
    direction!=='SHORT'&&account.low!=null&&(!positive(account.low)||account.low>=best.lowStress) ||
    direction!=='LONG'&&account.high!=null&&(!positive(account.high)||account.high<=best.highStress))
  let status=!sized?'RULES_UNVERIFIED':best.riskOK?(best.ready?'READY_FOR_REVIEW':'WAIT_PRICE'):'RISK_REJECTED'
  if(accountRejected)status='RISK_REJECTED'
  const executable=!marketData&&futures&&status==='READY_FOR_REVIEW'
  const recommendation={...best,direction,atr,market,currency,tickSize,theoretical,fundingReserve,minQty,minNotional,makerFee:config.makerFee,takerFee:config.takerFee,slippageRate:config.slippageRate,marketLabel:futures?'永续合约':'现货参考 · 非合约执行方案'}
  const executionSettings={...EXECUTION_CONFIG,trigger:{...trigger,executable},mode,variants,stopType:config.stopType,
    priceBasis:futures?'FUTURES':'SPOT_CLOSE',capital}
  const riskFailures=[
    best.minimumInvestment>capital?'估算最低投入金额高于当前实验本金':null,
    best.minimumInvestment<=capital&&best.investment>capital?'估算方案投入高于当前实验本金':null,
    best.stressLoss>budget?'估算压力损失高于当前风险预算':null,
    accountRejected?'账户复核条件未通过':null
  ].filter(Boolean)
  const reason=status==='RISK_REJECTED'?'行情适合网格，但当前资金风险条件未通过':
    status==='RULES_UNVERIFIED'?'币安规格待核验，显示理论网格价格。':
    status==='WAIT_PRICE'?'等待参考价格到位并重新校验趋势和风险':'价格位置与估算风险通过，待币安账户复核'
  return result(status,futures?reason:'非合约执行方案，仅供现货参考。'+reason,{
    marketSuitable:true,recommendation,executionSettings,riskEstimate:{
      passed:sized?status!=='RISK_REJECTED':null,capital,budget,minimumInvestment:best.minimumInvestment,
      investment:best.investment,stressLoss:best.stressLoss,fundingCost:best.fundingCost,failures:riskFailures
    },
    accountVerification:!futures?'待合约行情及币安账户复核':accountRejected?'手填条件未通过':
      verified?'手填条件通过，待币安最终确认':'待币安复核'
  })
}

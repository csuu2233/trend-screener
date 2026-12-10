import {AUTO_PLAN_DEFAULTS} from './grid-auto-plan.mjs?v=3.0'
import {atr14,buildTrigger,directions} from './grid-plan.mjs?v=2.1'
import {positive,priceStops,roundToTick} from './grid-risk.mjs?v=2.1'

const config=Object.freeze({lookback:24,minimumGrids:4,maximumGrids:30,marginPrecision:100})
const zones={LONG:[.15,.55],SHORT:[.45,.85],NEUTRAL:[.30,.70]}
const defaults=AUTO_PLAN_DEFAULTS

export function generateTheoreticalGrid({state,marketData,levels,quarterly,targetRules,currency,preferences={},structureLevels,stopAtr,fundingReserve=0,labels={environment:'1H',range:'4H'}}) {
  const {markPrice:price,hourly,kind}=marketData
  if(!positive(price))return null
  const c={...defaults,...preferences}
  const direction=directions[state]
  const tickSize=targetRules?.tickSize, stepSize=targetRules?.stepSize
  const tick=Number(tickSize)
  const withTick=positive(tick)&&Number.isFinite(roundToTick(price,tickSize))
  const round=(value,mode)=>withTick?roundToTick(value,tickSize,mode):value
  const makerFee=targetRules?.makerFee??c.makerFee
  const takerFee=targetRules?.takerFee??c.takerFee
  const fees=2*(makerFee+c.slippageRate)
  const atr=atr14(hourly??[])
  const stableSpacing=price*(fees+defaults.minNetGridProfitPct/100)
  const volatility=positive(atr)?atr:Math.max(stableSpacing,withTick?tick*2:0)
  // The fee-based span is used when recent movement is zero; it is never reported as measured ATR.
  const radius=Math.max(volatility,withTick?tick*(config.minimumGrids+1):0)
  const recent=(hourly?.length?hourly:quarterly??[]).slice(-config.lookback)
  const lows=[levels?.support,...recent.map(b=>b.low)].filter(x=>positive(x)&&x<price)
  const highs=[levels?.resistance,...recent.map(b=>b.high)].filter(x=>positive(x)&&x>price)
  const low=lows.includes(levels?.support)?levels.support:lows.length?Math.min(...lows):null
  const high=highs.includes(levels?.resistance)?levels.resistance:highs.length?Math.max(...highs):null
  const buffer=Math.max(radius*c.rangeBufferATR,withTick?tick*(config.minimumGrids/2+1):0)
  const lower=round(Math.max(withTick?2*tick:price*.01,
    low==null?price-radius:Math.min(low-buffer,price-buffer)),'down')
  const upper=round(high==null?price+radius:Math.max(high+buffer,price+buffer),'up')
  if(!(positive(lower)&&lower<price&&price<upper&&positive(upper)))return null
  const width=upper-lower
  const targetSpacing=Math.max(volatility*c.targetSpacingATR,stableSpacing,withTick?tick:0)
  let best
  for(const gridMode of ['GEOMETRIC','ARITHMETIC']){
    for(let count=config.minimumGrids;count<=Math.min(config.maximumGrids,c.maxGridCount);count++){
      const levels=Array.from({length:count+1},(_,i)=>round(gridMode==='GEOMETRIC'?
        lower*(upper/lower)**(i/count):lower+width*i/count))
      const gaps=levels.slice(1).map((v,i)=>v-levels[i])
      if(!gaps.every(positive))continue
      const net=Math.min(...gaps.map((gap,i)=>gap/levels[i+1]-fees))*100
      const loss=Math.max(0,defaults.minNetGridProfitPct-net)
      const rank=loss+Math.abs(width/count/targetSpacing-1)+(gridMode==='ARITHMETIC'?.025:0)
      if(!best||rank<best.rank)best={count,gridMode,net,rank}
    }
  }
  if(!best)return null
  const {count}=best
  const trigger=buildTrigger({state,markPrice:price,lower,upper,tickSize,theoretical:!withTick,
    launchStatus:'WAIT_PRICE',dataValid:true})
  // Clamp the additional lower-side cushion so the stop stays positive even in extreme samples.
  const stopVolatility=Math.min(stopAtr??volatility,lower/2)
  const stops=priceStops({lower,upper,atr:stopVolatility,tickSize,reference:price,trigger:trigger.price,
    direction,buffer:c.stopBufferATR,theoretical:!withTick})
  if(positive(structureLevels?.support)&&structureLevels.support<lower)
    stops.bottom=Math.min(stops.bottom,round(structureLevels.support,'down'))
  if(positive(structureLevels?.resistance)&&structureLevels.resistance>upper)
    stops.top=Math.max(stops.top,round(structureLevels.resistance,'up'))
  if(withTick&&stops.bottom<tick)stops.bottom=tick
  stops.fields=direction==='LONG'?[['止盈',stops.top],['止损',stops.bottom]]:
    direction==='SHORT'?[['止盈',stops.bottom],['止损',stops.top]]:
      [['上方终止价',stops.top],['下方终止价',stops.bottom]]
  if(!(trigger.enabled&&positive(stops.bottom)&&stops.bottom<lower&&stops.top>upper))return null
  const lowStress=Math.max(0,stops.bottom-volatility), highStress=stops.top+volatility
  const stressPerCoin=Math.max(direction!=='SHORT'?upper-lowStress:0,direction!=='LONG'?highStress-lower:0)+
    highStress*(2*(takerFee+c.slippageRate)+fundingReserve)
  const capital=c.capital, budget=capital*c.maxLossPct/100
  const sizingLeverage=Math.min(3,Math.floor(c.preferredLeverage),Math.floor(c.maxLeverage))
  const minQty=targetRules?.minQty,minNotional=targetRules?.minNotional
  const minimum=withTick&&[minQty,minNotional,Number(stepSize),sizingLeverage,capital,budget].every(positive)?
    roundToTick(Math.max(minQty,minNotional/lower),stepSize,'up'):null
  const estimated=positive(minimum)&&positive(stressPerCoin)
  const minimumInvestment=estimated?Math.ceil(minimum*count*upper/sizingLeverage*config.marginPrecision)/config.marginPrecision:null
  const stressLoss=estimated?minimum*count*stressPerCoin:null
  const passed=estimated?minimumInvestment<=capital&&stressLoss<=budget:null
  const failures=[
    minimumInvestment>capital?'理论方案最低投入高于当前实验本金':null,
    stressLoss>budget?'按最小订单估算的压力损失超出风险预算':null
  ].filter(Boolean)
  const source=(low!=null||high!=null?'近期'+labels.environment+'高低点及已确认'+labels.range+'支撑压力':'当前价格')+
    (low==null||high==null?(positive(atr)?' · 缺失边界由ATR推算':' · 零波动时使用成本与有效价格步长估算'):'')

  return {marketSuitable:false,validRange:true,dataStatus:kind==='PERPETUAL'?'FUTURES':'SPOT_REFERENCE',
    launchStatus:'THEORETICAL_REFERENCE',reasons:['无有效标准区间或网格密度，按近期波动生成理论方案。'],
    recommendation:{...best,lower,upper,source,direction,ready:false,entryZone:zones[direction],
      position:(price-lower)/width,stops,lowStress,highStress,tickSize,theoretical:!withTick,currency,minQty,minNotional,
      // Theory models the verified minimum exposure for risk; it does not size a trade.
      orderQty:null,minimumOrderQty:estimated?minimum:null,leverage:null,sizingLeverage:estimated?sizingLeverage:null,
      takerFee,slippageRate:c.slippageRate,fundingReserve},
    executionSettings:{trigger,variants:{PRICE:{unit:currency,fields:stops.fields}}},
    riskEstimate:{passed,capital,budget,investment:minimumInvestment,minimumInvestment,stressLoss,fundingCost:estimated?minimum*count*highStress*fundingReserve:null,failures}}
}

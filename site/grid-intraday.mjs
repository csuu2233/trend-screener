import {atr14} from './grid-plan.mjs?v=2.1'
import {roundToTick} from './grid-risk.mjs?v=2.1'

const zone=(bars,count)=>{
  const sample=bars.slice(-count)
  const buffer=.2*atr14(bars)
  return {low:Math.min(...sample.map(b=>b.low))-buffer,high:Math.max(...sample.map(b=>b.high))+buffer}
}
const side=(value,band)=>value>band.high?1:value<band.low?-1:0
const move=n=>n>0?'向上':'向下'

// Freeze the reference before a breakout. A wick cannot confirm, and a second
// close is compared to the original edge, never to the first breakout candle.
export function intradaySignal(minutes,fives,mark) {
  const fiveBand=zone(fives.slice(0,-1),12)
  const five=side(fives.at(-1).close,fiveBand)
  if(five)return {confirmed:true,warning:false,side:five,message:'5分钟收盘'+move(five)+'突破前一小时区间，暂停新网格，复核已有仓位。'}
  for(let offset=0;offset<=4;offset++){
    const before=minutes.slice(0,-2-offset), band=zone(before,20)
    const trail=minutes.slice(-2-offset), first=side(trail[0].close,band)
    if(first&&trail.every(b=>side(b.close,band)===first))
      return {confirmed:true,warning:false,side:first,message:'连续1分钟收盘'+move(first)+'突破，暂停新网格，复核已有仓位。'}
  }
  const band=zone(minutes.slice(0,-1),20)
  const warning=side(minutes.at(-1).close,band)||side(mark,band)
  return {confirmed:false,warning:!!warning,side:warning,message:warning?
    '首次'+move(warning)+'越界，等待收盘确认，不据此反向切换。':'未确认短线突破。'}
}

export function entryTrigger(rec,mark,{immediate,waiting}) {
  const common={priceType:'MARK_PRICE',executable:false}
  const wait=reason=>({...common,mode:'WAIT',price:null,enabled:false,reason})
  if(immediate)return {...common,mode:'IMMEDIATE',price:null,enabled:false,reason:'位于入场区，待账户核验。'}
  if(!waiting||rec.reversal||rec.theoretical||!(rec.atr>0))return wait('价格以外的条件尚未全部通过，暂不设置触发价。')
  const [min,max]=rec.entryZone.map(x=>rec.lower+x*(rec.upper-rec.lower))
  if(mark>=min&&mark<=max)return wait('已在入场区，等待其余条件通过。')
  const below=mark<min
  const edge=below?min:max
  const pad=Math.min(.1*rec.atr,(max-min)/4)
  const price=roundToTick(edge+(below?pad:-pad),rec.tickSize,below?'up':'down')
  if(!(price>=min&&price<=max&&price>rec.stops.bottom&&price<rec.stops.top&&
    Math.abs(price-mark)<=rec.atr))return wait('距入场区过远或精度不符，等待靠近入场区后重算。')
  return {...common,mode:'WAIT_PRICE',enabled:true,price,direction:below?'UP':'DOWN',requiresTrendRecheck:true,
    reason:'入场区近端向内留出缓冲，到价复核。'}
}

export function startWatch(decision,now) {
  const p=decision.referencePlan?.recommendation,t=decision.referencePlan?.executionSettings.trigger
  if(!p||!['IMMEDIATE','WAIT_PRICE'].includes(t.mode)||decision.mode.id!=='intraday')return null
  return {symbol:decision.targetSymbol,started:now,direction:p.direction,lower:p.lower,upper:p.upper,
    bottom:p.stops.bottom,top:p.stops.top,price:t.price,move:t.direction,trend:decision.trend,
    deadline:t.price?now+180000:null,reviewAt:now+3600000*(p.reversal?decision.mode.reverseHours:decision.mode.trendReviewHours)}
}

// Only user-confirmed snapshots are tracked. Once invalidated, never silently
// reactivate a snapshot, even if the next quote returns inside the range.
export function reviewWatch(w,d,now) {
  if(w.closed)return w
  const close=message=>({...w,closed:true,message})
  const warn=message=>({...w,message,warning:true})
  if(w.deadline&&now>=w.deadline)return close('已满3分钟，请核对币安启动状态，撤销未触发的旧设置。')
  if(w.symbol===d.targetSymbol&&d.targetPriceSource==='币安实时标记价'&&
    (d.targetPrice<=w.bottom||d.targetPrice>=w.top))
    return close('已触及原终止边界，请立即核对币安订单与持仓。')
  if(w.symbol!==d.targetSymbol||d.marketSource!=='Binance 永续'||d.targetPriceSource!=='币安实时标记价'||!d.pulse)
    return w.deadline?close('行情中断，原触发价失效，请到币安核对。'):warn('行情待核验，请直接检查币安原网格。')
  const p=d.targetPrice
  if(d.pulse.confirmed||d.riskLevel==='EXTREME'||(w.trend==='BULL'&&d.trend==='BEAR')||(w.trend==='BEAR'&&d.trend==='BULL'))
    return close('趋势或风险条件已改变，请立即复核原网格，检查未触发委托。')
  if(w.deadline){
    if((w.move==='UP'?p>=w.price:p<=w.price))return close('采样价已到达或穿过原触发价，请到币安核对是否已启动。')
    const next=d.referencePlan?.recommendation
    if(!next||next.direction!==w.direction||next.lower!==w.lower||next.upper!==w.upper||next.stops.bottom!==w.bottom||next.stops.top!==w.top||
      d.referencePlan.executionSettings.trigger.mode==='WAIT')
      return close('条件或区间已变，请检查并撤销未触发的旧设置。')
    return {...w,warning:d.pulse.warning,message:'仍在等待原触发价，未自动改价。'}
  }
  if(now>=w.reviewAt)return warn('原方案已到复核时间，请检查持仓及剩余区间。')
  if(p<=w.lower||p>=w.upper||d.pulse.warning||d.trend!==w.trend)
    return warn('价格越界或趋势变化预警，请复核原区间，尚未确认反转。')
  return {...w,warning:false,message:'原区间内，未确认趋势变化。'}
}

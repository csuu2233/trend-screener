import {DAY,HOUR,OPTION_CONFIG,analyzeTrend,validBars} from './option-engine.mjs?v=2.1'
import {ema,adx,smooth} from './grid-engine.mjs'
import {recommendCoveredCall} from './option-plan.mjs?v=2.1'
import {check,positive} from './option-score.mjs?v=2.1'

// Chinese calendar date of tomorrow, settlement 16:00 Beijing (08:00 UTC).
export const nextDayExpiry=now=>(Math.floor((now+8*HOUR)/DAY)+1)*DAY+8*HOUR
export const OVERNIGHT_CONFIG=Object.freeze({
  defaultSharePct:10,maxSharePct:20,minPremiumPct:.02,hourResistanceLookback:24,
  quarterBreakoutLookback:12,touchATR:.75,impliedMoveMultiple:1,takeProfitPct:50,exitDelta:.25
})

// The two plans receive mutually exclusive slices of BOTH estimated strategy capital
// and manually supplied unused ETH. Existing live Call exposure must be deducted first.
export function splitOptionBudget(strategyETH,availableETH,sharePct,c=OPTION_CONFIG) {
  const total=Number.isFinite(strategyETH)?Math.max(0,strategyETH):c.strategyETH
  const available=Number.isFinite(availableETH)?Math.min(total,Math.max(0,availableETH)):undefined
  const percent=Number.isFinite(sharePct)?Math.min(OVERNIGHT_CONFIG.maxSharePct,Math.max(0,sharePct)):OVERNIGHT_CONFIG.defaultSharePct
  const share=percent/100
  return {total,available,percent,
    regular:{strategyETH:total*(1-share),availableETH:available==null?undefined:available*(1-share)},
    overnight:{strategyETH:total*share,availableETH:available==null?undefined:available*share}}
}

export function overnightConfig(now,c=OPTION_CONFIG) {
  const expiry=nextDayExpiry(now)
  const delta={SIDEWAYS:[.10,.15],BEAR_RANGE:[.10,.15],BULL_RANGE:[.05,.10],CONFLICT:[.05,.10],STRONG_BEAR:[.05,.10]}
  const profiles=Object.fromEntries(Object.entries(c.profiles).map(([name,p])=>[name,{...p,delta:delta[name]??p.delta,dte:[.5,2]}]))
  return {...c,shortCycle:true,profiles,eventBlackoutHours:(expiry-now)/HOUR,
    minPremiumPct:OVERNIGHT_CONFIG.minPremiumPct,takeProfitPct:OVERNIGHT_CONFIG.takeProfitPct,
    exitDelta:OVERNIGHT_CONFIG.exitDelta,opportunity:{...c.opportunity,daily:[[.08,15],[.04,10],[.02,5],[0,0]]}}
}

export function analyzeOvernightTrend(input,c=OPTION_CONFIG) {
  const base=analyzeTrend({...input,serverTime:input.candleTime??input.serverTime},c)
  const q=input.quarterlyBars,h=input.hourlyBars
  if(base.state==='DATA_INVALID'||!validBars(q,HOUR/4,input.quarterlyTime??input.candleTime??input.serverTime,c))
    return {...base,state:'DATA_INVALID',shortDataOK:false,rejection:null}
  const hour=h.at(-1), priorHour=h.slice(-OVERNIGHT_CONFIG.hourResistanceLookback-1,-1)
  const resistance=Math.max(...priorHour.map(b=>b.high))
  const support=Math.min(...priorHour.map(b=>b.low))
  const atr=smooth(h.slice(1).map((b,i)=>Math.max(b.high-b.low,Math.abs(b.high-h[i].close),Math.abs(b.low-h[i].close))),c.atrPeriod,1/c.atrPeriod).at(-1)
  const closes=h.map(b=>b.close), fast=ema(closes,c.emaFast),slow=ema(closes,c.emaSlow)
  const hourlyADX=adx(h,c.adxPeriod).at(-1)
  const hourBull=fast.at(-1)>slow.at(-1)&&fast.at(-1)>fast.at(-4)&&slow.at(-1)>slow.at(-4)
  const hourBear=fast.at(-1)<slow.at(-1)&&fast.at(-1)<fast.at(-4)&&slow.at(-1)<slow.at(-4)
  const hourlySide=hourBull?'BULL':hourBear?'BEAR':'FLAT'
  const hourStrongUp=hourBull&&hourlyADX>=c.adxStrong
  const [previous,last]=q.slice(-2)
  const quarterResistance=Math.max(...q.slice(-OVERNIGHT_CONFIG.quarterBreakoutLookback-1,-1).map(b=>b.high))
  const shortBreakout=hour.close>resistance||last.close>quarterResistance||hourStrongUp
  const rejection=Math.max(previous.high,last.high)>=resistance-OVERNIGHT_CONFIG.touchATR*atr&&
    last.close<resistance&&last.close<previous.close&&positive(last.open)&&last.close<last.open
  return {...base,state:shortBreakout?'STRONG_BULL':base.state,up:base.up||shortBreakout,
    resistance,support,atr,hourlyADX,hourlySide,quarterResistance,shortBreakout,shortDataOK:true,rejection}
}

export function recommendOvernightCall(input) {
  const now=input.serverTime, c=overnightConfig(now,input.config??OPTION_CONFIG), expiry=nextDayExpiry(now)
  const trend=analyzeOvernightTrend(input,c)
  const chain=(input.optionChain??[]).filter(o=>o.expiry===expiry)
  const plan=recommendCoveredCall({...input,config:c,optionChain:chain},{trendOverride:trend,
    extraChecks:({o,trend,indexPrice,vol,netAfterReservePct})=>{
      const move=positive(indexPrice)&&positive(vol.atmIV)?indexPrice*vol.atmIV*Math.sqrt((expiry-now)/(365*DAY)):null
      const floor=positive(trend.resistance)&&positive(trend.atr)&&positive(indexPrice)&&positive(move)?
        Math.max(trend.resistance+c.resistanceBufferATR*trend.atr,indexPrice+OVERNIGHT_CONFIG.impliedMoveMultiple*move):null
      return [
        check('15m 压力位受阻','硬性',trend.rejection??null,trend.rejection?'已确认':'未确认','触及1H压力区后收跌',
          '仅使用同源已收盘1H及15m K线。','未确认时观察，不追涨卖 Call。'),
        check('实时指数未越过1H压力位','硬性',positive(indexPrice)&&positive(trend.resistance)?indexPrice<=trend.resistance:null,indexPrice,trend.resistance??'待核验',
          '收盘后如实时指数已越过压力位，短周期信号可能失效。','越过压力位时等待重评。'),
        check('隔天行权价安全距离','硬性',floor==null?null:o.strike>=floor,o.strike,floor==null?'待核验':floor.toFixed(2)+' USD',
          '取1H压力位加0.5 ATR 与指数加本期1倍ATM IV隐含波幅的较高值。','未达到或数据缺失时不准备下单。'),
        check('隔天单期净权利金','硬性',Number.isFinite(netAfterReservePct)?netAfterReservePct>=c.minPremiumPct:null,
          Number.isFinite(netAfterReservePct)?netAfterReservePct.toFixed(4)+'%':null,'≥ '+c.minPremiumPct+'%',
          '按真实买一扣估算开仓费及按当前卖一估算的平仓手续费预留，未扣未来回购本金或实际结算费。','低于门槛不交易；门槛为待验证初始参数。')
      ]
    }})
  if(!trend.shortDataOK)plan.reason='15m 或常规趋势收盘K线不足、过期或异常；隔天策略仅观察。'
  else if(!chain.length&&plan.status==='DATA_INVALID')plan.reason='未取得次日16:00到期的真实 OKX ETH CM 期权链；不会替换为其他到期日。'
  else if(plan.status==='PAUSE'&&trend.shortBreakout)plan.reason='1H 强上涨或1H / 15m向上突破，暂停新增隔天 Call。'
  else if(plan.status==='PAUSE'&&plan.risk.immediate.nearby.length)plan.reason='隔天合约到期前存在已知重大事件。'
  // Only evaluate the selected calendar date and never display a different expiry as fallback.
  return {...plan,targetExpiry:expiry,config:c}
}

import {ema, adx, smooth} from './grid-engine.mjs'

export const OPTION_CONFIG=Object.freeze({
  version:'2.1',emaFast:20,emaSlow:50,adxPeriod:14,adxWeak:20,adxStrong:25,
  slopeLookback:3,flatThresholdPct:.20,atrPeriod:14,resistanceLookback:48,
  resistanceBufferATR:.5,nearResistanceATR:1,breakoutLookback:20,
  hvPeriod:20,annualizationDays:365,minIVHVRatio:1,preferredIVHVRatio:1.1,
  maxSpreadPct:20,strategyETH:10,conflictCap:.30,risingCap:.30,eventCap:.50,eventDeltaFactor:.5,
  profiles:Object.freeze({
    SIDEWAYS:Object.freeze({coverage:1,delta:Object.freeze([.10,.25]),dte:Object.freeze([5,14])}),
    BEAR_RANGE:Object.freeze({coverage:.80,delta:Object.freeze([.10,.20]),dte:Object.freeze([5,14])}),
    BULL_RANGE:Object.freeze({coverage:.50,delta:Object.freeze([.05,.15]),dte:Object.freeze([3,10])}),
    CONFLICT:Object.freeze({coverage:.30,delta:Object.freeze([.05,.10]),dte:Object.freeze([3,7])}),
    STRONG_BEAR:Object.freeze({coverage:.20,delta:Object.freeze([.05,.10]),dte:Object.freeze([3,7])})
  }),
  opportunity:Object.freeze({iv:[[1.2,25],[1,20],[.85,12],[0,5]],weekly:[[.2,15],[.1,10],[.05,5],[0,0]],
    spread:[[5,10],[10,7],[20,3]],priceATR:[1,2],pricePoints:[20,12,5],
    strikePoints:[20,15,5],reboundPoints:10,bands:[[80,1],[65,.75],[50,.5]]}),
  takeProfitPct:60,eventBlackoutHours:24,maxQuoteAgeMs:120000,
  refreshIntervalMs:1800000,minBars:250,barGraceMs:90000,
  feeRate:.0003,feePremiumCap:.07,exitDelta:.30
})
export const HOUR=3600000, DAY=24*HOUR
const positive=x=>Number.isFinite(x)&&x>0
function direction(bars,c) {
  const close=bars.map(b=>b.close)
  const fast=ema(close,c.emaFast), slow=ema(close,c.emaSlow)
  const f=fast.at(-1), s=slow.at(-1)
  const df=f-fast.at(-1-c.slopeLookback), ds=s-slow.at(-1-c.slopeLookback)
  return {side:f>s&&df>0&&ds>0?'BULL':f<s&&df<0&&ds<0?'BEAR':'FLAT',
    emaFast:f,emaSlow:s,df,ds,slope:100*ds/slow.at(-1-c.slopeLookback)}
}
export function classifyTrend({daily,four,strength,flat,up,down},c=OPTION_CONFIG) {
  if(!Number.isFinite(strength))return 'DATA_INVALID'
  if(up || four==='BULL'&&strength>=c.adxStrong)return 'STRONG_BULL'
  if(down || four==='BEAR'&&strength>=c.adxStrong)return 'STRONG_BEAR'
  if(daily!=='FLAT'&&four!=='FLAT'&&daily!==four)return 'WAIT'
  if(four==='BULL'&&strength<c.adxStrong)return 'BULL_RANGE'
  if(four==='BEAR'&&strength<c.adxStrong)return 'BEAR_RANGE'
  return four==='FLAT'&&strength<c.adxWeak&&flat?'SIDEWAYS':'WAIT'
}
export function hv(bars,c=OPTION_CONFIG) {
  const close=bars.slice(-c.hvPeriod-1).map(b=>b.close)
  const returns=close.slice(1).map((v,i)=>Math.log(v/close[i]))
  const mean=returns.reduce((s,v)=>s+v,0)/returns.length
  return Math.sqrt(returns.reduce((s,v)=>s+(v-mean)**2,0)/(returns.length-1)*c.annualizationDays)
}
export function validBars(bars,step,now,c) {
  return Array.isArray(bars)&&bars.length>=c.minBars&&bars.at(-1).end>=Math.floor((now-c.barGraceMs)/step)*step-1&&
    bars.every((b,i)=>Number.isSafeInteger(b.end)&&(b.end+1)%step===0&&b.end<now&&
      (!i||b.end===bars[i-1].end+step)&&[b.close,b.high,b.low].every(positive)&&b.low<=b.close&&b.high>=b.close)
}
export function analyzeTrend({dailyBars,fourHourBars,hourlyBars,serverTime},c=OPTION_CONFIG) {
  if(!Number.isFinite(serverTime)||![[dailyBars,DAY],[fourHourBars,4*HOUR],[hourlyBars,HOUR]].every(([b,s])=>validBars(b,s,serverTime,c)))
    return {state:'DATA_INVALID'}
  const four=direction(fourHourBars,c),daily=direction(dailyBars,c)
  const last=fourHourBars.at(-1)
  const previous=fourHourBars.slice(-c.breakoutLookback-1,-1)
  const up=last.close>Math.max(...previous.map(b=>b.high)), down=last.close<Math.min(...previous.map(b=>b.low))
  const tr=fourHourBars.slice(1).map((b,i)=>Math.max(b.high-b.low,Math.abs(b.high-fourHourBars[i].close),Math.abs(b.low-fourHourBars[i].close)))
  const atr=smooth(tr,c.atrPeriod,1/c.atrPeriod).at(-1)
  const adxHistory=adx(fourHourBars,c.adxPeriod).slice(-3)
  const strength=adxHistory.at(-1), historicalVol=hv(dailyBars,c)
  const state=positive(atr)&&Number.isFinite(historicalVol)?classifyTrend({
    daily:daily.side,four:four.side,strength,flat:Math.abs(four.slope)<=c.flatThresholdPct,up,down},c):'DATA_INVALID'
  const window=fourHourBars.slice(-c.resistanceLookback-1,-1)
  const swings=window.slice(2,-2).filter((b,i)=>window.slice(i,i+5).every((a,j)=>j===2||b.high>a.high))
  const resistance=Math.min(...[...swings.map(b=>b.high),Math.max(...window.map(b=>b.high))].filter(x=>x>last.close))
  const support=Math.min(...window.map(b=>b.low))
  const [prior,hour]=hourlyBars.slice(-2)
  return {state,daily,four,adx:strength,adxHistory,atr,hv:historicalVol,support,
    resistance:Number.isFinite(resistance)?resistance:null,up,down,rebound:hour.close>prior.close}
}


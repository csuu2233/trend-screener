export const GRID_CONFIG = Object.freeze({
  version: '1.0', symbols: Object.freeze(['BTCUSDT','ETHUSDT']), trendTimeframe: '4h', filterTimeframe: '1h',
  emaFast: 20, emaSlow: 50, adxPeriod: 14, adxRange: 20, adxTrend: 25,
  slopeLookback: 3, flatThresholdPct: 0.10, adxRisingBars: 3, candleLimit: 300,
  minClosedCandles: 250, refreshIntervalMs: 1800000, ingestionGraceMs: 90000
})
const c = GRID_CONFIG
export function smooth(values, period, alpha) {
  let sum = 0, count = 0, last = null
  return values.map(value => {
    if (!Number.isFinite(value)) return null
    if (++count <= period) {
      sum += value
      if (count === period) last = sum / period
    } else last += alpha * (value - last)
    return last
  })
}
export const ema = (values, period) => smooth(values, period, 2/(period+1))
export function adx(bars, period=c.adxPeriod) {
  const tr=[null], plus=[null], minus=[null]
  for (let i=1; i<bars.length; i++) {
    const b=bars[i], a=bars[i-1], up=b.high-a.high, down=a.low-b.low
    tr.push(Math.max(b.high-b.low, Math.abs(b.high-a.close), Math.abs(b.low-a.close)))
    plus.push(up>0 && up>down ? up : 0)
    minus.push(down>0 && down>up ? down : 0)
  }
  const rma = x=>smooth(x,period,1/period)
  const atr=rma(tr), pos=rma(plus), neg=rma(minus)
  return rma(atr.map((v,i)=>{
    if (v===null) return null
    if (!v) return 0
    const p=100*pos[i]/v, n=100*neg[i]/v
    return p+n ? 100*Math.abs(p-n)/(p+n) : 0
  }))
}
export function direction(fast,slow,df,ds) {
  if (fast>slow && df>0 && ds>0) return 'BULL'
  if (fast<slow && df<0 && ds<0) return 'BEAR'
  return 'FLAT'
}
export function classifyGrid(m) {
  const {fast,slow,df,ds,slope,history,previous}=m
  const checks=[]
  if (!m.valid || !Array.isArray(history) || history.length!==c.adxRisingBars ||
      ![fast,slow,df,ds,slope,...history].every(Number.isFinite) || !['BULL','BEAR','FLAT'].includes(previous))
    return {state:'DATA_INVALID',checks,risks:['指标不可用']}
  const now=direction(fast,slow,df,ds), strength=history.at(-1)
  const rising=history.every((x,i)=>!i || x>history[i-1])
  const lost=previous!=='FLAT' && previous!==now
  const flat=Math.abs(slope)<=c.flatThresholdPct
  const strong=strength>c.adxTrend && rising
  const risks=[]
  if (strong) risks.push('ADX超过趋势阈值且连续上升')
  if (lost) risks.push('上一根4H的方向条件失效')
  const fmt=x=>Number(x.toFixed(4))
  checks.push(['4H 多头', [fast-slow,df,ds].map(fmt).join(' / '),'快慢线差、两条均线变化均 > 0',now==='BULL'],
    ['4H 空头',[fast-slow,df,ds].map(fmt).join(' / '),'三项均 < 0',now==='BEAR'],
    ['4H 无明确方向',now,'两组方向条件均未成立',now==='FLAT'],
    ['原方向失效',previous+' → '+now,'前值为 BULL 或 BEAR 且方向改变',lost],
    ['定向网格 ADX',fmt(strength),'< '+c.adxTrend,strength<c.adxTrend],
    ['中性网格 ADX',fmt(strength),'< '+c.adxRange,strength<c.adxRange],
    ['1H EMA50 趋平',fmt(slope)+'%','绝对值 ≤ '+c.flatThresholdPct+'%',flat],
    ['强趋势 ADX',fmt(strength),'> '+c.adxTrend,strength>c.adxTrend],
    ['ADX 上升',history.map(fmt).join(' → '),'连续三根严格递增',rising])
  let state='WAIT'
  if (strong) state='STRONG_TREND'
  else if (lost) state='TREND_INVALID'
  else if (now==='BULL' && strength<c.adxTrend) state='BULL_RANGE'
  else if (now==='BEAR' && strength<c.adxTrend) state='BEAR_RANGE'
  else if (now==='FLAT' && strength<c.adxRange && flat) state='SIDEWAYS'
  return {state,checks,risks,direction:now}
}
export function analyze(h,f) {
  if (Math.min(h.length,f.length)<c.minClosedCandles) throw Error('连续已收盘K线不足250根')
  const closes=bars=>bars.map(b=>b.close)
  const fast=ema(closes(f),c.emaFast), slow=ema(closes(f),c.emaSlow), hourly=ema(closes(h),c.emaSlow), strength=adx(h)
  const change=(arr,i)=>arr.at(i)-arr.at(i-c.slopeLookback)
  const metrics={valid:true,fast:fast.at(-1),slow:slow.at(-1),df:change(fast,-1),ds:change(slow,-1),
    slope:100*change(hourly,-1)/hourly.at(-1-c.slopeLookback), history:strength.slice(-c.adxRisingBars),
    previous:direction(fast.at(-2),slow.at(-2),change(fast,-2),change(slow,-2))}
  const chart=(bars,lines)=>bars.slice(-60).map((b,i)=>({
    date:new Date(b.end).toISOString(),open:b.open,high:b.high,low:b.low,close:b.close,
    ...Object.fromEntries(Object.entries(lines).map(([k,v])=>[k,v.at(i-60)]))}))
  return {...classifyGrid(metrics),metrics,price:h.at(-1).close,ends:[h.at(-1).end,f.at(-1).end],
    hourlyBars:h.map(({high,low,close})=>({high,low,close})),
    fourHourBars:f.map(({high,low,close})=>({high,low,close})),
    h:chart(h,{EMA50:hourly}), f:chart(f,{EMA20:fast,EMA50:slow}), strength:strength.slice(-60)}
}

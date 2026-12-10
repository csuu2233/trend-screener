import {smooth} from './grid-engine.mjs'

export const quarter=900000
export const REVERSAL_CONFIG=Object.freeze({
  shockATR:2,window:24,minHoldBars:3,expiryMs:12*3600000,
  lowRSI:30,highRSI:70,capitalFraction:.30,lossFraction:.50,maxLeverage:2,
  minCount:4,maxCount:30,stopATR:.5,targetSpacing:.5,minSpacing:.25,maxSpacing:1
})
const c=REVERSAL_CONFIG

export function indicators(bars,period=14) {
  const moves=bars.map((b,i)=>i?b.close-bars[i-1].close:null)
  const wilder=values=>smooth(values,period,1/period)
  const gains=wilder(moves.map(m=>m==null?null:Math.max(0,m)))
  const losses=wilder(moves.map(m=>m==null?null:Math.max(0,-m)))
  const atr=wilder(bars.map((b,i)=>i?Math.max(b.high-b.low,
    Math.abs(b.high-bars[i-1].close),Math.abs(b.low-bars[i-1].close)):null))
  return bars.map((b,i)=>{
    const samples=bars.slice(Math.max(0,i-19),i+1)
    const mid=samples.length===20?samples.reduce((sum,x)=>sum+x.close,0)/20:null
    const spread=mid===null?null:2*Math.sqrt(samples.reduce((sum,x)=>sum+(x.close-mid)**2,0)/20)
    const rsi=gains[i]==null?null:losses[i]===0?(gains[i]===0?50:100):100*gains[i]/(gains[i]+losses[i])
    return {...b,atr:atr[i],rsi,mid,lower:mid===null?null:mid-spread,upper:mid===null?null:mid+spread,move:moves[i]}
  })
}

function pivots(bars,index,field,sign) {
  const result=[]
  for(let i=2;i+2<index;i++) {
    const value=bars[i][field]
    if([-2,-1,1,2].every(k=>sign*value>sign*bars[i+k][field]))result.push({i,value})
  }
  return result
}

export function reversalSignals(hourly,quarterly,{ratio=4,window=c.window,expiryMs=c.expiryMs,atrPeriod=14}={}) {
  const h=indicators(hourly,atrPeriod), q=indicators(quarterly,atrPeriod)
  let event, observation, completed, latestShock=null, hourIndex=-1, priorHour=-1
  const finish=(active,endedAt,code)=>({...active,endedAt,invalidatedAt:code==='TARGET'||code==='TIME'||
    code==='OBSERVATION_EXPIRED'?null:endedAt,endReason:code,confirmedAt:active.confirmed?.at??null})
  for(let i=Math.max(ratio+1,q.length-2*window-50);i<q.length;i++) {
    const bar=q[i], prev=q[i-1]
    const previousHour=hourIndex
    while(h[hourIndex+1]?.end<=bar.end)hourIndex++
    while(h[priorHour+1]?.end<=q[i-ratio].end)priorHour++
    const currentHour=h[hourIndex]
    if(!currentHour)continue
    const hMove=hourIndex!==previousHour&&h[hourIndex-1]?.atr>0?currentHour.move/h[hourIndex-1].atr:0
    const qMove=h[priorHour]?.atr>0?(bar.close-q[i-ratio].close)/h[priorHour].atr:0
    const normalized=Math.abs(hMove)>=Math.abs(qMove)?hMove:qMove
    const prior=h[hourIndex-1]
    const oversold=currentHour.rsi!=null&&currentHour.rsi<=c.lowRSI||currentHour.lower!=null&&currentHour.low<=currentHour.lower
    const overbought=currentHour.rsi!=null&&currentHour.rsi>=c.highRSI||currentHour.upper!=null&&currentHour.high>=currentHour.upper
    const wasOversold=prior&&(prior.rsi!=null&&prior.rsi<=c.lowRSI||prior.lower!=null&&prior.low<=prior.lower)
    const wasOverbought=prior&&(prior.rsi!=null&&prior.rsi>=c.highRSI||prior.upper!=null&&prior.high>=prior.upper)
    const shock=Math.abs(normalized)>=c.shockATR
    latestShock=shock?{normalized,side:-Math.sign(normalized),
      count:latestShock?.side===-Math.sign(normalized)?latestShock.count+1:1}:null
    const auxiliary=hourIndex!==previousHour&&oversold!==overbought?
      (oversold&&!wasOversold?1:overbought&&!wasOverbought?-1:0):0
    const side=shock?-Math.sign(normalized):auxiliary
    if(event&&i-event.i>=window&&!event.confirmed) {
      completed=finish(event,bar.end,'OBSERVATION_EXPIRED')
      event=null
    }
    if(side&&(shock||!event)) {
      const sameObservation=event?.side===side&&!event.confirmed
      if(event&&!sameObservation)completed=finish(event,bar.end,'NEW_SHOCK')
      const start=i-ratio+1
      const field=side===1?'low':'high'
      let extremeIndex=i
      for(let k=Math.max(0,start);k<i;k++)if(side*q[k][field]<side*q[extremeIndex][field])extremeIndex=k
      if(sameObservation&&side*event.extreme<=side*q[extremeIndex][field])extremeIndex=event.extremeIndex
      const startedAt=sameObservation?event.startedAt:bar.end
      event={id:side+':'+startedAt,side,i,startedAt,at:bar.end,shock,normalized,extremeIndex,
        extreme:q[extremeIndex][field],confirmed:null}
    }
    if(!event)continue
    const s=event.side, field=s===1?'low':'high', boundary=s===1?'high':'low'
    if(s*bar[field]<s*event.extreme) {
      if(event.confirmed) {
        completed=finish(event,bar.end,'EXTREME_INVALIDATED')
        // A new observation after invalidation must have its own event identity.
        event={...event,id:s+':'+bar.end,startedAt:bar.end,i}
      }
      event={...event,extreme:bar[field],extremeIndex:i,confirmed:null}
    }
    const level=pivots(q,i,boundary,s).filter(p=>p.i>event.extremeIndex).at(-1)?.value
    const higher=pivots(q,i,field,-s).some(p=>p.i>event.extremeIndex&&s*(p.value-event.extreme)>0)
    const band=s===1?'lower':'upper', threshold=s===1?c.lowRSI:c.highRSI
    const since=q.slice(Math.max(1,event.extremeIndex),i+1)
    const crossed=(key,thresholdFor)=>since.some((b,k)=>{
      const a=q[Math.max(1,event.extremeIndex)+k-1], av=thresholdFor(a), bv=thresholdFor(b)
      return av!=null&&bv!=null&&a[key]!=null&&b[key]!=null&&s*(a[key]-av)<=0&&s*(b[key]-bv)>0
    })
    const bandPass=crossed('close',b=>b[band])&&s*(bar.close-bar[band])>0
    const rsiPass=crossed('rsi',()=>threshold)&&s*(bar.rsi-threshold)>0
    const easing=s*bar.move>0&&s*prev.move<0&&s*prev.move>s*q[i-2].move
    const held=i-event.extremeIndex>=c.minHoldBars&&Number.isFinite(level)
    const broken=held&&s*(bar.close-level)>0
    const target=event.confirmed?.target??[...pivots(h,hourIndex+1,boundary,s).slice(-12).map(p=>p.value),currentHour.mid]
      .filter(x=>Number.isFinite(x)&&s*(x-bar.close)>0).sort((a,b)=>s*(a-b))[0]
    if(!event.confirmed&&broken&&s*(prev.close-level)<=0&&(bandPass||rsiPass||higher||easing))
      event.confirmed={at:bar.end,level,atr:bar.atr,bandPass,rsiPass,higher,easing,target}
    if(event.confirmed&&(bar.end-event.confirmed.at>=expiryMs||s*(bar.close-event.confirmed.level)<0||
        s*(bar[boundary]-event.confirmed.target)>=0)) {
      completed=finish(event,bar.end,bar.end-event.confirmed.at>=expiryMs?'TIME':
        s*(bar[boundary]-event.confirmed.target)>=0?'TARGET':'BREAKOUT_INVALIDATED')
      event=null
      continue
    }
    observation={held,broken,level,bandPass,rsiPass,higher,easing,target}
  }
  const last=h.at(-1), latest=q.at(-1)
  return {event,observation:event?observation:null,completed,latestShock,hourly:last,quarterly:latest,
    quarterLevels:structureLevels(q)}
}

export function structureLevels(bars) {
  return {
    resistance:pivots(bars,bars.length,'high',1).at(-1)?.value,
    support:pivots(bars,bars.length,'low',-1).at(-1)?.value
  }
}

export function reversalRange(signal) {
  const e=signal.event
  if(!e?.confirmed)return null
  const atr=e.confirmed.atr
  const long=e.side===1
  const target=e.confirmed.target
  if(!target||!(atr>0))return null
  return {lower:long?e.extreme:target,upper:long?target:e.extreme,atr}
}

import {GRID_CONFIG as c, analyze} from './grid-engine.mjs'
const base='https://data-api.binance.vision/api/v3'
export const hour=3600000
export function closed(rows, step, cutoff) {
  if (!Array.isArray(rows) || !Number.isSafeInteger(cutoff)) throw Error('行情或服务器时间无效')
  let previous, bars=[]
  for (const row of rows) {
    const [start,o,h,l,v,,end]=row
    if (!Number.isSafeInteger(start) || start%step || end!==start+step-1 ||
        previous!==undefined && start!==previous+step) throw Error('K线时间缺失、重复或乱序')
    previous=start
    if (end>=cutoff) continue
    const [open,high,low,close]=[o,h,l,v].map(Number)
    if (![open,high,low,close].every(x=>Number.isFinite(x)&&x>0) ||
        high<Math.max(open,close,low) || low>Math.min(open,close)) throw Error('OHLC无效')
    bars.push({open,high,low,close,end})
  }
  if (bars.length<c.minClosedCandles) throw Error('连续已收盘K线不足250根')
  if (bars.at(-1).end < Math.floor((cutoff-c.ingestionGraceMs)/step)*step-1) throw Error('最新收盘K线过期')
  return bars
}
export function marketClient(fetcher=fetch,now=Date.now,timeout=12000,{quarterly=false}={}) {
  let retryAt=0
  const candleCache=new Map()
  async function request(path) {
    if (now()<retryAt) throw Error('行情接口限流，等待退避结束')
    const response=await fetcher(base+path,{cache:'no-store',signal:AbortSignal.timeout(timeout)})
    if ([429,418].includes(response.status)) {
      const raw=response.headers.get('Retry-After')
      const until=raw && !Number.isFinite(+raw) ? Date.parse(raw) : now()+1000*(raw?Number(raw):60)
      retryAt=Math.max(retryAt,Number.isFinite(until)?until:now()+60000)
    }
    if (!response.ok) throw Error('行情请求失败 HTTP '+response.status)
    return response.json()
  }
  return {get retryAt(){return retryAt}, async barsFor(symbol,intervals){
    const {serverTime}=await request('/time')
    if (!Number.isSafeInteger(serverTime) || Math.abs(now()-serverTime)>300000) throw Error('行情服务器时间异常')
    const bars=await Promise.all(intervals.map(async ([interval,step])=>closed(await request('/klines?'+new URLSearchParams({
      symbol,interval,endTime:serverTime,limit:c.candleLimit})),step,serverTime)))
    return {serverTime,bars}
  }, metadata(symbols){
    return request('/exchangeInfo?'+new URLSearchParams({symbols:JSON.stringify(symbols)}))
  }, async load(receive,{full=true,symbols=c.symbols}={}) {
    const {serverTime}=await request('/time')
    if (!Number.isSafeInteger(serverTime) || Math.abs(now()-serverTime)>300000) throw Error('行情服务器时间异常')
    await Promise.all(symbols.map(async symbol=>{
      try {
        const get=async(interval,step)=>{
          const key=symbol+interval, old=candleCache.get(key)
          if(!full&&old?.at(-1).end>=Math.floor(serverTime/step)*step-1)return old
          const bars=closed(await request('/klines?'+new URLSearchParams({
            symbol,interval,endTime:serverTime,limit:c.candleLimit})),step,serverTime)
          candleCache.set(key,bars)
          return bars
        }
        const part=(interval,step)=>quarterly?get(interval,step).catch(error=>error):get(interval,step)
        const [h,f,q,ticker]=await Promise.all([part(c.filterTimeframe,hour),part(c.trendTimeframe,4*hour),
          quarterly?get('15m',hour/4).catch(error=>error):null,
          quarterly?request('/ticker/price?'+new URLSearchParams({symbol})).catch(()=>null):null])
        const data=Array.isArray(h)&&Array.isArray(f)?analyze(h,f):null
        receive(symbol,{data,at:serverTime,...(quarterly?
          {spotHourly:Array.isArray(h)?h:null,spotFourHour:Array.isArray(f)?f:null,
            spotQuarterly:Array.isArray(q)?q:null,quarterError:[h,f,q].find(item=>item instanceof Error)?.message,
            spotQuote:Number(ticker?.price)>0?{price:Number(ticker.price),expiresAt:serverTime+120000}:null}:{})})
      } catch(error){receive(symbol,{error:error.message})}
    }))
  }}
}
export function refreshControl({client,visible,paint,now=Date.now,schedule=setTimeout,cancel=clearTimeout,
  symbols=c.symbols,interval=c.refreshIntervalMs,atBoundary=0}) {
  const rows={}, info={busy:false,requested:0,next:0}
  let active=false,timer,lastFull=0
  function update(symbol,result) {
    const old=rows[symbol]||{}
    rows[symbol]=result.error?{...old,error:result.error}:result
    paint(rows,info)
  }
  function arm() {
    cancel(timer)
    if (!active || !visible() || info.busy) return
    const fullAt=lastFull+interval
    const lastBoundary=atBoundary?Math.floor((now()-c.ingestionGraceMs)/atBoundary)*atBoundary+c.ingestionGraceMs:0
    const partialAt=atBoundary?(info.requested<lastBoundary?lastBoundary:lastBoundary+atBoundary):Infinity
    info.next=Math.max(client.retryAt||0,Math.min(fullAt,partialAt))
    timer=schedule(()=>refresh(lastFull+interval<=now()+1000),Math.max(0,info.next-now()))
    paint(rows,info)
  }
  async function refresh(full=true) {
    if (!active || !visible() || info.busy || now()<client.retryAt) return
    cancel(timer)
    Object.assign(info,{busy:true,requested:now(),next:0})
    paint(rows,info)
    if(full)lastFull=info.requested
    try {await client.load(update,{full})} catch(e){for(const symbol of symbols) update(symbol,{error:e.message})}
    finally {info.busy=false;paint(rows,info);arm()}
  }
  return {refresh:()=>refresh(),activate(on){active=on;arm()}}
}

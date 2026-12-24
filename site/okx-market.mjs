import {closed,hour} from './grid-market.mjs?v=3.1'
import {FRAME_MS,gridModeConfig,requestFrames} from './grid-periods.mjs?v=3.1'

const base='https://www.okx.com/api/v5/'
const labels={'1m':'1m','5m':'5m','15m':'15m','1h':'1H','4h':'4H','1d':'1Dutc'}
const intervals=[['1h',hour],['4h',4*hour],['15m',hour/4]]
const ttl=120000
const positive=x=>Number.isFinite(x)&&x>0
export const okxPair=symbol=>symbol.replace(/USDT$/,'-USDT')

export function okxMarketClient(fetcher=fetch,now=Date.now) {
  let retryAt=0
  const cache=new Map()
  async function request(path,params={}) {
    if(now()<retryAt)throw Error('OKX 行情接口正在退避')
    const response=await fetcher(base+path+'?'+new URLSearchParams(params),{
      cache:'no-store',signal:AbortSignal.timeout(7500)})
    if([429,451].includes(response.status)) {
      const retry=Number(response.headers.get('Retry-After'))
      retryAt=now()+(retry>0?retry*1000:60000)
    }
    if(!response.ok)throw Error('OKX 行情 HTTP '+response.status)
    const {code,data}=await response.json()
    if(['50011','50040'].includes(code))retryAt=now()+60000
    if(code!=='0'||!Array.isArray(data))throw Error('OKX 行情错误 '+(code??'格式无效'))
    return data
  }
  async function time() {
    const [row]=await request('public/time')
    const cutoff=Number(row?.ts)
    if(!Number.isSafeInteger(cutoff)||Math.abs(now()-cutoff)>300000)throw Error('OKX 行情时间无效')
    return cutoff
  }
  async function barsAt(instId,frames,cutoff,full,grace) {
    return Promise.all(frames.map(async ([frame,step])=>{
      const key=instId+frame, old=cache.get(key)
      if(!full&&old?.at(-1).end>=Math.floor(cutoff/step)*step-1)return old
      const rows=await request('market/candles',{instId,bar:labels[frame],limit:300})
      const normalized=rows.filter(row=>row[8]==='1').map(([start,o,h,l,c])=>
        [+start,o,h,l,c,null,+start+step-1]).reverse()
      const bars=closed(normalized,step,cutoff,grace)
      cache.set(key,bars)
      return bars
    }))
  }
  async function marketCandles(instId,cutoff,full,mode) {
    const config=gridModeConfig(mode)
    const frames=mode?requestFrames(config).map(frame=>[frame,FRAME_MS[frame]]):intervals
    const results=await Promise.allSettled(frames.map(frame=>barsAt(instId,[frame],cutoff,full,
      mode?config.ingestionGraceMs:undefined)))
    return {candles:Object.fromEntries(results.flatMap((r,i)=>r.status==='fulfilled'?[[frames[i][0],r.value[0]]]:[])),
      error:results.find(r=>r.status==='rejected')?.reason.message}
  }
  const fresh=t=>Number.isSafeInteger(t)&&t<=now()+10000&&now()-t<ttl
  return {async barsFor(instId,frames){
    const serverTime=await time()
    return {serverTime,bars:await barsAt(instId,frames,serverTime,true),source:'OKX 现货'}
  },async spotRows(symbols,{full=true,mode}={}) {
    const cutoff=await time()
    return Object.fromEntries(await Promise.all(symbols.map(async symbol=>{
      try {
        const {candles,error}=await marketCandles(okxPair(symbol),cutoff,full,mode)
        return [symbol,{spotHourly:candles['1h'],spotFourHour:candles['4h'],spotQuarterly:candles['15m'],
          spotCandles:candles,spotSource:'OKX 现货',at:cutoff,quarterError:error}]
      } catch(error){return [symbol,{error:error.message}]}
    })))
  },async swapRows(symbols,{full=true,mode}={}) {
    const [cutoff,marks,tickers]=await Promise.all([time(),request('public/mark-price',{instType:'SWAP'}),
      request('market/tickers',{instType:'SWAP'})])
    return Object.fromEntries(await Promise.all(symbols.map(async symbol=>{
      const instId=okxPair(symbol)+'-SWAP'
      try {
        const mark=marks.find(x=>x.instId===instId), ticker=tickers.find(x=>x.instId===instId)
        const marketInfo=ticker?.instType==='SWAP'||ticker?.instType==null
        const markPrice=Number(mark?.markPx), lastPrice=Number(ticker?.last)
        const times=[Number(mark?.ts),Number(ticker?.ts)]
        if(!marketInfo||![markPrice,lastPrice].every(positive)||!times.every(fresh))
          throw Error('OKX 永续最新价或标记价缺失、过期')
        const quote={instId,markPrice,lastPrice,expiresAt:Math.min(...times)+ttl,at:Math.min(...times)}
        try {
          const funding=mode==='short'||mode==='intraday'?request('public/funding-rate',{instId}).then(([r])=>{
            const nextFundingAt=Number(r?.fundingTime)
            const interval=Number(r?.nextFundingTime)-nextFundingAt
            return {funding:r?.fundingRate?Number(r.fundingRate):NaN,nextFundingAt,fundingInterval:interval}
          }).catch(()=>null):null
          const [{candles,error},fee]=await Promise.all([marketCandles(instId,cutoff,full,mode),funding])
          return [symbol,{...quote,...fee,candles,hourly:candles['1h'],fourHour:candles['4h'],quarterly:candles['15m'],error}]
        } catch(error){return [symbol,{...quote,error:error.message}]}
      } catch(error){return [symbol,{error:error.message}]}
    })))
  }}
}

import {positive} from './grid-risk.mjs'
import {closed,hour} from './grid-market.mjs'
const base='https://fapi.binance.com'
export const quoteMaxAge=2*60*1000
const metadataTTL=24*60*60*1000

export function validatedQuote(last,mark,tickSize,now) {
  const lastPrice=Number(last?.price), markPrice=Number(mark?.markPrice)
  if (![lastPrice,markPrice,Number(tickSize)].every(positive)) throw Error('合约报价或最小价格步长缺失')
  const times=[last.time,mark.time]
  if (!times.every(t=>Number.isSafeInteger(t)&&t<=now+10000&&now-t<quoteMaxAge))
    throw Error('合约报价过期或时间异常')
  const funding=mark.lastFundingRate==null||mark.lastFundingRate===''?NaN:Number(mark.lastFundingRate)
  return {lastPrice,markPrice,tickSize,funding,expiresAt:Math.min(...times)+quoteMaxAge,at:Math.max(...times)}
}

export function instrumentRules(contract) {
  const filter=type=>contract?.filters.find(f=>f.filterType===type)
  const minimum=filter('MIN_NOTIONAL')??filter('NOTIONAL')
  return {tickSize:filter('PRICE_FILTER')?.tickSize,stepSize:filter('LOT_SIZE')?.stepSize,
    minQty:Number(filter('LOT_SIZE')?.minQty),minNotional:Number(minimum?.notional??minimum?.minNotional)}
}

export function futuresClient(fetcher=fetch, now=Date.now, includeBars=false,includeQuarter=false) {
  let info, infoExpires=0, retryAt=0
  const candleCache=new Map()
  async function request(path) {
    let res
    try {res=await fetcher(base+path,{cache:'no-store',signal:AbortSignal.timeout(10000)})}
    catch (error) {
      throw Error(error.name==='TimeoutError'?'币安合约行情请求超时':'浏览器无法连接币安合约行情接口',{cause:error})
    }
    if (res.status===451) {
      retryAt=now()+30*60*1000
      throw Error('币安合约行情在当前访问地区不可用（HTTP 451）')
    }
    if ([429,418].includes(res.status)) {
      const retry=res.headers.get('Retry-After')
      const delay=retry==null?60000:Number.isFinite(+retry)?1000*Number(retry):Date.parse(retry)-now()
      retryAt=Math.max(retryAt,now()+(delay>0?delay:60000))
    }
    if (!res.ok) throw Error('币安合约行情 HTTP '+res.status)
    return res.json()
  }
  async function metadata() {
    if (info && now()<infoExpires) return info
    const result=await request('/fapi/v1/exchangeInfo')
    info=result.symbols.filter(s=>s.contractType==='PERPETUAL'&&s.status==='TRADING'&&s.quoteAsset==='USDT')
    infoExpires=now()+metadataTTL
    return info
  }
  return {async load(symbols,{full=true}={}) {
    if(now()<retryAt) throw Error('币安合约接口暂不可用，等待下次刷新')
    const marks=await request('/fapi/v1/premiumIndex')
    const [lasts,contracts]=await Promise.all([request('/fapi/v2/ticker/price'),metadata()])
    return Object.fromEntries(await Promise.all(symbols.map(async symbol=>{
      try {
        const last=lasts.find(x=>x.symbol===symbol), mark=marks.find(x=>x.symbol===symbol)
        const exchangeRules=instrumentRules(contracts.find(x=>x.symbol===symbol))
        const quote=validatedQuote(last,mark,exchangeRules.tickSize,now())
        const result={quote,exchangeRules}
        if(includeBars) {
          const cutoff=Math.min(last.time,mark.time)
          const bars=async(interval,step)=>{
            const key=symbol+interval, old=candleCache.get(key)
            if(!full&&old?.at(-1).end>=Math.floor(cutoff/step)*step-1)return old
            const rows=await request('/fapi/v1/klines?'+new URLSearchParams({symbol,interval,endTime:cutoff,limit:300}))
            const data=closed(rows,step,cutoff)
            candleCache.set(key,data)
            return data
          }
          try {
            [result.futuresBars1h,result.futuresBars4h,result.futuresBars15m]=await Promise.all([
              bars('1h',hour),bars('4h',4*hour),includeQuarter?bars('15m',hour/4):null])
          }
          catch(error){result.futuresBarsError=error.message}
        }
        return [symbol,result]
      } catch(error){return [symbol,{quoteError:error.message}]}
    })))
  }}
}
export function withFutures(spot,futures,symbols,spotRules,reference) {
  let cache
  return {get retryAt(){return reference?0:spot.retryAt}, async load(receive,options) {
    const quotes=await futures.load(symbols,options)
      .catch(error=>Object.fromEntries(symbols.map(s=>[s,{quoteError:error.message}])))
    const complete=row=>row?.quote&&row.futuresBars1h&&row.futuresBars4h&&row.futuresBars15m
    const missing=symbols.filter(s=>!complete(quotes[s]))
    const references=reference&&missing.length?await reference.swapRows(missing,options)
      .catch(error=>Object.fromEntries(missing.map(s=>[s,{error:error.message}]))):{}
    const spotSymbols=missing.filter(s=>!references[s]?.quarterly)
    const spotRows={}
    if(spotSymbols.length) {
      try {await spot.load((symbol,row)=>{spotRows[symbol]=row},{...options,symbols:spotSymbols})}
      catch(error){for(const symbol of spotSymbols)spotRows[symbol]={error:error.message}}
    }
    if(spotRules&&spotSymbols.some(s=>spotRows[s]?.data)&&(!cache||cache.expires<=Date.now())) {
      try {cache={data:await spotRules(symbols),expires:Date.now()+metadataTTL}} catch {cache=null}
    }
    for (const symbol of symbols) {
      const {error,...spotRow}=spotRows[symbol]??{}
      const quoteRow=quotes[symbol]??{}
      const alternative=references[symbol]
      receive(symbol,{...spotRow,...quoteRow,reference:alternative?.quarterly?alternative:null,
        referenceError:alternative?.error,spotRules:cache?.data[symbol],error,
        at:complete(quoteRow)?quoteRow.quote.at:alternative?.at??spotRow.at??quoteRow.quote?.at})
    }
  }}
}

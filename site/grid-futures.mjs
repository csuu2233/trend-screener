import {positive} from './grid-risk.mjs'
import {closed} from './grid-market.mjs?v=3.1'
import {FRAME_MS,gridModeConfig,requestFrames,requiredFrames} from './grid-periods.mjs?v=3.1'
import {TARGET_SYMBOLS} from './grid-binance-rules.mjs'
const base='https://fapi.binance.com'
export const quoteMaxAge=2*60*1000
const metadataTTL=24*60*60*1000

export function validatedQuote(last,mark,tickSize,now,requireTick=true) {
  const lastPrice=Number(last?.price), markPrice=Number(mark?.markPrice)
  if (![lastPrice,markPrice].every(positive)||(requireTick&&!positive(Number(tickSize)))) throw Error('合约报价或最小价格步长缺失')
  const times=[last.time,mark.time]
  if (!times.every(t=>Number.isSafeInteger(t)&&t<=now+10000&&now-t<quoteMaxAge))
    throw Error('合约报价过期或时间异常')
  const funding=mark.lastFundingRate==null||mark.lastFundingRate===''?NaN:Number(mark.lastFundingRate)
  return {lastPrice,markPrice,tickSize,funding,nextFundingAt:Number(mark.nextFundingTime),oldestAt:Math.min(...times),expiresAt:Math.min(...times)+quoteMaxAge,at:Math.max(...times)}
}

export function instrumentRules(contract) {
  const filter=type=>contract?.filters.find(f=>f.filterType===type)
  const minimum=filter('MIN_NOTIONAL')??filter('NOTIONAL')
  return {tickSize:filter('PRICE_FILTER')?.tickSize,stepSize:filter('LOT_SIZE')?.stepSize,
    minQty:Number(filter('LOT_SIZE')?.minQty),minNotional:Number(minimum?.notional??minimum?.minNotional)}
}

export function futuresClient(fetcher=fetch, now=Date.now, includeBars=false,includeQuarter=false) {
  let info, rules, infoExpires=0, retryAt=0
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
    info=result.symbols.filter(s=>s.contractType==='PERPETUAL'&&TARGET_SYMBOLS.includes(s.symbol)&&s.quoteAsset===s.symbol.slice(-4))
    const verifiedAt=new Date(now()).toISOString()
    rules=Object.fromEntries(info.map(s=>[s.symbol,{...instrumentRules(s),quoteAsset:s.quoteAsset,
      verifiedAt,unavailable:s.status!=='TRADING'}]))
    infoExpires=now()+metadataTTL
    return info
  }
  return {rules:()=>now()<infoExpires?rules:null,async load(symbols,{full=true,mode}={}) {
    if(now()<retryAt) throw Error('币安合约接口暂不可用，等待下次刷新')
    const marks=await request('/fapi/v1/premiumIndex')
    const [lasts,contracts]=await Promise.all([request('/fapi/v2/ticker/price'),metadata().catch(()=>[])])
    const lastBySymbol=new Map(lasts.map(row=>[row.symbol,row]))
    const marksBySymbol=new Map(marks.map(row=>[row.symbol,row]))
    const quotes=Object.fromEntries(TARGET_SYMBOLS.flatMap(symbol=>{
      if(contracts.find(item=>item.symbol===symbol&&item.status!=='TRADING'))return []
      const tick=rules?.[symbol]?.tickSize
      try{
        const quote=validatedQuote(lastBySymbol.get(symbol),marksBySymbol.get(symbol),tick,now(),false)
        if(mode==='intraday'&&now()-quote.oldestAt>=gridModeConfig(mode).quoteAgeMs)return []
        return [[symbol,quote]]
      }
      catch{return []}
    }))
    return Object.fromEntries(await Promise.all(symbols.map(async symbol=>{
      try {
        const last=lastBySymbol.get(symbol), mark=marksBySymbol.get(symbol)
        const quote=quotes[symbol]
        if(!quote)throw Error('币安永续报价过期或缺失')
        const result={quote,targetQuotes:quotes,baseSymbol:symbol}
        if(includeBars) {
          const cutoff=Math.min(last.time,mark.time)
          const bars=async(interval,step)=>{
            const key=symbol+interval, old=candleCache.get(key)
            if(!full&&old?.at(-1).end>=Math.floor(cutoff/step)*step-1)return old
            const rows=await request('/fapi/v1/klines?'+new URLSearchParams({symbol,interval,endTime:cutoff,limit:300}))
            const data=closed(rows,step,cutoff,mode?gridModeConfig(mode).ingestionGraceMs:undefined)
            candleCache.set(key,data)
            return data
          }
          const frames=mode?requestFrames(gridModeConfig(mode)):includeQuarter?['1h','4h','15m']:['1h','4h']
          const values=await Promise.allSettled(frames.map(frame=>bars(frame,FRAME_MS[frame])))
          result.futuresCandles=Object.fromEntries(values.flatMap((value,i)=>value.status==='fulfilled'?[[frames[i],value.value]]:[]))
          const {'1h':h,'4h':f,'15m':q}=result.futuresCandles
          Object.assign(result,{futuresBars1h:h,futuresBars4h:f,futuresBars15m:q,
            futuresBarsError:values.find(value=>value.status==='rejected')?.reason.message})
        }
        return [symbol,result]
      } catch(error){return [symbol,{targetQuotes:quotes,quoteError:error.message}]}
    })))
  }}
}
export function withFutures(spot,futures,symbols,spotRules,reference) {
  let cache
  return {get retryAt(){return reference?0:spot.retryAt}, async load(receive,options) {
    const quotes=await futures.load(symbols,options)
      .catch(error=>Object.fromEntries(symbols.map(s=>[s,{quoteError:error.message}])))
    const frames=options?.mode&&requiredFrames(gridModeConfig(options.mode))
    const complete=row=>row?.quote&&(frames?frames.every(frame=>row.futuresCandles?.[frame]):
      row.futuresBars1h&&row.futuresBars4h&&row.futuresBars15m)
    const completeReference=row=>frames?frames.every(frame=>row?.candles?.[frame]):row?.quarterly
    const completeSpot=row=>frames?frames.every(frame=>row?.spotCandles?.[frame]):row?.spotQuarterly
    const missing=symbols.filter(s=>!complete(quotes[s]))
    const references=reference&&missing.length?await reference.swapRows(missing,options)
      .catch(error=>Object.fromEntries(missing.map(s=>[s,{error:error.message}]))):{}
    const spotSymbols=missing.filter(s=>!completeReference(references[s]))
    const spotRows={}
    if(spotSymbols.length) {
      try {await spot.load((symbol,row)=>{spotRows[symbol]=row},{...options,symbols:spotSymbols})}
      catch(error){for(const symbol of spotSymbols)spotRows[symbol]={error:error.message}}
    }
    const missingSpot=spotSymbols.filter(s=>!completeSpot(spotRows[s]))
    if(missingSpot.length&&reference?.spotRows) {
      const fallback=await reference.spotRows(missingSpot,options).catch(()=>null)
      for(const symbol of missingSpot)if(completeSpot(fallback?.[symbol]))spotRows[symbol]=fallback[symbol]
    }
    if(spotRules&&spotSymbols.some(s=>spotRows[s]?.data)&&(!cache||cache.expires<=Date.now())) {
      try {cache={data:await spotRules(symbols),expires:Date.now()+metadataTTL}} catch {cache=null}
    }
    for (const symbol of symbols) {
      const {error,...spotRow}=spotRows[symbol]??{}
      const quoteRow=quotes[symbol]??{}
      const alternative=references[symbol]
      receive(symbol,{...spotRow,...quoteRow,baseSymbol:symbol,binanceRules:futures.rules?.()??null,reference:alternative?.markPrice?alternative:null,
        referenceError:alternative?.error,spotRules:cache?.data[symbol],error:quoteRow.quote||alternative?.markPrice||spotRow.spotQuote||spotRow.spotQuarterly||spotRow.spotHourly||spotRow.spotFourHour?null:error,
        at:complete(quoteRow)?quoteRow.quote.at:alternative?.at??spotRow.at??quoteRow.quote?.at})
    }
  }}
}

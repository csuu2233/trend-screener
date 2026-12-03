import {marketClient} from './grid-market.mjs?v=eth-option-1'
import {DAY,HOUR} from './option-engine.mjs'

const base='https://www.okx.com'
const family='ETH-USD'
const byId=rows=>new Map(rows.map(row=>[row.instId,row]))
const number=value=>value===''||value==null?NaN:Number(value)

export function mergeChain(instruments,summaries,tickers,marks,tickBands=[]) {
  const greeks=byId(summaries),book=byId(tickers),mark=byId(marks)
  const bands=new Map(tickBands.filter(r=>r.instFamily===family&&r.instType==='OPTION')
    .map(r=>[r.seriesId||'',r.tickBand]))
  return instruments.flatMap(row=>{
    if(row.instType!=='OPTION'||row.instFamily!==family||row.settleCcy!=='ETH'||row.ctValCcy!=='ETH'||
      row.ctType!=='inverse'||row.state!=='live'||!['C','P'].includes(row.optType))return []
    const contractETH=number(row.ctVal)*number(row.ctMult), expiry=number(row.expTime), strike=number(row.stk)
    if(![contractETH,expiry,strike].every(x=>Number.isFinite(x)&&x>0))return []
    const g=greeks.get(row.instId)??{},b=book.get(row.instId)??{},m=mark.get(row.instId)??{}
    return [{id:row.instId,type:row.optType,contractETH,expiry,strike,delta:number(g.deltaBS),
      tickSize:row.tickSz,lotSize:number(row.lotSz),minSize:number(row.minSz),bands:bands.get(row.seriesId||''),
      gamma:number(g.gammaBS),theta:number(g.thetaBS),vega:number(g.vegaBS),iv:number(g.markVol),
      forward:number(g.fwdPx),greeksTime:number(g.ts),bid:number(b.bidPx),bidSize:number(b.bidSz),
      ask:number(b.askPx),askSize:number(b.askSz),quoteTime:number(b.ts),mark:number(m.markPx),markTime:number(m.ts)}]
  })
}

export function optionClient(fetcher=fetch,now=Date.now) {
  const spot=marketClient(fetcher,now)
  let waitUntil=0, metadata
  async function request(path,params={}) {
    const response=await fetcher(base+'/api/v5/'+path+'?'+new URLSearchParams(params),
      {cache:'no-store',signal:AbortSignal.timeout(10000)})
    if(response.status===429){
      const retry=response.headers.get('Retry-After')
      waitUntil=now()+(retry&&Number.isFinite(+retry)?Math.max(1000,1000*Number(retry)):60000)
    }
    if(!response.ok)throw Error('OKX 行情 HTTP '+response.status)
    const {code,data,msg}=await response.json()
    if(code==='50011')waitUntil=now()+60000
    if(code!=='0'||!Array.isArray(data))throw Error('OKX '+(msg||code||'行情无效'))
    return data
  }
  async function derivatives(full) {
    if(now()<waitUntil)throw Error('OKX 接口正在限流退避')
    const inst={instType:'OPTION',instFamily:family}
    const optionErrors=[]
    const read=(path,params)=>request(path,params).catch(error=>{
      optionErrors.push(path+'：'+error.message)
      return []
    })
    const specs=full||!metadata?.[1].length?Promise.all([read('public/instruments',inst),
      read('public/instrument-tick-bands',{instType:'OPTION'})])
      .then(value=>{if(value[0].length&&value[1].length)metadata=value;return value}):metadata
    const [[instruments,bands],summary,tickers,index,marks]=await Promise.all([
      specs,read('public/opt-summary',{instFamily:family}),
      read('market/tickers',inst),read('market/index-tickers',{instId:family}),
      read('public/mark-price',inst)
    ])
    const [clock]=await request('public/time'), benchmark=index.find(row=>row.instId===family)
    const serverTime=number(clock?.ts)
    if(!Number.isSafeInteger(serverTime)||Math.abs(serverTime-now())>300000)throw Error('OKX 服务器时间异常')
    const optionChain=mergeChain(instruments,summary,tickers,marks,bands)
    if(!optionChain.length)optionErrors.push('OKX 未返回可核验的 ETH CM 合约')
    return {serverTime,optionChain,indexPrice:number(benchmark?.idxPx),indexTime:number(benchmark?.ts),okxReceived:now(),optionErrors}
  }
  return {get retryAt(){return Math.max(spot.retryAt,waitUntil)},refreshQuotes:()=>derivatives(false),async load(receive) {
    const calendar=fetcher('./events.json',{signal:AbortSignal.timeout(15000)})
      .then(r=>r.ok?r.json():null).catch(()=>null)
    const [candles,options,eventCalendar]=await Promise.all([
      spot.barsFor('ETHUSDT',[['1d',DAY],['4h',4*HOUR],['1h',HOUR]])
        .then(value=>({value})).catch(error=>({error:error.message})),
      derivatives(true).catch(error=>({optionError:error.message})),
      calendar
    ])
    if(candles.error){receive('ETH',{error:'现货行情：'+candles.error});return}
    const {serverTime,bars:[dailyBars,fourHourBars,hourlyBars]}=candles.value
    receive('ETH',{dailyBars,fourHourBars,hourlyBars,candleTime:serverTime,
      received:now(),eventCalendar,...options})
  }}
}

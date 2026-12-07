const base='https://www.deribit.com/api/v2/public/'
const day=86400000
const maxAge=120000
const positive=value=>Number.isFinite(value)&&value>0

export function deribitReferenceClient(fetcher=fetch,now=Date.now) {
  let metadata, expires=0, retryAt=0
  async function request(method,params) {
    if(now()<retryAt)throw Error('Deribit 正在退避')
    const response=await fetcher(base+method+'?'+new URLSearchParams(params),{
      cache:'no-store',signal:AbortSignal.timeout(6500)})
    if([429,451].includes(response.status))retryAt=now()+60000
    if(!response.ok)throw Error('Deribit HTTP '+response.status)
    const body=await response.json()
    if(body.error||body.result==null)throw Error('Deribit 返回行情错误')
    return body.result
  }
  return async function reference() {
    const params={currency:'ETH',kind:'option'}
    const [instruments,summaries]=await Promise.all([
      expires>now()?metadata:request('get_instruments',params).then(rows=>{
        if(!Array.isArray(rows)||!rows.length)throw Error('Deribit 合约清单无效')
        metadata=rows;expires=now()+3600000
        return rows
      }),
      request('get_book_summary_by_currency',params)
    ])
    const quotes=new Map(summaries.filter(row=>row.base_currency==='ETH'&&row.quote_currency==='ETH')
      .map(row=>[row.instrument_name,row]))
    const available=instruments.flatMap(spec=>{
      const quote=quotes.get(spec.instrument_name),days=(spec.expiration_timestamp-now())/day
      if(!quote||!spec.is_active||spec.instrument_type!=='reversed'||spec.settlement_currency!=='ETH'||
        spec.quote_currency!=='ETH'||spec.option_type!=='call'||days<7||days>14||
        ![quote.underlying_price,spec.strike,quote.mark_iv].every(positive))return []
      return [{spec,distance:Math.abs(spec.strike/quote.underlying_price-1),term:Math.abs(days-10)}]
    })
    const pick=available.sort((a,b)=>a.term-b.term||a.distance-b.distance)[0]?.spec
    if(!pick)throw Error('Deribit 暂无 7–14 天 ETH 币本位参考合约')
    const tick=await request('ticker',{instrument_name:pick.instrument_name})
    const at=tick.timestamp
    if(tick.instrument_name!==pick.instrument_name||!Number.isSafeInteger(at)||
      at>now()+10000||now()-at>=maxAge||!positive(tick.mark_iv))throw Error('Deribit 参考报价过期或无效')
    return {id:pick.instrument_name,strike:pick.strike,expiry:pick.expiration_timestamp,at,expiresAt:at+maxAge,
      iv:tick.mark_iv/100,bid:positive(tick.best_bid_price)?tick.best_bid_price:null,
      ask:positive(tick.best_ask_price)?tick.best_ask_price:null,delta:tick.greeks?.delta}
  }
}

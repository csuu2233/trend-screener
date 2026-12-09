import assert from 'node:assert/strict'
import test from 'node:test'
import {okxMarketClient} from '../site/okx-market.mjs'
import {futuresClient,withFutures} from '../site/grid-futures.mjs'
import {gridDecision} from '../site/grid-decision.mjs'
import {binanceRulesCatalog,RULES_MAX_AGE,RULES_URL} from '../site/grid-binance-rules.mjs'
import {optionClient} from '../site/option-market.mjs'

const hour=3600000, day=24*hour, now=2000*day+123000
const steps={'1Dutc':day,'4H':4*hour,'1H':hour,'15m':hour/4}
function candles(frame) {
  const step=steps[frame], end=Math.floor(now/step)*step
  return Array.from({length:300},(_,i)=>[String(end-i*step),'100','102','99','101','2','2','202',i?'1':'0'])
}
function okxResponse(url) {
  const id='BTC-USDT-SWAP'
  if(url.pathname.endsWith('/candles'))return candles(url.searchParams.get('bar'))
  if(url.pathname.endsWith('/time'))return [{ts:String(now)}]
  if(url.pathname.endsWith('/mark-price'))return [{instId:id,markPx:'101',ts:String(now)}]
  if(url.pathname.endsWith('/tickers'))return [{instType:'SWAP',instId:id,last:'101.1',ts:String(now)}]
  return []
}

test('Binance failure uses OKX USDT perpetual K-lines and still requires strategy conditions',async()=>{
  const client=okxMarketClient(input=>Response.json({code:'0',data:okxResponse(new URL(input))}),()=>now)
  const composite=withFutures({load(){throw Error('Unexpected spot call')}},
    {async load(){throw Error('HTTP 451')}},['BTCUSDT'],null,client)
  let decision
  await composite.load((symbol,row)=>{
    assert.equal(symbol,'BTCUSDT')
    assert.equal(row.reference.quarterly.length,299)
    assert.match(row.quoteError,/451/)
    decision=gridDecision(row,{now})
  })
  assert.equal(decision.marketSource,'OKX 永续')
  assert.equal(decision.price,101)
  assert.ok(decision.referencePlan)
  assert.equal(decision.startupAdvice,'不建议立即启动')
  assert.match(decision.trendPlan.reason,/没有同时满足/)
  assert.notEqual(decision.executionStatus,'ACCOUNT_REVIEW')
})

test('fresh Binance selection does not request backup or spot',async()=>{
  const quote={markPrice:99,expiresAt:now+20000}
  const row={quote,futuresBars1h:[1],futuresBars4h:[1],futuresBars15m:[1]}
  const composite=withFutures({load(){throw Error('Unexpected spot call')}},
    {async load(){return {BTCUSDT:row}}},['BTCUSDT'],null,{swapRows(){throw Error('Unexpected OKX call')}})
  await composite.load((_,result)=>assert.equal(result.quote,quote))
})

test('OKX spot replaces all trend bars while Deribit stays outside OKX order data',async()=>{
  const id='ETH-example-C'
  const client=optionClient(async input=>{
    if(input==='./events.json')return Response.json(null)
    const url=new URL(input)
    if(url.hostname==='data-api.binance.vision')return new Response('',{status:451})
    if(url.hostname==='www.okx.com') {
      if(url.pathname.endsWith('/candles'))return Response.json({code:'0',data:okxResponse(url)})
      if(url.pathname.endsWith('/time'))return Response.json({code:'0',data:[{ts:String(now)}]})
      return new Response('',{status:503})
    }
    const method=url.pathname.split('/').at(-1)
    const result={
      get_instruments:[{instrument_name:id,is_active:true,instrument_type:'reversed',
        settlement_currency:'ETH',quote_currency:'ETH',option_type:'call',strike:100,expiration_timestamp:now+10*day}],
      get_book_summary_by_currency:[{instrument_name:id,base_currency:'ETH',quote_currency:'ETH',mark_iv:55,underlying_price:100}],
      ticker:{instrument_name:id,timestamp:now,mark_iv:55,best_bid_price:.05,best_ask_price:.06,greeks:{delta:.49}}
    }
    return Response.json({result:result[method]})
  },()=>now)
  await client.load((_,data)=>{
    assert.equal(data.candleSource,'OKX 现货')
    assert.equal(data.dailyBars.length,299)
    assert.deepEqual(data.optionChain,[])
    assert.equal(data.deribitReference.id,id)
    assert.equal(data.deribitReference.iv,.55)
    assert.equal(data.deribitReference.bid,.05)
  })
})

test('expired quote keeps same-exchange closed K-lines as observation',async()=>{
  const client=okxMarketClient(input=>Response.json({code:'0',data:okxResponse(new URL(input))}),()=>now)
  const {BTCUSDT:reference}=await client.swapRows(['BTCUSDT'])
  const result=gridDecision({reference:{...reference,expiresAt:now}},{now})
  assert.equal(result.marketSource,'OKX 永续收盘K线')
  assert.equal(result.price,101)
  assert.ok(result.referencePlan)
  assert.equal(result.startupAdvice,'不建议立即启动')
  assert.match(result.next,/过期/)
})

test('after Binance recovers the source returns automatically and a USDC quote stays separate',async()=>{
  let clock=now, down=true, okxRequests=0
  const pair='BTCUSDT', other='BTCUSDC'
  const markers=()=>[pair,other].map((symbol,i)=>({symbol,time:clock,price:101+i,markPrice:102+i}))
  const fapi=futuresClient(async input=>{
    if(down)return new Response('',{status:451})
    const url=new URL(input)
    if(!url.pathname.includes('klines'))return Response.json(url.pathname.endsWith('exchangeInfo')?
      {symbols:[pair,other].map(symbol=>({symbol,status:'TRADING',contractType:'PERPETUAL',quoteAsset:symbol.slice(-4),filters:[]}))}:markers())
    const step={ '15m':hour/4,'1h':hour,'4h':4*hour }[url.searchParams.get('interval')]
    const end=Math.floor(clock/step)*step
    return Response.json(Array.from({length:299},(_,i)=>{
      const start=end-(299-i)*step
      return [start,'100','102','99','101',0,start+step-1]
    }))
  },()=>clock,true,true)
  const okx=okxMarketClient(input=>{
    okxRequests++
    return Response.json({code:'0',data:okxResponse(new URL(input))})
  },()=>clock)
  const client=withFutures({load(){throw Error('spot was unnecessary')}},fapi,[pair],null,okx)
  await client.load((_,row)=>assert.equal(gridDecision(row,{now:clock}).marketSource,'OKX 永续'))
  const before=okxRequests
  down=false
  clock+=31*60000
  await client.load((_,row)=>{
    const result=gridDecision(row,{now:clock,targetSymbol:other})
    assert.equal(result.marketSource,'Binance 永续')
    assert.equal(result.price,102)
    assert.equal(result.targetPrice,103)
    assert.equal(result.targetSymbol,other)
  })
  assert.equal(okxRequests,before)
})

test('dual perpetual outage can use valid spot yet rejects missing data from all three tiers',async()=>{
  const primary={async load(){throw Error('Binance failed')}}
  const secondary={async swapRows(){throw Error('OKX failed')}}
  const symbol='BTCUSDT'
  const market=okxMarketClient(input=>Response.json({code:'0',data:okxResponse(new URL(input))}),()=>now)
  const {BTCUSDT:spot}=await market.spotRows([symbol])
  const spotClient={async load(receive){receive(symbol,spot)}}
  await withFutures(spotClient,primary,[symbol],null,secondary).load((_,row)=>{
    const result=gridDecision(row,{now})
    assert.equal(result.marketSource,'OKX 现货')
    assert.ok(result.referencePlan)
    assert.equal(result.startupAdvice,'不建议立即启动')
  })
  const downSpot={async load(){throw Error('Spot failed')}}
  await withFutures(downSpot,primary,[symbol],null,secondary).load((_,row)=>{
    const result=gridDecision(row,{now})
    assert.equal(result.strategyStatus,'DATA_INVALID')
    assert.equal(result.price,undefined)
    assert.equal(result.plan,null)
  })
})

test('per-contract rules persist across reload but expire into theoretical mode',async()=>{
  let clock=now
  const store=new Map()
  const storage={getItem:key=>store.get(key),setItem:(key,value)=>store.set(key,value)}
  const rule={quoteAsset:'USDC',tickSize:'0.01',stepSize:'0.001',minQty:.001,minNotional:20,
    verifiedAt:new Date(now).toISOString()}
  const fetcher=()=>Promise.resolve(Response.json({exchange:'Binance',product:'USDⓈ-M PERPETUAL',
    source:RULES_URL,symbols:{ETHUSDC:rule}}))
  const catalog=binanceRulesCatalog({fetcher,storage,now:()=>clock})
  await catalog.load()
  assert.equal(catalog.get('ETHUSDC').rules.minNotional,20)
  assert.equal(catalog.get('ETHUSDT').rules,null)
  clock+=1000
  const updated={...rule,minNotional:21,verifiedAt:new Date(clock).toISOString()}
  catalog.update({ETHUSDC:updated})
  const reloaded=binanceRulesCatalog({storage,now:()=>clock})
  assert.equal(reloaded.get('ETHUSDC').rules.minNotional,21)
  reloaded.update({ETHUSDC:{...updated,unavailable:true,verifiedAt:new Date(clock+1).toISOString()}})
  clock+=1
  assert.equal(reloaded.get('ETHUSDC').unavailable,true)
  clock+=RULES_MAX_AGE
  assert.equal(reloaded.get('ETHUSDC').rules,null)
})

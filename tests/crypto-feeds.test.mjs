import assert from 'node:assert/strict'
import test from 'node:test'
import {okxMarketClient} from '../site/okx-market.mjs'
import {withFutures} from '../site/grid-futures.mjs'
import {gridDecision} from '../site/grid-decision.mjs'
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

test('Binance failure uses OKX USDT perpetual K-lines and suppresses Binance execution',async()=>{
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
  assert.equal(decision.plan,null)
  assert.match(decision.next,/币安恢复/)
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
  assert.equal(result.plan,null)
  assert.match(result.next,/过期/)
})

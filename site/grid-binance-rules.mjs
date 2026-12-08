import {positive,roundToTick} from './grid-risk.mjs'

export const TARGET_SYMBOLS=Object.freeze(['BTCUSDT','BTCUSDC','ETHUSDT','ETHUSDC'])
export const RULES_MAX_AGE=7*86400000
export const RULES_URL='https://fapi.binance.com/fapi/v1/exchangeInfo'
const cacheKey='trend-screener-binance-perpetual-rules-v1'
const complete=rule=>[Number(rule?.tickSize),Number(rule?.stepSize),rule?.minQty,rule?.minNotional].every(positive)&&
  Number.isFinite(roundToTick(1,rule.tickSize))&&Number.isFinite(roundToTick(1,rule.stepSize))

export function binanceRulesCatalog({fetcher=fetch,now=Date.now,storage}={}) {
  let bundled={}, saved={}, loading
  try {saved=JSON.parse(storage?.getItem(cacheKey)??'{}')??{}} catch {}
  const get=(symbol,at=now(),official)=> {
    const fresh=entry=>entry?.quoteAsset===symbol.slice(-4)&&(entry.unavailable||complete(entry))&&
      Number.isFinite(Date.parse(entry.verifiedAt))&&Date.parse(entry.verifiedAt)<=at&&at-Date.parse(entry.verifiedAt)<RULES_MAX_AGE
    const entry=[saved[symbol],bundled[symbol]].filter(fresh)
      .sort((a,b)=>Date.parse(b.verifiedAt)-Date.parse(a.verifiedAt))[0]
    if(official?.unavailable||(!fresh(official)&&entry?.unavailable))return {source:'币安官方合约已暂停或不可用',unavailable:true}
    if(official&&fresh(official))return {rules:{...entry,...official},source:'币安永续 API（最近核验）'}
    return entry?{rules:entry,source:entry===saved[symbol]?'币安永续 API 缓存':'币安永续已核验快照'}:
      {rules:null,source:bundled[symbol]||saved[symbol]?'币安永续规格过期或不完整':'币安永续规格待核验'}
  }
  return {get,async load(){
    if(!loading)loading=fetcher('./binance-grid-rules.json?v=2.1',{signal:AbortSignal.timeout(5000)})
      .then(r=>{if(!r.ok)throw Error('交易规格 HTTP '+r.status);return r.json()})
      .then(r=>{if(r.exchange==='Binance'&&r.product==='USDⓈ-M PERPETUAL'&&r.source===RULES_URL)bundled=r.symbols??{}})
      .catch(()=>{loading=null})
    return loading
  },update(rows){
    let changed=false
    for(const symbol of TARGET_SYMBOLS) {
      const row=rows?.[symbol]
      if(!row||row.quoteAsset!==symbol.slice(-4)||(!complete(row)&&!row.unavailable))continue
      if(Date.parse(row.verifiedAt)<=Date.parse(saved[symbol]?.verifiedAt??''))continue
      saved[symbol]={...bundled[symbol],...saved[symbol],...row,unavailable:!!row.unavailable}
      changed=true
    }
    if(changed)try{storage?.setItem(cacheKey,JSON.stringify(saved))}catch{}
  }}
}

export const positive=x=>Number.isFinite(x)&&x>0
export const floorLots=(qty,step)=>Math.floor(qty/step+Number.EPSILON*(qty/step)*2)*step

export function optionPrice(contract,price,roundDown=false) {
  if(!positive(price)||!positive(Number(contract.tickSize))||!Array.isArray(contract.bands))return null
  const band=contract.bands.find(row=>price>=Number(row.minPx)&&price<Number(row.maxPx))
  const tick=Number(band?.tickSz)
  if(!positive(tick))return null
  if(!roundDown)return Math.abs(price/tick-Math.round(price/tick))<1e-8?price:null
  const target=Number(floorLots(price,tick).toFixed(12))
  return target>0&&target<=price+1e-12&&optionPrice(contract,target)!==null?target:null
}

export function check(name,layer,pass,actualValue,requiredValue,reason,impact) {
  return {name,layer,status:pass==='NA'?'NA':pass===true?'PASS':pass===false?'FAIL':'UNKNOWN',
    actualValue,requiredValue,reason,impact}
}

export function scoreOpportunity({trend,price,strike,ratio,spread,weekly},c) {
  const s=c.opportunity
  const points=(n,table,atMost=false)=>Number.isFinite(n)?table.find(([v])=>atMost?n<=v:n>=v)?.[1]??0:null
  const gap=positive(trend.resistance)&&positive(trend.atr)&&positive(price)?(trend.resistance-price)/trend.atr:null
  const distance=gap==null?null:gap>=0&&gap<=s.priceATR[0]?s.pricePoints[0]:gap>=0&&gap<=s.priceATR[1]?s.pricePoints[1]:s.pricePoints[2]
  const safety=positive(trend.resistance)&&positive(trend.atr)&&positive(strike)?
    strike>=trend.resistance+c.resistanceBufferATR*trend.atr?s.strikePoints[0]:strike>=trend.resistance?s.strikePoints[1]:s.strikePoints[2]:null
  const items=[
    ['IV/HV20',Number.isFinite(ratio)?ratio>=1:null,ratio,'≥ 1.00',points(ratio,s.iv),25,'低于参考门槛会降低评分；缺 IV 或 HV 时待核验。'],
    ['价格位置',gap==null?null:gap>=0&&gap<=s.priceATR[0],gap,'压力位下方 0–1 ATR',distance,20,'离压力位偏远或已越过压力位时减少位置得分，突破另做风险检查。'],
    ['1H 反弹',trend.rebound??null,typeof trend.rebound==='boolean'?trend.rebound?'已确认':'未确认':null,'最新收盘 > 上一根',typeof trend.rebound==='boolean'?(trend.rebound?s.reboundPoints:0):null,10,'普通震荡未反弹只减分；强跌另有反弹条件。'],
    ['行权价保护',safety==null?null:safety===s.strikePoints[0],strike,'压力位 + 0.5 ATR',safety,20,'保护距离偏小会减少得分；同时仍需满足价外要求。'],
    ['每7天等效净权利金',Number.isFinite(weekly)?weekly>=.1:null,Number.isFinite(weekly)?weekly.toFixed(3)+'%':null,'≥ 0.10%',points(weekly,s.weekly),15,'按开仓净权利金折算比较。'],
    ['价差优选',Number.isFinite(spread)?spread<=10:null,Number.isFinite(spread)?spread.toFixed(2)+'%':null,'≤ 10%',points(spread,s.spread,true),10,'较大价差减分；超过20%由硬性过滤拦截。']
  ]
  const checks=items.map(([name,pass,actual,required,value,max,why])=>check(name,'优选',pass,actual,required,why,
    value==null?'评分不完整，仅观察。':value+'/'+max+' 分；此项不单独否决。'))
  const score=items.every(row=>row[4]!=null)?items.reduce((n,row)=>n+row[4],0):null
  return {score,checks,multiplier:score==null?0:s.bands.find(([threshold])=>score>=threshold)?.[1]??0}
}

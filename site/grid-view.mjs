import {GRID_CONFIG as c} from './grid-engine.mjs'
import {marketClient,refreshControl} from './grid-market.mjs?v=3.0'
import {futuresClient,withFutures} from './grid-futures.mjs?v=3.0'
import {executionCard,renderExecution,freshQuote,copyExecution,recommendationFields} from './grid-execution-view.mjs?v=3.0'
import {gridDecision} from './grid-decision.mjs?v=3.0'
import {FRAME_MS,gridModeConfig} from './grid-periods.mjs'
import {okxMarketClient} from './okx-market.mjs?v=3.0'
import {binanceRulesCatalog} from './grid-binance-rules.mjs'
const el=id=>document.getElementById(id)
const panel=el('gridPanel'), tab=el('gridTab'), refresh=el('gridRefresh')
const target=el('gridTarget'), modePicker=el('gridMode')
const activeMode=()=>gridModeConfig(modePicker.value)
const manualMarks=new Map()
const inputFor={BTCUSDT:el('gridMarkBTC'),ETHUSDT:el('gridMarkETH')}
const targetSymbol=source=>source.slice(0,-4)+target.value
const catalog=binanceRulesCatalog({storage:(()=>{try{return localStorage}catch{return undefined}})()})
let catalogStarted=false
const time=value=>value?new Date(value+8*3600000).toISOString().slice(0,19).replace('T',' '):'—'
const fmt=x=>x.toLocaleString('zh-CN',{maximumFractionDigits:4})
function oscillator(values) {
  const lo=Math.min(...values,c.adxRange),hi=Math.max(...values,c.adxTrend)
  const y=v=>75-65*(v-lo)/(hi-lo)
  const lines=[c.adxRange,c.adxTrend].map(v=>'<path d="M0 '+y(v)+'H410" stroke="#86998c" stroke-dasharray="4 3"/><text x="414" y="'+(y(v)+4)+'">'+v+'</text>').join('')
  return '<svg viewBox="0 0 440 84" aria-label="ADX独立纵轴">'+lines+'<polyline fill="none" stroke="#6c63a1" points="'+values.map((v,i)=>i*410/(values.length-1)+','+y(v)).join(' ')+'"/></svg>'
}
function expires(row) {
  const mode=activeMode(), frame=mode.structure
  const last=Math.max(...[row.spotCandles,row.futuresCandles,row.reference?.candles]
    .map(candles=>candles?.[frame]?.at(-1)?.end??0))
  return last?last+FRAME_MS[frame]+1+mode.ingestionGraceMs:Infinity
}
const marks={PASS:'✓',FAIL:'✕',UNKNOWN:'?',NA:'—'}
function checks(decision,opened,symbol) {
  return decision.checklist.map(([group,items],i)=>'<details data-part="check'+i+'" '+
    (opened.has(symbol+'check'+i)?'open':'')+'><summary>'+esc(group)+' · '+
    items.filter(item=>item.status==='PASS').length+'/'+items.length+'项通过</summary><ul class="grid-checks">'+
    items.map(item=>'<li><strong><span data-check="'+item.status+'">'+marks[item.status]+'</span> '+esc(item.name)+
      '</strong><br>'+esc(item.actualValue)+' · '+esc(item.requiredValue)+'<br><small>'+
      esc(item.reason)+'。'+esc(item.impact)+'</small></li>').join('')+'</ul></details>').join('')
}
const directionName={LONG:'做多',SHORT:'做空',NEUTRAL:'中性'}
function strategyComparison(decision,opened,symbol) {
  const {trendPlan,reversalPlan,finalDecision,signal,labels}=decision
  const number=x=>Number.isFinite(x)?fmt(x):'—'
  const status=(ok,label,value,threshold,impact)=>'<li><strong><span data-check="'+
    (ok==null?'UNKNOWN':ok?'PASS':'FAIL')+'">'+(ok==null?'?':ok?'✓':'✕')+'</span> '+esc(label)+'</strong><br>'+
    esc(value)+' · '+esc(threshold)+'<br><small>'+esc(impact)+'</small></li>'
  return '<div class="grid-strategies">'+[['trend','顺势',trendPlan],['reversal','逆势',reversalPlan]].map(([key,label,p])=>{
    const main=finalDecision.main===key
    const risk=p.reference?.riskEstimate
    let body=key==='trend'?status(!!p.direction,'趋势环境',decision.regime,labels.trend+'方向及'+labels.environment+'强度符合规则','不满足则继续观察')+
      status(p.reference?p.entryReady:null,'入场位置',number(decision.position*100)+'%',decision.rangeHint??'有效网格区间','价格到位后重新复核'):
      status(signal?true:null,'预警',decision.over+' · '+decision.shock,labels.environment+'超买超卖或异常波动','等待有效15m结构')+
      (signal?'<li>阶段极值 '+number(signal.extreme)+' · 突破位 '+number(signal.confirmed?.level??decision.observation?.level)+
        ' · 潜在目标 '+number(signal.confirmed?.target??decision.observation?.target)+'</li>':'')+
      status(signal?!!(signal.confirmed||decision.observation?.held):null,'止跌或受阻',key==='reversal'&&signal?.side===1?'做多观察':'等待同向结构',
        '三根'+labels.structure+'完整K线及有效摆动','未成立则继续等待')+
      status(signal?!!signal.confirmed:null,labels.structure+'结构确认',signal?.confirmed?'已确认':'尚未确认','突破及至少一项辅助条件','未确认则继续观察')+
      status(p.space==null?null:p.spaceOK,'止盈空间','价格盈亏比 '+number(p.space),'≥ '+decision.minReversalPayoff,'空间不足时暂停逆势入场')
    body+=status(p.riskPassed,'资金风险',risk?number(p.review?.stressLoss??risk.stressLoss)+' / '+number(risk.budget)+' '+decision.currency:'待核验',
      '压力损失及保证金均在预算内',risk?.failures.join('；')||'超预算则暂停启动')
    const alternateFields=!main&&p.reference&&p.spaceOK!==false?recommendationFields(p.reference):null
    const alternate=alternateFields?
      '<details data-part="alt'+key+'" '+(opened.has(symbol+'alt'+key)?'open':'')+'><summary>备选参数</summary>'+
      '<dl class="grid-recommendation">'+alternateFields.map(([name,value])=>
        '<div><dt>'+esc(name)+'</dt><dd>'+esc(value)+'</dd></div>').join('')+
      '</dl><small>仅用于比较，切换策略前重新核验。</small></details>':''
    return '<section><h5>'+label+' · '+(main?'主策略':'备选策略')+'</h5><p>'+esc(directionName[p.direction]??'方向待确认')+
      '</p><small>'+esc(p.reason)+'</small><ul class="grid-checks">'+body+'</ul>'+alternate+'</section>'
  }).join('')+'</div>'
}
function card(symbol,row={},busy,opened,decision) {
  const d=decision.base, m=d?.metrics, {labels}=decision
  const number=x=>Number.isFinite(x)?fmt(x):'—'
  const next15=decision.quarterly?.end
  const candle=decision.quarterly
  const candleDir=candle?(candle.close>candle.open?'阳':candle.close<candle.open?'阴':'平'):'—'
  return '<article class="grid-card"><header><b>'+({BTCUSDT:'比特币',ETHUSDT:'以太坊'}[symbol])+' · 目标 '+esc(decision.targetSymbol)+
    '</b><small>'+(busy?'正在更新':'北京时间 '+time(row.at))+'</small></header><h3>'+esc(decision.regime)+'</h3>'+
    '<p>'+labels.environment+' ADX '+number(m?.history.at(-1))+' · '+esc(decision.over)+' · '+esc(decision.shock)+'</p>'+
    quoteSummary(row,busy,decision.marketSource)+
    '<p>位置参考价 '+number(decision.price)+' USDT · '+esc(decision.marketSource)+(decision.plan?.recommendation?.position!=null?
      ' · 方案区间位置 '+number(decision.plan.recommendation.position*100)+'%':'')+'</p>'+
    (decision.rangeHint?'<p>顺势观察区间 '+esc(decision.rangeHint)+' · '+number(decision.position*100)+'%'+
      (decision.chasing?' · '+decision.chasing:'')+'</p>':'')+
    '<p><strong>推荐方向 '+esc(directionName[decision.referencePlan?.recommendation.direction]??'待核验')+'</strong></p>'+
    executionCard()+
    '<h4>风险与启动建议</h4><strong data-risk="'+esc(decision.riskLevel)+'">'+esc(decision.riskRating)+
    ' · '+esc(decision.startupAdvice)+'</strong><p>'+esc(decision.action)+' · '+esc(decision.disposition)+'</p>'+
    '<small>'+esc(decision.finalDecision.reason)+'</small>'+
    '<h4>条件核对</h4>'+checks(decision,opened,symbol)+
    '<details data-part="comparison" '+(opened.has(symbol+'comparison')?'open':'')+'>'+
    '<summary>顺势与逆势详细分析</summary>'+strategyComparison(decision,opened,symbol)+
    (decision.ended?'<small>上一轮逆势信号已结束。</small>':'')+'</details>'+
    '<h4>下一步操作</h4><p>'+esc(decision.next)+'</p>'+
    (d?'<details data-part="chart" '+(opened.has(symbol+'chart')?'open':'')+'><summary>行情图表 · 最近60根</summary>'+
      '<p>'+labels.trend+' ATR '+number(decision.fourHour?.atr)+' · '+labels.environment+' ATR '+number(decision.hourly?.atr)+' · '+labels.environment+' RSI '+
      number(decision.hourly?.rsi)+' · '+labels.structure+' ATR '+number(decision.quarterly?.atr)+' · '+labels.structure+' RSI '+number(decision.quarterly?.rsi)+'</p>'+
      '<p>'+labels.range+' 支撑 / 压力 '+number(decision.levels4h?.support)+' / '+number(decision.levels4h?.resistance)+
      '<br>'+labels.environment+' 涨跌 '+number(decision.hourlyMove*100)+'% · 布林带 '+[decision.hourly?.lower,decision.hourly?.mid,decision.hourly?.upper].map(number).join(' / ')+
      '<br>'+labels.structure+' 收盘 '+time(next15)+' · '+candleDir+'线 · 结构低 / 高 '+number(decision.quarterLevels?.support)+' / '+
      number(decision.quarterLevels?.resistance)+' · 布林带 '+[candle?.lower,candle?.mid,candle?.upper].map(number).join(' / ')+'</p>'+
      '<h4>'+labels.trend+' K线</h4>'+candleSvg(d.f)+'<h4>'+labels.environment+' K线</h4>'+candleSvg(d.h)+'<h4>'+labels.environment+' ADX(14)</h4>'+oscillator(d.strength)+'</details>':'')+'</article>'
}
function quoteSummary(row,busy,source) {
  const quote=freshQuote(row)
  if (busy) return '<p>正在核验币安 USDⓈ-M 永续报价</p>'
  if(source==='OKX 永续') {
    const r=row.reference
    return '<p>'+esc(r.instId)+' · OKX 永续观察<br>最新 '+fmt(r.lastPrice)+' USDT · 标记 '+
      fmt(r.markPrice)+' USDT<br><small>报价时间 '+time(r.at)+'</small></p>'
  }
  if (!quote||source!=='Binance 永续') return '<p>合约报价不可用 · '+esc(row.quoteError||(row.futuresBarsError||row.referenceError||(row.error?'行情更新失败':row.quote?'报价过期或K线未齐':'等待合约行情')))+'</p>'
  return '<p>币安 USDⓈ-M 永续最新价 '+fmt(quote.lastPrice)+' USDT<br>标记价格 '+fmt(quote.markPrice)+
    ' USDT<br><small>报价时间 '+time(quote.at)+'</small></p>'
}
const spotClient=marketClient(fetch,Date.now,12000,{quarterly:true})
const client=withFutures(spotClient,futuresClient(fetch,Date.now,true,true),c.symbols,null,okxMarketClient())
const cards=el('gridCards')
let displayRows={}, displayInfo={busy:false,requested:0,next:0}
let expiryTimer
function decisionFor(symbol,row,info,now=Date.now()) {
  const contract=targetSymbol(symbol)
  return gridDecision({...row,baseSymbol:symbol},{now,mode:activeMode().id,unavailable:info.busy,targetSymbol:contract,
    rulesEntry:catalog.get(contract,now,row.binanceRules?.[contract]),manualMark:manualMarks.get(contract)})
}
function paint(rows,info) {
  displayInfo=info
  displayRows=rows
  clearTimeout(expiryTimer)
  const now=Date.now()
  for(const row of Object.values(rows))catalog.update(row.binanceRules)
  const nextExpiry=Math.min(...Object.values(displayRows).flatMap(row=>[expires(row),row.quote?.expiresAt,row.spotQuote?.expiresAt,row.reference?.expiresAt, ...Object.values(row.targetQuotes??{}).map(q=>q.expiresAt)])
    .concat([...manualMarks.values()].map(q=>q.expiresAt)).filter(t=>t>now))
  if(!panel.hidden && !document.hidden && Number.isFinite(nextExpiry))
    expiryTimer=setTimeout(()=>paint(rows,info),nextExpiry-now)
  const opened=new Set()
  cards.querySelectorAll('details[data-part][open]').forEach(d=>opened.add(d.closest('[data-symbol]').dataset.symbol+d.dataset.part))
  const decisions=Object.fromEntries(c.symbols.map(s=>[s,decisionFor(s,rows[s]??{},info,now)]))
  cards.innerHTML=c.symbols.map(s=>'<div data-symbol="'+s+'">'+card(s,displayRows[s],info.busy,opened,decisions[s])+'</div>').join('')
  for (const root of cards.children) renderExecution(root,decisions[root.dataset.symbol],opened.has(root.dataset.symbol+'risk'))
  refresh.disabled=info.busy||Date.now()<client.retryAt
  el('gridStatus').textContent=(info.busy?'正在请求 · ':'')+'最近请求 '+time(info.requested)+' · 下次自动刷新 '+time(info.next)
}
function updateExecution(root) {
  const symbol=root.dataset.symbol
  const row=displayRows[symbol]||{}
  return renderExecution(root,decisionFor(symbol,row,displayInfo))
}
cards.addEventListener('click',event=>{
  const button=event.target.closest('[data-copy]')
  if (!button) return
  const root=button.closest('[data-symbol]')
  copyExecution(root,updateExecution(root))
})
const control=refreshControl({client,visible:()=>!document.hidden,paint,interval:activeMode().fullRefreshMs,
  atBoundary:()=>FRAME_MS[activeMode().structure],grace:()=>activeMode().ingestionGraceMs,
  loadOptions:()=>({mode:activeMode().id})})
modePicker.addEventListener('change',()=>control.switchMode())
function activate(on){
  clearTimeout(expiryTimer)
  document.body.classList.toggle('grid-mode',on)
  panel.hidden=!on
  tab.setAttribute('aria-pressed',String(on))
  if(on&&!catalogStarted) {
    catalogStarted=true
    catalog.load().then(()=>paint(displayRows,displayInfo))
  }
  control.activate(on)
}
target.addEventListener('change',()=>{
  for(const [symbol,input] of Object.entries(inputFor))input.value=manualMarks.get(targetSymbol(symbol))?.price??''
  paint(displayRows,displayInfo)
})
for(const [symbol,input] of Object.entries(inputFor))input.addEventListener('input',()=>{
  const contract=targetSymbol(symbol), price=input.valueAsNumber
  if(Number.isFinite(price)&&price>0)manualMarks.set(contract,{symbol:contract,price,expiresAt:Date.now()+120000})
  else manualMarks.delete(contract)
  paint(displayRows,displayInfo)
})
tab.onclick=()=>activate(true)
refresh.onclick=control.refresh
document.querySelector('.category-tabs').addEventListener('click',event=>{
  const button=event.target.closest('[data-category],#optionTab')
  if (!button||panel.hidden) return
  activate(false)
  if(button.classList.contains('active')) event.stopPropagation()
},true)
document.addEventListener('visibilitychange',()=>{
  clearTimeout(expiryTimer)
  control.activate(!panel.hidden)
})

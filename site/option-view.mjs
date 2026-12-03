import {OPTION_CONFIG as c,HOUR,DAY} from './option-engine.mjs'
import {recommendCoveredCall,fresh} from './option-plan.mjs?v=1.1-atm'
import {buildOptionAction,optionPrice,settlementLossETH} from './option-action.mjs?v=1.1-atm'
import {optionClient} from './option-market.mjs?v=1.1-atm'
import {refreshControl} from './grid-market.mjs?v=eth-option-1'

const el=id=>document.getElementById(id)
const panel=el('optionPanel'),tab=el('optionTab'),refresh=el('optionRefresh'),quotes=el('optionQuotes'),copy=el('optionCopy')
const time=ms=>Number.isFinite(ms)&&ms>0?new Intl.DateTimeFormat('zh-CN',{
  timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'short'}).format(ms):'—'
const fmt=(n,d=4)=>Number.isFinite(n)?Number(n.toFixed(d)).toString():'—'
const pct=n=>Number.isFinite(n)?fmt(n*100,2)+'%':'—'
const labels={SELL_CALL:'卖出备兑 Call · 待账户复核',WAIT_PRICE:'等待反弹',WAIT_TREND:'等待趋势确认',
  WAIT_IV:'等待波动率改善',WAIT_EVENT:'等待重大事件结束',WAIT_CONTRACT:'等待合适合约',
  WAIT_VERIFICATION:'等待必要信息核验',PAUSE:'暂停卖出',REFRESH:'刷新行情'}
const states={STRONG_BULL:'强势上涨',STRONG_BEAR:'强势下跌',BULL_RANGE:'震荡偏多',BEAR_RANGE:'震荡偏空',
  SIDEWAYS:'横盘震荡',WAIT:'等待确认',DATA_INVALID:'行情不可用'}
const sides={BULL:'多头',BEAR:'空头',FLAT:'无明确方向'}
const list=fields=>'<dl class="option-stats">'+fields.map(([label,value])=>
  '<div><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd></div>').join('')+'</dl>'
const card=(title,body)=>'<article class="grid-card"><h3>'+title+'</h3>'+body+'</article>'
const para=s=>'<p>'+esc(s)+'</p>'
const read=id=>el(id).value===''?undefined:Number(el(id).value)
const client=optionClient()
let rows={},info={},expiryTimer,copyText='',lastCandidate,quoteBusy=false,quoteUpdate,quoteError

function waiting(action,now,plan) {
  const e=action.entryConditions,r=e.rebound
  const fields=[['当前 ETH 指数',fmt(e.indexPrice,2)+' USD']]
  fields.push(['ATM IV',pct(e.atmIV)],['ATM IV 对应到期日（北京时间）',time(plan.ivExpiry)],
    ['HV20',pct(e.hv)],['IV/HV',fmt(e.ratio,2)])
  if(e.delta)fields.push(['目标期限 / Delta',e.dte.join('–')+'天 / '+e.delta.join('–')],
    ['参考最低行权价',fmt(e.minStrike,2)+(e.indexPrice?' USD':' · 现货参考')])
  if(r)fields.push(['反弹观察区间',fmt(r.lower,2)+' 至 '+fmt(r.upper,2)+' USD（不含上限）'],
    ['距观察区间',fmt(r.changePct,2)+'%'],['1H 反弹', (r.confirmed?'已确认':'待确认')+' · '+fmt(r.previous,2)+' → '+fmt(r.latest,2)])
  if(action.action==='WAIT_IV') fields.push(['最低 / 优选 ATM IV',pct(e.minimumIV)+' / '+pct(e.preferredIV)])
  if(action.action==='PAUSE')fields.push(['当前 4H ADX',fmt(plan.trend.adx,2)],
    ['复核规则','方向明确且 ADX≥25，或收盘突破此前20根4H高低点时暂停'])
  const eventLines=e.events.map(event=>{
    const at=Date.parse(event.at)
    return para(event.name+' · '+time(at)+'（北京时间） · '+fmt(Math.max(0,at-now)/HOUR,1)+'小时后')
  }).join('')
  const rejected=e.diagnostics.filter(d=>d.after<d.before).map(d=>
    para(d.name+' · '+d.before+' → '+d.after+' · 要求 '+d.required+(d.actual?' · 样本 '+d.actual:''))).join('')
  const expiryLines=action.action==='WAIT_IV'?list((plan.ivByExpiry??[]).map(item=>
    [time(item.expiry)+' 到期',pct(item.atmIV)+' / IV/HV '+fmt(item.ratio,2)])):''
  const checks=(plan.marketChecks??[]).map(([label,pass])=>
    [label,pass===null?'待核验':pass===true?'通过':pass===false?'未通过':pass])
  return list(fields)+list(checks)+expiryLines+eventLines+rejected+
    (plan.missing??[]).map(para).join('')
}
function contractFields(action,now) {
  const o=action.contract,q=action.order,g=action.income
  const current=!!q
  const rows=[['产品','OKX · ETH CM · Call 看涨'],['合约 ID',o.id],['到期（北京时间）',time(o.expiry)],
    ['距到期',fmt((o.expiry-now)/DAY,2)+'天'],['行权价',fmt(o.strike,2)+' USD'],
    ['距现价涨幅',action.entryConditions.indexPrice?pct(o.strike/action.entryConditions.indexPrice-1):'—'],
    ['实际 Delta / IV',fmt(o.delta)+' / '+pct(o.iv)],['买一参考 / 数量',fmt(o.bid,8)+' ETH / '+fmt(o.bidSize)+'张'],
    ['报价更新时间',time(o.quoteTime)]]
  if(current&&q.tickVerified) rows.push([action.action==='SELL_CALL'?'限价卖出参考':'参考限价（暂不执行）',fmt(q.price,8)+' ETH'])
  if(current&&q.sizingVerified)rows.push(['参考张数',q.contracts+'张'])
  if(current&&!q.tickVerified)rows.push(['限价精度','OKX tickSz 或分段步长待核验'])
  if(current&&!q.sizingVerified)rows.push(['数量精度','OKX lotSz 或 minSz 缺失'])
  if(g)rows.push(['每1 ETH备兑',g.contracts+'张'],['每1 ETH毛权利金',fmt(g.gross,8)+' ETH'],
    ['预计开仓费',fmt(g.fee,8)+' ETH'],['每1 ETH净权利金',fmt(g.net,8)+' ETH'],
    ['单期净权利金率',fmt(g.netPct)+'%'])
  const caveat=g&&o.bidSize<g.contracts?para('每 1 ETH 的权利金仅为买一价情景估算，当前买一数量不足。'):''
  return {rows,html:list(rows)+caveat+
    (current?(action.action==='SELL_CALL'?'':para('预选合约 · 暂不执行。')):para('参考旧报价 · 暂不执行。刷新后复核。'))}
}
function paint(nextRows,nextInfo) {
  rows=nextRows;info=nextInfo
  clearTimeout(expiryTimer)
  const spot=rows.ETH??{}
  const row=quoteUpdate&&quoteUpdate.received===spot.received?{...spot,...quoteUpdate.data}:spot
  const now=Date.now(),spotNow=row.candleTime+(now-row.received)
  const okxNow=Number.isFinite(row.serverTime)?row.serverTime+(now-row.okxReceived):now
  const plan=recommendCoveredCall({...row,candleTime:row.error?NaN:spotNow,serverTime:okxNow})
  if(plan.selected)lastCandidate=plan.selected
  const stale=lastCandidate&&(!fresh(lastCandidate.quoteTime,okxNow)||!fresh(lastCandidate.greeksTime,okxNow)||!fresh(row.indexTime,okxNow))
  const holdingId=el('optionHolding').value.trim()
  const action=buildOptionAction({...row,plan,indexPrice:plan.indexPrice,serverTime:okxNow,
    availableETH:read('optionETH')??1,
    holdingId,staleContract:stale?lastCandidate:null})
  const delay=Math.min(...[
    ...[[row.hourlyBars,HOUR],[row.fourHourBars,4*HOUR],[row.dailyBars,DAY]].map(([bars,step])=>bars?.at(-1).end+1+step+c.barGraceMs-spotNow),
    ...[row.indexTime,plan.selected?.quoteTime,plan.selected?.greeksTime].map(t=>t+c.maxQuoteAgeMs+1-okxNow)
  ].filter(n=>n>0))
  if(!panel.hidden&&!document.hidden&&Number.isFinite(delay))expiryTimer=setTimeout(()=>paint(rows,info),delay)
  refresh.disabled=info.busy||quoteBusy||now<client.retryAt
  quotes.disabled=refresh.disabled||!row.received
  el('optionStatus').textContent=(info.busy||quoteBusy?'正在获取行情 · ':'')+'完整行情 '+time(info.requested)+
    ' · 下次自动刷新 '+time(info.next)+' · 报价更新 '+time(row.okxReceived)+'（北京时间）'
  const error=row.error||(quoteError?.received===spot.received?quoteError?.message:null)||row.optionError
  const contract=action.contract?contractFields(action,okxNow):null
  const order=action.order,p=action.takeProfit,exit=action.exitConditions
  const holding=el('optionHolding').value.trim()?row.optionChain?.find(x=>x.id===holdingId):null
  const holdingTarget=holding&&Number.isFinite(exit.holdingDelta)?optionPrice(holding,(read('optionFill')??NaN)*.4,true):null
  const position=holding??action.contract
  const loss=position?settlementLossETH(1,position.strike,read('optionSettlement')):null
  const held=holdingId?para('实际持仓 '+holdingId+' · Delta '+fmt(exit.holdingDelta)+' · 卖一回购参考 '+fmt(exit.buyback,8)+' ETH'):''
  const trigger=exit.deltaRisk||exit.trendRisk||exit.eventRisk?.nearby?.length
  const take=holdingId?(holdingTarget==null?'填写真实成交价并核验报价精度后计算持仓目标。':
    '买入平仓参考 '+fmt(holdingTarget,8)+' ETH（真实成交价 × 40%）'):
    p?(p.price==null?'止盈目标低于最小报价或报价精度待核验。':
    '买入平仓参考 '+fmt(p.price,8)+' ETH（'+(p.estimated?'当前买一估算':'手填成交价')+' × 40%，按步长向下取整）'):''
  const body=para(action.nextAction)+(order&&action.action==='SELL_CALL'?para('限价委托 · '+order.contracts+'张（按未占用 ETH 计算）'):'')+
    (take?para(take)+para('实际持仓的卖一价到达目标后，复核买入平仓。60% 是毛权利金衰减目标，净收益计入双边手续费。'):'')+held+
    (trigger?para('立即复核实际回购成本、保证金和事件影响，再评估买入平仓或移仓。'):'')+
    (exit.expiresSoon?para('实际持仓到期不足24小时，复核交割条件。'):'')+
    (loss!=null?para('按 1 ETH 名义敞口模拟，到期扣除 '+fmt(loss,8)+' ETH。'):'')
  const reason=card('判断依据',list([['市场状态',states[plan.trend.state]],['日线 / 4H 方向',
    (sides[plan.trend.daily?.side]??'—')+' / '+(sides[plan.trend.four?.side]??'—')],
    ['4H EMA20 / EMA50',fmt(plan.trend.four?.emaFast,2)+' / '+fmt(plan.trend.four?.emaSlow,2)],
    ['4H ADX / ATR',fmt(plan.trend.adx,2)+' / '+fmt(plan.trend.atr,2)],
    ['压力位',fmt(plan.trend.resistance,2)+' USD'],['ATM IV / HV20',pct(plan.atmIV)+' / '+pct(plan.trend.hv)],
    ['事件日历',plan.event?.covered?'覆盖相关核验时段':'事件风险待核验']])+
    list((plan.diagnostics??[]).map(d=>[d.name,d.before+' → '+d.after])))
  const missingContract=contract?'':para('暂无可核验的预选合约。')
  el('optionResult').innerHTML=card('当前行动',para(labels[action.action])+para(action.reason)+(error?para(error):'')+
      (plan.optionErrors??row.optionErrors??[]).map(para).join(''))+
    card(action.action==='SELL_CALL'?'入场核对':'等待条件',waiting(action,okxNow,plan))+
    card('合约参数',contract?contract.html:missingContract)+
    card('下一步操作',body)+'<details class="option-guide"><summary>展开判断依据</summary>'+reason+'</details>'
  copyText=action.action==='SELL_CALL'&&!info.busy&&!quoteBusy&&!error?
    [labels[action.action],...contract.rows.map(([k,v])=>k+' '+v),
      '委托类型 限价委托','计划张数 '+order.contracts,action.nextAction].join('\n'):''
  copy.hidden=!copyText
}
const control=refreshControl({client,visible:()=>!document.hidden,paint,symbols:['ETH'],interval:c.refreshIntervalMs})
function activate(on) {
  clearTimeout(expiryTimer)
  panel.hidden=!on
  document.body.classList.toggle('option-mode',on)
  tab.setAttribute('aria-pressed',String(on))
  control.activate(on)
}
tab.onclick=()=>activate(true)
refresh.onclick=()=>{quoteError=null;return control.refresh()}
quotes.onclick=async()=>{
  if(quotes.disabled)return
  quoteBusy=true;quoteError=null
  const received=rows.ETH?.received
  paint(rows,info)
  try{quoteUpdate={received,data:{...await client.refreshQuotes(),optionError:null}}}
  catch(error){quoteError={received,message:'期权报价刷新失败：'+error.message}}
  finally{quoteBusy=false;paint(rows,info)}
}
for(const id of ['optionETH','optionFill','optionHolding','optionSettlement'])
  el(id).addEventListener('input',()=>paint(rows,info))
copy.onclick=async()=>{
  paint(rows,info)
  if(!copyText)return
  try{await navigator.clipboard.writeText(copyText);el('optionCopyStatus').textContent='已复制'}
  catch{const fallback=el('optionCopyFallback');fallback.value=copyText;fallback.hidden=false;fallback.select()}
}
document.querySelector('.category-tabs').addEventListener('click',event=>{
  const button=event.target.closest('[data-category],#gridTab')
  if(!button||panel.hidden)return
  activate(false)
  if(button.classList.contains('active'))event.stopPropagation()
},true)
document.addEventListener('visibilitychange',()=>{
  clearTimeout(expiryTimer)
  control.activate(!panel.hidden)
})

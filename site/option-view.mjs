import {OPTION_CONFIG as c,HOUR,DAY} from './option-engine.mjs'
import {recommendCoveredCall,fresh} from './option-plan.mjs'
import {optionClient} from './option-market.mjs?v=1.0-calendar'
import {refreshControl} from './grid-market.mjs?v=eth-option-1'

const el=id=>document.getElementById(id)
const panel=el('optionPanel'), tab=el('optionTab'), refresh=el('optionRefresh'), copy=el('optionCopy')
const time=ms=>Number.isFinite(ms)&&ms>0?new Intl.DateTimeFormat('zh-CN',{
  timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'medium'}).format(ms):'—'
const fmt=(n,d=4)=>Number.isFinite(n)?Number(n.toFixed(d)).toString():'—'
const pct=n=>Number.isFinite(n)?fmt(n*100,2)+'%':'—'
const side={BULL:'多头',BEAR:'空头',FLAT:'未形成明确方向'}
const state={STRONG_BULL:'强势上涨',STRONG_BEAR:'强势下跌',BULL_RANGE:'震荡偏多',BEAR_RANGE:'震荡偏空',SIDEWAYS:'横盘震荡',WAIT:'等待确认',DATA_INVALID:'行情不可用'}
const status={READY_FOR_REVIEW:'待人工复核',CAUTIOUS:'谨慎观察',WAIT_REBOUND:'等待反弹',WAIT_EVENT:'重大事件过滤',WAIT_VOLATILITY:'等待波动率改善',WAIT_TREND:'等待趋势确认',NO_CONTRACT:'当前无合适 Call 合约',DATA_INVALID:'行情不可用'}
const list=fields=>'<dl class="option-stats">'+fields.map(([label,value])=>'<div><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd></div>').join('')+'</dl>'
let display={},options={},expiryTimer,copyText='',lastCandidate
function paint(rows,info) {
  display=rows;options=info
  clearTimeout(expiryTimer)
  const row=rows.ETH??{}
  const spotNow=row.candleTime+(Date.now()-row.received)
  const okxNow=row.serverTime+(Date.now()-row.okxReceived)
  const plan=recommendCoveredCall({...row,candleTime:row.error?NaN:spotNow,serverTime:Number.isFinite(okxNow)?okxNow:Date.now()})
  const result=el('optionResult')
  const {trend,selected,event}=plan
  const nextBarExpiry=Math.min(...[[row.hourlyBars,HOUR],[row.fourHourBars,HOUR*4],[row.dailyBars,DAY]]
    .map(([b,s])=>b?.at(-1).end+1+s+c.barGraceMs-spotNow).filter(n=>n>0))
  const quoteExpiry=Math.min(...[row.indexTime,selected?.quoteTime,selected?.greeksTime]
    .map(t=>t+c.maxQuoteAgeMs+1-okxNow).filter(n=>n>0))
  const delay=Math.min(nextBarExpiry,quoteExpiry)
  if(!panel.hidden&&!document.hidden&&Number.isFinite(delay))expiryTimer=setTimeout(()=>paint(rows,info),delay)
  refresh.disabled=info.busy||Date.now()<client.retryAt
  el('optionStatus').textContent=(info.busy?'正在获取行情 · ':'')+'上次请求 '+time(info.requested)+' · 下次刷新 '+time(info.next)+'（北京时间）'
  const error=row.error||row.optionError
  const eventLabel=event.nearby.length?event.nearby.map(e=>e.name+' '+time(Date.parse(e.at))).join('、'):
    event.covered?(selected?'该合约存续期内无已知事件':'未来24小时无已知事件'):'事件风险待核验'
  const reference=!Number.isFinite(plan.indexPrice)&&Number.isFinite(plan.minStrike)
  copyText=''
  copy.hidden=true
  el('optionCopyFallback').hidden=true
  el('optionCopyStatus').textContent=''
  if(!row.received){
    result.textContent=error||'正在获取 ETH 收盘K线与 OKX 期权链。'
    return
  }
  const candidate=selected&&fresh(selected.quoteTime,okxNow,c)
  if(candidate)lastCandidate={received:row.received,option:selected}
  const old=lastCandidate?.received===row.received&&lastCandidate?.option&&
    (!fresh(lastCandidate.option.quoteTime,okxNow,c)||!fresh(lastCandidate.option.greeksTime,okxNow,c)||
      !fresh(row.indexTime,okxNow,c))?lastCandidate.option:null
  result.innerHTML='<article class="grid-card"><h3>市场状态</h3><p><strong>'+esc(state[trend.state])+' · '+esc(status[plan.status])+'</strong></p>'+
    '<p>'+esc(plan.reason)+'</p>'+(error?'<p>'+esc(error)+'</p>':'')+
    list([['OKX ETH 指数',fmt(plan.indexPrice,2)+' USD'],['日线方向',side[trend.daily?.side]??'—'],
      ['4H 方向 / ADX', (side[trend.four?.side]??'—')+' / '+fmt(trend.adx,2)],['4H 压力位',fmt(trend.resistance,2)+' USD'],
      ['期限 ATM IV',pct(plan.atmIV)],['HV20',pct(trend.hv)],['IV/HV',fmt(plan.ratio,2)],
      ['重大事件',eventLabel],['新增备兑 Call',plan.status==='READY_FOR_REVIEW'?'可人工复核':plan.status==='CAUTIOUS'?'仅观察':'暂缓']])+'</article>'+
    '<article class="grid-card"><h3>期权参数</h3>'+
    list([['品种','OKX · ETH CM · 看涨期权'],['操作方向','卖出备兑 Call'],
      ['期限 / Delta',plan.delta?plan.minDTE+'–'+plan.maxDTE+'天 / '+plan.delta.join('–'):'—'],
      ['参考最低行权价',fmt(plan.minStrike,2)+(reference?'（按现货收盘估算）':' USD')],
      ['通过筛选的行权价',plan.strikeRange?plan.strikeRange.join('–')+' USD':'—'],
      ...(candidate?[['优选合约',selected.id],['到期（北京时间）',time(selected.expiry)],
      ['行权价 / Delta',fmt(selected.strike,2)+' USD / '+fmt(selected.delta)],['合约 IV',pct(selected.iv)],
      ['买一价 / 数量',fmt(selected.bid,6)+' ETH / '+fmt(selected.bidSize)+'张'],
      ['每1 ETH估算净权利金',fmt(selected.gain.net,8)+' ETH（'+selected.contracts+'张）'],
      ['单期净权利金率',fmt(selected.gain.netPct)+'%'],
      ['参考提前平仓价',fmt(selected.closeTarget,8)+' ETH'],
      ['报价时间（北京时间）',time(selected.quoteTime)]]:[])])+
    (candidate?'<p>按当前买一估算，开仓费率假设 '+pct(c.feeRate)+'。提前平仓价以收取初始权利金的'+c.takeProfitPct+'%为目标，实际收益另计平仓手续费和价差。到期行权可能另收费。</p>':
      old?'<p>参考旧报价 '+esc(old.id)+' · 买一 '+fmt(old.bid,6)+' ETH · '+time(old.quoteTime)+'。请手动刷新后复核。</p>':
      '<p>报价超出120秒后请手动刷新再复核。</p>')+'</article>'
  if(candidate&&!info.busy&&!error) {
    copy.hidden=false
    copy.textContent=plan.status==='READY_FOR_REVIEW'?'复制期权参数':'复制观察参数'
    copyText=[plan.status==='CAUTIOUS'?'仅观察 · '+plan.reason:'待人工及账户复核',
      'OKX ETH CM · 备兑 Call',selected.id,'到期 '+time(selected.expiry),'行权价 '+selected.strike+' USD',
      'BS Delta '+fmt(selected.delta),'买一参考 '+fmt(selected.bid,6)+' ETH','报价 '+time(selected.quoteTime)].join('\n')
  }
}
const client=optionClient()
const control=refreshControl({client,visible:()=>!document.hidden,paint,symbols:['ETH'],interval:c.refreshIntervalMs})
function activate(on) {
  clearTimeout(expiryTimer)
  panel.hidden=!on
  document.body.classList.toggle('option-mode',on)
  tab.setAttribute('aria-pressed',String(on))
  control.activate(on)
}
tab.onclick=()=>activate(true)
refresh.onclick=control.refresh
copy.onclick=async()=>{
  const node=el('optionCopyStatus')
  paint(display,options)
  if(!copyText)return
  try{await navigator.clipboard.writeText(copyText);node.textContent='已复制'}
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

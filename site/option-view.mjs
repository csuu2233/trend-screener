import {OPTION_CONFIG as c,HOUR,DAY} from './option-engine.mjs?v=2.0'
import {recommendCoveredCall,fresh} from './option-plan.mjs?v=2.0'
import {buildOptionAction,optionPrice,settlementLossETH} from './option-action.mjs?v=2.0'
import {optionClient} from './option-market.mjs?v=feeds-1'
import {refreshControl} from './grid-market.mjs?v=eth-option-1'

const el=id=>document.getElementById(id)
const panel=el('optionPanel'),tab=el('optionTab'),refresh=el('optionRefresh'),quotes=el('optionQuotes'),copy=el('optionCopy')
const time=ms=>Number.isFinite(ms)&&ms>0?new Intl.DateTimeFormat('zh-CN',{
  timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'short'}).format(ms):'—'
const fmt=(n,d=4)=>Number.isFinite(n)?Number(n.toFixed(d)).toString():'—'
const pct=n=>Number.isFinite(n)?fmt(n*100,2)+'%':'—'
const eth=n=>Number.isFinite(n)?fmt(n,8)+' ETH':'—'
const states={STRONG_BULL:'强势上涨',STRONG_BEAR:'强势下跌',BULL_RANGE:'震荡偏多',BEAR_RANGE:'震荡偏空',
  SIDEWAYS:'横盘震荡',WAIT:'等待确认',DATA_INVALID:'行情不可用'}
const signs={PASS:'✓ 通过',FAIL:'× 未通过',UNKNOWN:'？待核验',NA:'— 不适用'}
const list=fields=>'<dl class="option-stats">'+fields.map(([label,value])=>
  '<div><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd></div>').join('')+'</dl>'
const card=(title,body)=>'<article class="grid-card"><h3>'+title+'</h3>'+body+'</article>'
const para=s=>'<p>'+esc(s)+'</p>'
const read=id=>el(id).value===''?undefined:Number(el(id).value)
const client=optionClient()
let rows={},info={},expiryTimer,copyText='',lastCandidate,quoteBusy=false,quoteUpdate,quoteError

function checklist(checks) {
  return ['硬性','风险','优选'].map((layer,index)=>{
    const items=checks.filter(i=>i.layer===layer)
    const counts=['PASS','FAIL','UNKNOWN'].map(status=>items.filter(i=>i.status===status).length)
    const intro=['确认失败时禁止执行。','决定额度、期限、Delta 或暂停。','只影响评分和排序。'][index]
    return '<details class="option-guide"'+(index===0?' open':'')+'><summary>'+layer+'条件 · '+counts[0]+' 通过 / '+
      counts[1]+' 未通过 / '+counts[2]+' 待核验</summary>'+para(intro)+
      '<ul class="option-checks">'+items.map(i=>'<li><strong>'+esc(i.name)+'</strong> <span data-check="'+i.status+'">'+
      signs[i.status]+'</span><small>'+esc('实际 '+(i.actualValue??'—')+' · 要求 '+(i.requiredValue??'—'))+
      '</small><small>'+esc(i.reason+' '+i.impact)+'</small></li>').join('')+'</ul></details>'
  }).join('')
}

function contractCard(action,plan,now) {
  const o=action.contract
  if(!o)return {fields:[],html:para('暂无可核验的真实预选合约。')}
  const g=action.income
  const fields=[['产品','OKX · ETH CM'],['方向','卖出备兑 Call'],['合约 ID',o.id],
    ['到期时间（北京时间）',time(o.expiry)],['距离到期',fmt((o.expiry-now)/DAY,2)+'天'],
    ['行权价',fmt(o.strike,2)+' USD'],['实际 Delta / IV',fmt(o.delta)+' / '+pct(o.iv)],
    ['限价参考（买一）',action.current?eth(action.price):eth(o.bid)+'（旧报价）'],['报价时间（北京时间）',time(o.quoteTime)]]
  if(action.current&&action.price==null)fields.push(['报价精度','分段价格步长待核验'])
  fields.push(['建议备兑比例',pct(action.coverage)],['预计使用策略资金',pct(plan.capital>0?action.notional/plan.capital:0)],
    ['建议备兑 ETH',eth(action.notional)],['预计委托张数',String(action.contracts)],
    ['已核验可执行张数',String(action.executionContracts)],
    ['毛权利金',eth(g?.gross)],['预计开仓费',eth(g?.fee)],['预计净权利金',eth(g?.net)],
    ['单期净权利金率',g?fmt(g.netPct)+'%':'—'],['每7天等效净权利金率',g?fmt(o.weekly)+'%':'—'],
    ['提前买入平仓参考价',eth(action.target)],['按目标价估算平仓费',eth(action.estimatedCloseFee)])
  if(!action.ready&&action.current){
    fields.push(['观察合约单期净权利金率',Number.isFinite(o.weekly)?fmt(o.weekly*o.dte/7)+'%':'—'],
      ['观察合约每7天等效净权利金率',Number.isFinite(o.weekly)?fmt(o.weekly)+'%':'—'])
  }
  let footer=para(action.ready?'准备方案 · 待账户复核。':'观察合约 · 暂不执行。')
  if(action.depthLimited)footer+=para('买一深度少于预计张数。核对盘口后分批限价，收益按当前买一估算。')
  footer+=para('7天等效值只用于合约比较。实际净收入还需扣除回购、交易及到期结算成本。')
  return {fields,html:list(fields)+footer}
}

function paint(nextRows,nextInfo) {
  rows=nextRows;info=nextInfo
  clearTimeout(expiryTimer)
  const spot=rows.ETH??{}
  const row=quoteUpdate&&quoteUpdate.received===spot.received?
    {...spot,optionChain:undefined,serverTime:undefined,indexPrice:undefined,indexTime:undefined,...quoteUpdate.data}:spot
  const now=Date.now(),spotNow=row.candleTime+(now-row.received)
  const okxNow=Number.isFinite(row.serverTime)?row.serverTime+(now-row.okxReceived):now
  const marginOK=el('optionMargin').checked?false:undefined
  const plan=recommendCoveredCall({...row,candleTime:row.error?NaN:spotNow,serverTime:okxNow,
    strategyETH:read('optionCapital'),availableETH:read('optionETH'),marginOK})
  if(plan.observation)lastCandidate=plan.observation
  const stale=lastCandidate&&(!fresh(lastCandidate.quoteTime,okxNow)||!fresh(lastCandidate.greeksTime,okxNow)||!fresh(row.indexTime,okxNow))
  const holdingId=el('optionHolding').value.trim()
  const action=buildOptionAction({...row,plan,serverTime:okxNow,holdingId,marginOK,staleContract:stale?lastCandidate:null})
  const deribit=row.deribitReference?.expiresAt>now?row.deribitReference:null
  const delay=Math.min(...[
    row.deribitReference?.expiresAt-now,
    ...[[row.hourlyBars,HOUR],[row.fourHourBars,4*HOUR],[row.dailyBars,DAY]].map(([bars,step])=>bars?.at(-1).end+1+step+c.barGraceMs-spotNow),
    ...[row.indexTime,plan.observation?.quoteTime,plan.observation?.greeksTime].map(t=>t+c.maxQuoteAgeMs+1-okxNow)
  ].filter(n=>n>0))
  if(!panel.hidden&&!document.hidden&&Number.isFinite(delay))expiryTimer=setTimeout(()=>paint(rows,info),delay)
  refresh.disabled=info.busy||quoteBusy||now<client.retryAt
  quotes.disabled=refresh.disabled||!row.received
  el('optionStatus').textContent=(info.busy||quoteBusy?'正在获取行情 · ':'')+'完整行情 '+time(info.requested)+
    ' · 下次自动刷新 '+time(info.next)+' · 报价更新 '+time(row.okxReceived)+'（北京时间）'
  const error=row.error||row.candleError||(quoteError?.received===spot.received?quoteError?.message:null)||row.optionError
  const risk=action.risk
  const marketRisk=plan.trend.state==='DATA_INVALID'?'待核验':risk.halt?'极高':risk.cap<=.3?'高':risk.cap<.8?'中':'低'
  const summary=list([['趋势K线来源',row.candleSource??'待核验'],['市场状态',risk.conflict?'趋势冲突':states[plan.trend.state]],['市场风险',marketRisk],
    ['机会评分',action.score==null?'待核验':action.score+'/100'],['基础备兑比例',pct(risk.base)],
    ['风控上限',pct(risk.cap)],['最终建议备兑比例',pct(action.coverage)],
    ['ETH 指数',fmt(plan.indexPrice,2)+' USD'],['4H ADX / 压力位',fmt(plan.trend.adx,2)+' / '+fmt(plan.trend.resistance,2)],
    ['ATM IV / 到期',pct(plan.atmIV)+' / '+time(plan.ivExpiry)],['HV20 / IV·HV',pct(plan.trend.hv)+' / '+fmt(plan.ratio,2)]])
  const changes=risk.checks.filter(r=>r.status==='FAIL').map(r=>para(r.name+' · '+r.impact)).join('')
  const events=[...new Map([...risk.immediate.nearby,...risk.term.nearby].map(e=>[e.name+e.at,e])).values()]
  const eventLines=events.map(e=>para(e.name+' · '+time(Date.parse(e.at))+'（北京时间）')).join('')
  const contract=contractCard(action,plan,okxNow)
  const exit=action.exitConditions
  const holding=holdingId?row.optionChain?.find(o=>o.id===holdingId&&o.type==='C'):null
  const target=holding&&Number.isFinite(exit.holdingDelta)?optionPrice(holding,(read('optionFill')??NaN)*(1-c.takeProfitPct/100),true):null
  const position=holding??action.contract
  const loss=position?settlementLossETH(1,position.strike,read('optionSettlement')):null
  const held=holdingId?para('实际持仓 '+holdingId+' · Delta '+fmt(exit.holdingDelta)+' · 回购卖一 '+eth(exit.buyback)+
    ' · 成交价推算平仓目标 '+eth(target)):''
  const riskExit=exit.deltaRisk||exit.trendRisk||exit.eventRisk?.nearby?.length||exit.marginRisk
  const body=para(action.nextAction)+held+
    (riskExit?para('立即核对实际回购成本、保证金和事件影响，再评估买入平仓或移仓。'):'')+
    (exit.expiresSoon?para('实际持仓到期不足24小时，复核结算条件。'):'')+
    (loss!=null?para('以 1 ETH 名义敞口模拟，结算扣除 '+eth(loss)+'，费用另计。'):'')+
    para('60% 为毛权利金衰减目标。实际持仓按真实成交价、回购价和费用复核。')
  const fallback=deribit?card('Deribit ETH 币本位期权 · 独立参考',
    para('OKX 报价待核验。以下合约、IV 与买卖报价均来自 Deribit，仅供观察。')+
    list([['合约',deribit.id],['到期（北京时间）',time(deribit.expiry)],['行权价',fmt(deribit.strike,2)+' USD'],
      ['标记 IV',pct(deribit.iv)],['Delta',fmt(deribit.delta,3)],['买一 / 卖一',eth(deribit.bid)+' / '+eth(deribit.ask)],
      ['报价时间（北京时间）',time(deribit.at)]])):
    row.deribitReference||row.deribitError?card('Deribit 参考报价',para(row.deribitReference?'参考报价已过期，请刷新。':row.deribitError)):''
  el('optionResult').innerHTML=card('当前综合决策',para(action.action)+para(plan.reason)+summary+changes+eventLines+
      (error?para(error):'')+(row.optionErrors??[]).map(para).join(''))+
    card('三层条件 Checklist',checklist(plan.checks)+para(plan.diagnostics.map(([label,n])=>label+' '+n).join(' · ')))+
    card('最终交易行动卡',contract.html)+fallback+card('下一步与持仓管理',body)
  copyText=action.ready&&!info.busy&&!quoteBusy&&!error?
    ['备兑准备方案 · 待账户复核',...contract.fields.map(([k,v])=>k+' '+v),action.nextAction].join('\n'):''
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
  try{quoteUpdate={received,data:{optionError:null,...await client.refreshQuotes()}}}
  catch(error){quoteError={received,message:'期权报价刷新失败：'+error.message}}
  finally{quoteBusy=false;paint(rows,info)}
}
for(const id of ['optionCapital','optionETH','optionFill','optionHolding','optionSettlement','optionMargin'])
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

import {executionRows, copyPlan, modeNames, displayNumber} from './grid-plan.mjs'
import {AUTO_PLAN_DEFAULTS as defaults, generateAutoPlan} from './grid-auto-plan.mjs'
import {monitorGrid} from './grid-risk.mjs'

const labels = {READY_FOR_REVIEW:'估算通过 · 待币安复核',WAIT_PRICE:'等待价格到位',WAIT_MARKET:'等待市场确认',
  RISK_REJECTED:'候选未通过校验',DATA_INVALID:'行情不可用'}
const input = (name,label,opts='') => '<label>'+label+'<input type="number" step="any" name="'+name+'" '+opts+'></label>'
const select = (name,label,options) => '<label>'+label+'<select name="'+name+'">'+
  options.map(([key,value])=>'<option value="'+key+'">'+value+'</option>').join('')+'</select></label>'
const priceTypes = [['MARK_PRICE','标记价格'],['LATEST_PRICE','最新价']]
const directions = [['','请选择'],['LONG','做多'],['SHORT','做空'],['NEUTRAL','中性']]
export function executionCard(symbol,opened) {
  const open = part=>opened.has(symbol+part)?' open':''
  return '<details data-part="execution" open><summary>币安进阶设置决策</summary>'+
    '<details'+open('preferences')+' data-part="preferences"><summary>调整实验参数</summary><div class="execution-fields">'+
    input('capital','实验本金（USDT）','min="0" value="'+defaults.capital+'"')+
    input('percentage','最大损失比例（%）','min="0" max="100" value="'+defaults.maxLossPct+'"')+
    input('reward','盈亏比','min="0" value="'+defaults.riskRewardTarget+'"')+
    select('preferred','杠杆上限',[['2','2×（默认）'],['1','1×'],['3','3×']])+
    select('preset','风控偏好',[['AUTO','自动推荐'],['PRICE','优先市场结构'],['PNL','优先固定金额'],['ROI','优先固定比例']])+
    select('triggerType','网格触发价格口径',priceTypes)+select('stopType','止盈止损价格口径',priceTypes)+'</div></details>'+
    '<div data-execution-result aria-live="polite"></div>'+
    '<button type="button" class="execution-copy" data-copy></button>'+
    '<textarea data-copy-fallback hidden readonly aria-label="可手动复制的配置"></textarea><small data-copy-status role="status"></small>'+
    '<details data-part="account"'+open('account')+'><summary>币安账户复核</summary><p data-account></p><div class="execution-fields">'+
    input('accountMinimum','实际最低投入（USDT）')+input('accountLow','实际预估做多强平价')+
    input('accountHigh','实际预估做空强平价')+input('accountFee','实际账户挂单手续费率（%）')+
    '</div></details></details>'+
    '<details data-part="monitor"'+open('monitor')+'><summary>已运行网格风险监控</summary>'+
    '<div class="execution-fields">'+select('runningDirection','运行方向',directions)+select('runningType','运行中的终止价格口径',priceTypes)+
    input('runningBottom','运行中的下方终止价','min="0"')+input('runningTop','运行中的上方终止价','min="0"')+
    input('runningLiqLow','记录的做多强平价','min="0"')+input('runningLiqHigh','记录的做空强平价','min="0"')+
    input('runningPnl','实际总 PNL（手填，USDT）')+input('runningMargin','运行网格的初始保证金（USDT）','min="0"')+
    '</div><div data-monitor-result aria-live="polite"></div></details>'
}
export const freshQuote = (row,now=Date.now()) => row.quote?.expiresAt>now ? row.quote : null
const cellTable = (headers,rows)=>'<div class="grid-scroll"><table><thead><tr>'+headers.map(v=>'<th scope="col">'+esc(v)+'</th>').join('')+
  '</tr></thead><tbody>'+rows.map(([title,...cells])=>'<tr><th scope="row">'+esc(title)+'</th>'+cells.map(v=>'<td>'+esc(v)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>'
const money=value=>displayNumber(value)+' USDT'
const funding=value=>Number.isFinite(value)?displayNumber(value*100)+'%':'无法核验'
function basicRows(symbol,r) {
  return [['交易对',symbol,'对应标的'],['方向',r.direction,'4H EMA与1H ADX'],
    ['价格下限',r.lower,r.source],['价格上限',r.upper,r.source],['网格数量',r.count,'按ATR目标间距搜索'],
    ['网格类型','等比','按价格比例生成网格档位'],
    ['估算每格净利润',displayNumber(r.net)+'%','最低一格，已扣预估手续费和滑点'],
    ['投资额',money(r.investment),'估算全档名义价值除以杠杆'],
    ['杠杆',r.leverage+'×','在设置的上限内检查投入和压力损失'],
    ['估算每笔订单数量',r.orderQty+' 币','按最小数量、名义金额及数量步长校验']]
}

export function renderExecution(root,row,spotValid,values) {
  const quote=freshQuote(row)
  const get=name=>values[name]??root.querySelector('[name="'+name+'"]').value
  const number=name=>get(name)===''?null:Number(get(name))
  const auto=generateAutoPlan({state:spotValid?row.data.state:'DATA_INVALID',quote,exchangeRules:row.exchangeRules,
    spotBars:{hourly:row.data?.hourlyBars,fourHour:row.data?.fourHourBars,rules:row.spotRules},
    futuresBars1h:row.futuresBars1h,futuresBars4h:row.futuresBars4h,
    preferences:{capital:number('capital'),maxLossPct:number('percentage'),riskRewardTarget:number('reward'),
      preferredLeverage:number('preferred'),triggerType:get('triggerType'),stopType:get('stopType'),stopMode:get('preset')},
    account:{minimum:number('accountMinimum'),low:number('accountLow'),high:number('accountHigh'),feePct:number('accountFee')}})
  const r=auto.recommendation, settings=auto.executionSettings, status=auto.launchStatus
  const plan={...settings,status,reason:auto.reasons[0],direction:r?.direction,lower:r?.lower,upper:r?.upper,
    initialMargin:r?.investment,limits:auto.riskEstimate&&{budget:auto.riskEstimate.budget,by:'实验本金比例'},
    scenario:r&&{leverage:r.leverage,qty:r.count*r.orderQty},trigger:settings?.trigger??{mode:'WAIT',reason:auto.reasons[0]}}
  const rows=r?basicRows(root.dataset.symbol,r):[]
  const advanced= r ? executionRows(plan).map(row=>{
    const [name]=row
    if(name==='创建时开仓'&&r.direction==='NEUTRAL')return [name,'不适用','—','中性网格由挂单成交建立仓位']
    if(r.market==='SPOT_REFERENCE'&&['触发类型','止盈止损触发类型'].includes(name))
      return [name,'仅参考','现货收盘价','合约报价或K线不可用']
    return row
  }) : []
  const result=root.querySelector('[data-execution-result]')
  const compareOpen=result.querySelector('details')?.open
  const comparison=plan.variants?Object.entries(plan.variants).filter(([k])=>k!==plan.mode).map(([k,v])=>
    [modeNames[k],v.fields.map(([n,p])=>n+' '+displayNumber(p)+' '+v.unit).join(' / ')]):[]
  result.innerHTML='<p><strong>'+labels[status]+'</strong> · '+esc(plan.reason)+'</p>'+
    (r?'<p>'+r.marketLabel+' · 估算压力损失 '+money(r.stressLoss)+' / 风险预算 '+money(plan.limits.budget)+'</p>'+
      cellTable(['基础参数','参考值','原因'],rows)+
      '<p><strong>'+(status==='RISK_REJECTED'?'候选参考模式 ':'主推荐 ') +modeNames[plan.mode]+'</strong> · ROI按实验本金换算，实际以币安初始保证金校验。</p>'+
      cellTable(['币安字段','启用状态','参考填写值','原因'],advanced):'')+
    (comparison.length?'<details '+(compareOpen?'open':'')+'><summary>比较其他模式（择一填写）</summary>'+
      cellTable(['模式','参考数值'],comparison)+'</details>':'')+
    '<p>触发后以实际成交为准。初始规则待回测。</p>'
  root.querySelector('[data-account]').textContent=auto.accountVerification
  const monitor=monitorGrid({state:spotValid?row.data?.state:null,metrics:spotValid?row.data?.metrics:null,quote,
    previousFunding:row.previousFunding,record:{direction:get('runningDirection'),priceType:get('runningType'),
      stopBottom:number('runningBottom'),stopTop:number('runningTop'),liquidationLow:number('runningLiqLow'),
      liquidationHigh:number('runningLiqHigh'),pnl:number('runningPnl'),margin:number('runningMargin')}})
  root.querySelector('[data-monitor-result]').innerHTML='<p>趋势 '+(spotValid?(get('runningDirection')?'已核对':'请选择运行方向'):'无法核验')+
    ' · 资金费率 '+funding(monitor.funding)+' · 上次 '+funding(monitor.previousFunding)+'</p>'+
    (monitor.messages.length?'<ul>'+monitor.messages.map(v=>'<li>'+esc(v)+'</li>').join('')+'</ul>':'')+
    cellTable(['方向','距终止价（USDT）','终止价与强平安全距离（USDT）'],monitor.boundaries.map(v=>[v.label,displayNumber(v.distance),displayNumber(v.gap)]))+
    '<p>总 PNL '+(monitor.pnl==null?'无法核验':'手填 '+money(monitor.pnl))+
    ' · ROI '+(monitor.roi==null?'无法核验':'手填换算 '+displayNumber(monitor.roi)+'%')+'</p>'
  root.querySelector('[data-copy]').textContent=plan.trigger.executable?'复制待复核执行配置':'复制等待观察计划'
  return {...plan,rows,advanced}
}

export async function copyExecution(root,symbol,plan) {
  const value=plan.rows?.length
    ? [symbol+' · '+(plan.trigger.executable?'待复核执行配置':'等待观察计划'),plan.reason,
      ...plan.rows.map(row=>row.join(' | ')),...plan.advanced.map(row=>row.join(' | '))].join('\n')
    : copyPlan(symbol,plan)
  const status=root.querySelector('[data-copy-status]')
  try {await navigator.clipboard.writeText(value);status.textContent='已复制'}
  catch {
    const field=root.querySelector('[data-copy-fallback]')
    field.value=value;field.hidden=false;field.select()
    status.textContent='请手动复制已选内容'
  }
}

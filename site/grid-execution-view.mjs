import {EXECUTION_CONFIG as defaults, atr14, makePlan, executionRows, copyPlan, modeNames, displayNumber} from './grid-plan.mjs'
import {monitorGrid} from './grid-risk.mjs'

const labels = {READY_FOR_REVIEW:'待复核执行配置',WAIT_PRICE:'等待价格到位',WAIT_MARKET:'等待市场确认',REJECTED:'参数未通过校验'}
const input = (name,label,opts='') => '<label>'+label+'<input type="number" step="any" name="'+name+'" '+opts+'></label>'
const select = (name,label,options) => '<label>'+label+'<select name="'+name+'">'+
  options.map(([key,value])=>'<option value="'+key+'">'+value+'</option>').join('')+'</select></label>'
const priceTypes = [['MARK_PRICE','标记价格'],['LATEST_PRICE','最新价']]
const directions = [['','请选择'],['LONG','做多'],['SHORT','做空'],['NEUTRAL','中性']]
const scenario = suffix => input('qty'+suffix,'最大净持仓量（币）','min="0"')+
  input('leverage'+suffix,'杠杆倍数','min="1"')+
  input('stress'+suffix,'含费用的压力损失（USDT）','min="0"')+
  input('liqLow'+suffix,'做多预估强平价','min="0"')+
  input('liqHigh'+suffix,'做空预估强平价','min="0"')

export function executionCard(symbol,opened) {
  const open = part=>opened.has(symbol+part)?' open':''
  return '<details data-part="execution"'+open('execution')+'><summary>币安进阶设置决策</summary>'+
    '<p>填写拟在币安复核的网格区间、初始保证金及风险数据。中性网格填写两侧预估强平价。</p>'+
    '<div class="execution-fields">'+input('lower','网格下限','min="0"')+input('upper','网格上限','min="0"')+
    input('margin','币安初始保证金（USDT）','min="0"')+input('amount','最大损失金额（可选，USDT）','min="0"')+
    input('percentage','最大损失比例（%）','min="0" max="100" value="'+defaults.defaultMaxLossPct+'"')+
    input('profit','目标收益（可选，USDT）','min="0"')+
    select('preset','风控偏好',[['AUTO','自动推荐'],['PRICE','优先市场结构'],['PNL','优先固定金额'],['ROI','优先固定比例']])+
    select('triggerType','网格触发价格口径',priceTypes)+select('stopType','止盈止损价格口径',priceTypes)+
    scenario('')+'</div>'+
    '<details data-part="alternative"'+open('alternative')+'><summary>备选方案 · 更低杠杆和仓位</summary>'+
    '<div class="execution-fields">'+scenario('Alt')+'</div></details>'+
    '<div data-execution-result aria-live="polite"></div>'+
    '<button type="button" class="execution-copy" data-copy></button>'+
    '<textarea data-copy-fallback hidden readonly aria-label="可手动复制的配置"></textarea><small data-copy-status role="status"></small></details>'+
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

export function renderExecution(root,row,spotValid,values) {
  const quote=freshQuote(row)
  const get=name=>values[name]??root.querySelector('[name="'+name+'"]').value
  const number=name=>get(name)===''?null:Number(get(name))
  const exposure=suffix=>({qty:number('qty'+suffix),leverage:number('leverage'+suffix),stressLossUSDT:number('stress'+suffix),
    liquidationLow:number('liqLow'+suffix),liquidationHigh:number('liqHigh'+suffix)})
  const plan=makePlan({state:row.data?.state,dataValid:!!(spotValid&&quote),quote,
    lower:number('lower'),upper:number('upper'),atr:atr14(row.data?.hourlyBars??[]),
    initialMargin:number('margin'),maxLossUSDT:number('amount'),maxLossPct:number('percentage'),
    targetProfitUSDT:number('profit'),triggerType:get('triggerType'),stopType:get('stopType'),preset:get('preset'),
    primary:exposure(''),alternative:exposure('Alt')})
  const result=root.querySelector('[data-execution-result]')
  const compareOpen=result.querySelector('details')?.open
  const comparison=plan.variants?Object.entries(plan.variants).filter(([k])=>k!==plan.mode).map(([k,v])=>
    [modeNames[k],v.fields.map(([n,p])=>n+' '+displayNumber(p)+' '+v.unit).join(' / ')]):[]
  result.innerHTML='<p><strong>'+labels[plan.status]+'</strong> · '+esc(plan.reason)+'</p>'+
    (plan.limits?'<p>实际风险预算 '+money(plan.limits.budget)+'（'+esc(plan.limits.by)+'）</p>':'')+
    (Number.isFinite(plan.risk?.loss)?'<p>压力损失 '+money(plan.risk.loss)+' · 压力模型持仓上限 '+displayNumber(plan.risk.maxQty)+' 币</p>':'')+
    (plan.scenario?'<p>复核方案 '+plan.scenario.leverage+' 倍 · 最大净持仓 '+plan.scenario.qty+' 币</p>':'')+
    (plan.mode?'<p><strong>主推荐 '+modeNames[plan.mode]+'</strong></p>':'')+
    cellTable(['币安字段','启用状态','参考填写值','原因'],executionRows(plan))+
    (comparison.length?'<details '+(compareOpen?'open':'')+'><summary>比较其他模式（择一填写）</summary>'+
      cellTable(['模式','参考数值'],comparison)+'</details>':'')+
    '<p>触发后以实际成交为准。初始规则待回测。</p>'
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
  root.querySelector('[data-copy]').textContent=plan.status==='READY_FOR_REVIEW'?'复制待复核执行配置':'复制等待观察计划'
  return plan
}

export async function copyExecution(root,symbol,plan) {
  const value=copyPlan(symbol,plan)
  const status=root.querySelector('[data-copy-status]')
  try {await navigator.clipboard.writeText(value);status.textContent='已复制'}
  catch {
    const field=root.querySelector('[data-copy-fallback]')
    field.value=value;field.hidden=false;field.select()
    status.textContent='请手动复制已选内容'
  }
}

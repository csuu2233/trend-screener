import {generateAutoPlan} from './grid-auto-plan.mjs?v=1.1.1-risk'
import {displayNumber} from './grid-plan.mjs'

const directionNames = {LONG:'做多', SHORT:'做空', NEUTRAL:'中性'}
export const freshQuote = (row, now=Date.now()) => row.quote?.expiresAt>now ? row.quote : null

export function executionCard() {
  return '<details data-part="execution" open><summary>币安网格参数推荐</summary>'+
    '<div data-execution-result aria-live="polite"></div>'+
    '<button type="button" class="execution-copy" data-copy hidden>复制参数</button>'+
    '<textarea data-copy-fallback hidden readonly aria-label="可手动复制的参数"></textarea>'+
    '<small data-copy-status role="status"></small></details>'
}

export function recommendationFields(plan) {
  if (!plan.marketSuitable) return null
  const {recommendation:r,executionSettings:settings} = plan
  const waiting=settings.trigger.mode==='WAIT_PRICE'
  const price=value=>displayNumber(value)+' USDT'
  const exits=settings.variants.PRICE.fields.map(([label,value])=>[
    ({止盈:'止盈价格',止损:'止损价格',上方终止价:'停止最高价格',下方终止价:'停止最低价格'})[label],price(value)
  ])
  if (r.direction==='NEUTRAL') exits.reverse()
  const fields=[['网格方向',directionNames[r.direction]],['最低价格',price(r.lower)],['最高价格',price(r.upper)],
    ['网格数量',String(r.count)],['网格模式',r.gridMode==='ARITHMETIC'?'等差':'等比'],
    ...exits,['网格触发',waiting?'是':'否']]
  if (waiting) fields.push(['触发价格',price(settings.trigger.price)])
  return fields
}

export function renderExecution(root,row,spotValid) {
  const plan=generateAutoPlan({state:spotValid?row.data.state:'DATA_INVALID',quote:freshQuote(row),exchangeRules:row.exchangeRules,
    spotBars:{hourly:row.data?.hourlyBars,fourHour:row.data?.fourHourBars,rules:row.spotRules},
    futuresBars1h:row.futuresBars1h,futuresBars4h:row.futuresBars4h})
  const fields=recommendationFields(plan)
  const result=root.querySelector('[data-execution-result]')
  const button=root.querySelector('[data-copy]')
  button.hidden=!fields
  root.querySelector('[data-copy-fallback]').hidden=true
  root.querySelector('[data-copy-status]').textContent=''
  if (!fields) {
    result.innerHTML='<p><strong>暂不适合启动网格</strong></p><p>'+esc(plan.reasons[0])+'</p>'
    return null
  }
  const spot=plan.dataStatus==='SPOT_REFERENCE'
  const waiting=plan.executionSettings.trigger.mode==='WAIT_PRICE'
  const risk=plan.riskEstimate
  const rejected=!risk.passed
  const source=spot?'现货参考参数 · 合约行情不可用，按现货收盘价估算。':'网格触发及委托价格止盈止损均以标记价格为准。'
  const reason=waiting?'价格位置暂不合适。到达触发价格后须重新确认趋势。':
    rejected?'价格位于适宜区间，仍需重新校验资金风险。':'当前价格位置、趋势和估算风险通过校验。'
  const rationale='区间来自'+plan.recommendation.source+'，网格间距已校验波动率和成本。'+reason
  const review='强平价格及最低投入额请在币安复核。'
  const money=value=>displayNumber(Math.round(value*10000)/10000)+' USDT'
  const riskDetails=rejected?[
    ['估算最低投入金额',money(risk.minimumInvestment)],
    ['估算压力损失',money(risk.stressLoss)],
    ['当前风险预算',money(risk.budget)],
    ['当前实验本金',money(risk.capital)]
  ]:[]
  if (rejected&&risk.investment>risk.capital&&risk.minimumInvestment<=risk.capital)
    riskDetails.push(['估算方案投入',money(risk.investment)])
  const headline='行情适合网格，但当前资金风险条件未通过'
  const summary=rejected?'<p><strong>'+headline+'</strong></p>'+
    '<ul>'+risk.failures.map(f=>'<li>'+esc(f)+'</li>').join('')+'</ul>':''
  result.innerHTML=summary+'<dl class="grid-recommendation">'+[...fields,...riskDetails].map(([label,value])=>
    '<div><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd></div>').join('')+'</dl>'+
    '<p>'+esc(rationale)+'</p><small>'+esc(source+' '+review)+'</small>'
  const title=rejected?'风险未通过 · 仅供参考':spot?'现货参考参数':waiting?'等待观察参数':'待币安复核参数'
  return [root.dataset.symbol+' · '+title,
    ...(rejected?[headline,...risk.failures]:[]),
    ...[...fields,...riskDetails].map(([name,value])=>name+' '+value),rationale,source,review].join('\n')
}

export async function copyExecution(root,value) {
  if (!value) return
  const status=root.querySelector('[data-copy-status]')
  try {await navigator.clipboard.writeText(value);status.textContent='已复制'}
  catch {
    const field=root.querySelector('[data-copy-fallback]')
    field.value=value;field.hidden=false;field.select()
    status.textContent='请手动复制已选内容'
  }
}

import {displayNumber} from './grid-plan.mjs'

const directionNames = {LONG:'做多', SHORT:'做空', NEUTRAL:'中性'}
export const freshQuote = (row, now=Date.now()) => row.quote?.expiresAt>now ? row.quote : null

export function executionCard() {
  return '<section class="grid-parameters"><h4>币安网格参数推荐</h4>'+
    '<div data-execution-result aria-live="polite"></div>'+
    '<button type="button" class="execution-copy" data-copy hidden>复制参考参数</button>'+
    '<textarea data-copy-fallback hidden readonly aria-label="可手动复制的参数"></textarea>'+
    '<small data-copy-status role="status"></small></section>'
}

export function recommendationFields(plan) {
  if (!plan?.recommendation||!plan.executionSettings) return null
  const {recommendation:r,executionSettings:settings} = plan
  const waiting=settings.trigger.mode==='WAIT_PRICE'
  const unit=r.currency??'USDT'
  const price=value=>displayNumber(r.theoretical?+value.toFixed(4):value)+' '+unit
  const exits=settings.variants.PRICE.fields.map(([label,value])=>[
    ({止盈:'止盈价格',止损:'止损价格',上方终止价:'停止最高价格',下方终止价:'停止最低价格'})[label],price(value)
  ])
  if (r.direction==='NEUTRAL') exits.reverse()
  const fields=[['网格方向',directionNames[r.direction]],['最低价格',price(r.lower)],['最高价格',price(r.upper)],
    ['网格数量',String(r.count)],['网格模式',r.gridMode==='ARITHMETIC'?'等差':'等比'],
    ...exits,['网格触发',waiting?'是':settings.trigger.mode==='WAIT'?'暂不设置':'否']]
  if (waiting) fields.push(['触发价格',price(settings.trigger.price)])
  return fields
}

export function exitReference(decision) {
  const risk=decision.referencePlan?.riskEstimate
  if(!(risk?.capital>0&&risk.budget>0&&decision.riskRewardTarget>0))return null
  const amount=(value)=>displayNumber(Math.round(value*10000)/10000)
  const profit=risk.budget*decision.riskRewardTarget
  return {fields:[
    ['PNL 止盈',amount(profit)+' '+decision.currency],['PNL 止损','−'+amount(risk.budget)+' '+decision.currency],
    ['ROI 止盈',amount(100*profit/risk.capital)+'%'],['ROI 止损','−'+amount(100*risk.budget/risk.capital)+'%']
  ],note:'价格、PNL、ROI 是独立触发方式，请在币安界面核对后择一。ROI 按策略本金 '+amount(risk.capital)+' '+decision.currency+
    ' 示意，实际按机器人初始保证金换算。止损正负号以实际界面为准。'}
}

export function executionReference(decision) {
  const {referencePlan:plan,executionStatus,currency}=decision
  const fields=recommendationFields(plan)
  if(!fields)return null
  const {recommendation:r,riskEstimate:risk}=plan
  const money=value=>Number.isFinite(value)?displayNumber(Math.round(value*10000)/10000)+' '+currency:'待核验'
  const priceBasis=decision.marketSource?.startsWith('OKX 永续')?'基于OKX行情计算的币安参考参数':
    plan.dataStatus==='SPOT_REFERENCE'?'基于现货行情计算 · 币安网格降级参考参数':'基于币安永续行情计算'
  const source=priceBasis+'。支撑压力及区间按行情来源计算。'+
    (currency==='USDC'?'USDT 行情按数值估算 USDC 参考价，请核对目标合约。':'')
  const recheck=executionStatus==='REASSESS_REQUIRED'?'目标标记价复核未通过，须重新评估。':
    executionStatus==='TARGET_UNAVAILABLE'?'目标合约不可用，以下仅为理论参数。':
    !decision.targetPrice?'币安目标合约实时标记价待核验。':'强平价格、账户保证金及实收费率须在币安核验。'
  const tier={STANDARD:'标准推荐方案',RISK_REFERENCE:'风险参考方案',THEORETICAL:'理论降级方案'}[decision.planTier]
  const conclusion=decision.riskRating+' · '+decision.startupAdvice+'。'+recheck
  fields.unshift(['目标合约','Binance '+decision.targetSymbol],['行情来源',decision.marketSource],
    ['币安交易规格',decision.rulesSource],['策略类型',decision.strategy])
  const exits=exitReference(decision)
  fields.push(['建议运行周期',decision.runtime],
    ['价格退出触发','优先标记价格 · 以目标合约界面为准'],
    ['止盈止损终止时平仓','建议开启'],
    ['订单失败或风控终止时平仓','建议单独开启'])
  const fundingBlocked=risk.passed===false||decision.review?.budgetPass===false
  fields.push(['每格订单数量',fundingBlocked?'超预算 · 暂不建议数量':Number.isFinite(r.orderQty)?
    displayNumber(r.orderQty)+' 币':r.minimumOrderQty!=null?'理论方案 · 待核验':'待核验'],
    ['估算保证金',money(decision.review?.investment??risk.investment)],
    ['建议杠杆',r.leverage!=null?r.leverage+'×':r.sizingLeverage!=null?'仅测算 '+r.sizingLeverage+'×':'待核验'],
    ['单格净收益',Number.isFinite(r.net)?displayNumber(Math.round(r.net*10000)/10000)+'%':'待核验'],
    ['估算最大压力损失',money(decision.review?.stressLoss??risk.stressLoss)],
    ['估算最低投入金额',money(risk.minimumInvestment)],['风险预算',money(risk.budget)])
  if(decision.mode?.id==='intraday'){
    fields.push(['日内状态',decision.startupAdvice],['报价时间（北京时间）',decision.quotedAt?new Date(decision.quotedAt+28800000).toISOString().slice(0,19).replace('T',' '):'待核验'])
    if(plan.executionSettings.trigger.mode==='WAIT_PRICE')fields.push(['触发依据','标记价格 · '+(plan.executionSettings.trigger.direction==='UP'?'回升':'回落')+'到价复核，3分钟未触发须手动重评'])
  }
  if(['short','intraday'].includes(decision.mode?.id))fields.push(
    ['资金费压力预留',decision.funding?.rate==null?'待核验':money(risk.fundingCost)],
    ['资金费参考',decision.funding?.rate==null?'目标费率待核验':
      displayNumber(Math.round(decision.funding.rate*1000000)/10000)+'% · '+decision.funding.periods+'期 · '+decision.funding.source+
      (decision.funding.assumed?' · 按8小时间隔估算':'')])
  if(decision.targetPrice) {
    fields.push(['目标标记价',money(decision.targetPrice)+' · '+decision.targetPriceSource],
      ['目标价相对分析价',displayNumber(Math.round(decision.priceDiff*100000)/1000)+'%'])
    if(decision.review)fields.push(['目标价区间位置',displayNumber(Math.round(decision.review.position*10000)/100)+'%'])
  }
  if(plan.executionSettings.trigger.mode!=='WAIT_PRICE')fields.push(['触发价格','不适用'])
  const explanation='区间依据 '+r.source+'。'+(r.theoretical?'价格为理论值，精度及资金待核验。':'价格已按目标永续步长计算。')+
    (plan.executionSettings.trigger.mode==='WAIT_PRICE'?'触发价格到位后重新确认趋势和风险。':'')
  const notes=[source,conclusion,explanation,...(decision.mode?.id==='intraday'?[plan.executionSettings.trigger.reason,'仅当前快照，页面不会修改币安委托。']:[]),...risk.failures]
  const riskNames=new Set(['每格订单数量','估算保证金','建议杠杆','单格净收益','估算最大压力损失','估算最低投入金额','风险预算','资金费压力预留','资金费参考'])
  const riskFields=fields.filter(([label])=>riskNames.has(label))
  return {fields:fields.filter(([label])=>!riskNames.has(label)),riskFields,notes,tier,exits,text:[decision.targetSymbol+' · '+tier,
    ...fields.map(([label,value])=>label+' '+value),...notes,...(exits?[exits.note,...exits.fields.map(([k,v])=>k+' '+v)]:[])].join('\n')}
}

export function renderExecution(root,decision,riskOpen=root.querySelector('details[data-part="risk"]')?.open) {
  const reference=executionReference(decision)
  const result=root.querySelector('[data-execution-result]')
  root.querySelector('[data-copy]').hidden=!reference
  root.querySelector('[data-copy-fallback]').hidden=true
  root.querySelector('[data-copy-status]').textContent=''
  if(!reference) {
    result.innerHTML='<p><strong>当前缺少可核验行情</strong></p><p>'+esc(decision.next)+'</p>'
    return null
  }
  const [source,conclusion,...notes]=reference.notes
  const details=fields=>'<dl class="grid-recommendation">'+fields.map(([label,value])=>
    '<div><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd></div>').join('')+'</dl>'
  result.innerHTML='<p><strong>'+esc(reference.tier)+'</strong><br><small>'+esc(source)+'</small></p>'+details(reference.fields)+
    (reference.exits?'<details data-part="exits"><summary>PNL 与 ROI 退出参考</summary>'+details(reference.exits.fields)+
      '<small>'+esc(reference.exits.note)+'</small></details>':'')+
     '<details data-part="risk" '+(riskOpen?'open':'')+'><summary>资金风险明细</summary>'+details(reference.riskFields)+
    [conclusion,...notes].map(note=>'<small>'+esc(note)+'</small>').join('')+'</details>'
  return reference.text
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

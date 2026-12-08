export const positive = value => Number.isFinite(value) && value > 0

// Decimal ticks from exchangeInfo, including non-power-of-ten steps.
export function roundToTick(price, tickSize, mode = 'nearest') {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(tickSize))
  if (!match || !positive(Number(tickSize)) || !positive(price)) return NaN
  const decimals = (match[2] || '').replace(/0+$/, '').length
  if (decimals > 12) return NaN
  const scale = 10 ** decimals
  const step = Math.round(Number(tickSize) * scale)
  const units = price * scale / step
  if (!Number.isSafeInteger(Math.ceil(units) * step)) return NaN
  const epsilon = Number.EPSILON * Math.max(1, units) * 2
  const ticks = mode === 'up' ? Math.ceil(units - epsilon)
    : mode === 'down' ? Math.floor(units + epsilon) : Math.round(units + epsilon)
  return ticks * step / scale
}

export function riskBudget(initialMargin, amount, pct) {
  if (!positive(initialMargin) || (amount != null && !positive(amount)) ||
      (pct != null && (!positive(pct) || pct > 100))) return null
  const pctLimit = pct == null ? Infinity : initialMargin * pct / 100
  const amountLimit = amount ?? Infinity
  const budget = Math.min(amountLimit, pctLimit)
  if (!positive(budget)) return null
  return {budget, by: amountLimit === pctLimit ? '两个限额一致' : amountLimit < pctLimit ? '固定金额上限' : '初始保证金比例上限'}
}

export function priceStops({lower,upper,atr,tickSize,reference,trigger,direction,buffer=.75,theoretical=false}) {
  const bottom = theoretical ? lower-buffer*atr : roundToTick(lower-buffer*atr,tickSize,'down')
  const top = theoretical ? upper+buffer*atr : roundToTick(upper+buffer*atr,tickSize,'up')
  const valid = [bottom,top,reference].every(positive) && bottom < Math.min(reference, trigger ?? reference)
    && top > Math.max(reference, trigger ?? reference)
  return {bottom,top,valid, fields: {
    LONG: [['止盈',top],['止损',bottom]],
    SHORT: [['止盈',bottom],['止损',top]],
    NEUTRAL: [['上方终止价',top],['下方终止价',bottom]]
  }[direction]}
}

export function checkExposure(scenario, {direction,lower,upper,atr,stops,markPrice,budget,initialMargin}) {
  const {qty,leverage,stressLossUSDT,liquidationLow,liquidationHigh} = scenario
  const long = direction !== 'SHORT', short = direction !== 'LONG'
  if (![qty,leverage,stressLossUSDT].every(positive) || !Number.isInteger(leverage) ||
      (long && !positive(liquidationLow)) || (short && !positive(liquidationHigh)))
    return {ok:false,reason:'填写最大净持仓量、杠杆、压力损失和对应方向的币安预估强平价'}
  const lowerStress = stops.bottom - atr, upperStress = stops.top + atr
  if (lowerStress <= 0 || (long && liquidationLow >= Math.min(lowerStress,markPrice)) ||
      (short && liquidationHigh <= Math.max(upperStress,markPrice)))
    return {ok:false,reason:'预估强平价未通过终止价外再偏移1 ATR的压力校验'}
  const lossPerUnit = Math.max(long ? upper-lowerStress : 0, short ? upperStress-lower : 0)
  const loss = Math.max(stressLossUSDT, qty * lossPerUnit)
  const maxQty = Math.min(budget / lossPerUnit, initialMargin * leverage / Math.max(markPrice,upper))
  if (loss > budget || qty > maxQty)
    return {ok:false,loss,maxQty,reason:loss > budget ? '压力损失超过预算' : '最大持仓名义价值超过保证金与杠杆上限'}
  return {ok:true,loss,maxQty}
}

export function monitorGrid({state, metrics, quote, record, previousFunding}) {
  const messages = []
  if (state === 'STRONG_TREND' || state === 'TREND_INVALID')
    messages.push(state === 'STRONG_TREND' ? '出现强趋势' : '4H 原方向失效')
  const {direction, stopBottom, stopTop, liquidationLow, liquidationHigh, pnl, margin, priceType} = record
  if (direction && metrics) {
    const {fast,slow,df,ds}=metrics
    const bull=fast>slow && df>0 && ds>0, bear=fast<slow && df<0 && ds<0
    if (direction==='LONG' && !bull || direction==='SHORT' && !bear || direction==='NEUTRAL' && (bull||bear))
      messages.push('已运行网格的原方向条件失效')
    const adx=metrics.history?.at(-1)
    if (direction==='NEUTRAL' && (adx>=20 || Math.abs(metrics.slope)>.10))
      messages.push('ADX或EMA50超过中性网格的启动阈值')
    if (direction!=='NEUTRAL' && adx>=25) messages.push('ADX达到定向网格的暂停复核阈值')
  }
  const reference = priceType==='LATEST_PRICE' ? quote?.lastPrice : quote?.markPrice
  const boundaries = [['下方',stopBottom,liquidationLow,1],['上方',stopTop,liquidationHigh,-1]].map(([label,stop,liquidation,sign])=>{
    const distance=positive(stop)&&positive(reference) ? sign*(reference-stop) : null
    if (distance!=null && distance/reference<=.01) messages.push(distance<=0 ? label+'终止价已触及或越过' : '距离'+label+'终止价不足1%')
    const gap=positive(stop)&&positive(liquidation) ? sign*(stop-liquidation) : null
    if (gap!=null && gap/stop<=.01) messages.push(gap<=0 ? label+'强平价在终止价之前或重合' : label+'强平与终止价距离不足1%')
    return {label,distance,gap}
  })
  const funding = quote?.funding
  if (Number.isFinite(funding) && Number.isFinite(previousFunding) && direction) {
    const adverse = direction==='LONG' ? funding : direction==='SHORT' ? -funding : Math.abs(funding)
    const former = direction==='LONG' ? previousFunding : direction==='SHORT' ? -previousFunding : Math.abs(previousFunding)
    if (adverse>=.0005 && adverse-former>=.0003) messages.push('资金费率较上次读数明显恶化')
  }
  return {messages,boundaries,funding,previousFunding,pnl:Number.isFinite(pnl)?pnl:null,
    roi:Number.isFinite(pnl)&&positive(margin)?100*pnl/margin:null}
}

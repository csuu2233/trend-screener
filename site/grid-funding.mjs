const hour=3600000

// Reserve the adverse side of each funding charge; a potential receipt is never used to size exposure.
export function fundingProjection(quote,source,now,horizon,defaultHours) {
  if(!Number.isFinite(quote?.funding)||!Number.isFinite(quote?.nextFundingAt)||quote.nextFundingAt<now)
    return {rate:null,periods:null,reserve:0,source:null,assumed:false}
  const assumed=!(quote.fundingInterval>0)
  const interval=assumed?defaultHours*hour:quote.fundingInterval
  const remaining=now+horizon*hour-quote.nextFundingAt
  const periods=remaining<0?0:1+Math.floor(remaining/interval)
  return {rate:quote.funding,periods,reserve:Math.abs(quote.funding)*periods,source,assumed}
}

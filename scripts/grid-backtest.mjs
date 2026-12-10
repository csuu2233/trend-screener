import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {gridDecision as v3} from '../site/grid-decision.mjs'
import {analyze} from '../site/grid-engine.mjs'
import {roundToTick} from '../site/grid-risk.mjs'
import {quarter} from '../site/grid-reversal.mjs'

const directory=process.argv[2]
const modeReplay=process.argv.includes('--modes')
const step=modeReplay?300000:quarter
const interval=modeReplay?'5m':'15m'
if(!directory)throw Error('用法：node scripts/grid-backtest.mjs <币安月度ZIP目录>')
const start=Date.parse('2026-10-01T00:00:00Z'), split=Date.parse('2026-10-16T00:00:00Z')
const end=Date.parse('2026-11-01T00:00:00Z')
const months=['2026-08','2026-09','2026-10']
async function releasedModule(ref,module) {
  const directory=mkdtempSync(join(tmpdir(),'grid-backtest-'))
  process.on('exit',()=>rmSync(directory,{recursive:true,force:true}))
  const files=execFileSync('git',['ls-tree','-r','--name-only',ref,'site'],{encoding:'utf8'})
    .split('\n').filter(name=>/^site\/grid-.*\.mjs$/.test(name))
  const archive=execFileSync('git',['archive',ref,...files])
  execFileSync('tar',['-xf','-','-C',directory],{input:archive})
  return import(pathToFileURL(join(directory,module)))
}
const v22=modeReplay?null:await releasedModule('e3ea991','site/grid-decision.mjs')
const gridDecision=v22?.gridDecision
const v21=modeReplay?null:await releasedModule('11c92a4','site/grid-decision.mjs')
const v1=modeReplay?null:await releasedModule('ce073b3','site/grid-auto-plan.mjs')
function decide(version,row,now) {
  if(version==='V2.2')return gridDecision(row,{now})
  if(version==='V2.1')return v21.gridDecision(row,{now})
  const market=analyze(row.futuresBars1h,row.futuresBars4h)
  const plan=v1.generateAutoPlan({...row,state:market.state})
  if(plan.recommendation) {
    const {makerFee,takerFee,slippageRate}=v1.AUTO_PLAN_DEFAULTS
    Object.assign(plan.recommendation,{makerFee,takerFee,slippageRate})
  }
  return {plan,regime:market.state,strategy:'顺势',
    disposition:'立即',price:row.quote.markPrice}
}
const entered=decision=>decision.plan?.launchStatus==='READY_FOR_REVIEW'&&decision.disposition.startsWith('立即')
// 研究用规格快照假设；历史订单簿、费率档位和保证金规则不可由K线还原。
const rules={
  BTCUSDT:{tickSize:'0.1',stepSize:'0.001',minQty:.001,minNotional:50},
  ETHUSDT:{tickSize:'0.01',stepSize:'0.001',minQty:.001,minNotional:20}
}

function read(kind,symbol,dates) {
  const bars=dates.flatMap(date=>execFileSync('unzip',['-p',join(directory,kind+'-'+symbol+'-'+interval+'-'+date+'.zip')],
    {encoding:'utf8'}).trim().split('\n').filter(line=>/^\d/.test(line)).map(line=>{
    const [start,open,high,low,close,,end]=line.split(',').map(Number)
    return {start,open,high,low,close,end}
  }))
  if(!bars.length||bars.some((b,i)=>b.end!==b.start+step-1||i&&b.start!==bars[i-1].start+step||
    ![b.open,b.high,b.low,b.close].every(x=>Number.isFinite(x)&&x>0)))throw Error('无效或不连续的行情 '+kind+' '+symbol)
  return bars
}
function aggregate(data,count) {
  const out=[]
  for(let i=0;i+count<=data.length;i+=count) {
    const first=data[i], last=data[i+count-1], bars=data.slice(i,i+count)
    if(first.start%(count*step))throw Error('高周期边界未对齐')
    out.push({open:first.open,high:Math.max(...bars.map(b=>b.high)),low:Math.min(...bars.map(b=>b.low)),
      close:last.close,end:last.end})
  }
  return out
}
function openGrid(decision,bar,tick) {
  const r=decision.plan.recommendation
  const levels=Array.from({length:r.count+1},(_,i)=>roundToTick(r.gridMode==='ARITHMETIC'?
    r.lower+(r.upper-r.lower)*i/r.count:r.lower*(r.upper/r.lower)**(i/r.count),tick))
  const cells=levels.slice(1).map((hi,i)=>({lo:levels[i],hi,entry:null,
    side:r.direction==='LONG'?1:r.direction==='SHORT'?-1:hi<=decision.price?1:levels[i]>=decision.price?-1:0}))
  return {r,cells,side:decision.strategy,time:bar.end,regime:decision.regime,
    signal:decision.strategy==='逆势'?decision.signal?.confirmed?.at:null,cash:0,fees:0,slippage:0,fundingPaid:0,makerFills:0,low:0,peak:0,drawdown:0}
}
const mark=(grid,price)=>grid.cash+grid.cells.reduce((sum,cell)=>
  sum+(cell.entry!==null?(price-cell.entry)*cell.side*grid.r.orderQty:0),0)
function observe(grid,price) {
  const equity=mark(grid,price)
  grid.peak=Math.max(grid.peak,equity)
  grid.low=Math.min(grid.low,equity)
  grid.drawdown=Math.max(grid.drawdown,grid.peak-equity)
}
function fill(grid,cell,price,opening,maker) {
  const {orderQty,makerFee,takerFee,slippageRate}=grid.r
  const fee=price*orderQty*(maker?makerFee:takerFee), slip=price*orderQty*slippageRate
  if(maker)grid.makerFills++
  grid.fees+=fee
  grid.slippage+=slip
  grid.cash-=fee+slip
  if(opening)cell.entry=price
  else {
    grid.cash+=(price-cell.entry)*cell.side*orderQty
    cell.entry=null
  }
}
function path(grid,points) {
  for(let i=1;i<points.length;i++) {
    const a=points[i-1], b=points[i], up=b>a
    const orders=grid.cells.filter(cell=>cell.side).map(cell=>{
      const opening=cell.entry===null, price=up?cell.hi:cell.lo
      return {cell,price,opening,valid:opening?(up?cell.side===-1:cell.side===1):(up?cell.side===1:cell.side===-1)}
    }).filter(o=>o.valid&&(up?a<=o.price&&o.price<b:b<o.price&&o.price<=a))
      .sort((x,y)=>up?x.price-y.price:y.price-x.price)
    for(const {cell,price,opening} of orders) {
      observe(grid,price)
      fill(grid,cell,price,opening,true)
    }
    observe(grid,b)
  }
  return grid
}
function barFills(grid,bar) {
  const simulate=points=>path({...grid,cells:grid.cells.map(cell=>({...cell}))},points)
  const a=simulate([bar.open,bar.low,bar.high,bar.close])
  const b=simulate([bar.open,bar.high,bar.low,bar.close])
  return [a,b].sort((x,y)=>mark(x,bar.close)-mark(y,bar.close)||y.drawdown-x.drawdown)[0]
}
function settle(grid,price,reason) {
  for(const cell of grid.cells)if(cell.entry!==null)fill(grid,cell,price,false,false)
  observe(grid,price)
  return {...grid,reason}
}
function metrics(trades,periodHours,warningMisses) {
  if(trades.some(t=>![t.cash,t.drawdown,t.fees,t.slippage,t.hours,t.r.investment].every(Number.isFinite)))
    throw Error('模拟产生成交或费用异常')
  const sum=(items,k)=>items.reduce((a,b)=>a+b[k],0)
  const wins=trades.filter(t=>t.cash>0), losses=trades.filter(t=>t.cash<0)
  const environments=Object.fromEntries([...new Set(trades.map(t=>t.regime))].map(r=>
    [r,sum(trades.filter(t=>t.regime===r),'cash')]))
  let balance=0,peak=0,maxDrawdown=0
  for(const t of trades) {
    maxDrawdown=Math.max(maxDrawdown,peak-(balance+t.low),t.drawdown)
    peak=Math.max(peak,balance+t.peak)
    balance+=t.cash
  }
  return {starts:trades.length,warningMisses,makerFills:sum(trades,'makerFills'),fundingPaid:sum(trades,'fundingPaid'),
    avgHours:trades.length?sum(trades,'hours')/trades.length:null,
    capitalUse:trades.reduce((total,t)=>total+t.hours*t.r.investment,0)/(300*periodHours),reversal:trades.filter(t=>t.side==='逆势').length,net:balance,maxDrawdown,
    stopRate:trades.length?trades.filter(t=>t.reason==='STOP').length/trades.length:null,
    payoff:wins.length&&losses.length?(sum(wins,'cash')/wins.length)/(-sum(losses,'cash')/losses.length):null,
    fees:sum(trades,'fees'),slippage:sum(trades,'slippage'),maxLoss:Math.min(0,...trades.map(t=>t.cash)),environments}
}
function simulate(symbol,variant,periodStart,periodEnd,source) {
  const {bars,marks,h,f}=source, trades=[]
  let running, hEnd=0, fEnd=0, warningMisses=0
  for(const m of marks) {
    if(m.end<periodStart||m.end>=periodEnd)continue
    const i=(m.start-bars[0].start)/quarter, bar=bars[i]
    if(!bar||bar.end!==m.end)throw Error('标记与成交K线未对齐')
    while(h[hEnd]?.end<=bar.end)hEnd++
    while(f[fEnd]?.end<=bar.end)fEnd++
    const row={baseSymbol:symbol,futuresBars1h:h.slice(hEnd-300,hEnd),futuresBars4h:f.slice(fEnd-300,fEnd),
      futuresBars15m:bars.slice(i-299,i+1),quote:{markPrice:m.close,lastPrice:bar.close,expiresAt:m.end+120000},
      exchangeRules:rules[symbol]}
    const decision=decide(variant,row,m.end+1)
    if(!running) {
      if(variant==='V2.1'&&decision.signal&&!decision.signal.confirmed&&!entered(decision)) {
        const next=gridDecision(row,{now:m.end+1})
        if(next.finalDecision.priority==='P1'&&entered(next))warningMisses++
      }
      if(entered(decision)&&m.end+quarter<periodEnd)running=openGrid(decision,bar,rules[symbol].tickSize)
      continue
    }
    const {r}=running
    const stop=r.direction!=='SHORT'&&m.low<=r.stops.bottom||r.direction!=='LONG'&&m.high>=r.stops.top
    const take=r.direction==='LONG'&&m.high>=r.stops.top||r.direction==='SHORT'&&m.low<=r.stops.bottom
    const beforeBar=running
    running=barFills(running,bar)
    const reversalExit=running.signal&&(decision.signal?.confirmed?.at!==running.signal||decision.activeExit)
    const trendExit=!running.signal&&decision.regime!==running.regime
    if(stop||take||reversalExit||trendExit||m.end+quarter>=periodEnd) {
      // OHLC 内触发与成交先后未知，采用不优于目标的终止价。
      const close=r.direction==='LONG'?Math.min(bar.close,stop?r.stops.bottom:take?r.stops.top:bar.close):
        r.direction==='SHORT'?Math.max(bar.close,stop?r.stops.top:take?r.stops.bottom:bar.close):bar.close
      const ended=settle(running,close,stop?'STOP':take?'TP':'REVIEW')
      // 停止价触发顺序不明时，也评估沿不利方向直接触发的路径。
      const adverse=stop?settle(path({...beforeBar,cells:beforeBar.cells.map(cell=>({...cell}))},
        [bar.open,close]),close,'STOP'):null
      trades.push({...adverse&&adverse.cash<ended.cash?adverse:ended,hours:(m.end-running.time)/3600000})
      running=null
    }
  }
  return metrics(trades,(periodEnd-periodStart)/3600000,warningMisses)
}
function fundingHistory(symbol) {
  return execFileSync('unzip',['-p',join(directory,'fundingRate-'+symbol+'-fundingRate-2026-10.zip')],{encoding:'utf8'})
    .trim().split('\n').slice(1).map(line=>{
      const [ts,hours,rate]=line.split(',').map(Number)
      if(![ts,hours,rate].every(Number.isFinite)||hours<=0)throw Error('Invalid funding archive')
      return {ts,rate,interval:hours*3600000}
    })
}

function compareModes(symbol,mode,source) {
  const {bars,marks,h,f,q,funding}=source, trades=[]
  const series={'15m':q,'1h':h,'4h':f}
  const ends=Object.fromEntries(Object.keys(series).map(frame=>[frame,0]))
  const boundary=mode==='short'?step:quarter
  let fundingIndex=0,running
  for(const m of marks) {
    if(m.end<split||m.end>=end)continue
    const i=(m.start-bars[0].start)/step,bar=bars[i]
    if(!bar||bar.end!==m.end)throw Error('Mark and trade feeds are not aligned')
    while(funding[fundingIndex]?.ts<=m.end) {
      const row=funding[fundingIndex++]
      if(running&&row.ts>=m.start) {
        const units=running.cells.reduce((sum,cell)=>sum+(cell.entry==null?0:cell.side*running.r.orderQty),0)
        const charge=units*m.open*row.rate
        running.cash-=charge
        running.fundingPaid+=charge
        observe(running,bar.open)
      }
    }
    let decision
    if((m.end+1)%boundary===0&&(!running||running.signal||
        mode==='short'&&m.end-running.reviewedAt>=12*3600000||mode==='standard')) {
      const last=funding[fundingIndex-1]
      for(const [frame,items] of Object.entries(series))while(items[ends[frame]]?.end<=bar.end)ends[frame]++
      const futuresCandles={...Object.fromEntries(Object.entries(series).map(([frame,items])=>
        [frame,items.slice(Math.max(0,ends[frame]-300),ends[frame])])), '5m':bars.slice(i-299,i+1)}
      const quote={markPrice:m.close,lastPrice:bar.close,expiresAt:m.end+120000,
        funding:last?.rate,nextFundingAt:last?.ts+last?.interval,fundingInterval:last?.interval}
      decision=v3({baseSymbol:symbol,futuresCandles,quote,exchangeRules:rules[symbol]},{now:m.end+1,mode})
    }
    if(!running) {
      if(decision?.executionStatus==='ACCOUNT_REVIEW'&&m.end+step<end) {
        running=openGrid(decision,bar,rules[symbol].tickSize)
        running.reviewedAt=m.end
      }
      continue
    }
    const {r}=running
    const stop=r.direction!=='SHORT'&&m.low<=r.stops.bottom||r.direction!=='LONG'&&m.high>=r.stops.top
    const take=r.direction==='LONG'&&m.high>=r.stops.top||r.direction==='SHORT'&&m.low<=r.stops.bottom
    const forcedReview=mode==='short'&&running.signal&&m.end-running.time>=4*3600000
    const reverseExit=running.signal&&decision&&(decision.signal?.confirmed?.at!==running.signal||decision.activeExit)
    const trendExit=!running.signal&&decision&&(decision.regime!==running.regime||
      mode==='short'&&(decision.marketRisk.reason||decision.trendPlan.direction!==r.direction))
    if(decision&&mode==='short'&&!running.signal)running.reviewedAt=m.end
    const before=running
    running=barFills(running,bar)
    if(stop||take||reverseExit||forcedReview||trendExit||m.end+step>=end) {
      const close=r.direction==='LONG'?Math.min(bar.close,stop?r.stops.bottom:take?r.stops.top:bar.close):
        r.direction==='SHORT'?Math.max(bar.close,stop?r.stops.top:take?r.stops.bottom:bar.close):bar.close
      const ended=settle(running,close,stop?'STOP':take?'TP':'REVIEW')
      const adverse=stop?settle(path({...before,cells:before.cells.map(cell=>({...cell}))},
        [bar.open,close]),close,'STOP'):null
      trades.push({...adverse&&adverse.cash<ended.cash?adverse:ended,hours:(m.end-running.time)/3600000})
      running=null
    }
  }
  return metrics(trades,(end-split)/3600000,0)
}

for(const symbol of Object.keys(rules)) {
  const bars=read('klines',symbol,months), marks=read('markPriceKlines',symbol,['2026-10'])
  const source={bars,marks,h:aggregate(bars,3600000/step),f:aggregate(bars,14400000/step)}
  if(modeReplay) {
    Object.assign(source,{q:aggregate(bars,quarter/step),funding:fundingHistory(symbol)})
    for(const mode of ['standard','short'])console.log(JSON.stringify({symbol,mode,...compareModes(symbol,mode,source)}))
    continue
  }
  for(const variant of ['V1.1.1','V2.1','V2.2'])for(const [name,a,b] of [['in',start,split],['holdout',split,end]])
    console.log(JSON.stringify({symbol,variant,period:name,...simulate(symbol,variant,a,b,source)}))
}

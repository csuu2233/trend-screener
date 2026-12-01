import {GRID_CONFIG as c} from './grid-engine.mjs'
import {marketClient,refreshControl,hour} from './grid-market.mjs'
const el=id=>document.getElementById(id)
const panel=el('gridPanel'), tab=el('gridTab'), refresh=el('gridRefresh')
const time=value=>value?new Date(value+8*3600000).toISOString().slice(0,19).replace('T',' '):'—'
const fmt=x=>x.toLocaleString('zh-CN',{maximumFractionDigits:4})
const states={
  BULL_RANGE:['震荡偏多','做多网格','4H快线高于慢线且两线向上，1H ADX低于25。'],
  BEAR_RANGE:['震荡偏空','做空网格','4H快线低于慢线且两线向下，1H ADX低于25。'],
  SIDEWAYS:['横盘震荡','中性网格','4H无明确方向，1H均线趋平且ADX低于20。'],
  STRONG_TREND:['强趋势','暂停启动','ADX超过25且连续三根上升，复核已有网格风险。'],
  TREND_INVALID:['趋势方向失效','暂停启动','原4H方向条件失效，反转仍待确认。'],
  WAIT:['等待确认','暂缓启动','当前指标组合未满足启动条件。'],
  DATA_INVALID:['数据异常','无有效建议','行情或指标无法验证。']
}
function oscillator(values) {
  const lo=Math.min(...values,c.adxRange),hi=Math.max(...values,c.adxTrend)
  const y=v=>75-65*(v-lo)/(hi-lo)
  const lines=[c.adxRange,c.adxTrend].map(v=>'<path d="M0 '+y(v)+'H410" stroke="#86998c" stroke-dasharray="4 3"/><text x="414" y="'+(y(v)+4)+'">'+v+'</text>').join('')
  return '<svg viewBox="0 0 440 84" aria-label="ADX独立纵轴">'+lines+'<polyline fill="none" stroke="#6c63a1" points="'+values.map((v,i)=>i*410/(values.length-1)+','+y(v)).join(' ')+'"/></svg>'
}
function expires(row) {
  return row.data ? Math.min(row.data.ends[0]+hour,row.data.ends[1]+4*hour)+1+c.ingestionGraceMs : Infinity
}
function card(symbol,row={},busy,opened) {
  const stale=Date.now()>=expires(row)
  const d=row.data, historical=!!row.error||busy||stale, key=historical?'DATA_INVALID':d?.state||'DATA_INVALID'
  const [label,advice,reason]=states[key]
  const m=d?.metrics
  const source=row.error?(d?'更新失败 · 历史快照':'更新失败'):busy?'请求中':stale?'历史快照 · 等待最新收盘行情':d?'实时请求':'等待请求'
  const checks=d?.checks.map(([name,value,threshold,pass])=>'<tr><th>'+esc(name)+'</th><td>'+esc(value)+'</td><td>'+esc(threshold)+'</td><td>'+(historical?'无法判断':pass?'满足':'不满足')+'</td></tr>').join('')
  const dir=v=>v>0?'向上':v<0?'向下':'持平'
  return '<article class="grid-card"><header><b>'+({BTCUSDT:'比特币',ETHUSDT:'以太坊'}[symbol])+' · '+symbol+'</b><small>'+source+'</small></header><h3 data-state="'+key+'">'+(busy?'正在核验':label)+'</h3><b>'+advice+'</b><p>'+esc(row.error||reason)+'</p>'+
    (d?'<p>'+ (historical?'历史':'最近1H收盘')+'参考价 '+fmt(d.price)+' USDT</p>':'')+
    '<small>数据'+(!historical&&d&&key!=='DATA_INVALID'?'有效':'待核验')+' · 最近成功 '+time(row.at)+'</small>'+
    (d?'<small>1H 收盘 '+time(d.ends[0])+'<br>4H 收盘 '+time(d.ends[1])+'</small>':'')+
    (m?'<h4>'+ (historical?'历史指标':'技术指标')+'</h4><p>4H EMA20 '+fmt(m.fast)+'（'+dir(m.df)+'） · EMA50 '+fmt(m.slow)+'（'+dir(m.ds)+'）<br>1H EMA50 三根变化 '+fmt(m.slope)+'%<br>ADX(14) '+m.history.map(fmt).join(' → ')+'（'+(m.history[0]<m.history[1]&&m.history[1]<m.history[2]?'持续上升':m.history[0]>m.history[1]&&m.history[1]>m.history[2]?'持续下降':'未形成单向变化')+'）</p>':'')+
    '<details data-part="rules" '+(opened.has(symbol+'rules')?'open':'')+'><summary>条件核对与退出观察</summary>'+
    (checks?'<div class="grid-scroll"><table><thead><tr><th>条件</th><th>实际值</th><th>阈值</th><th>结果</th></tr></thead><tbody>'+checks+'</tbody></table></div>':'<p>条件无法判断</p>')+
    '<p>启动条件见对应状态的指标核对。定向网格在4H原方向消失或ADX≥25时暂停新开。中性网格在ADX≥20、均线不再趋平或4H出现方向时暂停新开。</p><p>退出观察：强趋势或原方向失效时复核已有网格。'+(!historical&&d?.risks.length?esc(d.risks.join('；')):'')+'</p></details>'+
    (d?'<details data-part="chart" '+(opened.has(symbol+'chart')?'open':'')+'><summary>行情图表 · 最近60根</summary><h4>4H K线</h4>'+candleSvg(d.f)+'<h4>1H K线</h4>'+candleSvg(d.h)+'<h4>1H ADX(14)</h4>'+oscillator(d.strength)+'</details>':'')+'</article>'
}
const client=marketClient()
let expiryTimer
function paint(rows,info) {
  clearTimeout(expiryTimer)
  const now=Date.now()
  const nextExpiry=Math.min(...Object.values(rows).map(expires).filter(t=>t>now))
  if(!panel.hidden && !document.hidden && Number.isFinite(nextExpiry))
    expiryTimer=setTimeout(()=>paint(rows,info),nextExpiry-now)
  const opened=new Set()
  document.querySelectorAll('#gridCards details[open]').forEach(d=>opened.add(d.closest('[data-symbol]').dataset.symbol+d.dataset.part))
  el('gridCards').innerHTML=c.symbols.map(s=>'<div data-symbol="'+s+'">'+card(s,rows[s],info.busy,opened)+'</div>').join('')
  refresh.disabled=info.busy||Date.now()<client.retryAt
  el('gridStatus').textContent=(info.busy?'正在请求 · ':'')+'最近请求 '+time(info.requested)+' · 下次自动刷新 '+time(info.next)
}
const control=refreshControl({client,visible:()=>!document.hidden,paint})
function activate(on){
  clearTimeout(expiryTimer)
  document.body.classList.toggle('grid-mode',on)
  panel.hidden=!on
  tab.setAttribute('aria-pressed',String(on))
  control.activate(on)
}
tab.onclick=()=>activate(true)
refresh.onclick=control.refresh
document.querySelector('.category-tabs').addEventListener('click',event=>{
  const button=event.target.closest('[data-category]')
  if (!button||panel.hidden) return
  activate(false)
  if(button.classList.contains('active')) event.stopPropagation()
},true)
document.addEventListener('visibilitychange',()=>{
  clearTimeout(expiryTimer)
  control.activate(!panel.hidden)
})

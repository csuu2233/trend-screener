export const FRAME_MS=Object.freeze({'5m':300000,'15m':900000,'1h':3600000,'4h':14400000,'1d':86400000})
const existing={atrPeriod:14,lookbacks:Object.freeze([24,48,72]),targetSpacing:.5,minSpacing:.25,maxSpacing:1,
  reversalWindow:24,fullRefreshMs:1800000,ingestionGraceMs:90000}
export const GRID_MODES=Object.freeze({
  standard:Object.freeze({...existing,id:'standard',trend:'4h',environment:'1h',structure:'15m',range:'4h',
    maxGridCount:60,reverseMaxCount:30,reverseHours:12,trendReviewHours:null}),
  short:Object.freeze({...existing,id:'short',trend:'1h',environment:'15m',structure:'5m',range:'15m',background:'4h',
    maxGridCount:40,reverseMaxCount:40,reverseHours:4,trendReviewHours:12,ingestionGraceMs:30000,
    noiseBars:12,noiseThreshold:.8,fundingIntervalHours:8,slippageFloor:.0005})
})
export const gridModeConfig=id=>GRID_MODES[id]??GRID_MODES.standard
export const requiredFrames=mode=>[mode.environment,mode.trend,mode.structure]
export const requestFrames=mode=>[...new Set([...requiredFrames(mode),...mode.background?[mode.background]:[]])]
export const frameLabel=frame=>frame.endsWith('h')?frame.toUpperCase():frame

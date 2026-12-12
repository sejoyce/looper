import { computeTraceLines } from '../src/lib/traceLines.js'
const nodes = new Map([[1,{lat:0,lon:0}],[2,{lat:0,lon:.01}],[3,{lat:0,lon:.02}]])
const mk=(f,t)=>({key:`${f}-${t}`,reverseKey:`${t}-${f}`,from:f,to:t,isTrail:false})
const edges = new Map([['1-2',mk(1,2)],['2-1',mk(2,1)],['2-3',mk(2,3)],['3-2',mk(3,2)]])
const lines = computeTraceLines({nodes,edges},0,0)
if (lines.length!==2) throw new Error('expected 2 undirected lines, got '+lines.length)
if (lines[0].dist>lines[1].dist) throw new Error('not ordered outward')
const big = new Map(); for(let i=0;i<20000;i++){const k=`a${i}`;big.set(k,{key:k,reverseKey:`b${i}`,from:1,to:2})}
if (computeTraceLines({nodes,edges:big},0,0,5000).length!==5000) throw new Error('cap failed')
console.log('PASS trace lines')

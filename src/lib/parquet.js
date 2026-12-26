import { parquetReadObjects, asyncBufferFromBlob } from 'hyparquet';
import { decompress as zstdDecompress } from 'fzstd';

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const TIME_KEYS = ['timestamp','time','date','datetime','ts','t','opentime','closetime'];
const O = ['open','o','openprice'];
const H = ['high','h','highprice'];
const L = ['low','l','lowprice'];
const C = ['close','c','closeprice','last','price'];
const V = ['volume','vol','tickvolume','v','qty','quantity','amount'];
const BID = ['bid','bidprice','bid_price'];
const ASK = ['ask','askprice','ask_price','offer'];

export function isTimeKey(k){ return TIME_KEYS.includes(norm(k)); }
export function findCol(cols, candidates){
  for (const c of cols) if (candidates.includes(norm(c))) return c;
  for (const c of cols) for (const cand of candidates) if (norm(c).includes(cand)) return c;
  return null;
}

export function toUnix(v){
  if (v == null) return null;
  if (v instanceof Date) return Math.floor(v.getTime()/1000);
  if (typeof v === 'bigint') {
    // assume microseconds if huge
    const n = Number(v);
    if (n > 1e15) return Math.floor(n/1e6);
    if (n > 1e12) return Math.floor(n/1e3);
    return n;
  }
  if (typeof v === 'number') {
    if (v > 1e15) return Math.floor(v/1e6);
    if (v > 1e12) return Math.floor(v/1e3);
    return Math.floor(v);
  }
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (!isNaN(t)) return Math.floor(t/1000);
    const n = Number(v);
    if (!isNaN(n)) return toUnix(n);
  }
  return null;
}

export async function readParquetFile(file){
  const buf = await asyncBufferFromBlob(file);
  const rows = await parquetReadObjects({
    file: buf,
    rowFormat: 'object',
    compressors: { ZSTD: (input, outputLength) => zstdDecompress(input) },
  });
  return rows || [];
}

export function detectColumns(rows){
  if (!rows || !rows.length) return { columns: [], timeCol:null, openCol:null, highCol:null, lowCol:null, closeCol:null, volCol:null, bidCol:null, askCol:null };
  const columns = Object.keys(rows[0]);
  return {
    columns,
    timeCol: findCol(columns, TIME_KEYS),
    openCol: findCol(columns, O),
    highCol: findCol(columns, H),
    lowCol: findCol(columns, L),
    closeCol: findCol(columns, C),
    volCol: findCol(columns, V),
    bidCol: findCol(columns, BID),
    askCol: findCol(columns, ASK),
  };
}

export function rowsToTicks(rows, cols){
  const out = [];
  for (const r of rows){
    const t = toUnix(r[cols.timeCol]);
    if (t == null) continue;
    let o,h,l,c,v;
    if (cols.openCol && cols.closeCol){
      o = Number(r[cols.openCol]); h=Number(r[cols.highCol]); l=Number(r[cols.lowCol]); c=Number(r[cols.closeCol]);
    } else if (cols.bidCol && cols.askCol){
      const mid = (Number(r[cols.bidCol]) + Number(r[cols.askCol]))/2;
      o=h=l=c=mid;
    } else if (cols.closeCol){
      c = Number(r[cols.closeCol]); o=h=l=c;
    } else continue;
    v = cols.volCol ? Number(r[cols.volCol]) : 0;
    if (!isFinite(o)||!isFinite(c)) continue;
    out.push({ time:t, open:o, high:h??o, low:l??o, close:c, volume: isFinite(v)?v:0 });
  }
  out.sort((a,b)=>a.time-b.time);
  return out;
}

const TRADE_SIDE_KEYS = ['side','direction','position','type','signal'];
const ENTRY_PRICE_KEYS = ['entry','entryprice','entry_price','openprice','price'];
const EXIT_PRICE_KEYS = ['exit','exitprice','exit_price','closeprice'];
const ENTRY_TIME_KEYS = ['entrytime','entry_time','opentime','starttime','time'];
const EXIT_TIME_KEYS = ['exittime','exit_time','closetime','endtime'];
const PNL_KEYS = ['pnl','profit','profitloss','pl','netpnl'];
const UNITS_KEYS = ['units','qty','quantity','size','amount','volume'];

export function detectTradeColumns(rows){
  if (!rows || !rows.length) return null;
  const columns = Object.keys(rows[0]);
  const sideCol = findCol(columns, TRADE_SIDE_KEYS);
  const entryPriceCol = findCol(columns, ENTRY_PRICE_KEYS);
  const exitPriceCol = findCol(columns, EXIT_PRICE_KEYS);
  const entryTimeCol = findCol(columns, ENTRY_TIME_KEYS);
  const exitTimeCol = findCol(columns, EXIT_TIME_KEYS);
  const pnlCol = findCol(columns, PNL_KEYS);
  const unitsCol = findCol(columns, UNITS_KEYS);
  // require at least side + entry + exit or pnl
  if (!sideCol) return null;
  if (!entryPriceCol && !exitPriceCol && !pnlCol) return null;
  return { columns, sideCol, entryPriceCol, exitPriceCol, entryTimeCol, exitTimeCol, pnlCol, unitsCol };
}

export function rowsToTrades(rows, cols){
  const out = [];
  for (const r of rows){
    const sideRaw = String(r[cols.sideCol] ?? '').toLowerCase();
    let side = 'long';
    if (sideRaw.includes('short') || sideRaw.includes('sell') || sideRaw === 's' || sideRaw === '-1') side = 'short';
    if (sideRaw.includes('long') || sideRaw.includes('buy') || sideRaw === 'l' || sideRaw === '1') side = 'long';
    const entryPrice = cols.entryPriceCol ? Number(r[cols.entryPriceCol]) : null;
    const exitPrice = cols.exitPriceCol ? Number(r[cols.exitPriceCol]) : null;
    const entryTime = cols.entryTimeCol ? toUnix(r[cols.entryTimeCol]) : null;
    const exitTime = cols.exitTimeCol ? toUnix(r[cols.exitTimeCol]) : null;
    const pnl = cols.pnlCol ? Number(r[cols.pnlCol]) : null;
    const units = cols.unitsCol ? Number(r[cols.unitsCol]) : null;
    if (entryPrice == null && exitPrice == null && pnl == null) continue;
    out.push({ side, entryPrice, exitPrice, entryTime, exitTime, pnl, units });
  }
  return out;
}

export function resampleBars(bars, minutes){
  if (!bars.length) return [];
  const sec = minutes*60;
  const groups = new Map();
  for (const b of bars){
    const bucket = Math.floor(b.time/sec)*sec;
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket).push(b);
  }
  const out = [];
  for (const [t, arr] of [...groups.entries()].sort((a,b)=>a[0]-b[0])){
    out.push({
      time: t,
      open: arr[0].open,
      high: Math.max(...arr.map(x=>x.high)),
      low: Math.min(...arr.map(x=>x.low)),
      close: arr[arr.length-1].close,
      volume: arr.reduce((s,x)=>s+(x.volume||0),0),
    });
  }
  return out;
}

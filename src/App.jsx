import { useEffect, useRef, useState, useMemo } from 'react';
import { createChart, CandlestickSeries, HistogramSeries, ColorType, createSeriesMarkers } from 'lightweight-charts';
import { readParquetFile, detectColumns, rowsToTicks, detectTradeColumns, rowsToTrades, resampleBars } from './lib/parquet.js';
import './index.css';

const TIMEFRAMES = [
  { label: '1m', minutes: 1 },
  { label: '5m', minutes: 5 },
  { label: '15m', minutes: 15 },
  { label: '30m', minutes: 30 },
  { label: '1h', minutes: 60 },
  { label: '4h', minutes: 240 },
  { label: '1D', minutes: 1440 },
  { label: '1W', minutes: 10080 },
];

export default function App() {
  const chartRef = useRef(null);
  const containerRef = useRef(null);
  const candleRef = useRef(null);
  const volumeRef = useRef(null);
  const markersRef = useRef(null);
  const [marketRows, setMarketRows] = useState([]);
  const [tradeRows, setTradeRows] = useState([]);
  const [timeframe, setTimeframe] = useState(5);
  const [status, setStatus] = useState('Load a Parquet file to begin');
  const [colsInfo, setColsInfo] = useState(null);
  const [tradeColsInfo, setTradeColsInfo] = useState(null);
  const [fileName, setFileName] = useState('');

  const baseBars = marketRows;

  const bars = useMemo(() => {
    if (!baseBars.length) return [];
    return resampleBars(baseBars, timeframe);
  }, [baseBars, timeframe]);

  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      layout: { background: { type: ColorType.Solid, color: '#131722' }, textColor: '#d1d4dc' },
      grid: { vertLines: { color: '#1e222d' }, horzLines: { color: '#1e222d' } },
      crosshair: { mode: 1 },
      rightPriceScale: { borderColor: '#363a45' },
      timeScale: { borderColor: '#363a45', timeVisible: true, secondsVisible: false },
      width: containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
    });
    const candle = chart.addSeries(CandlestickSeries, {
      upColor: '#26a69a', downColor: '#ef5350', borderVisible: false,
      wickUpColor: '#26a69a', wickDownColor: '#ef5350',
    });
    const volume = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
    });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    chartRef.current = chart;
    candleRef.current = candle;
    volumeRef.current = volume;
    markersRef.current = createSeriesMarkers(candle, []);

    const ro = new ResizeObserver(() => {
      chart.applyOptions({ width: containerRef.current.clientWidth, height: containerRef.current.clientHeight });
    });
    ro.observe(containerRef.current);
    return () => { ro.disconnect(); chart.remove(); };
  }, []);

  useEffect(() => {
    const candle = candleRef.current;
    const volume = volumeRef.current;
    const chart = chartRef.current;
    if (!candle || !volume) return;
    if (!bars.length) {
      candle.setData([]);
      volume.setData([]);
      return;
    }
    const cData = bars.map(b => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close }));
    const vData = bars.map(b => ({ time: b.time, value: b.volume || 0, color: b.close >= b.open ? 'rgba(38,166,154,0.5)' : 'rgba(239,83,80,0.5)' }));
    candle.setData(cData);
    volume.setData(vData);

    // Snap marker times to the nearest available bar time so markers always render
    // even when the selected timeframe differs from the trade timestamps.
    const barTimes = bars.map(b => b.time);
    const snap = (t) => {
      if (!barTimes.length) return t;
      // binary search for nearest
      let lo = 0, hi = barTimes.length - 1;
      if (t <= barTimes[0]) return barTimes[0];
      if (t >= barTimes[hi]) return barTimes[hi];
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (barTimes[mid] <= t) lo = mid; else hi = mid;
      }
      return (t - barTimes[lo] <= barTimes[hi] - t) ? barTimes[lo] : barTimes[hi];
    };
    const markers = [];
    for (const tr of tradeRows) {
      if (tr.entryTime != null) {
        markers.push({
          time: snap(tr.entryTime),
          position: tr.side === 'long' ? 'belowBar' : 'aboveBar',
          color: tr.side === 'long' ? '#26a69a' : '#ef5350',
          shape: tr.side === 'long' ? 'arrowUp' : 'arrowDown',
          text: tr.side.toUpperCase(),
        });
      }
      if (tr.exitTime != null) {
        markers.push({
          time: snap(tr.exitTime),
          position: tr.side === 'long' ? 'aboveBar' : 'belowBar',
          color: '#ff9800',
          shape: 'circle',
          text: 'X',
        });
      }
    }
    // de-dup markers at same time/position to avoid LW charts warnings
    const seen = new Set();
    const uniq = markers.filter(m => {
      const k = m.time + '|' + m.position + '|' + m.text;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    uniq.sort((a,b)=>a.time-b.time);
    if (markersRef.current) markersRef.current.setMarkers(uniq);
    chart.timeScale().fitContent();
  }, [bars, tradeRows]);

  async function handleFile(e){
    const file = e.target.files?.[0];
    if (!file) return;
    setStatus('Reading parquet...');
    setFileName(file.name);
    try {
      const rows = await readParquetFile(file);
      if (!rows.length) { setStatus('No rows found'); return; }
      const cols = detectColumns(rows);
      setColsInfo(cols);
      const ticks = rowsToTicks(rows, cols);
      setMarketRows(ticks);
      const tCols = detectTradeColumns(rows);
      if (tCols) {
        setTradeColsInfo(tCols);
        setTradeRows(rowsToTrades(rows, tCols));
      } else {
        setTradeColsInfo(null);
        setTradeRows([]);
      }
      setStatus(`Loaded ${rows.length.toLocaleString()} rows · ${ticks.length.toLocaleString()} bars/ticks`);
    } catch (err) {
      console.error(err);
      setStatus('Error: ' + (err?.message || err));
    }
  }

  async function handleTradesFile(e){
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const rows = await readParquetFile(file);
      const tCols = detectTradeColumns(rows);
      if (!tCols) { setStatus('No trade columns detected'); return; }
      setTradeColsInfo(tCols);
      setTradeRows(rowsToTrades(rows, tCols));
      setStatus(`Loaded ${rowsToTrades(rows,tCols).length} trades`);
    } catch (err) {
      console.error(err);
      setStatus('Error: ' + (err?.message || err));
    }
  }

  const stats = useMemo(() => {
    if (!bars.length) return null;
    const last = bars[bars.length-1];
    return { o: last.open, h: last.high, l: last.low, c: last.close, v: last.volume, n: bars.length };
  }, [bars]);

  return (
    <div className="app">
      <div className="topbar">
        <div className="logo">BEAM CHARTS</div>
        <label className="file-btn">
          Load Data Parquet
          <input type="file" accept=".parquet" onChange={handleFile} />
        </label>
        <label className="file-btn">
          Load Trades Parquet
          <input type="file" accept=".parquet" onChange={handleTradesFile} />
        </label>
        <div className="tf-group">
          {TIMEFRAMES.map(tf => (
            <button key={tf.label} className={'btn ' + (timeframe===tf.minutes?'active':'')} onClick={()=>setTimeframe(tf.minutes)}>{tf.label}</button>
          ))}
        </div>
        <div style={{marginLeft:'auto', fontSize:12, color:'var(--muted)'}}>{fileName}</div>
      </div>

      <div className="sidebar">
        <div className="icon" title="Cursor">↖</div>
        <div className="icon" title="Trend line">／</div>
        <div className="icon" title="Rectangle">□</div>
        <div className="icon" title="Text">T</div>
        <div className="icon" title="Indicators">ƒ</div>
      </div>

      <div className="chartwrap" ref={containerRef} />

      <div className="rightbar">
        <div className="section">
          <h4>Instrument</h4>
          <div className="kv"><span>Symbol</span><span>XAUUSD</span></div>
          <div className="kv"><span>Timeframe</span><span>{TIMEFRAMES.find(t=>t.minutes===timeframe)?.label}</span></div>
          <div className="kv"><span>Bars</span><span>{bars.length.toLocaleString()}</span></div>
        </div>
        {stats && (
          <div className="section">
            <h4>Last Bar</h4>
            <div className="kv"><span>O</span><span>{stats.o?.toFixed(2)}</span></div>
            <div className="kv"><span>H</span><span>{stats.h?.toFixed(2)}</span></div>
            <div className="kv"><span>L</span><span>{stats.l?.toFixed(2)}</span></div>
            <div className="kv"><span>C</span><span className={stats.c>=stats.o?'green':'red'}>{stats.c?.toFixed(2)}</span></div>
            <div className="kv"><span>V</span><span>{stats.v?.toLocaleString()}</span></div>
          </div>
        )}
        <div className="section">
          <h4>Detected Columns</h4>
          {colsInfo ? (
            <>
              <div className="kv"><span>time</span><span className="badge">{colsInfo.timeCol}</span></div>
              <div className="kv"><span>open</span><span className="badge">{colsInfo.openCol || (colsInfo.bidCol ? 'bid/ask' : '-')}</span></div>
              <div className="kv"><span>high</span><span className="badge">{colsInfo.highCol || '-'}</span></div>
              <div className="kv"><span>low</span><span className="badge">{colsInfo.lowCol || '-'}</span></div>
              <div className="kv"><span>close</span><span className="badge">{colsInfo.closeCol || (colsInfo.askCol ? 'bid/ask' : '-')}</span></div>
              <div className="kv"><span>volume</span><span className="badge">{colsInfo.volCol || '-'}</span></div>
            </>
          ) : <div className="muted">none</div>}
        </div>
        <div className="section">
          <h4>Trades</h4>
          <div className="kv"><span>Count</span><span>{tradeRows.length}</span></div>
          {tradeColsInfo && (
            <>
              <div className="kv"><span>side</span><span className="badge">{tradeColsInfo.sideCol}</span></div>
              <div className="kv"><span>entry</span><span className="badge">{tradeColsInfo.entryPriceCol || '-'}</span></div>
              <div className="kv"><span>exit</span><span className="badge">{tradeColsInfo.exitPriceCol || '-'}</span></div>
              <div className="kv"><span>pnl</span><span className="badge">{tradeColsInfo.pnlCol || '-'}</span></div>
            </>
          )}
        </div>
        <div className="section">
          <h4>Legend</h4>
          <div className="legend"><div className="legend-dot" style={{background:'#26a69a'}}></div>Long entry</div>
          <div className="legend"><div className="legend-dot" style={{background:'#ef5350'}}></div>Short entry</div>
          <div className="legend"><div className="legend-dot" style={{background:'#ff9800'}}></div>Exit</div>
        </div>
      </div>

      <div className="bottombar">
        <span className="status-dot"></span>
        <span>{status}</span>
        <span style={{marginLeft:'auto'}}>TradingView-style · Lightweight Charts</span>
      </div>
    </div>
  );
}

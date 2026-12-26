'use strict';
/**
 * Technical indicators computed from REAL OHLCV candles (v3).
 * Pure functions — same code serves the API, the alert engine and tests.
 * Each returns an array aligned to the input candles (null where undefined).
 */

function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (!values.length) return out;
  const k = 2 / (period + 1);
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  // EMA is only meaningful after ~period bars; null the warmup.
  for (let i = 0; i < Math.min(period - 1, out.length); i++) out[i] = null;
  return out;
}

function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

function macd(closes, fast = 12, slow = 26, signalPeriod = 9) {
  const emaFast = emaRaw(closes, fast);
  const emaSlow = emaRaw(closes, slow);
  const line = closes.map((_, i) => (emaFast[i] != null && emaSlow[i] != null) ? emaFast[i] - emaSlow[i] : null);
  const valid = line.map((v, i) => [v, i]).filter(([v]) => v != null);
  const signalRaw = emaRaw(valid.map(([v]) => v), signalPeriod);
  const signal = new Array(closes.length).fill(null);
  valid.forEach(([, idx], j) => { signal[idx] = signalRaw[j]; });
  const histogram = line.map((v, i) => (v != null && signal[i] != null) ? v - signal[i] : null);
  return { macd: line, signal, histogram };
}
function emaRaw(values, period) {
  const out = new Array(values.length).fill(null);
  if (!values.length) return out;
  const k = 2 / (period + 1);
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < values.length; i++) { prev = values[i] * k + prev * (1 - k); out[i] = prev; }
  return out;
}

function bollinger(closes, period = 20, mult = 2) {
  const mid = sma(closes, period);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    const slice = closes.slice(i - period + 1, i + 1);
    const mean = mid[i];
    const sd = Math.sqrt(slice.reduce((a, v) => a + (v - mean) ** 2, 0) / period);
    upper[i] = mean + mult * sd;
    lower[i] = mean - mult * sd;
  }
  return { mid, upper, lower };
}

function vwap(candles) {
  const out = new Array(candles.length).fill(null);
  let cumPV = 0, cumV = 0;
  candles.forEach((c, i) => {
    const vol = c.volume || 0;
    if (!vol) { out[i] = out[i - 1] ?? null; return; }
    const typical = (c.high + c.low + c.close) / 3;
    cumPV += typical * vol; cumV += vol;
    out[i] = cumV ? cumPV / cumV : null;
  });
  return out;
}

function atr(candles, period = 14) {
  const out = new Array(candles.length).fill(null);
  if (candles.length <= period) return out;
  const trs = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const pc = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
  });
  let prev = trs.slice(1, period + 1).reduce((a, b) => a + b, 0) / period;
  out[period] = prev;
  for (let i = period + 1; i < candles.length; i++) {
    prev = (prev * (period - 1) + trs[i]) / period;
    out[i] = prev;
  }
  return out;
}

function stochastic(candles, period = 14, smooth = 3) {
  const rawK = new Array(candles.length).fill(null);
  for (let i = period - 1; i < candles.length; i++) {
    const slice = candles.slice(i - period + 1, i + 1);
    const hi = Math.max(...slice.map(c => c.high));
    const lo = Math.min(...slice.map(c => c.low));
    rawK[i] = hi > lo ? ((candles[i].close - lo) / (hi - lo)) * 100 : 50;
  }
  const k = sma(rawK.map(v => v ?? 50), smooth).map((v, i) => (rawK[i] == null ? null : v));
  const d = sma(k.map(v => v ?? 50), smooth).map((v, i) => (k[i] == null ? null : v));
  return { k, d };
}

function ichimoku(candles) {
  const n = candles.length;
  const tenkan = new Array(n).fill(null), kijun = new Array(n).fill(null);
  const spanA = new Array(n).fill(null), spanB = new Array(n).fill(null);
  const mid = (slice) => (Math.max(...slice.map(c => c.high)) + Math.min(...slice.map(c => c.low))) / 2;
  for (let i = 0; i < n; i++) {
    if (i >= 8) tenkan[i] = mid(candles.slice(i - 8, i + 1));
    if (i >= 25) kijun[i] = mid(candles.slice(i - 25, i + 1));
    if (tenkan[i] != null && kijun[i] != null && i + 26 < n) spanA[i + 26] = (tenkan[i] + kijun[i]) / 2;
    if (i >= 51 && i + 26 < n) spanB[i + 26] = mid(candles.slice(i - 51, i + 1));
  }
  return { tenkan, kijun, spanA, spanB };
}

/** Visible-range volume profile: bucket closes by price, sum volume (#6). */
function volumeProfile(candles, buckets = 16) {
  const withVol = candles.filter(c => c.volume > 0);
  if (!withVol.length) return [];
  const lo = Math.min(...withVol.map(c => c.low));
  const hi = Math.max(...withVol.map(c => c.high));
  if (!(hi > lo)) return [];
  const step = (hi - lo) / buckets;
  const out = Array.from({ length: buckets }, (_, i) => ({ priceLow: lo + i * step, priceHigh: lo + (i + 1) * step, volume: 0 }));
  for (const c of withVol) {
    const idx = Math.min(buckets - 1, Math.floor((c.close - lo) / step));
    out[idx].volume += c.volume;
  }
  const max = Math.max(...out.map(b => b.volume));
  out.forEach(b => { b.pctOfMax = max ? (b.volume / max) * 100 : 0; });
  return out;
}

/** Full indicator bundle aligned to candles (candles may lack volume). */
function bundle(candles) {
  const closes = candles.map(c => c.close);
  const withVol = candles.map(c => ({ ...c, volume: c.volume ?? 0 }));
  return {
    sma10: sma(closes, 10), sma20: sma(closes, 20), sma50: sma(closes, 50), sma200: sma(closes, 200),
    ema8: ema(closes, 8), ema21: ema(closes, 21), ema50: ema(closes, 50), ema200: ema(closes, 200),
    rsi14: rsi(closes, 14),
    macd: macd(closes),
    bollinger: bollinger(closes),
    vwap: vwap(withVol),
    atr14: atr(candles, 14),
    stochastic: stochastic(candles),
    ichimoku: ichimoku(candles),
    volumeProfile: volumeProfile(withVol),
  };
}

module.exports = { sma, ema, rsi, macd, bollinger, vwap, atr, stochastic, ichimoku, volumeProfile, bundle };

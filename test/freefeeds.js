'use strict';
/**
 * Free data stack (v4) — direct parser/config tests against FIXTURES.
 * Coinbase/Kraken fixtures are real payloads captured from the public APIs
 * on 2026-12-26. Alpaca/FRED are keyed APIs with no key in this environment,
 * so their fixtures are realistic samples in the documented response shapes
 * (labelled as such in each fixture file) — they test the parsers, never a
 * live result. Run directly or via npm run smoke (smoke.js invokes it).
 */
const fs = require('fs');
const path = require('path');

// Isolate config: no keys for the no-key assertions, regardless of shell env.
for (const k of ['ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'APCA_API_KEY_ID', 'APCA_API_SECRET_KEY', 'COINGECKO_API_KEY', 'FRED_API_KEY']) delete process.env[k];

const ff = require('../server/freefeeds');
const fx = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

let passed = 0, failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name} ${extra}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
};

(async () => {
  console.log('Free data stack — fixture parser/config test');
  try {
    /* ---- Coinbase mapping + parsers (real captured payloads) ---- */
    const products = [
      { id: 'BTC-USD', base_currency: 'BTC', quote_currency: 'USD', status: 'online', trading_disabled: false },
      { id: 'SHIB-USD', base_currency: 'SHIB', quote_currency: 'USD', status: 'online', trading_disabled: false },
      { id: 'ETH-USDT', base_currency: 'ETH', quote_currency: 'USDT', status: 'online', trading_disabled: false },
      { id: 'XYZ-USD', base_currency: 'XYZ', quote_currency: 'USD', status: 'delisted', trading_disabled: true },
    ];
    const cbMap = ff.buildCoinbaseMap(products);
    ok('Coinbase map: BTC + SHIB listed as USD products', cbMap.get('BTC') === 'BTC-USD' && cbMap.get('SHIB') === 'SHIB-USD');
    ok('Coinbase map: non-USD quote + delisted products excluded (fall through to next source)', !cbMap.has('ETH') && !cbMap.has('XYZ') && cbMap.get('PEPE') === undefined);

    const btcStats = fx('coinbase-stats-btc.json');
    const btcQ = ff.parseCoinbaseStats('BTC', btcStats, 'Bitcoin');
    ok('Coinbase stats parser: price = last, source labelled', btcQ.price === Number(btcStats.last) && btcQ.source === 'Coinbase Exchange', `(${btcQ.price})`);
    ok('Coinbase stats parser: pct24h derived from open', Math.abs(btcQ.pct24h - ((btcQ.price - Number(btcStats.open)) / Number(btcStats.open)) * 100) < 1e-9);
    ok('Coinbase stats parser: garbage payload -> null, never a fake price', ff.parseCoinbaseStats('BTC', { last: 'n/a' }) === null);

    const candles = ff.parseCoinbaseCandles(fx('coinbase-candles-btc.json'));
    ok('Coinbase candles parser: 10 rows, ascending, closes mapped', candles.prices.length === 10 && candles.prices[0].t < candles.prices[9].t && candles.candles[9].close > 0,
      `(first close ${candles.prices[0].price}, last close ${candles.prices[9].price})`);

    /* ---- Kraken mapping + parser (real captured payloads) ---- */
    const krMap = ff.buildKrakenMap(fx('kraken-assetpairs.json').result);
    ok('Kraken map: XBT->BTC (XXBTZUSD), XDG->DOGE (XDGUSD), ETH + SHIB mapped',
      krMap.get('BTC') === 'XXBTZUSD' && krMap.get('DOGE') === 'XDGUSD' && krMap.get('ETH') === 'XETHZUSD' && krMap.get('SHIB') === 'SHIBUSD',
      `(${[...krMap.entries()].map(([a, b]) => a + '=' + b).join(', ')})`);
    const krTicker = fx('kraken-ticker.json').result;
    const shibK = ff.parseKrakenTicker('SHIB', krTicker[krMap.get('SHIB')], 'Shiba Inu');
    ok('Kraken ticker parser: SHIB last price + source labelled', shibK.price === Number(krTicker[krMap.get('SHIB')].c[0]) && shibK.source === 'Kraken', `(${shibK.price})`);
    ok('Kraken ticker parser: missing pair row -> null', ff.parseKrakenTicker('SHIB', undefined) === null);

    /* ---- Alpaca config states + parsers (fixture shapes) ---- */
    ok('Alpaca: no keys -> not configured, keys null (clean inactive state)', ff.alpacaConfigured() === false && ff.alpacaKeys() === null);
    process.env.ALPACA_API_KEY_ID = 'fixture-id'; process.env.ALPACA_API_SECRET_KEY = 'fixture-secret';
    ok('Alpaca: ALPACA_* env names accepted', ff.alpacaConfigured() === true && ff.alpacaKeys().id === 'fixture-id');
    delete process.env.ALPACA_API_KEY_ID; delete process.env.ALPACA_API_SECRET_KEY;
    process.env.APCA_API_KEY_ID = 'fixture-id-2'; process.env.APCA_API_SECRET_KEY = 'fixture-secret-2';
    ok('Alpaca: APCA_* env names accepted too', ff.alpacaConfigured() === true && ff.alpacaKeys().id === 'fixture-id-2');
    delete process.env.APCA_API_KEY_ID; delete process.env.APCA_API_SECRET_KEY;
    ok('Alpaca: keys removed -> inactive again', ff.alpacaConfigured() === false);

    const snap = ff.parseAlpacaSnapshot('SOFI', fx('alpaca-snapshot-sofi.json'), 'SoFi Technologies');
    ok('Alpaca snapshot parser: latest trade price + IEX source label', snap.price === 13.36 && snap.source === 'Alpaca (IEX)', `(${snap.price})`);
    ok('Alpaca snapshot parser: pct24h vs prev daily close', Math.abs(snap.pct24h - ((13.36 - 13.21) / 13.21) * 100) < 1e-9, `(${snap.pct24h.toFixed(3)}%)`);
    const bars = ff.parseAlpacaBars(fx('alpaca-bars-sofi.json'));
    ok('Alpaca bars parser: 3 candles, closes in order', bars.candles.length === 3 && bars.candles.map(c => c.close).join(',') === '13.02,13.21,13.36');
    const aCrypto = ff.parseAlpacaCryptoTrade('BTC', fx('alpaca-crypto-trades.json'));
    ok('Alpaca crypto parser: BTC/USD latest trade', aCrypto.price === 49310.5 && aCrypto.source === 'Alpaca');

    /* ---- CoinGecko key + FRED states ---- */
    ok('CoinGecko: no key -> null (anonymous mode)', ff.coingeckoKey() === null);
    process.env.COINGECKO_API_KEY = 'fixture-cg-key';
    ok('CoinGecko: COINGECKO_API_KEY picked up for the demo header', ff.coingeckoKey() === 'fixture-cg-key');
    delete process.env.COINGECKO_API_KEY;

    const fredParsed = ff.parseFredObservations(fx('fred-observations-unrate.json'));
    ok("FRED parser: skips '.' missing observation, takes latest real value", fredParsed.value === 4.2 && fredParsed.date === '2026-11-01', JSON.stringify(fredParsed));
    const fredOff = await ff.fredIndicators();
    ok('FRED: no key -> honest not-configured state naming the free key', fredOff.available === false && fredOff.configured === false && /FRED_API_KEY/.test(fredOff.reason));

    /* ---- Freshness-centre config health ---- */
    const sync = ff.syncConfigHealth({ coingecko: {} });
    ok('syncConfigHealth: alpaca + fred show not-configured notes', sync.alpaca.configured === false && /free keys/i.test(sync.alpaca.note) && sync.fred.configured === false);
    ok('health entries exist per new feed', ['coinbase', 'kraken', 'alpaca', 'fred'].every(k => k in ff.health));
  } catch (e) {
    failed++;
    console.log('  ✗ fatal:', e.message);
  }
  console.log(`Free-feeds: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

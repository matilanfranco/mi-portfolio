// Novedades del mercado: cuánto se movió cada acción de una lista en el día, en 3 días y en la semana (5 ruedas),
// desde Yahoo Finance (API no oficial, sin clave ni créditos). La app manda la lista; la respuesta queda 15 minutos
// en la caché de Vercel, así que abrir la app varias veces no vuelve a pedirle todo a Yahoo.
// Responde {status, quotes:[{s, name, price, d1, d3, d5}]} con las variaciones en %.
const MAX = 100;

async function one(symbol) {
  // en Yahoo los tickers con punto van con guion (BRK.B → BRK-B)
  const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol.replace(/\./g, "-")) +
    "?range=1mo&interval=1d";
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) throw new Error("Yahoo respondió " + r.status);
  const j = await r.json();
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error("sin datos");
  const m = res.meta || {};
  const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const closes = (q.close || []).filter(function (c) { return c != null && c > 0; });
  const price = m.regularMarketPrice > 0 ? m.regularMarketPrice : closes[closes.length - 1];
  if (!(price > 0) || closes.length < 2) throw new Error("sin datos");
  // la última vela es la rueda más reciente (la de hoy, si el mercado ya abrió): se toma con el precio de ahora
  closes[closes.length - 1] = price;
  const n = closes.length;
  function ch(k) { return n > k ? (price / closes[n - 1 - k] - 1) * 100 : null; }
  return { s: symbol, name: m.shortName || m.longName || null, price: price, d1: ch(1), d3: ch(3), d5: ch(5) };
}

module.exports = async function (req, res) {
  const list = String((req.query || {}).symbols || "").toUpperCase().split(",")
    .map(function (s) { return s.trim(); })
    .filter(function (s, i, a) { return /^[A-Z0-9.\-]{1,12}$/.test(s) && a.indexOf(s) === i; })
    .slice(0, MAX);
  if (!list.length) { res.status(400).json({ status: "error", message: "lista vacía" }); return; }
  const quotes = [], failed = [];
  // de a 10 por vez, para no recibir un "demasiados pedidos" de Yahoo
  for (let i = 0; i < list.length; i += 10) {
    const part = await Promise.all(list.slice(i, i + 10).map(function (s) {
      return one(s).catch(function () { failed.push(s); return null; });
    }));
    part.forEach(function (x) { if (x) quotes.push(x); });
  }
  if (!quotes.length) { res.status(502).json({ status: "error", message: "Yahoo no respondió", failed: failed }); return; }
  res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=1800");
  res.status(200).json({ status: "ok", quotes: quotes, failed: failed });
};

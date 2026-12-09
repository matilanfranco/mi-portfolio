// Precios de acciones y ETF de EE.UU. a toda hora, desde Yahoo Finance (API no oficial, sin clave ni créditos).
// Como eToro: price es lo último que se operó, también antes de la apertura (desde las 4:00 de Nueva York) y después
// del cierre (hasta las 20:00), y mueve el valor de la posición; la ganancia del día es solo la de la rueda normal:
// reg (el precio de la rueda, o su cierre) contra prev (el cierre oficial de la rueda anterior).
// Desde las 20:00 (mercado nocturno y antes de la apertura) eToro ya cuenta el día siguiente: prev es el último cierre
// de la rueda y reg va vacío. Responde {status, quotes:[{s, price, reg, prev, session, type}]}; session: "regular",
// "pre", "post", "overnight" o "closed";
// type: "ETF" o "EQUITY" (acción), para separarlos en el reparto.
const MAX = 100;

function yahoo(symbol, q) {
  // en Yahoo los tickers con punto van con guion (BRK.B → BRK-B)
  return fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol.replace(/\./g, "-")) + q,
    { headers: { "User-Agent": "Mozilla/5.0" } }).then(function (r) {
    if (!r.ok) throw new Error("Yahoo respondió " + r.status);
    return r.json();
  }).then(function (j) {
    const res = j && j.chart && j.chart.result && j.chart.result[0];
    if (!res) throw new Error("sin datos");
    return res;
  });
}
function candles(res) {
  const t = res.timestamp || [], c = (res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close) || [];
  const out = [];
  for (let i = 0; i < t.length; i++) if (c[i] != null && c[i] > 0) out.push({ t: t[i], c: c[i] });
  return out;
}

async function one(symbol) {
  // velas de 5 minutos con pre y post market (lo último operado) y velas diarias (los cierres oficiales)
  const [intra, daily] = await Promise.all([
    yahoo(symbol, "?range=5d&interval=5m&includePrePost=true"),
    yahoo(symbol, "?range=10d&interval=1d"),
  ]);
  const m = intra.meta || {}, now = Date.now() / 1000;
  const per = m.currentTradingPeriod || {}, rp = per.regular || {}, pre = per.pre || {}, post = per.post || {};
  const off = rp.gmtoffset != null ? rp.gmtoffset : -14400;
  function day(ts) { return new Date((ts + off) * 1000).toISOString().slice(0, 10); }
  const ic = candles(intra), last = ic[ic.length - 1];
  let session = "closed";
  if (now >= rp.start && now < rp.end) session = "regular";
  else if (now >= pre.start && now < pre.end) session = "pre";
  else if (now >= post.start && now < post.end) session = "post";
  // mercado nocturno (desde dic. 2026 Nasdaq y NYSE Arca operan 23/5): de 20:00 a 4:00 de Nueva York, de domingo
  // a la noche hasta el viernes de madrugada. Yahoo no da velas de ese horario, pero sí fulldayPrice, que es el último
  // precio contando lo operado de noche (coincide con eToro).
  const et = new Date((now + off) * 1000), wd = et.getUTCDay(), hr = et.getUTCHours();
  if (session === "closed" && ((hr >= 20 && wd >= 0 && wd <= 4) || (hr < 4 && wd >= 1 && wd <= 5))) session = "overnight";
  // en la rueda normal manda el precio en vivo de Yahoo; fuera de ella, la última vela operada
  const reg = m.regularMarketPrice, regAt = m.regularMarketTime || 0;
  let price = reg;
  if (session !== "regular" && last && last.t > regAt) price = last.c;
  if (session === "overnight" && m.fulldayPrice > 0) price = m.fulldayPrice;
  if (!(price > 0) || !(reg > 0)) throw new Error("sin datos");
  // como eToro: desde las 20:00 (nocturno y antes de la apertura) ya cuenta el día siguiente, y la ganancia del día
  // es el precio contra el último cierre de la rueda; no hay "fuera de horario" aparte
  if (session === "overnight" || session === "pre")
    return { s: symbol, price: price, reg: null, prev: reg, session: session, type: m.instrumentType || null };
  // cierre oficial anterior: la última vela diaria de un día anterior al de la rueda de reg
  const ref = day(regAt), dc = candles(daily);
  let prev = null;
  for (let i = dc.length - 1; i >= 0; i--) if (day(dc[i].t) < ref) { prev = dc[i].c; break; }
  return { s: symbol, price: price, reg: reg, prev: prev, session: session, type: m.instrumentType || null };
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
  // un minuto en la caché de Vercel: los precios cambian a cada rato
  res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
  res.status(200).json({ status: "ok", quotes: quotes, failed: failed });
};

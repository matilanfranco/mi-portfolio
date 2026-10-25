// Dividendos de una acción o ETF de EE.UU. desde Yahoo Finance (API no oficial, sin clave ni créditos).
// La app no puede pedírselos directo a Yahoo (no acepta pedidos desde páginas web), por eso pasa por esta función de Vercel.
// Responde con el formato que ya usa la app: {status, dividends:[{ex_date, amount}]}.
module.exports = async function (req, res) {
  const q = req.query || {};
  const symbol = String(q.symbol || "").toUpperCase();
  const from = String(q.start_date || "");
  if (!/^[A-Z0-9.\-]{1,12}$/.test(symbol) || (from && !/^\d{4}-\d{2}-\d{2}$/.test(from))) {
    res.status(400).json({ status: "error", message: "símbolo o fecha inválidos" });
    return;
  }
  const p1 = from ? Math.floor(Date.parse(from + "T00:00:00Z") / 1000) : 0;
  const p2 = Math.floor(Date.now() / 1000);
  // en Yahoo los tickers con punto van con guion (BRK.B → BRK-B)
  const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol.replace(/\./g, "-")) +
    "?period1=" + p1 + "&period2=" + p2 + "&interval=1mo&events=div";
  try {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) throw new Error("Yahoo respondió " + r.status);
    const j = await r.json();
    const result = j && j.chart && j.chart.result && j.chart.result[0];
    if (!result) throw new Error((j && j.chart && j.chart.error && j.chart.error.description) || "sin datos");
    const ev = (result.events && result.events.dividends) || {};
    const dividends = Object.keys(ev)
      .map(function (k) { return { ex_date: new Date(ev[k].date * 1000).toISOString().slice(0, 10), amount: ev[k].amount }; })
      .sort(function (a, b) { return a.ex_date < b.ex_date ? 1 : -1; });
    // la misma consulta se responde desde la caché de Vercel durante 12 horas
    res.setHeader("Cache-Control", "s-maxage=43200, stale-while-revalidate=86400");
    res.status(200).json({ status: "ok", meta: { symbol: symbol }, dividends: dividends });
  } catch (e) {
    res.status(502).json({ status: "error", message: "dividendos no disponibles (" + e.message + ")" });
  }
};

// Análisis de inversión con Claude (Opus 5.5 + búsqueda web).
// La app manda el prompt ya armado con los datos del portfolio; esta función verifica que sea el dueño de la cuenta,
// llama a Claude y devuelve el texto a medida que se escribe, una línea JSON por evento:
//   {"t":"text","v":"..."}  texto nuevo
//   {"t":"search","n":3}    cantidad de búsquedas web hechas hasta ahora
//   {"t":"done", ...}       final: costo, búsquedas, fuentes, modelo, si quedó cortado
//   {"t":"error","v":"..."}
// Variables de entorno en Vercel: ANTHROPIC_API_KEY (clave de la API) y ALLOWED_UIDS (tu ID de Firebase; varios, separados por coma).
const Anthropic = require("@anthropic-ai/sdk").default || require("@anthropic-ai/sdk");

// clave pública de la app web de Firebase (la misma de index.html): sirve para validar la sesión, no da acceso a datos
const FIREBASE_WEB_KEY = "AIzaSyCpQEmyxq9_B_k7hlfrjs5W9CM9P9uP5GM";
// niveles elegibles en Ajustes: modelo, esfuerzo y cantidad de búsquedas web. Precios de lista en USD por millón de tokens
// (caché leída al 10% de la entrada, escrita al 125%); la búsqueda web cuesta US$0,01 cada una.
// Haiku 5.5 no tiene la búsqueda web con filtrado dinámico ni respaldo automático ante rechazos: usa la versión básica.
const TIERS = {
  eco: { model: "claude-haiku-5-5", effort: "medium", searches: 6, search: "web_search_20250305", fallbacks: false,
    price: { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    // Haiku 5.5 cobra más cuando el pedido supera los 100K tokens de entrada
    priceLong: { in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } },
  bal: { model: "claude-sonnet-5-5", effort: "medium", searches: 6, search: "web_search_20260209", fallbacks: true,
    price: { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 } },
  max: { model: "claude-opus-5-5", effort: "high", searches: 10, search: "web_search_20260209", fallbacks: true,
    price: { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 } },
};
const SEARCH_PRICE = 0.01;
// el plan Hobby de Vercel corta la función a los 300 s: se cierra prolijo antes, con lo que haya
const TIME_LIMIT_MS = 280000;

// valida la sesión de Firebase con su API pública y devuelve el ID del usuario
async function userIdFromToken(idToken) {
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FIREBASE_WEB_KEY, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken: idToken }),
  });
  if (!r.ok) return null;
  const j = await r.json();
  return j && j.users && j.users[0] ? j.users[0].localId : null;
}

// costo de una respuesta (una ronda); con precio por tramos, según el tamaño de la entrada de esa ronda
function costOf(u, tier) {
  const searches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  const inTotal = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const P = tier.priceLong && inTotal > 100000 ? tier.priceLong : tier.price;
  return (
    ((u.input_tokens || 0) * P.in + (u.output_tokens || 0) * P.out +
      (u.cache_read_input_tokens || 0) * P.cacheRead + (u.cache_creation_input_tokens || 0) * P.cacheWrite) / 1e6 +
    searches * SEARCH_PRICE
  );
}

module.exports = async function (req, res) {
  if (req.method !== "POST") { res.status(405).json({ status: "error", message: "usá POST" }); return; }
  const allowed = String(process.env.ALLOWED_UIDS || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  if (!process.env.ANTHROPIC_API_KEY || !allowed.length) {
    res.status(500).json({ status: "error", message: "Falta configurar ANTHROPIC_API_KEY o ALLOWED_UIDS en Vercel." });
    return;
  }
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const prompt = String(body.prompt || "");
  const tier = TIERS[body.tier] || TIERS.bal;
  if (!prompt.trim() || prompt.length > 60000) { res.status(400).json({ status: "error", message: "Prompt vacío o demasiado largo." }); return; }
  const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const uid = auth ? await userIdFromToken(auth).catch(function () { return null; }) : null;
  if (!uid || allowed.indexOf(uid) < 0) { res.status(401).json({ status: "error", message: "No autorizado: iniciá sesión con tu cuenta." }); return; }

  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
  function send(o) { res.write(JSON.stringify(o) + "\n"); }

  const client = new Anthropic();
  // el prompt va marcado para caché: así la búsqueda web va guardando en caché lo que lee después de cada resultado,
  // y en cada paso de la investigación lo ya leído se relee al 10% del precio en lugar de pagarse completo
  const messages = [{ role: "user", content: [{ type: "text", text: prompt, cache_control: { type: "ephemeral" } }] }];
  const total = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } };
  const sources = {};
  let searches = 0, model = tier.model, partial = false, stopReason = null, stream = null, cost = 0;
  const timer = setTimeout(function () { partial = true; if (stream) stream.abort(); }, TIME_LIMIT_MS);

  try {
    // la búsqueda web corre del lado de Anthropic; si su ciclo interno llega al límite, la respuesta queda en
    // pause_turn y se retoma reenviando el turno del asistente tal cual
    for (let round = 0; round < 4 && !partial; round++) {
      const params = {
        model: tier.model,
        max_tokens: 32000,
        output_config: { effort: tier.effort },
        tools: [{ type: tier.search, name: "web_search", max_uses: tier.searches }],
        messages: messages,
      };
      // si un filtro de seguridad declina, se reintenta en el modelo que Anthropic recomienda (no existe para Haiku)
      if (tier.fallbacks) { params.betas = ["server-side-fallback-2026-07-01"]; params.fallbacks = "default"; }
      stream = client.beta.messages.stream(params);
      stream.on("streamEvent", function (ev) {
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") send({ t: "text", v: ev.delta.text });
        else if (ev.type === "content_block_start" && ev.content_block.type === "server_tool_use") { searches++; send({ t: "search", n: searches }); }
      });
      let msg;
      try { msg = await stream.finalMessage(); }
      catch (e) { if (partial) break; throw e; }
      model = msg.model || model;
      stopReason = msg.stop_reason;
      const u = msg.usage || {};
      cost += costOf(u, tier);
      ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].forEach(function (k) { total[k] += u[k] || 0; });
      total.server_tool_use.web_search_requests += (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
      (msg.content || []).forEach(function (b) {
        if (b.type === "text" && Array.isArray(b.citations)) b.citations.forEach(function (c) { if (c.url) sources[c.url] = c.title || c.url; });
      });
      if (msg.stop_reason === "refusal") { send({ t: "error", v: "Claude declinó responder" + (msg.stop_details && msg.stop_details.category ? " (" + msg.stop_details.category + ")" : "") + "." }); break; }
      if (msg.stop_reason !== "pause_turn") break;
      messages.push({ role: "assistant", content: msg.content });
    }
  } catch (e) {
    const m = e instanceof Anthropic.AuthenticationError ? "La clave de la API no es válida."
      : e instanceof Anthropic.RateLimitError ? "Límite de uso de la API: probá en unos minutos."
      : e instanceof Anthropic.BadRequestError ? "Pedido rechazado por la API: " + e.message
      : e instanceof Anthropic.APIError ? "Error de la API (" + e.status + "): " + e.message
      : "Error: " + (e && e.message ? e.message : String(e));
    send({ t: "error", v: m });
  } finally {
    clearTimeout(timer);
  }
  send({
    t: "done", model: model, stop: stopReason, partial: partial,
    searches: total.server_tool_use.web_search_requests || searches,
    cost: Math.round(cost * 1000) / 1000,
    usage: total,
    sources: Object.keys(sources).slice(0, 40).map(function (u) { return { url: u, title: sources[u] }; }),
  });
  res.end();
};

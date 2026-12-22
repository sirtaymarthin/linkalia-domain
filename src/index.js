// Todo pasa por aquí (run_worker_first en wrangler.toml): la portada, los vídeos,
// /play-status y el resto de ficheros estáticos.
// Los ficheros estáticos no responden a «Range» y Safari (iPhone, Mac) no
// reproduce un vídeo si no recibe 206: se recorta aquí. Los vídeos pesan
// menos de 1 MB, así que basta con leerlos enteros.
const PLAY_URL = "https://play.google.com/store/apps/details?id=com.linkalia";

// GET /play-status → {"available": true|false}. La portada lo consulta para
// cambiar «Próximamente en Google Play» por el botón de descarga en cuanto la
// app salga a producción, sin tocar la web: mientras no es pública, Play
// responde 404 a su ficha. Se guarda en caché (1 h si ya está, 15 min si no)
// para no preguntar a Play en cada visita.
async function playStatus(request, ctx) {
  const cache = caches.default;
  const key = new Request(new URL("/play-status", request.url).toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  let available = false;
  try {
    const res = await fetch(PLAY_URL + "&hl=es", { method: "GET", redirect: "follow" });
    available = res.status === 200;
  } catch { /* Play no contesta: se sigue mostrando «Próximamente» */ }
  const res = new Response(JSON.stringify({ available, url: PLAY_URL }), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${available ? 3600 : 900}`,
    },
  });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// Portada: en inglés salvo que el navegador esté en español. La elección del
// selector ES/EN (cookie «lang», la pone la propia página) manda sobre el
// idioma del navegador. A los buscadores no se les redirige, para que indexen
// las dos versiones (están enlazadas con hreflang).
const BOTS = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegram|preview/i;

async function home(request, env) {
  const cookie = /(?:^|;\s*)lang=(es|en)/.exec(request.headers.get("Cookie") || "");
  const first = (request.headers.get("Accept-Language") || "").split(",")[0].trim().toLowerCase();
  const isBot = BOTS.test(request.headers.get("User-Agent") || "");
  const lang = cookie ? cookie[1] : (isBot || first.startsWith("es")) ? "es" : "en";
  if (lang === "en") {
    const url = new URL("/en/", request.url);
    url.search = new URL(request.url).search;
    return new Response(null, {
      status: 302,
      headers: { Location: url.toString(), "Cache-Control": "private, no-store", Vary: "Accept-Language, Cookie" },
    });
  }
  const res = await env.ASSETS.fetch(request);
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "private, no-cache");
  headers.set("Vary", "Accept-Language, Cookie");
  return new Response(res.body, { status: res.status, headers });
}

// POST /aviso {email, platform, lang, web} → guarda el correo de quien quiere que
// le avisen cuando Linkalia salga en iOS (lo ve el panel, sección «Avisos de iOS»).
// [web] es un campo oculto: si viene relleno es un robot y se responde «ok» sin
// guardar. Como mucho 100 correos nuevos por hora en total (linkalia.org llega por
// el proxy de Google, que no pasa la IP de quien visita: no se puede limitar por IP).
async function aviso(request, env) {
  const json = (o, status = 200) => new Response(JSON.stringify(o), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  if (request.method !== "POST") return json({ error: "method" }, 405);
  let body;
  try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
  if (body && body.web) return json({ ok: true });
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "bad_email" }, 400);
  const platform = body?.platform === "ios" ? "ios" : "other";
  const lang = typeof body?.lang === "string" ? body.lang.slice(0, 5) : null;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS avisos (email TEXT NOT NULL, platform TEXT NOT NULL, lang TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (email, platform))").run();
  const recent = await env.DB.prepare("SELECT COUNT(*) n FROM avisos WHERE created_at > ?").bind(Date.now() - 3600_000).first();
  if ((recent?.n || 0) >= 100) return json({ error: "rate_limited" }, 429);
  await env.DB.prepare("INSERT INTO avisos (email, platform, lang, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(email, platform) DO NOTHING")
    .bind(email, platform, lang, Date.now()).run();
  return json({ ok: true });
}

// origen.linkalia.org es la entrada interna de Google Cloud Run (linkalia.org se
// sirve desde Google por los bloqueos de LaLiga a IPs de Cloudflare). Si alguien
// llega a ella directamente, que los buscadores no la indexen como una copia; lo
// que pide Google (cabecera x-linkalia-via) sale tal cual hacia linkalia.org.
const ORIGEN = "origen.linkalia.org";

export default {
  async fetch(request, env, ctx) {
    const res = await serve(request, env, ctx);
    if (new URL(request.url).hostname !== ORIGEN || request.headers.get("x-linkalia-via")) return res;
    const out = new Response(res.body, res);
    out.headers.set("X-Robots-Tag", "noindex, nofollow");
    return out;
  },
};

/** Lotería de Navidad (/loteria): el premio de un número según la API pública de
 * El País, que no deja consultarla desde el navegador (sin CORS). Solo números de
 * 5 cifras; respuesta guardada 60 s. Devuelve tal cual su JSON ({error, premio…}). */
async function loteriaElPais(request, ctx) {
  const n = new URL(request.url).searchParams.get("n") || "";
  if (!/^\d{1,5}$/.test(n)) return new Response('{"error":"bad_number"}', { status: 400, headers: { "Content-Type": "application/json" } });
  const cache = caches.default;
  const key = new Request("https://linkalia.org/loteria/elpais?n=" + Number(n));
  const hit = await cache.match(key);
  if (hit) return hit;
  let body = '{"error":"unavailable"}';
  try {
    const r = await fetch("https://api.elpais.com/ws/LoteriaNavidadPremiados?n=" + Number(n), { cf: { cacheTtl: 60 } });
    const t = await r.text();
    const i = t.indexOf("=");
    body = JSON.stringify(JSON.parse(i >= 0 ? t.slice(i + 1) : t));
  } catch (_) {}
  const res = new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function serve(request, env, ctx) {
  {
    const path = new URL(request.url).pathname;
    if (path === "/play-status") return playStatus(request, ctx);
    if (path === "/aviso") return aviso(request, env);
    if (path === "/loteria/elpais") return loteriaElPais(request, ctx);
    if (path === "/" || path === "/index.html") return home(request, env);
    const res = await env.ASSETS.fetch(request);
    const range = request.headers.get("Range");
    const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || res.status !== 200 || (!m[1] && !m[2])) return res;
    const body = await res.arrayBuffer();
    const size = body.byteLength;
    let start, end;
    if (m[1]) { start = +m[1]; end = m[2] ? Math.min(+m[2], size - 1) : size - 1; }
    else { start = Math.max(0, size - +m[2]); end = size - 1; }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
    const headers = new Headers(res.headers);
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    headers.set("Content-Length", String(end - start + 1));
    headers.set("Accept-Ranges", "bytes");
    return new Response(body.slice(start, end + 1), { status: 206, headers });
  }
}

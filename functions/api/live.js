// Resultats en direct CNB (Cloudflare Pages Function + base D1 deja liee sous le nom DB)
//   GET  /api/live?competition=95000  -> dernier releve envoye par le PC du club : { t, comp, ev:[{titre, rows:[...]}] }
//   POST /api/live?competition=95000  (en-tete X-Live-Token) corps JSON du releve
// Pourquoi : LiveFFN refuse les requetes venant des serveurs Cloudflare. Le PC du club, lui, peut lire LiveFFN
// et envoie ici un releve reduit (nageurs CNB seulement) toutes les 30 s.
// Le jeton n'est jamais dans ce fichier (le depot est public) : seule son empreinte SHA-256 l'est.
const TOKEN_SHA256 = "f17e8b0097f90c086dcf5237754288e35d2e10711e5c47ee6b822ab016cba1ea";
const MAX_BODY = 300000; // octets

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Live-Token",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: corsHeaders });

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function onRequest({ request, env }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (!env.DB) return json({ error: "db_not_bound" }, 500);
  const competition = new URL(request.url).searchParams.get("competition") || "";
  if (!/^\d{1,8}$/.test(competition)) return json({ error: "bad_request" }, 400);

  try {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS live_snapshot (competition TEXT PRIMARY KEY, t INTEGER NOT NULL, body TEXT NOT NULL)"
    ).run();

    if (request.method === "GET") {
      const row = await env.DB.prepare("SELECT body FROM live_snapshot WHERE competition = ?").bind(competition).first();
      if (!row) return json({ error: "no_data" }, 404);
      return new Response(row.body, { status: 200, headers: corsHeaders });
    }

    if (request.method === "POST") {
      const token = request.headers.get("X-Live-Token") || "";
      if (!token || (await sha256Hex(token)) !== TOKEN_SHA256) return json({ error: "forbidden" }, 403);
      const text = await request.text();
      if (text.length > MAX_BODY) return json({ error: "too_large" }, 413);
      let data;
      try { data = JSON.parse(text); } catch (e) { return json({ error: "invalid_json" }, 400); }
      if (!data || typeof data !== "object" || !Array.isArray(data.ev)) return json({ error: "invalid_body" }, 400);
      data.t = Date.now();            // l'heure du serveur fait foi
      data.comp = competition;
      await env.DB.prepare(
        "INSERT INTO live_snapshot (competition, t, body) VALUES (?, ?, ?) " +
        "ON CONFLICT(competition) DO UPDATE SET t = excluded.t, body = excluded.body"
      ).bind(competition, data.t, JSON.stringify(data)).run();
      return json({ ok: true, t: data.t });
    }

    return json({ error: "method_not_allowed" }, 405);
  } catch (err) {
    return json({ error: "handler_failed", detail: String(err) }, 500);
  }
}

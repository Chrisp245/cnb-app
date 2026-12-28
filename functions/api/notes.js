// Observations de l'entraineur (page BILANS) - Cloudflare Pages Function + base D1 (binding DB)
//   GET  /api/notes?group=avenirs|benjamins  -> { notes: { "NOM Prenom": "texte", ... } }
//   POST /api/notes?group=...  { nom, texte }   (texte vide = suppression)
// La table est creee toute seule au premier appel. Pas de mot de passe (choix de Chris, 28/12/2026).

const GROUPS = ["avenirs", "benjamins"];
const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers });

export async function onRequest({ request, env }) {
  if (!env.DB) return json({ error: "db_not_bound" }, 500);
  const grp = new URL(request.url).searchParams.get("group");
  if (!GROUPS.includes(grp)) return json({ error: "invalid_group" }, 400);
  try {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS bilan_notes (grp TEXT NOT NULL, nom TEXT NOT NULL, texte TEXT NOT NULL, maj TEXT NOT NULL, PRIMARY KEY (grp, nom))",
    ).run();
    if (request.method === "GET") {
      const { results } = await env.DB.prepare("SELECT nom, texte FROM bilan_notes WHERE grp = ?").bind(grp).all();
      return json({ notes: Object.fromEntries(results.map((r) => [r.nom, r.texte])) });
    }
    if (request.method === "POST") {
      const { nom, texte } = (await request.json().catch(() => null)) || {};
      if (typeof nom !== "string" || !nom || nom.length > 100 || typeof texte !== "string" || texte.length > 5000) {
        return json({ error: "invalid_body" }, 400);
      }
      if (texte.trim() === "") {
        await env.DB.prepare("DELETE FROM bilan_notes WHERE grp = ? AND nom = ?").bind(grp, nom).run();
      } else {
        await env.DB.prepare(
          "INSERT INTO bilan_notes (grp, nom, texte, maj) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(grp, nom) DO UPDATE SET texte = excluded.texte, maj = excluded.maj",
        ).bind(grp, nom, texte, new Date().toISOString()).run();
      }
      return json({ ok: true });
    }
    return json({ error: "method_not_allowed" }, 405);
  } catch (err) {
    return json({ error: "handler_failed", detail: String(err) }, 500);
  }
}

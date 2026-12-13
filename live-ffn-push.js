#!/usr/bin/env node
/*
 * RESULTATS EN DIRECT CNB : lit LiveFFN depuis ce PC toutes les 30 s et envoie les resultats des nageurs du CNB au site
 * (https://club-natation-bourg.pages.dev/api/live). Les parents / coachs les voient dans l'onglet "Resultats" de l'appli.
 *
 * Pourquoi un PC : LiveFFN refuse les requetes venant des serveurs Cloudflare (le relais /api/liveffn ne marche plus),
 * alors qu'un PC normal y a acces.
 *
 * Utilisation : double-cliquer sur LIVE-FFN-LANCER.bat le jour de la competition (laisser la fenetre ouverte).
 *   node live-ffn-push.js --comp 95000 [--interval 30] [--until 20:30]
 * Options de test : --base http://localhost:8099 (faux LiveFFN)  --site http://localhost:8098 (faux site)  --once
 * Le jeton d'envoi est lu dans live-token.txt (meme dossier, jamais publie).
 */
'use strict';
const fs = require('fs'), path = require('path'), https = require('https'), http = require('http');

const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : null; };
const COMP = opt('comp');
if (!COMP || !/^\d{1,8}$/.test(COMP)) { console.log('Usage : node live-ffn-push.js --comp 95000 [--interval 30] [--until 20:30]'); process.exit(1); }
const INTERVAL = Math.max(60, +(opt('interval') || 90)) * 1000;   // pas moins de 60 s : trop de requetes = blocage 403 par LiveFFN
const BASE = (opt('base') || 'https://www.liveffn.com').replace(/\/$/, '');
const SITE = (opt('site') || 'https://club-natation-bourg.pages.dev').replace(/\/$/, '');
const UNTIL = opt('until');                    // HH:MM, heure locale : arret automatique
const ONCE = args.includes('--once');
const CLUB = /BOURG-EN-BRESSE/i;
let TOKEN = opt('token') || '';
if (!TOKEN) { try { TOKEN = fs.readFileSync(path.join(__dirname, 'live-token.txt'), 'utf8').trim(); } catch (e) {} }
TOKEN = TOKEN.replace(/[^0-9a-fA-F]/g, '');   // retire espaces, retours a la ligne et BOM colles par erreur (le jeton est hexadecimal)
if (!TOKEN) { console.log('Jeton introuvable : le fichier live-token.txt doit etre dans le meme dossier que ce script.'); process.exit(1); }

const hhmm = () => new Date().toLocaleTimeString('fr-FR');
const log = m => console.log(`${hhmm()}  ${m}`);

// ---------- HTTP (module standard, aucune dependance) ----------
function request(url, { method = 'GET', headers = {}, body = null, timeout = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url); const lib = u.protocol === 'http:' ? http : https;
    const h = Object.assign({ 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) CNB-live', 'Accept-Language': 'fr-FR,fr;q=0.9' }, headers);
    if (body) h['Content-Length'] = Buffer.byteLength(body);
    const req = lib.request(u, { method, headers: h, timeout }, res => {
      const ch = []; res.on('data', d => ch.push(d)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(ch).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
async function getLive(p) {
  const r = await request(BASE + p);
  if (r.status !== 200) throw new Error('LiveFFN HTTP ' + r.status);
  return r.text;
}

// ---------- lecture des pages LiveFFN (meme structure que maj-ffn-auto.js) ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function clean(s) {
  return s.replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&([a-z]+);/gi, (m, n) => (n in ENT ? ENT[n] : m))
    .replace(/\s+/g, ' ').trim();
}
function parseEpreuve(html) {
  const h = html.replace(/<table[^>]*class="split"[^>]*>[\s\S]*?<\/table>/g, '');   // temps intermediaires
  const rows = []; let titre = '';
  const re = /<td[^>]*class="epreuve"[^>]*>([\s\S]*?)<\/td>|<tr[^>]*class="survol[^"]*"[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = re.exec(h))) {
    if (m[1] !== undefined) { titre = clean(m[1].replace(/<span[\s\S]*?<\/span>/g, '')); continue; }
    const cells = []; const cre = /<td([^>]*)>([\s\S]*?)<\/td>/g; let c;
    while ((c = cre.exec(m[2]))) cells.push({ cls: (c[1].match(/class="([^"]*)"/) || [])[1] || '', txt: clean(c[2]) });
    if (cells.length < 6) continue;
    if (!CLUB.test(cells[4].txt)) continue;
    const temps = cells.find(x => /^temps(_sans_tps_passage)?$/.test(x.cls));
    const pts = cells.find(x => x.cls === 'points');
    const all = cells.map(x => x.txt).join(' ');
    const flag = all.match(/\b(DSQ|DNS|DNF|DISQ\w*|FORFAIT|ABS\w*)\b/i);
    rows.push({
      r: /^\d{1,3}\.?$/.test(cells[0].txt) ? cells[0].txt.replace('.', '') : '',
      n: cells[1].txt, y: cells[2].txt, c: cells[4].txt,
      t: temps ? temps.txt : '', p: pts ? (parseInt(pts.txt, 10) || 0) : 0, f: flag ? flag[1].toUpperCase() : '',
    });
  }
  return { titre, rows };
}

// ---------- un cycle : lire LiveFFN -> envoyer au site ----------
let lastSig = '', lastPush = 0, fails = 0;
async function cycle() {
  const index = await getLive(`/cgi-bin/resultats.php?competition=${COMP}&langue=fra`);
  const eprs = [...new Set([...index.matchAll(/go=epreuve(?:&amp;|&)epreuve=(\d+)/g)].map(x => x[1]))];
  if (!eprs.length) { log('Aucune epreuve listee par LiveFFN pour le moment (competition pas encore ouverte ?).'); }
  const ev = []; let i = 0, bad = 0, blocked = false;
  const worker = async () => {
    while (i < eprs.length) {
      const e = eprs[i++];
      await new Promise(r => setTimeout(r, 400));          // pause entre deux requetes : LiveFFN bloque (403) les lectures trop rapides
      try {
        const { titre, rows } = parseEpreuve(await getLive(`/cgi-bin/resultats.php?competition=${COMP}&langue=fra&go=epreuve&epreuve=${e}`));
        if (rows.length) ev.push({ epr: +e, titre, rows });
      } catch (err) { bad++; if (/403/.test(err.message)) { blocked = true; i = eprs.length; } }
    }
  };
  await Promise.all([worker(), worker()]);
  if (blocked) throw new Error('LiveFFN HTTP 403 (releve incomplet, rien envoye)');
  ev.sort((a, b) => a.epr - b.epr);
  const nrows = ev.reduce((a, x) => a + x.rows.length, 0);
  const sig = JSON.stringify(ev);
  const due = sig !== lastSig || Date.now() - lastPush > 120000;      // envoi si changement, sinon un signe de vie toutes les 2 min
  if (!due) { log(`Rien de nouveau (${nrows} resultats CNB sur ${eprs.length} epreuves).`); return; }
  const body = JSON.stringify({ ev });
  const r = await request(`${SITE}/api/live?competition=${COMP}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Live-Token': TOKEN }, body });
  if (r.status !== 200) throw new Error(`site HTTP ${r.status} ${r.text.slice(0, 120)}`);
  lastSig = sig; lastPush = Date.now();
  log(`Envoye au site : ${nrows} resultats CNB, ${ev.length} epreuves lues sur ${eprs.length}${bad ? ` (${bad} illisibles)` : ''}.`);
}

(async () => {
  log(`Resultats en direct CNB - competition LiveFFN ${COMP} - toutes les ${INTERVAL / 1000} s${UNTIL ? ' - arret a ' + UNTIL : ''}`);
  log('Laisse cette fenetre ouverte pendant la competition. Ctrl+C pour arreter.');
  for (;;) {
    try { await cycle(); fails = 0; }
    catch (err) {
      fails++;
      log(`ERREUR (${fails}) : ${err.message}`);
      if (/site HTTP 403/.test(err.message)) { log('Jeton refuse par le site : verifie live-token.txt.'); }
      if (/LiveFFN HTTP 403/.test(err.message)) { log('LiveFFN bloque temporairement ce PC (403) : pause de 5 minutes.'); await new Promise(r => setTimeout(r, 300000)); }
    }
    if (ONCE) break;
    if (UNTIL) { const [h, m] = UNTIL.split(':').map(Number); const n = new Date(); if (n.getHours() * 60 + n.getMinutes() >= h * 60 + m) { log('Heure d\'arret atteinte.'); break; } }
    await new Promise(r => setTimeout(r, Math.min(INTERVAL * (1 + Math.min(fails, 4)), 180000)));
  }
})();

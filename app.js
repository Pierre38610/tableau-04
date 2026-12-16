/* Tableau 04 : pilotage de la prospection paysagistes (projet 04).
 *
 * Site statique public SANS données : tout est lu dans le dépôt PRIVÉ (API GitHub) avec un jeton gardé sur l'appareil
 * (PC et téléphone de Pierre). Sans jeton, le site n'affiche rien.
 *   suivi/donnees.json  ← écrit par les agents (4 h, 8 h, dimanche) : prospects, fiches, signaux, automatisation, script
 *   suivi/brief.json    ← écrit par l'agent de 8 h (daily.py brief) : brief du jour, onglet « Brief » (plus de mail depuis le 11/12/2026)
 *   suivi/appels.json   ← écrit par CE site : journal des appels (append-only, fusion par id, jamais d'écrasement)
 *   visites en direct   ← Worker suivi-tableau (KV des démos), même jeton
 * La logique etatProspect() est la copie de etat_appels() dans automation/tableau.py (brief de 8 h) : modifier les deux.
 */
"use strict";

const CONFIG = {
  depot: "Pierre38610/paysagistes-automatisation",
  branche: "main",
  donnees: "suivi/donnees.json",
  appels: "suivi/appels.json",
  brief: "suivi/brief.json",
  taches: "suivi/taches.json",
  smsQueue: "suivi/sms_queue.json",
  pilotage: "automation/pilotage.toml",
  visites: "https://suivi-tableau.pierrecassagnettes.workers.dev/visites",
  rafraichir: 120000,
};
const LS = { jeton: "t04_jeton", attente: "t04_attente", donnees: "t04_donnees", journal: "t04_journal", appareil: "t04_appareil", brief: "t04_brief", briefVu: "t04_brief_vu", notifsVu: "t04_notifs_vu", alertesFermees: "t04_alertes_fermees", taches: "t04_taches", tachesAttente: "t04_taches_attente", smsQueue: "t04_sms_queue" };

const RESULTATS = [
  { k: "pas_repondu", l: "Pas répondu", g: "non" },
  { k: "messagerie", l: "Messagerie (message laissé)", g: "non" },
  { k: "barrage", l: "Secrétariat / absent", g: "non" },
  { k: "rappeler", l: "Répondu : rappeler plus tard", g: "oui", date: "obligatoire" },
  { k: "interesse", l: "Répondu : intéressé", g: "oui", date: "option" },
  { k: "rdv", l: "Répondu : RDV pris", g: "oui", date: "obligatoire" },
  { k: "pas_interesse", l: "Répondu : pas intéressé", g: "fin" },
  { k: "ne_plus_contacter", l: "Refus net : ne plus contacter", g: "fin" },
  { k: "mauvais_numero", l: "Mauvais numéro", g: "fin" },
];
const RES = Object.fromEntries(RESULTATS.map((r) => [r.k, r]));
const AUTRES = [
  { k: "sms", l: "SMS envoyé", ic: "💬" },
  { k: "message", l: "Message Facebook / formulaire envoyé", ic: "📨" },
  { k: "mail_cloture", l: "Mail de clôture envoyé", ic: "✉️" },
  { k: "rappel_planifie", l: "Planifier un rappel", ic: "⏰", date: "obligatoire" },
  { k: "rdv_fait", l: "RDV / démo faite", ic: "🤝", date: "option" },
  { k: "signe", l: "Client signé", ic: "🎉" },
  { k: "note", l: "Note", ic: "📝" },
];
const TYPES = Object.fromEntries(AUTRES.map((a) => [a.k, a]));
TYPES.sms_recu = { k: "sms_recu", l: "SMS reçu", ic: "📩" };
TYPES.mail_recu = { k: "mail_recu", l: "Mail reçu", ic: "📩" };
TYPES.alerte_ia = { k: "alerte_ia", l: "Triage IA", ic: "🤖" };
const FINAUX = new Set(["pas_interesse", "ne_plus_contacter", "mauvais_numero"]);
const JOINTS = new Set(["rappeler", "interesse", "rdv", "pas_interesse", "ne_plus_contacter"]);
const AUTO_REPLY_RE = /r[ée]ponse\s+automatique|auto[- ]?reply|out\s+of\s+office|automatic\s+reply|accus[ée]\s+de\s+r[ée]ception|^\s*votre\s+message\s+pour\s|copie\s+de\s+votre\s+message|(nous\s+)?avons\s+bien\s+re[çc]u\s+votre\s+(demande|message|mail|e-?mail|courriel)|votre\s+(demande|message)\s+a\s+bien\s+[ée]t[ée]\s+(re[çc]u|enregistr[ée])|merci\s+(pour|de)\s+votre\s+(message|demande).*reviendrons|ne\s+pas\s+r[ée]pondre|no[- ]?reply|message\s+automatique|en\s+cong[ée]s?|fermeture\s+(annuelle|exceptionnelle)|actuellement\s+absent/i;
function estReponseAuto(r) {
  return Boolean(r && (r.auto || AUTO_REPLY_RE.test(`${r.objet || ""} ${r.extrait || ""}`)));
}
const ETAPES = ["appel1", "appel2", "cloture"];
// Plan à 0 € (09/12/2026) : « appel1 » = message écrit le lendemain du mail (SMS, Facebook ou formulaire), plus de 2e appel.
const ETAPE_L = { appel1: "Message écrit", appel2: "2e contact", cloture: "Mail de clôture", rappel: "Rappel", rdv: "RDV" };
const ETATS = {
  a_appeler: { l: "Message à envoyer", c: "info" },
  en_cours: { l: "Relances en cours", c: "" },
  a_rappeler: { l: "À rappeler", c: "tiede" },
  interesse: { l: "Intéressé", c: "vert" },
  rdv: { l: "RDV", c: "vert" },
  client: { l: "Client 🎉", c: "vert" },
  ferme: { l: "Pas intéressé", c: "rouge" },
  sans_suite: { l: "Sans suite", c: "" },
  programme: { l: "Mail programmé", c: "info" },
  pret: { l: "Démo prête", c: "" },
  stock: { l: "À contacter", c: "" },
  autre: { l: "Autre", c: "" },
};
const OBJECTIONS = ["Pas le moment", "Pas le principe", "Trop cher", "A déjà un outil", "Assez de travail", "Site géré par une agence", "Envoyez un mail"];
const JOURS = ["dim.", "lun.", "mar.", "mer.", "jeu.", "ven.", "sam."];
const JOURS_LONG = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];

const S = {
  jeton: localStorage.getItem(LS.jeton) || "",
  donnees: lireLS(LS.donnees),
  brief: lireLS(LS.brief),
  journal: lireLS(LS.journal) || { version: 1, prospects: {} },
  taches: lireLS(LS.taches) || { version: 1, cochees: {} },
  smsQueue: lireLS(LS.smsQueue),
  sha: null,
  visites: null, // {slug: [{d, e, appareil, ville}]} en direct ; null = indisponible (on prend donnees.json)
  vue: "jour",
  filtre: "contactes",
  vague: "",
  tri: "action",
  recherche: "",
  ouvert: null,
  scriptPour: "",
  notifFiltre: "tout",
  checklistFiltre: "tout",
  avenirHorizon: "14",
  avenirFiltre: "tout",
  sync: { etat: "ok", texte: "", quand: null },
  erreurVisites: "",
  enCours: false,
  saisie: false, // un formulaire de la fiche est en cours de remplissage : la synchro ne le réaffiche pas
};
const COPIES = [];

// ---------------------------------------------------------------------------------------------------------------------
// Outils
// ---------------------------------------------------------------------------------------------------------------------
function lireLS(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } }
function ecrireLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* quota */ } }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function $(sel, root = document) { return root.querySelector(sel); }
function pad(n) { return String(n).padStart(2, "0"); }
function isoDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function isoLocal(d = new Date()) {
  const o = -d.getTimezoneOffset();
  return `${isoDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${o >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(o) / 60))}:${pad(Math.abs(o) % 60)}`;
}
function auj() { return isoDate(new Date()); }
function ajoutJours(iso, n) { const d = new Date(iso + "T12:00"); d.setDate(d.getDate() + n); return isoDate(d); }
function prochainOuvre(iso) { let d = ajoutJours(iso, 1); while ([0, 6].includes(new Date(d + "T12:00").getDay())) d = ajoutJours(d, 1); return d; }
function jourCourt(iso) {
  if (!iso) return "";
  const d = new Date(iso.slice(0, 10) + "T12:00");
  const a = auj();
  if (iso.slice(0, 10) === a) return "aujourd'hui";
  if (iso.slice(0, 10) === ajoutJours(a, 1)) return "demain";
  if (iso.slice(0, 10) === ajoutJours(a, -1)) return "hier";
  return `${JOURS[d.getDay()]} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
}
function quandCourt(d) {
  if (!(d instanceof Date)) d = new Date(d);
  if (isNaN(d)) return "";
  return `${jourCourt(isoDate(d))} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function appareil() {
  let a = localStorage.getItem(LS.appareil);
  if (!a) { a = /iphone|android|mobile/i.test(navigator.userAgent) ? "téléphone" : "PC"; localStorage.setItem(LS.appareil, a); }
  return a;
}
function telUri(tel) {
  let d = String(tel || "").replace(/[^\d+]/g, "");
  if (d.startsWith("0")) d = "+33" + d.slice(1);
  return d;
}
function avecMoi(u) {
  try {
    const x = new URL(u);
    if (/^demo-[a-z0-9-]+\.signalcraftapps\.com$/.test(x.hostname) || /\.pages\.dev$/.test(x.hostname)) x.searchParams.set("moi", "1");
    return x.toString();
  } catch { return u; }
}
function lien(u, txt) { return `<a href="${esc(avecMoi(u))}" target="_blank" rel="noopener noreferrer">${txt}</a>`; }
function toast(t, ms = 2600) {
  const el = $("#toast");
  el.textContent = t;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), ms);
}
function b64VersTexte(b64) {
  const bin = atob(String(b64).replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
function texteVersB64(t) {
  const o = new TextEncoder().encode(t);
  let bin = "";
  for (let i = 0; i < o.length; i += 0x8000) bin += String.fromCharCode.apply(null, o.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---------------------------------------------------------------------------------------------------------------------
// Markdown (fiches, script, journaux) : sous-ensemble suffisant, tout est échappé
// ---------------------------------------------------------------------------------------------------------------------
function inline(s) {
  const toks = [];
  const garde = (h) => `\u0000${toks.push(h) - 1}\u0000`;
  s = String(s ?? "");
  s = s.replace(/`([^`]+)`/g, (_, c) => garde(`<code>${esc(c)}</code>`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => (/^https?:/.test(u) ? garde(lien(u, esc(t))) : t));
  s = s.replace(/https?:\/\/[^\s<>()«»"`]+[^\s<>()«»"`.,;:!?]/g, (u) => garde(lien(u, esc(u))));
  s = esc(s);
  s = s.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  s = s.replace(/(^|[\s(])_([^_\n]+?)_(?=$|[\s).,;:])/g, "$1<i>$2</i>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, n) => toks[n]);
}
function boutonCopier(texte) { return `<button class="bouton petit copier" data-copier="${COPIES.push(texte) - 1}">Copier</button>`; }
function md(src, perso = (x) => x) {
  const L = String(src || "").replace(/\r/g, "").split("\n");
  const out = [];
  let i = 0;
  while (i < L.length) {
    const l = L[i];
    if (/^```/.test(l)) {
      const buf = [];
      i++;
      while (i < L.length && !/^```/.test(L[i])) buf.push(L[i++]);
      i++;
      const t = perso(buf.join("\n"));
      out.push(`<div class="copiable"><pre><code>${esc(t)}</code></pre>${boutonCopier(t)}</div>`);
      continue;
    }
    if (/^\|/.test(l)) {
      const rows = [];
      while (i < L.length && /^\|/.test(L[i])) { if (!/^\|\s*:?-/.test(L[i])) rows.push(L[i].trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim())); i++; }
      const [h, ...b] = rows;
      out.push(`<table><thead><tr>${(h || []).map((c) => `<th>${inline(perso(c))}</th>`).join("")}</tr></thead><tbody>${b.map((r) => `<tr>${r.map((c) => `<td>${inline(perso(c))}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    let m = /^(#{1,6})\s+(.*)/.exec(l);
    if (m) { out.push(`<h4>${inline(perso(m[2]))}</h4>`); i++; continue; }
    if (/^>\s?/.test(l)) {
      const buf = [];
      while (i < L.length && /^>\s?/.test(L[i])) buf.push(L[i++].replace(/^>\s?/, ""));
      const t = perso(buf.join("\n"));
      const brut = t.replace(/\*\*/g, "").replace(/^«\s*|\s*»$/g, "");
      out.push(`<div class="copiable"><blockquote>${inline(t).replace(/\n/g, "<br>")}</blockquote>${boutonCopier(brut)}</div>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(l) || /^\s*\d+\.\s+/.test(l)) {
      const ol = /^\s*\d+\./.test(l);
      const buf = [];
      while (i < L.length && (/^\s*[-*]\s+/.test(L[i]) || /^\s*\d+\.\s+/.test(L[i]))) buf.push(L[i++].replace(/^\s*([-*]|\d+\.)\s+/, ""));
      out.push(`<${ol ? "ol" : "ul"}>${buf.map((x) => `<li>${inline(perso(x))}</li>`).join("")}</${ol ? "ol" : "ul"}>`);
      continue;
    }
    if (!l.trim() || /^---+$/.test(l.trim())) { i++; continue; }
    const buf = [];
    while (i < L.length && L[i].trim() && !/^(```|\||#{1,6}\s|>|\s*[-*]\s+|\s*\d+\.\s+)/.test(L[i])) buf.push(L[i++]);
    if (!buf.length) { buf.push(L[i++]); }
    out.push(`<p>${inline(perso(buf.join(" ")))}</p>`);
  }
  return `<div class="md">${out.join("")}</div>`;
}

// ---------------------------------------------------------------------------------------------------------------------
// GitHub (dépôt privé) et Worker des visites
// ---------------------------------------------------------------------------------------------------------------------
class ErreurAcces extends Error {}

async function gh(chemin, opts = {}, accept = "application/vnd.github+json") {
  const url = `https://api.github.com/repos/${CONFIG.depot}/contents/${chemin}` + (opts.method === "PUT" ? "" : `?ref=${CONFIG.branche}&_=${Date.now()}`);
  const r = await fetch(url, {
    ...opts,
    cache: "no-store",
    headers: { Authorization: `Bearer ${S.jeton}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", ...(opts.headers || {}) },
  });
  if (r.status === 401 || r.status === 403) throw new ErreurAcces(`GitHub ${r.status}`);
  return r;
}
async function lireDonnees() {
  const r = await gh(CONFIG.donnees, {}, "application/vnd.github.raw+json");
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`donnees.json : ${r.status}`);
  return r.json();
}
async function lireBrief() {
  try {
    const r = await gh(CONFIG.brief, {}, "application/vnd.github.raw+json");
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    if (e instanceof ErreurAcces) throw e;
    return null;
  }
}
async function lireSmsQueue() {
  try {
    const r = await gh(CONFIG.smsQueue, {}, "application/vnd.github.raw+json");
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    if (e instanceof ErreurAcces) throw e;
    return null;
  }
}
async function lireFichier(chemin) {
  const r = await gh(chemin);
  if (r.status === 404) return { texte: null, sha: null };
  if (!r.ok) throw new Error(`${chemin} : ${r.status}`);
  const j = await r.json();
  return { texte: b64VersTexte(j.content || ""), sha: j.sha };
}
async function ecrireFichier(chemin, texte, sha, message) {
  const body = { message, content: texteVersB64(texte), branch: CONFIG.branche };
  if (sha) body.sha = sha;
  const r = await gh(chemin, { method: "PUT", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
  if (r.status === 409 || r.status === 422) return { conflit: true };
  if (!r.ok) throw new Error(`écriture ${chemin} : ${r.status}`);
  const j = await r.json();
  return { sha: j.content && j.content.sha };
}
async function lireVisites() {
  try {
    const r = await fetch(CONFIG.visites, { headers: { Authorization: `Bearer ${S.jeton}` }, cache: "no-store" });
    if (!r.ok) throw new Error(`visites ${r.status}`);
    const j = await r.json();
    const res = {};
    for (const e of j.evenements || []) (res[e.slug] ||= []).push({ d: new Date(e.quand), e: e.e, appareil: e.appareil, ville: e.ville });
    for (const k in res) res[k].sort((a, b) => a.d - b.d);
    S.erreurVisites = "";
    return res;
  } catch (e) {
    S.erreurVisites = String(e.message || e);
    return null;
  }
}

// Journal : fusion sans perte (union par id ; une suppression gagne toujours)
function fusion(a, b) {
  const out = { version: 1, prospects: {} };
  for (const src of [a, b]) {
    for (const [cle, evs] of Object.entries((src && src.prospects) || {})) {
      const m = (out.prospects[cle] ||= []);
      for (const e of evs) {
        const i = m.findIndex((x) => x.id === e.id);
        if (i < 0) m.push({ ...e });
        else m[i] = { ...m[i], ...e, supprime: !!(m[i].supprime || e.supprime) };
      }
    }
  }
  for (const k in out.prospects) out.prospects[k].sort((x, y) => (x.quand || "").localeCompare(y.quand || ""));
  return out;
}
function attente() { return lireLS(LS.attente) || []; }
function journalAttente() {
  const j = { version: 1, prospects: {} };
  for (const { cle, ev } of attente()) (j.prospects[cle] ||= []).push(ev);
  return j;
}

async function pousser() {
  const file = attente();
  if (!file.length) return;
  for (let essai = 0; essai < 4; essai++) {
    const { texte, sha } = await lireFichier(CONFIG.appels);
    const distant = texte ? JSON.parse(texte) : { version: 1, prospects: {} };
    const j = fusion(distant, journalAttente());
    j.maj = isoLocal();
    const resume = file.slice(0, 3).map(({ cle, ev }) => `${nomDe(cle)} · ${libelleEv(ev)}`).join(" ; ") + (file.length > 3 ? ` (+${file.length - 3})` : "");
    const r = await ecrireFichier(CONFIG.appels, JSON.stringify(j, null, 1) + "\n", sha, `tableau (${appareil()}) : ${resume}`);
    if (r.conflit) continue;
    const ids = new Set(file.map((x) => x.ev.id));
    ecrireLS(LS.attente, attente().filter((x) => !ids.has(x.ev.id)));
    S.journal = fusion(j, journalAttente());
    S.sha = r.sha;
    ecrireLS(LS.journal, S.journal);
    return;
  }
  throw new Error("conflit d'écriture répété");
}

function tachesAttente() { return lireLS(LS.tachesAttente) || {}; }
function fusionTaches(a, b) {
  const out = { version: 1, cochees: {} };
  for (const src of [a, b]) {
    for (const [id, ent] of Object.entries((src && src.cochees) || {})) {
      if (!ent) continue;
      const cur = out.cochees[id];
      if (!cur || (ent.quand || "") >= (cur.quand || "")) out.cochees[id] = { ...ent };
    }
  }
  return out;
}
async function pousserTaches() {
  const file = tachesAttente();
  const ids = Object.keys(file);
  if (!ids.length) return;
  for (let essai = 0; essai < 4; essai++) {
    const { texte, sha } = await lireFichier(CONFIG.taches);
    const distant = texte ? JSON.parse(texte) : { version: 1, cochees: {} };
    const t = fusionTaches(distant, { version: 1, cochees: file });
    t.maj = isoLocal();
    const resume = ids.slice(0, 3).map((k) => `${k.split(":").slice(1).join(":")} (${file[k].fait ? "fait" : "à faire"})`).join(" ; ") + (ids.length > 3 ? ` (+${ids.length - 3})` : "");
    const r = await ecrireFichier(CONFIG.taches, JSON.stringify(t, null, 1) + "\n", sha, `tâches (${appareil()}) : ${resume}`);
    if (r.conflit) continue;
    const reste = tachesAttente();
    for (const k of ids) {
      if (reste[k] && reste[k].quand === file[k].quand) delete reste[k];
    }
    ecrireLS(LS.tachesAttente, reste);
    S.taches = fusionTaches(t, { version: 1, cochees: reste });
    ecrireLS(LS.taches, S.taches);
    return;
  }
  throw new Error("conflit d'écriture tâches répété");
}
async function basculerTache(id, fait, label = "") {
  const f = tachesAttente();
  f[id] = { fait: Boolean(fait), quand: isoLocal(), par: appareil() };
  ecrireLS(LS.tachesAttente, f);
  S.taches = fusionTaches(S.taches, { version: 1, cochees: f });
  ecrireLS(LS.taches, S.taches);
  rendre();
  await synchroniser(true);
  const txt = Object.keys(tachesAttente()).length ? "Enregistré sur l'appareil" : (fait ? `Coché : ${label || id} ✓` : "Décoché ✓");
  toast(txt);
}

async function synchroniser(silencieux = false) {
  if (!S.jeton || S.enCours) return;
  S.enCours = true;
  etatSync("attente", "Synchronisation…");
  try {
    await pousser();
    await pousserTaches();
    const [d, jf, tf, v, pt, br, sq] = await Promise.all([
      lireDonnees(),
      lireFichier(CONFIG.appels),
      lireFichier(CONFIG.taches).catch(() => ({ texte: null })),
      lireVisites(),
      lireFichier(CONFIG.pilotage).catch(() => ({})),
      lireBrief(),
      lireSmsQueue(),
    ]);
    if (d) S.donnees = d;
    if (br) { S.brief = br; ecrireLS(LS.brief, br); }
    if (sq) { S.smsQueue = sq; ecrireLS(LS.smsQueue, sq); }
    if (S.donnees && pt && pt.texte) appliquerPilotage(pt.texte);
    if (S.donnees) ecrireLS(LS.donnees, S.donnees);
    const distant = jf.texte ? JSON.parse(jf.texte) : { version: 1, prospects: {} };
    S.journal = fusion(distant, journalAttente());
    S.sha = jf.sha;
    ecrireLS(LS.journal, S.journal);
    const distantT = tf && tf.texte ? JSON.parse(tf.texte) : { version: 1, cochees: {} };
    S.taches = fusionTaches(distantT, { version: 1, cochees: tachesAttente() });
    ecrireLS(LS.taches, S.taches);
    S.visites = v;
    S.sync.quand = new Date();
    const n = attente().length + Object.keys(tachesAttente()).length;
    etatSync(n ? "erreur" : "ok", n ? `${n} en attente` : `À jour ${pad(S.sync.quand.getHours())}:${pad(S.sync.quand.getMinutes())}`);
    rendre();
  } catch (e) {
    if (e instanceof ErreurAcces) {
      etatSync("erreur", "Jeton refusé");
      rendreAcces("GitHub refuse le jeton enregistré sur cet appareil (expiré ou supprimé ?). Colle un nouveau jeton.");
    } else {
      const n = attente().length + Object.keys(tachesAttente()).length;
      etatSync("erreur", navigator.onLine === false ? `Hors ligne${n ? ` · ${n} en attente` : ""}` : `Erreur${n ? ` · ${n} en attente` : ""}`);
      if (!silencieux) toast(`Synchronisation impossible : ${e.message || e}`);
      rendre();
    }
  } finally {
    S.enCours = false;
  }
}
function etatSync(etat, texte) {
  S.sync.etat = etat;
  S.sync.texte = texte;
  const b = $("#sync");
  b.className = `sync ${etat === "ok" ? "" : etat}`;
  $(".txt", b).textContent = texte;
}

async function enregistrer(cle, ev) {
  ev.id = uid();
  ev.quand = isoLocal();
  ev.par = appareil();
  const f = attente();
  f.push({ cle, ev });
  ecrireLS(LS.attente, f);
  S.journal = fusion(S.journal, journalAttente());
  S.saisie = false;
  rendre();
  await synchroniser(true);
  toast(attente().length ? "Enregistré sur l'appareil (sera envoyé dès que possible)" : "Enregistré ✓");
}

// ---------------------------------------------------------------------------------------------------------------------
// Métier : état d'un prospect (copie de etat_appels() dans automation/tableau.py) et signaux
// ---------------------------------------------------------------------------------------------------------------------
function evenements(cle) { return ((S.journal.prospects || {})[cle] || []).filter((e) => !e.supprime).sort((a, b) => (a.quand || "").localeCompare(b.quand || "")); }

function etatProspect(p, evs) {
  const st = p.statut_csv || "";
  if (/Ne plus contacter/i.test(st) && !evs.some((e) => e.type === "signe")) return { etat: "ferme", prochaine: null, fin: "Ne plus contacter (CSV)" };
  if (/Adresse invalide/i.test(st) && !evs.some((e) => e.type === "signe")) return { etat: "ferme", prochaine: null, fin: "Adresse invalide" };
  const envoye = p.envoi && new Date(p.envoi) <= new Date();
  if (!p.n && !envoye) {
    if (/^Mail programmé/.test(st)) return { etat: "programme", prochaine: null };
    if (/^Démo \+ vidéo prêtes/.test(st)) return { etat: "pret", prochaine: null };
    if (/^À contacter/.test(st)) return { etat: "stock", prochaine: null };
    return { etat: "autre", prochaine: null };
  }
  if (evs.some((e) => e.type === "signe")) return { etat: "client", prochaine: null };
  const appels = evs.filter((e) => e.type === "appel");
  const dec = evs.filter((e) => e.type === "appel" || e.type === "rdv_fait");
  const der = dec[dec.length - 1];
  const res = der ? (der.type === "appel" ? der.resultat : "rdv_fait") : null;
  if (FINAUX.has(res)) return { etat: "ferme", prochaine: null, fin: RES[res].l.replace(/^Répondu : |^Refus net : /, "") };
  const raps = evs.filter((e) => "rappel" in e && (!der || (e.quand || "") >= (der.quand || "")));
  const rappel = raps.length ? raps[raps.length - 1].rappel : null;
  const proR = rappel ? { etape: res === "rdv" ? "rdv" : "rappel", date: rappel.slice(0, 10), heure: rappel.length > 10 ? rappel.slice(11, 16) : "" } : null;
  if (["rdv", "interesse", "rappeler", "rdv_fait"].includes(res)) return { etat: res === "rdv" ? "rdv" : res === "rappeler" ? "a_rappeler" : "interesse", prochaine: proR };
  const nb = Math.max(appels.length, (p.faits_md || []).filter((x) => x !== "cloture").length);
  const datesEcrit = evs.filter((e) => e.type === "sms" || e.type === "message" || e.sms).map((e) => (e.quand || "").slice(0, 10));
  if (p.message_ecrit) datesEcrit.push(String(p.message_ecrit).slice(0, 10));
  const contacte = nb > 0 || datesEcrit.length > 0;
  const etat = contacte ? "en_cours" : "a_appeler";
  if (proR) return { etat, prochaine: proR };
  const cloture = evs.some((e) => e.type === "mail_cloture") || (p.faits_md || []).includes("cloture");
  if (contacte && cloture) return { etat: "sans_suite", prochaine: null };
  const etape = contacte ? "cloture" : "appel1";
  let date = (p.plan || {})[etape] || null;
  if (etape === "cloture" && datesEcrit.length) {
    const plus5 = new Date(datesEcrit.sort().pop() + "T12:00");
    plus5.setDate(plus5.getDate() + 5);
    const iso = plus5.toISOString().slice(0, 10);
    if (!date || iso > date) date = iso;
  }
  return { etat, prochaine: { etape, date, heure: "" } };
}

function signaux(p) {
  const envoi = p.envoi ? new Date(p.envoi) : null;
  let vis = [];
  if (p.slug && p.suivi_visites) {
    vis = S.visites ? S.visites[p.slug] || [] : (p.signaux.visites || []).map((v) => ({ d: new Date(v.quand), e: v.e, appareil: v.appareil, ville: v.ville }));
    vis = envoi ? vis.filter((v) => v.d >= envoi) : []; // avant l'envoi du mail = tests internes (agent, QA)
  }
  const n = { vue: 0, video: 0, calcul: 0 };
  for (const v of vis) n[v.e] = (n[v.e] || 0) + 1;
  const repTous = p.signaux.reponses || [];
  const rep = repTous.filter((r) => !estReponseAuto(r));
  const repAuto = repTous.filter((r) => estReponseAuto(r));
  const test = (p.signaux.demo_testee || []).filter((t) => !envoi || new Date(t.quand) >= envoi);
  const smsRep = evenements(p.cle).filter((e) => e.type === "sms_recu" && e.categorie !== "stop");
  const iaRep = evenements(p.cle).filter((e) => (e.type === "mail_recu" || e.type === "alerte_ia") && e.action_requise);
  const datesMain = [...rep.map((r) => new Date(r.quand)), ...smsRep.map((e) => new Date(e.quand)), ...iaRep.map((e) => new Date(e.quand))].filter((d) => !isNaN(d));
  const dates = [...vis.map((v) => v.d), ...test.map((t) => new Date(t.quand)), ...datesMain].filter((d) => !isNaN(d));
  const derniere = dates.length ? new Date(Math.max(...dates)) : null;
  const derniereMain = datesMain.length ? new Date(Math.max(...datesMain)) : null;
  // 3 = a répondu par mail ou SMS : les seuls que Pierre appelle (16/12/2026). 2 = a utilisé sa démo : SMS prioritaire, pas d'appel.
  const chaleur = rep.length || smsRep.length || iaRep.length ? 3 : test.length || n.video || n.calcul ? 2 : n.vue ? 1 : 0;
  return { vis, n, rep, repAuto, test, smsRep, iaRep, derniere, derniereMain, chaleur, suivi: !!(p.slug && p.suivi_visites) };
}

function enrichir(p) {
  const evs = evenements(p.cle);
  const et = etatProspect(p, evs);
  const sig = signaux(p);
  const appels = evs.filter((e) => e.type === "appel");
  const dernierContact = evs.filter((e) => ["appel", "rdv_fait", "sms", "message"].includes(e.type)).pop();
  const contacte = !["programme", "pret", "stock", "autre"].includes(et.etat);
  const nouveau = Boolean(sig.derniereMain && (!dernierContact || sig.derniereMain > new Date(dernierContact.quand)));
  return { ...p, evs, ...et, sig, appels, contacte, nouveau, joint: appels.some((a) => JOINTS.has(a.resultat)) };
}
function tous() { return ((S.donnees && S.donnees.prospects) || []).map(enrichir); }
function nomDe(cle) { const p = ((S.donnees && S.donnees.prospects) || []).find((x) => x.cle === cle); return p ? p.nom : cle; }
function libelleEv(ev) {
  if (ev.supprime) return "annulation";
  if (ev.type === "appel") return (RES[ev.resultat] || {}).l || "appel";
  return (TYPES[ev.type] || {}).l || ev.type;
}
function ouvert(p) { return !["client", "ferme", "sans_suite"].includes(p.etat); }

// ---------------------------------------------------------------------------------------------------------------------
// Petits rendus réutilisés
// ---------------------------------------------------------------------------------------------------------------------
function puceEtat(p) {
  const e = ETATS[p.etat] || ETATS.autre;
  const l = p.etat === "ferme" && p.fin ? p.fin : p.etat === "autre" ? p.statut_csv || "Autre" : e.l;
  return `<span class="puce ${e.c}">${esc(l)}</span>`;
}
function puceDemo(p) {
  const s = p.sig;
  const b = [];
  if (s.rep.length) b.push(`<span class="puce chaud" title="A répondu au mail">✉ a répondu</span>`);
  if (s.test.length) b.push(`<span class="puce chaud" title="A envoyé une simulation">🔥 testée</span>`);
  if (s.n.calcul) b.push(`<span class="puce chaud" title="A manipulé le simulateur">🧮 simulateur</span>`);
  if (s.n.video) b.push(`<span class="puce tiede" title="A lancé la vidéo">▶ vidéo ${s.n.video > 1 ? "×" + s.n.video : ""}</span>`);
  if (s.n.vue) b.push(`<span class="puce vert" title="A ouvert la démo">👀 ${s.n.vue}×</span>`);
  if (!b.length) b.push(p.contacte ? (s.suivi ? `<span class="puce" title="Pas d'ouverture détectée depuis l'envoi">pas ouverte</span>` : `<span class="puce" title="Ancienne démo Pages : pas de suivi des visites (voir Cloudflare Web Analytics)">suivi n/d</span>`) : "");
  return b.join(" ");
}
function libProchaine(p) {
  const pr = p.prochaine;
  if (!pr) return p.etat === "interesse" ? "à planifier" : "";
  const quand = pr.date ? `${jourCourt(pr.date)}${pr.heure ? " " + pr.heure : ""}` : "date à fixer";
  return `${ETAPE_L[pr.etape] || pr.etape} · ${quand}`;
}
function classeProchaine(p) {
  const d = p.prochaine && p.prochaine.date;
  if (!d) return "";
  return d < auj() ? "chaud" : d === auj() ? "info" : "";
}
function tentatives(p) {
  const n = Math.max(p.appels.length, (p.faits_md || []).filter((x) => x !== "cloture").length);
  const clo = p.evs.some((e) => e.type === "mail_cloture") || (p.faits_md || []).includes("cloture");
  const pts = [0, 1].map((i) => (i < n ? "<b>●</b>" : "○")).join("") + (n > 2 ? `<b>+${n - 2}</b>` : "");
  return `<span class="tentatives" title="${n} appel(s)${clo ? ", mail de clôture envoyé" : ""}">${pts}${clo ? " ✉" : ""}</span>`;
}
function boutonsContact(p, compact = false) {
  const b = [];
  if (p.tel) b.push(`<a class="bouton ${compact ? "rond" : "plein"}" href="tel:${esc(telUri(p.tel))}" title="Appeler ${esc(p.tel)}" data-stop>📞${compact ? "" : " " + esc(p.tel)}</a>`);
  return b.join("");
}

// ---------------------------------------------------------------------------------------------------------------------
// Vue « Aujourd'hui » (checklist interactive) et vue « À venir »
// ---------------------------------------------------------------------------------------------------------------------
function enPausePlan(plan, iso) {
  const p = (plan && plan.pause_contacts) || [];
  return p.length === 2 && iso >= p[0] && iso <= p[1];
}
function canalEcritProspect(p) {
  if (p.tel && p.tel_type === "mobile") return "sms";
  const ok = (v) => v && String(v).trim().toLowerCase() !== "aucun";
  if (ok(p.formulaire)) return "formulaire";
  if (ok(p.facebook)) return "facebook";
  if (String(p.formulaire || "").trim().toLowerCase() === "aucun" && String(p.facebook || "").trim().toLowerCase() === "aucun") return "aucun";
  return "site";
}
function smsQueueDuJour() {
  const map = new Map();
  const sq = S.smsQueue;
  if (!sq || sq.date !== auj()) return map;
  for (const it of [...(sq.items || []), ...(sq.reserve || [])]) {
    if (it && it.cle) map.set(String(it.cle).toLowerCase(), it);
  }
  return map;
}
function planPourDate(iso, P) {
  const plan = (S.donnees && S.donnees.plan) || {};
  const pause = enPausePlan(plan, iso);
  const dObj = new Date(iso + "T12:00");
  const dow = dObj.getDay(); // 0=dim, 1=lun..6=sam
  const jPlan = (plan.jours || {})[iso] || {};
  const toiTxt = [...(jPlan.toi || [])];
  const codes = [...(jPlan.agents || [])];
  for (const r of plan.recurrent || []) {
    if (iso < (r.depuis || "0000") || iso > (r.jusqu_au || "9999")) continue;
    if (r.hors_pause && pause) continue;
    if (r.jours === "lundi" && dow !== 1) continue;
    if (r.jours === "ouvres" && (dow === 0 || dow === 6)) continue;
    for (const t of r.toi || []) toiTxt.push(t);
    for (const a of r.agents || []) if (!codes.includes(a)) codes.push(a);
  }
  if (iso === auj()) {
    const bj = briefDuJour();
    const bjCodes = new Set((bj && bj.missions) || []);
    const dus = (P || []).filter((p) => p.contacte && ouvert(p) && p.prochaine && p.prochaine.date && p.prochaine.date <= iso);
    const aForm = !pause && dus.some((p) => p.prochaine.etape === "appel1" && ["formulaire", "site", "aucun"].includes(canalEcritProspect(p)));
    if ((aForm || bjCodes.has("M2")) && !codes.includes("M2")) codes.unshift("M2");
    const manquants = !pause && (P || []).some((p) => !["ferme", "client", "sans_suite"].includes(p.etat) && (!p.facebook || !p.formulaire || !p.agence_web));
    if ((manquants || bjCodes.has("M1")) && dow !== 0 && dow !== 6 && !codes.includes("M1")) codes.unshift("M1");
    const aRdv = (P || []).some((p) => p.contacte && ouvert(p) && (["interesse", "rdv", "a_rappeler"].includes(p.etat) || (p.nouveau && p.sig.chaleur >= 3)));
    if ((aRdv || bjCodes.has("M9")) && !codes.includes("M9")) codes.push("M9");
  }
  const titres = plan.missions || {};
  const dFr = `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
  const toi = toiTxt.map((texte, idx) => ({ id: `${iso}:toi:${idx}`, texte }));
  const missions = codes.map((code) => ({
    id: `${iso}:mission:${code}`,
    code,
    titre: titres[code] || code,
    consigne: `Lis 04 calculateurs_de_devis/AGENT_IA_PLAN_0_EURO.md et fais la mission ${code} pour aujourd'hui (${dFr}).`,
  }));
  return { pause, toi, missions };
}
function tacheEtat(id) {
  const ent = ((S.taches && S.taches.cochees) || {})[id];
  return ent && ent.fait ? ent : null;
}
function metaFait(par, quand, note = "") {
  const bits = [par || "", quand ? quandCourt(new Date(quand)) : "", note || ""].filter(Boolean);
  return bits.length ? `<div class="checklist-meta-fait">✓ ${esc(bits.join(" · "))}</div>` : "";
}
function carteTachePlan(item) {
  const etat = tacheEtat(item.id);
  const fait = Boolean(etat);
  return `<div class="checklist-item${fait ? " fait" : ""}">
    <label class="check-wrap"><input type="checkbox" class="check-input" data-tache-id="${esc(item.id)}" data-tache-label="${esc(item.texte.slice(0, 40))}" ${fait ? "checked" : ""}></label>
    <div><div class="nom">${esc(item.texte)}</div>${fait ? metaFait(etat.par, etat.quand, etat.note) : ""}</div>
    <div class="actions"><span class="puce info">Plan</span></div>
  </div>`;
}
function carteMissionAgent(m) {
  const etat = tacheEtat(m.id);
  const fait = Boolean(etat);
  return `<div class="checklist-item${fait ? " fait" : ""}">
    <label class="check-wrap"><input type="checkbox" class="check-input" data-tache-id="${esc(m.id)}" data-tache-label="${esc(m.code + " · " + m.titre)}" ${fait ? "checked" : ""}></label>
    <div><div class="nom">${esc(m.code)} · ${esc(m.titre)}</div>${fait ? metaFait(etat.par, etat.quand, etat.note) : `<div class="meta">Agent navigateur</div>`}</div>
    <div class="actions">${boutonCopier(m.consigne)}</div>
  </div>`;
}
function evFaitAujourdhui(p, a) {
  const ev = [...p.evs].reverse().find((e) => ["appel", "mail_cloture", "rdv_fait", "sms", "message"].includes(e.type) && (e.quand || "").startsWith(a));
  if (ev) return ev;
  if (p.message_ecrit && String(p.message_ecrit).startsWith(a)) {
    return { id: null, type: "message", quand: a, par: "Agent (CSV)", texte: String(p.message_ecrit) };
  }
  return null;
}
function puceCanalProspect(p, smsMap) {
  const pr = p.prochaine || {};
  if (pr.etape === "cloture") return `<span class="puce">✉ Mail de clôture</span>`;
  if (pr.etape === "rappel" || pr.etape === "rdv") return `<span class="puce tiede">${esc(libProchaine(p))}</span>`;
  const canal = canalEcritProspect(p);
  if (canal === "sms") {
    const q = smsMap && smsMap.get(String(p.cle).toLowerCase());
    if (q && q.statut === "en_attente" && q.prevu_apres) return `<span class="puce info">🤖 SMS auto prévu ${esc(q.prevu_apres.slice(11, 16))}</span>`;
    return `<span class="puce info">💬 SMS</span>`;
  }
  if (canal === "formulaire") return `<span class="puce">🌐 Formulaire (M2)</span>`;
  if (canal === "facebook") return `<span class="puce">📘 Facebook</span>`;
  if (canal === "aucun") return `<span class="puce">⏭ Aucun canal</span>`;
  return `<span class="puce">🌐 Site (M2)</span>`;
}
function carteChecklistProspect(p, opts = {}) {
  const { faitEv = null, smsMap = null, extra = "" } = opts;
  const fait = Boolean(faitEv);
  const chaud = !fait && p.sig.chaleur >= 2 && p.nouveau;
  const meta = [p.ville, p.gerant, p.tel && `${p.tel} (${p.tel_type})`].filter(Boolean).map(esc).join(" · ");
  const etape = (p.prochaine && p.prochaine.etape) || "appel1";
  const canal = canalEcritProspect(p);
  const faitInfo = fait ? metaFait(`${libelleEv(faitEv)}${faitEv.par ? " · " + faitEv.par : ""}`, (faitEv.quand || "").length > 10 ? faitEv.quand : "") : "";
  return `<div class="checklist-item cliquable${chaud ? " chaude" : ""}${fait ? " fait" : ""}" data-fiche="${esc(p.cle)}">
    <label class="check-wrap" data-stop><input type="checkbox" class="check-input" data-check-prospect="${esc(p.cle)}" data-etape="${esc(etape)}" data-canal="${esc(canal)}" ${fait ? "checked" : ""} data-stop></label>
    <div><div class="nom">${p.n ? `<span class="num">${p.n}.</span> ` : ""}${esc(p.nom)} ${extra}</div><div class="meta">${meta}</div>${faitInfo}</div>
    <div class="actions">${boutonsContact(p, true)}</div>
    <div class="puces">${fait ? "" : puceCanalProspect(p, smsMap)}${!fait && p.prochaine && p.prochaine.date && p.prochaine.date < auj() ? `<span class="puce chaud">${esc(libProchaine(p))}</span>` : ""}${puceDemo(p)}</div>
  </div>`;
}
function suiteActifDemo(p, smsMap) {
  const ecrit = p.evs.filter((e) => e.type === "sms" || e.type === "message").pop();
  const q = smsMap && smsMap.get(String(p.cle).toLowerCase());
  const l = ecrit ? `${ecrit.type === "sms" ? "SMS" : "message"} parti ${quandCourt(ecrit.quand)}, on attend sa réponse`
    : q && q.statut === "en_attente" && q.prevu_apres ? `SMS auto prévu à ${q.prevu_apres.slice(11, 16)}`
    : p.message_ecrit ? "message déjà envoyé, on attend sa réponse"
    : canalEcritProspect(p) === "sms" ? "SMS prioritaire au prochain envoi" : "message écrit en priorité (pas de mobile)";
  return `<span class="doux petit">· ${esc(l)}</span>`;
}
function carte(p, extra = "") {
  const chaud = p.sig.chaleur >= 2 && p.nouveau;
  const meta = [p.ville, p.gerant, p.tel && `${p.tel} (${p.tel_type})`].filter(Boolean).map(esc).join(" · ");
  return `<div class="carte ${chaud ? "chaude" : ""}" data-fiche="${esc(p.cle)}">
    <div><div class="nom">${p.n ? `<span class="num">${p.n}.</span> ` : ""}${esc(p.nom)} ${extra}</div><div class="meta">${meta}</div></div>
    <div class="actions">${boutonsContact(p, true)}</div>
    <div class="puces"><span class="puce ${classeProchaine(p)}">${esc(libProchaine(p) || ETATS[p.etat].l)}</span>${puceDemo(p)}</div>
  </div>`;
}
function triAppels(a, b) {
  return b.sig.chaleur - a.sig.chaleur
    || (a.prochaine.heure || "99").localeCompare(b.prochaine.heure || "99")
    || (a.tel_type === "mobile" ? 0 : 1) - (b.tel_type === "mobile" ? 0 : 1)
    || (a.n || 999) - (b.n || 999);
}

function rendreJour() {
  const P = tous();
  const a = auj();
  const smsMap = smsQueueDuJour();
  const planJour = planPourDate(a, P);
  const actifs = P.filter((p) => p.contacte && ouvert(p) && p.prochaine && p.prochaine.date);
  const jour = actifs.filter((p) => p.prochaine.date === a).sort(triAppels);
  const retard = actifs.filter((p) => p.prochaine.date < a).sort((x, y) => x.prochaine.date.localeCompare(y.prochaine.date) || triAppels(x, y));
  const avenir = actifs.filter((p) => p.prochaine.date > a && p.prochaine.date <= ajoutJours(a, 7)).sort((x, y) => x.prochaine.date.localeCompare(y.prochaine.date) || triAppels(x, y));
  const faits = P.filter((p) => Boolean(evFaitAujourdhui(p, a)));
  const listes = new Set([...jour, ...retard].map((p) => p.cle));
  const faitsJour = faits.filter((p) => !listes.has(p.cle));
  const chauds = P.filter((p) => p.contacte && ouvert(p) && p.nouveau && p.sig.chaleur >= 3 && p.sig.derniereMain
    && (Date.now() - p.sig.derniereMain) < 10 * 86400000).sort((x, y) => y.sig.chaleur - x.sig.chaleur || y.sig.derniereMain - x.sig.derniereMain);
  const actifsDemo = P.filter((p) => p.contacte && ouvert(p) && p.sig.chaleur === 2 && p.sig.derniere
    && (Date.now() - p.sig.derniere) < 10 * 86400000).sort((x, y) => y.sig.test.length - x.sig.test.length || y.sig.derniere - x.sig.derniere);
  const sansDate = P.filter((p) => p.contacte && ["interesse", "a_rappeler", "rdv"].includes(p.etat) && !(p.prochaine && p.prochaine.date));
  const mails = P.filter((p) => (p.envoi || "").startsWith(a)).sort((x, y) => x.envoi.localeCompare(y.envoi));
  const d = S.donnees;
  const cal = (d.calendrier || []).find((c) => c.jour.includes(`${a.slice(8, 10)}/${a.slice(5, 7)}`));
  const contactes = P.filter((p) => p.contacte);
  const ouverts = contactes.filter((p) => p.sig.chaleur >= 1).length;
  const clients = P.filter((p) => p.etat === "client").length;
  const rdv = P.filter((p) => p.etat === "rdv").length;

  const toiFaites = planJour.toi.filter((t) => tacheEtat(t.id)).length;
  const missionsFaites = planJour.missions.filter((m) => tacheEtat(m.id)).length;
  const totalChecklist = planJour.toi.length + planJour.missions.length + jour.length + faitsJour.length;
  const faitsChecklist = toiFaites + missionsFaites + faitsJour.length;
  const restantesChecklist = totalChecklist - faitsChecklist;

  const flt = (itFait) => S.checklistFiltre === "tout" || (S.checklistFiltre === "restantes" ? !itFait : itFait);
  const toiVis = [...planJour.toi].sort((x, y) => Number(!!tacheEtat(x.id)) - Number(!!tacheEtat(y.id))).filter((x) => flt(!!tacheEtat(x.id)));
  const missionsVis = [...planJour.missions].sort((x, y) => Number(!!tacheEtat(x.id)) - Number(!!tacheEtat(y.id))).filter((x) => flt(!!tacheEtat(x.id)));
  const prospectsVis = [
    ...(S.checklistFiltre !== "faites" ? jour.map((p) => ({ p, ev: null })) : []),
    ...(S.checklistFiltre !== "restantes" ? faitsJour.map((p) => ({ p, ev: evFaitAujourdhui(p, a) })) : []),
  ];

  const dateLongue = new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  let h = `<div class="titre-page"><h1>${esc(dateLongue.charAt(0).toUpperCase() + dateLongue.slice(1))}</h1>${cal ? `<span class="doux">${inline(cal.quoi)}</span>` : ""}</div>`;
  h += alertes();
  h += `<div class="kpis">
    <div class="kpi accent"><div class="v">${faitsChecklist}/${totalChecklist}</div><div class="l">tâches faites aujourd'hui</div></div>
    <div class="kpi"><div class="v">${retard.length}</div><div class="l">en retard</div></div>
    <div class="kpi"><div class="v">${ouverts}/${contactes.length}</div><div class="l">démos ouvertes</div></div>
    <div class="kpi"><div class="v">${rdv}</div><div class="l">RDV en cours</div></div>
    <div class="kpi"><div class="v">${clients}</div><div class="l">client(s) · ${Math.max(0, 3 - clients)} place(s) pionnier</div></div>
  </div>`;
  if (chauds.length) h += `<section class="bloc"><h2>🔥 Ont répondu : à appeler <span class="compte">${chauds.length}</span></h2><p class="doux petit">Uniquement les prospects qui t'ont répondu par mail ou par SMS. Les réponses automatiques ne comptent pas.</p><div class="cartes">${chauds.map((p) => carte(p, `<span class="doux petit">· ${esc(quandCourt(p.sig.derniereMain))}</span>`)).join("")}</div></section>`;

  if (actifsDemo.length) h += `<section class="bloc"><h2>🧮 Ont utilisé leur démo, sans répondre <span class="compte">${actifsDemo.length}</span></h2><p class="doux petit">Pas d'appel tant qu'ils n'ont pas répondu : un SMS adapté à ce qu'ils ont fait part en priorité le lendemain ouvré du mail (un seul SMS par prospect).</p><div class="cartes">${actifsDemo.map((p) => carte(p, suiteActifDemo(p, smsMap))).join("")}</div></section>`;

  h += `<section class="bloc"><h2>☑️ Checklist du jour <span class="compte">${restantesChecklist} restante(s) / ${totalChecklist}</span></h2>
    <p class="doux petit">Les SMS envoyés par l'eSIM, les formulaires M2 et les missions cochées par les agents se cochent tout seuls ici.</p>
    <div class="checklist-filtres">${[
      ["tout", `Tout (${totalChecklist})`],
      ["restantes", `Restantes (${restantesChecklist})`],
      ["faites", `Faites (${faitsChecklist})`],
    ].map(([k, l]) => `<button class="${S.checklistFiltre === k ? "actif" : ""}" data-checklist-filtre="${k}">${esc(l)}</button>`).join("")}</div>`;
  if (!totalChecklist) {
    h += `<p class="vide">Rien de prévu aujourd'hui${retard.length ? " (voir les retards ci-dessous)" : ""}.</p>`;
  } else if (!toiVis.length && !missionsVis.length && !prospectsVis.length) {
    h += `<p class="vide">${S.checklistFiltre === "restantes" ? "Tout est coché pour aujourd'hui 🎉" : "Aucune tâche cochée pour l'instant."}</p>`;
  } else {
    if (toiVis.length) h += `<div class="checklist-sous-titre">Tâches du plan (${toiVis.length})</div><div class="cartes">${toiVis.map(carteTachePlan).join("")}</div>`;
    if (missionsVis.length) h += `<div class="checklist-sous-titre">Missions agents (${missionsVis.length})</div><div class="cartes">${missionsVis.map(carteMissionAgent).join("")}</div>`;
    if (prospectsVis.length) h += `<div class="checklist-sous-titre">Prospects du jour (${prospectsVis.length})</div><div class="cartes">${prospectsVis.map(({ p, ev }) => carteChecklistProspect(p, { faitEv: ev, smsMap })).join("")}</div>`;
  }
  h += `<details class="sec" style="margin:12px 0 0;box-shadow:none"><summary>Créneaux qui marchent et règles</summary>${md(d.conseils_appel || "")}</details></section>`;

  if (retard.length) h += `<section class="bloc"><h2>⏳ En retard <span class="compte">${retard.length}</span></h2><div class="cartes">${retard.map((p) => carteChecklistProspect(p, { smsMap })).join("")}</div></section>`;
  if (sansDate.length) h += `<section class="bloc"><h2>📌 Sans date de rappel <span class="compte">${sansDate.length}</span></h2><p class="doux petit">Intéressés ou à rappeler : fixe une date (fiche → Autre action → Planifier un rappel).</p><div class="cartes">${sansDate.map((p) => carte(p)).join("")}</div></section>`;

  h += `<section class="bloc"><h2>✉ Mails de prospection du jour <span class="compte">${mails.length}</span></h2>${mails.length ? `<ul class="chrono">${mails.map((p) => `<li data-fiche="${esc(p.cle)}"><span>✉</span><span>${esc(p.nom)} <span class="doux petit">${esc(p.ville)}</span></span><span class="q">${esc(p.envoi.slice(11, 16))}</span></li>`).join("")}</ul>` : `<p class="vide">Aucun mail programmé aujourd'hui.</p>`}</section>`;
  h += `<section class="bloc avenir-recap"><div><b>📅 ${avenir.length} action(s) prospects</b> dans les 7 prochains jours (hors tâches du plan).</div><button class="bouton" data-vue="avenir">Voir l'onglet À venir →</button></section>`;
  return h;
}

function rendreAvenir() {
  const P = tous();
  const a = auj();
  const plan = (S.donnees && S.donnees.plan) || {};
  const au = (S.donnees && S.donnees.automatisation) || {};
  const stock = au.stock || {};
  const actifs = P.filter((p) => p.contacte && ouvert(p) && p.prochaine && p.prochaine.date && p.prochaine.date > a);
  const dans7 = actifs.filter((p) => p.prochaine.date <= ajoutJours(a, 7));
  const clotures7 = dans7.filter((p) => p.prochaine.etape === "cloture").length;

  const datesPlan = Object.keys(plan.jours || {}).filter((d) => d > a).sort();
  const prochPlan = datesPlan[0] ? `${jourCourt(datesPlan[0])} (${datesPlan[0].slice(8, 10)}/${datesPlan[0].slice(5, 7)})` : "—";
  const finHorizon = S.avenirHorizon === "plan" ? "2027-01-31" : ajoutJours(a, Number(S.avenirHorizon) || 14);

  let h = `<div class="titre-page"><h1>À venir</h1><span class="doux">tâches du plan, missions agents et relances prospects</span></div>`;
  h += `<div class="kpis">
    <div class="kpi accent"><div class="v">${dans7.length}</div><div class="l">actions prospects (7 j)</div></div>
    <div class="kpi"><div class="v">${clotures7}</div><div class="l">clôtures (7 j)</div></div>
    <div class="kpi"><div class="v" style="font-size:18px">${esc(prochPlan)}</div><div class="l">prochaine date du plan</div></div>
    <div class="kpi"><div class="v">~${esc(stock.jours ?? "?")} j</div><div class="l">stock (${esc(stock.total ?? "?")} prospects)</div></div>
  </div>`;

  h += `<div class="outils">
    <div class="checklist-filtres" style="margin:0">
      ${[["7", "7 jours"], ["14", "14 jours"], ["plan", "Tout le plan (→ 31/01)"]].map(([k, l]) => `<button class="${S.avenirHorizon === k ? "actif" : ""}" data-avenir-horizon="${k}">${esc(l)}</button>`).join("")}
    </div>
    <div class="checklist-filtres" style="margin:0;margin-left:auto">
      ${[["tout", "Tout"], ["plan", "Plan & missions"], ["prospects", "Prospects"]].map(([k, l]) => `<button class="${S.avenirFiltre === k ? "actif" : ""}" data-avenir-filtre="${k}">${esc(l)}</button>`).join("")}
    </div>
  </div>`;

  const parDate = new Map();
  for (const p of actifs) {
    const dt = p.prochaine.date;
    if (dt <= finHorizon) {
      if (!parDate.has(dt)) parDate.set(dt, []);
      parDate.get(dt).push(p);
    }
  }

  let pauseAffichee = false;
  let joursAffiches = 0;
  let cur = ajoutJours(a, 1);
  while (cur <= finHorizon) {
    const pj = planPourDate(cur, P);
    const pros = (parDate.get(cur) || []).sort(triAppels);
    const showPlan = S.avenirFiltre !== "prospects";
    const showPros = S.avenirFiltre !== "plan";
    const missionsFortes = pj.missions.filter((m) => m.code !== "M8");
    const aM8 = pj.missions.some((m) => m.code === "M8");
    const aContenu = (showPlan && (pj.toi.length || missionsFortes.length || aM8)) || (showPros && pros.length);

    if (pj.pause && !pauseAffichee) {
      pauseAffichee = true;
      const pDeb = (plan.pause_contacts || [])[0] || "2026-12-22";
      const pFin = (plan.pause_contacts || [])[1] || "2027-01-03";
      h += `<div class="pause-bandeau">🎄 <b>Pause des fêtes (${pDeb.slice(8, 10)}/${pDeb.slice(5, 7)} → ${pFin.slice(8, 10)}/${pFin.slice(5, 7)}) :</b> aucun message aux prospects (ni SMS, ni formulaire, ni mail de prospection).</div>`;
    }

    if (aContenu) {
      joursAffiches++;
      const dObj = new Date(cur + "T12:00");
      const titreJour = `${jourCourt(cur) === "demain" ? "Demain · " : ""}${JOURS_LONG[dObj.getDay()]} ${pad(dObj.getDate())}/${pad(dObj.getMonth() + 1)}`;
      const compteurs = [
        showPlan && pj.toi.length ? `${pj.toi.length} plan` : "",
        showPlan && missionsFortes.length ? `${missionsFortes.length} mission(s)` : "",
        showPros && pros.length ? `${pros.length} prospect(s)` : "",
      ].filter(Boolean).join(" · ");
      h += `<section class="bloc avenir-jour"><div class="avenir-tete"><h2>${esc(titreJour)}</h2><span class="compte doux">${esc(compteurs || "Suivi quotidien")}</span></div>`;
      if (showPlan) {
        if (pj.toi.length) h += `<div class="cartes" style="margin-bottom:8px">${pj.toi.map(carteTachePlan).join("")}</div>`;
        if (missionsFortes.length) h += `<div class="cartes" style="margin-bottom:8px">${missionsFortes.map(carteMissionAgent).join("")}</div>`;
        if (aM8) h += `<div class="puces" style="margin-bottom:8px"><span class="puce">🔄 M8 · Relever demandes Malt / ComeUp / Codeur</span></div>`;
      }
      if (showPros && pros.length) {
        const prosHtml = `<div class="cartes">${pros.map((p) => carteChecklistProspect(p)).join("")}</div>`;
        if (pros.length > 6 && cur > ajoutJours(a, 3)) {
          h += `<details class="sec" style="margin:6px 0 0;box-shadow:none"><summary>${pros.length} prospects prévus ce jour-là</summary><div class="contenu">${prosHtml}</div></details>`;
        } else {
          h += prosHtml;
        }
      }
      h += `</section>`;
    }
    cur = ajoutJours(cur, 1);
  }

  if (!joursAffiches) h += `<p class="vide">Rien de planifié sur cet horizon avec ce filtre.</p>`;
  h += `<details class="sec"><summary>🗑 Suppression des démos non converties (J+45)</summary><div class="contenu md"><table><thead><tr><th>Vague</th><th>Envoi</th><th>Clôture</th><th>À supprimer à partir du</th></tr></thead><tbody>${((S.donnees && S.donnees.suppression) || []).map((c) => `<tr><td>${inline(c.vague)}</td><td>${inline(c.envoi)}</td><td>${inline(c.cloture)}</td><td>${inline(c.supprimer)}</td></tr>`).join("")}</tbody></table><p class="doux petit">Garder les démos des prospects qui ont répondu, pris RDV ou signé.</p></div></details>`;
  return h;
}

function briefDuJour() { return S.brief && S.brief.date === auj() ? S.brief : null; }
function rendreBrief() {
  const b = S.brief;
  if (b && b.date === auj()) ecrireLS(LS.briefVu, b.date);
  majBadgeBrief();
  if (!b || !b.md) return `<div class="titre-page"><h1>Brief</h1></div><p class="vide">Pas encore de brief publié. L'agent de 8 h le publie ici chaque jour ouvré vers 8 h 05.</p>`;
  const g = new Date(b.genere);
  let h = `<div class="titre-page"><h1>${esc(b.objet || "Brief")}</h1><span class="doux">publié ${esc(quandCourt(g))}</span></div>`;
  if (b.date !== auj()) {
    const ouvre = ![0, 6].includes(new Date().getDay());
    const tard = new Date().getHours() * 60 + new Date().getMinutes() >= 8 * 60 + 15;
    h += bandeau(`brief_ancien:${auj()}:${b.date}:${ouvre && tard ? "tard" : "normal"}`, ouvre && tard ? "rouge" : "", `${ouvre && tard ? "Pas de brief aujourd'hui : la tâche de 8 h n'a pas publié (voir claude.ai/code, tâche « brief de 8 h »). " : ""}Ci-dessous, le dernier brief : ${esc(jourCourt(b.date))}.`);
  }
  h += `<section class="bloc brief">${md(b.md)}</section>`;
  return h;
}
function majBadgeBrief() {
  const b = $('#onglets button[data-vue="brief"]');
  if (!b) return;
  const nouveau = briefDuJour() && lireLS(LS.briefVu) !== auj();
  let badge = $(".badge", b);
  if (nouveau) { if (!badge) { badge = document.createElement("span"); badge.className = "badge"; b.appendChild(badge); } badge.textContent = "1"; } else if (badge) badge.remove();
}

function collecterNotifications() {
  const items = [];
  const vu = localStorage.getItem(LS.notifsVu) || new Date(Date.now() - 48 * 3600000).toISOString();
  const estNouveau = (q) => q && String(q) > vu;
  const prospects = (S.journal && S.journal.prospects) || {};
  const mailDejaEnJournal = new Set();
  for (const [cle, evs] of Object.entries(prospects)) {
    const nom = cle === "test-esim@signalcraftapps.com" ? "Test eSIM Pierre" : nomDe(cle);
    const fiche = cle === "test-esim@signalcraftapps.com" ? "" : cle;
    for (const e of evs || []) {
      if (e.supprime) continue;
      if (e.type === "sms_recu") {
        const ic = e.categorie === "stop" ? "🛑" : e.categorie === "oui" ? "🔥" : "💬";
        const tag = e.categorie === "stop" ? " (STOP)" : e.categorie === "oui" ? " (OUI)" : "";
        items.push({ cat: "sms", ic, titre: `SMS reçu${tag} · ${nom}`, detail: e.texte || "", quand: e.quand, fiche, nonLu: estNouveau(e.quand) });
      } else if (e.type === "sms") {
        items.push({ cat: "sms", ic: "📤", titre: `SMS envoyé · ${nom}`, detail: e.texte || "", quand: e.quand, fiche, nonLu: estNouveau(e.quand) });
      } else if (e.type === "mail_recu") {
        mailDejaEnJournal.add(`${cle}|${(e.quand || "").slice(0, 16)}`);
        const ic = e.action_requise ? "🔔" : "🛑";
        const titre = e.action_requise ? `Action requise (mail) · ${nom}` : `Refus mail (bloqué auto) · ${nom}`;
        items.push({ cat: "mail", ic, titre, detail: e.resume || e.texte || e.objet || "", quand: e.quand, fiche, nonLu: estNouveau(e.quand) });
      } else if (e.type === "alerte_ia") {
        if (cle === "test-esim@signalcraftapps.com") {
          items.push({ cat: "sms", ic: "🤖", titre: `Test agent IA · ${nom}`, detail: `${e.resume || ""} — ${e.texte || ""}`, quand: e.quand, fiche, nonLu: estNouveau(e.quand) });
        } else if (e.action_requise) {
          const cat = e.canal === "sms" ? "sms" : "mail";
          items.push({ cat, ic: "🔔", titre: `Action requise (${e.canal || "IA"}) · ${nom}`, detail: e.resume || e.texte || "", quand: e.quand, fiche, nonLu: estNouveau(e.quand) });
        }
      }
    }
  }
  for (const p of tous()) {
    for (const r of p.sig.rep || []) {
      if (mailDejaEnJournal.has(`${p.cle}|${(r.quand || "").slice(0, 16)}`)) continue;
      items.push({ cat: "mail", ic: "📩", titre: `Mail reçu · ${p.nom}`, detail: r.extrait || r.sujet || "", quand: r.quand, fiche: p.cle, nonLu: estNouveau(r.quand) });
    }
    for (const t of p.sig.test || []) {
      items.push({ cat: "mail", ic: "🧮", titre: `Démo testée · ${p.nom}`, detail: t.resume || "SMS prioritaire, pas d'appel sans réponse", quand: t.quand, fiche: p.cle, nonLu: estNouveau(t.quand) });
    }
    if (p.prochaine && (p.prochaine.etape === "rappel" || p.prochaine.etape === "rdv") && p.prochaine.date && p.prochaine.date <= auj()) {
      const q = `${p.prochaine.date}T${p.prochaine.heure || "09:00"}:00`;
      items.push({ cat: "rappel", ic: p.prochaine.etape === "rdv" ? "🤝" : "⏰", titre: `${p.prochaine.etape === "rdv" ? "RDV" : "Rappel"} · ${p.nom}`, detail: libProchaine(p), quand: q, fiche: p.cle, nonLu: p.prochaine.date === auj() && estNouveau(q) });
    }
  }
  if (S.brief && S.brief.genere) {
    items.push({ cat: "brief", ic: "✉", titre: `Brief du jour · ${S.brief.objet || "Brief"}`, detail: `Publié ${quandCourt(new Date(S.brief.genere))}`, quand: S.brief.genere, vue: "brief", nonLu: estNouveau(S.brief.genere) });
  }
  return items.sort((a, b) => String(b.quand || "").localeCompare(String(a.quand || "")));
}

function majBadgeNotifs() {
  const b = $("#notif-badge");
  if (!b) return;
  const n = collecterNotifications().filter((x) => x.nonLu).length;
  b.hidden = n === 0;
  b.textContent = n > 99 ? "99+" : String(n);
}

function rendreNotifsListe(vuAvant) {
  const tousItems = collecterNotifications();
  const filtres = [
    ["tout", "Tout", tousItems.length],
    ["sms", "SMS", tousItems.filter((x) => x.cat === "sms").length],
    ["mail", "Mails & démos", tousItems.filter((x) => x.cat === "mail").length],
    ["rappel", "Brief & rappels", tousItems.filter((x) => x.cat === "rappel" || x.cat === "brief").length],
  ];
  const liste = tousItems.filter((x) => {
    if (S.notifFiltre === "tout") return true;
    if (S.notifFiltre === "rappel") return x.cat === "rappel" || x.cat === "brief";
    return x.cat === S.notifFiltre;
  });
  return `<div class="volet-tete"><div><h2 id="volet-titre">🔔 Notifications</h2><div class="doux petit">Briefs, SMS envoyés/reçus, mails, démos testées et rappels.</div></div><button class="bouton petit" data-fermer>Fermer</button></div>
    <div class="notif-filtres">${filtres.map(([k, l, n]) => `<button class="${S.notifFiltre === k ? "actif" : ""}" data-notif-filtre="${k}">${esc(l)} (${n})</button>`).join("")}</div>
    ${liste.length ? `<ul class="notif-liste">${liste.slice(0, 80).map((it) => {
      const attrs = it.fiche ? `data-fiche="${esc(it.fiche)}"` : it.vue ? `data-notif-vue="${esc(it.vue)}"` : "";
      const nonLu = vuAvant ? (it.quand && String(it.quand) > vuAvant) : it.nonLu;
      const qTxt = it.quand ? quandCourt(new Date(it.quand)) : "";
      return `<li class="notif-item${attrs ? " cliquable" : ""}${nonLu ? " non-lu" : ""}" ${attrs}><span>${it.ic}</span><div><div class="titre">${esc(it.titre)}</div>${it.detail ? `<div class="detail">${esc(it.detail)}</div>` : ""}</div><span class="q">${esc(qTxt)}</span></li>`;
    }).join("")}</ul>` : `<p class="vide">Aucune notification dans cette catégorie.</p>`}`;
}

function ouvrirNotifs(garderVu = false) {
  const vuAvant = garderVu ? ouvrirNotifs.vuAvant : (localStorage.getItem(LS.notifsVu) || new Date(Date.now() - 48 * 3600000).toISOString());
  ouvrirNotifs.vuAvant = vuAvant;
  S.ouvert = null;
  $("#volet-contenu").innerHTML = rendreNotifsListe(vuAvant);
  $("#volet").hidden = false;
  if (!garderVu) {
    localStorage.setItem(LS.notifsVu, new Date().toISOString());
    majBadgeNotifs();
  }
}

function alertesFermees() {
  const m = lireLS(LS.alertesFermees);
  return m && typeof m === "object" ? m : {};
}
function fermerAlerte(cle) {
  const m = alertesFermees();
  const limite = Date.now() - 14 * 86400000;
  for (const k of Object.keys(m)) if (m[k] < limite) delete m[k];
  m[cle] = Date.now();
  ecrireLS(LS.alertesFermees, m);
}
function bandeau(cle, cls, html) {
  if (alertesFermees()[cle]) return "";
  return `<div class="alerte${cls ? " " + cls : ""} avec-fermer"><div class="alerte-txt">${html}</div><button type="button" class="alerte-fermer" data-fermer-alerte="${esc(cle)}" aria-label="Fermer ce bandeau" title="Fermer">✕</button></div>`;
}

function alertes() {
  const d = S.donnees;
  const out = [];
  const push = (cle, cls, html) => { const b = bandeau(cle, cls, html); if (b) out.push(b); };
  const bj = briefDuJour();
  if (bj) push(`brief:${bj.date}:${bj.genere || ""}`, "ok", `✉ <b>Brief du jour</b> (${esc(quandCourt(new Date(bj.genere)))}) : ${esc(bj.objet || "")} <button class="bouton petit" data-vue="brief" style="margin-left:8px">Lire le brief</button>`);
  const au = d.automatisation || {};
  const genere = new Date(d.genere);
  const age = (Date.now() - genere) / 3600000;
  if (age > 30) push(`age:${d.genere || auj()}`, "", `Données des agents vieilles de ${Math.round(age)} h (dernière mise à jour : ${esc(quandCourt(genere))}). Les appels notés ici restent à jour.`);
  if (d.controle && d.controle.notes && d.controle.notes.length && (d.controle.quand || "").startsWith(auj())) {
    push(`controle:${d.controle.quand}:${d.controle.notes.join("|")}`, "ok", `<b>Contrôle du ${esc(d.controle.par || "brief")} :</b> ${d.controle.notes.map(inline).join(" ")}`);
  }
  if ((au.validations || []).length) push(`validations:${au.validations.map((v) => `${v.entreprise}:${v.etat}`).join("|")}`, "", `🎬 ${au.validations.length} vidéo(s) attendent ta validation (onglet Pilotage).`);
  if (au.zoho && au.zoho.feu && au.zoho.feu !== "VERT") push(`zoho:${au.zoho.feu}:${au.zoho.rebonds}:${au.zoho.alertes}`, "rouge", `Délivrabilité Zoho : feu ${esc(au.zoho.feu)} (rebonds ${esc(au.zoho.rebonds)}, alertes ${esc(au.zoho.alertes)}).`);
  if (au.pilotage && au.pilotage.actif === false) push(`pilotage_off:${auj()}`, "", `Automatisation coupée (agent du matin OFF).`);
  if (au.stock && au.stock.jours < 2) push(`stock:${auj()}:${au.stock.total}`, "", `Stock bas : ${au.stock.total} prospect(s) « À contacter » (~${au.stock.jours} jour(s) d'envoi).`);
  const testEvs = (S.journal.prospects || {})["test-esim@signalcraftapps.com"] || [];
  const testSms = testEvs.filter((e) => !e.supprime && e.type === "sms" && (e.quand || "").startsWith(auj()));
  const testRecus = testEvs.filter((e) => !e.supprime && e.type === "sms_recu" && (e.quand || "").startsWith(auj()));
  const testIa = testEvs.filter((e) => !e.supprime && e.type === "alerte_ia" && (e.quand || "").startsWith(auj()));
  if (testSms.length || testRecus.length || testIa.length) {
    const der = (testIa.length ? testIa : testRecus.length ? testRecus : testSms).slice(-1)[0];
    const recuTxt = testRecus.length ? ` · 📩 ${testRecus.length} réponse(s) reçue(s) (dernière : « ${testRecus[testRecus.length - 1].texte} »)` : "";
    const iaTxt = testIa.length ? ` · 🤖 ${testIa[testIa.length - 1].texte || testIa[testIa.length - 1].resume}` : "";
    push(`test_sms:${auj()}:${der.quand || ""}:${testSms.length}:${testRecus.length}:${testIa.length}`, "ok", `💬 <b>Test SMS eSIM réussi</b> (${esc(quandCourt(new Date(der.quand)))}) : ${esc((testSms[testSms.length - 1] || der).texte || "SMS envoyé via MacroDroid")}${esc(recuTxt)}${esc(iaTxt)}`);
  }
  const actionsIa = tous().filter((p) => ouvert(p) && p.nouveau && (p.sig.iaRep || []).some((e) => e.quand && Date.now() - new Date(e.quand) < 7 * 86400000));
  let nbIa = 0;
  for (const p of actionsIa) {
    const derIa = p.sig.iaRep[p.sig.iaRep.length - 1];
    const b = bandeau(`ia:${p.cle}:${derIa.quand || ""}`, "ok", `🔔 <b>Action requise · ${esc(p.nom)}</b> : ${esc(derIa.resume || derIa.texte || "Réponse à traiter")} <button class="bouton petit" data-fiche="${esc(p.cle)}" style="margin-left:8px">Ouvrir la fiche</button>`);
    if (b) { out.push(b); if (++nbIa >= 4) break; }
  }
  return out.join("");
}

// ---------------------------------------------------------------------------------------------------------------------
// Vue « Prospects »
// ---------------------------------------------------------------------------------------------------------------------
const FILTRES = [
  { k: "contactes", l: "Contactés", f: (p) => p.contacte },
  { k: "appeler", l: "À appeler (ont répondu)", f: (p) => p.contacte && ouvert(p) && (["a_rappeler", "interesse", "rdv"].includes(p.etat) || (p.nouveau && p.sig.chaleur >= 3)) },
  { k: "jour", l: "Action due", f: (p) => p.contacte && ouvert(p) && p.prochaine && p.prochaine.date && p.prochaine.date <= auj() },
  { k: "ouvert", l: "Ont ouvert la démo", f: (p) => p.sig.chaleur >= 1 },
  { k: "chauds", l: "Intéressés / RDV", f: (p) => ["a_rappeler", "interesse", "rdv"].includes(p.etat) },
  { k: "clients", l: "Clients", f: (p) => p.etat === "client" },
  { k: "fermes", l: "Fermés / sans suite", f: (p) => ["ferme", "sans_suite"].includes(p.etat) },
  { k: "avenir", l: "Pas encore contactés", f: (p) => !p.contacte },
  { k: "tous", l: "Tous", f: () => true },
];
function rendreProspects() {
  const P = tous();
  const flt = FILTRES.find((f) => f.k === S.filtre) || FILTRES[0];
  const q = S.recherche.trim().toLowerCase();
  const vagues = [...new Set(P.map((p) => p.vague).filter(Boolean))].sort().reverse();
  let L = P.filter(flt.f).filter((p) => !S.vague || p.vague === S.vague);
  if (q) L = L.filter((p) => [p.nom, p.entreprise, p.ville, p.gerant, p.tel, p.email, p.prestations].join(" ").toLowerCase().includes(q));
  const tri = {
    action: (a, b) => (a.prochaine && a.prochaine.date || "9999").localeCompare(b.prochaine && b.prochaine.date || "9999") || b.sig.chaleur - a.sig.chaleur || (a.n || 999) - (b.n || 999),
    n: (a, b) => (a.n || 999) - (b.n || 999),
    chaleur: (a, b) => b.sig.chaleur - a.sig.chaleur || (b.sig.derniere || 0) - (a.sig.derniere || 0),
    nom: (a, b) => a.nom.localeCompare(b.nom, "fr"),
  }[S.tri];
  L.sort(tri);
  let h = `<div class="titre-page"><h1>Prospects</h1><span class="doux">${P.filter((p) => p.contacte).length} contactés · ${P.length} au total</span></div>`;
  h += `<div class="filtres">${FILTRES.map((f) => `<button data-filtre="${f.k}" class="${f.k === S.filtre ? "actif" : ""}">${f.l}<span class="n">${P.filter(f.f).length}</span></button>`).join("")}</div>`;
  h += `<div class="outils"><input type="search" id="recherche" placeholder="Rechercher (nom, ville, téléphone…)" value="${esc(S.recherche)}">
    <select id="vague"><option value="">Toutes les vagues</option>${vagues.map((v) => `<option value="${v}" ${v === S.vague ? "selected" : ""}>Vague du ${jourCourt(v)} ${v.slice(8, 10)}/${v.slice(5, 7)}</option>`).join("")}</select>
    <select id="tri">${[["action", "Tri : prochaine action"], ["n", "Tri : n°"], ["chaleur", "Tri : intérêt pour la démo"], ["nom", "Tri : nom"]].map(([k, l]) => `<option value="${k}" ${k === S.tri ? "selected" : ""}>${l}</option>`).join("")}</select></div>`;
  if (!L.length) return h + `<p class="vide">Aucun prospect dans cette vue.</p>`;
  h += `<table class="liste"><thead><tr><th>N°</th><th>Entreprise</th><th>Vague</th><th>Démo</th><th>Appels</th><th>État</th><th>Prochaine action</th></tr></thead><tbody>`;
  for (const p of L) {
    h += `<tr data-fiche="${esc(p.cle)}">
      <td class="c-n num">${p.n || ""}</td>
      <td class="c-nom"><b>${esc(p.nom)}</b><div class="doux petit">${esc([p.ville, p.tel].filter(Boolean).join(" · "))}</div></td>
      <td class="c-vague doux petit">${p.vague ? esc(jourCourt(p.vague)) : esc(p.priorite ? "Prio " + p.priorite : "")}</td>
      <td class="c-demo">${puceDemo(p)}</td>
      <td class="c-appels">${p.contacte ? tentatives(p) : ""}</td>
      <td class="c-etat">${puceEtat(p)}</td>
      <td class="c-action"><span class="puce ${classeProchaine(p)}">${esc(libProchaine(p) || "—")}</span></td>
    </tr>`;
  }
  return h + `</tbody></table>`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Fiche prospect (volet)
// ---------------------------------------------------------------------------------------------------------------------
function persoScript(p) {
  if (!p) return (t) => t;
  const prochainJour = (() => {
    const d = (p.plan && [p.plan.appel2, p.plan.cloture].find((x) => x && x > auj())) || prochainOuvre(auj());
    return JOURS_LONG[new Date(d + "T12:00").getDay()];
  })();
  return (t) => String(t)
    .replace(/Bonjour \[Prénom\]/g, p.gerant ? `Bonjour ${p.gerant}` : "Bonjour")
    .replace(/\[Prénom \/ au responsable\]/g, p.gerant || "au responsable")
    .replace(/\[Prénom\]/g, p.gerant || "Madame, Monsieur")
    .replace(/\[Entreprise\]/g, p.nom)
    .replace(/\[lien \/apercu(\.html)?\]/g, p.apercu || "[lien de la démo]")
    .replace(/\[jour\] vers \[heure\]/g, `${prochainJour} vers ${p.tel_type === "mobile" ? "8 h" : "9 h"}`)
    .replace(/\[jour\]/g, prochainJour);
}
function texteSection(motif) {
  const s = ((S.donnees && S.donnees.script) || []).find((x) => motif.test(x.titre));
  return s ? s.md : "";
}
function texteSms(p) {
  const m = texteSection(/SMS/i);
  const bq = m.split("\n").filter((l) => l.startsWith(">")).map((l) => l.replace(/^>\s?/, "")).join(" ").replace(/^«\s*|\s*»$/g, "");
  return persoScript(p)(bq);
}
function texteCloture(p) {
  const m = /```[a-z]*\n([\s\S]*?)```/.exec(texteSection(/clôture/i));
  return m ? persoScript(p)(m[1].trim()) : "";
}

function chronologie(p) {
  const items = [];
  for (const e of p.evs) {
    const ic = e.type === "appel" ? (RES[e.resultat] && RES[e.resultat].g === "oui" ? "🟢" : RES[e.resultat] && RES[e.resultat].g === "fin" ? "⛔" : "📞") : (TYPES[e.type] || {}).ic || "•";
    const det = [e.rappel ? `${e.type === "appel" && e.resultat === "rdv" ? "RDV" : "Rappel"} : ${quandCourt(e.rappel.length > 10 ? e.rappel : e.rappel + "T00:00").replace(/ 00:00$/, "")}` : "", e.sms ? "SMS envoyé" : "", e.texte || ""].filter(Boolean).join("\n");
    items.push({ d: new Date(e.quand), h: `<li><span>${ic}</span><span><b>${esc(libelleEv(e))}</b> <span class="doux petit">(${esc(e.par || "")})</span>${det ? `<div class="note">${esc(det)}</div>` : ""}</span><span class="q">${esc(quandCourt(e.quand))}<br><button class="suppr" data-suppr="${esc(e.id)}" title="Annuler cette saisie">annuler</button></span></li>` });
  }
  if (p.envoi) items.push({ d: new Date(p.envoi), h: `<li><span>✉️</span><span>Mail de prospection avec la démo${p.video_envoyee ? ` · ${lien(p.video_envoyee, "lien envoyé")}` : ""}</span><span class="q">${esc(quandCourt(p.envoi))}</span></li>` });
  for (const r of p.sig.rep) items.push({ d: new Date(r.quand), h: `<li><span>🔥</span><span><b>A répondu</b> : « ${esc(r.objet)} »<div class="note">${esc(r.extrait || "")}</div></span><span class="q">${esc(quandCourt(r.quand))}</span></li>` });
  for (const t of p.sig.test) items.push({ d: new Date(t.quand), h: `<li><span>🔥</span><span><b>A testé la démo</b> (simulation envoyée)</span><span class="q">${esc(quandCourt(t.quand))}</span></li>` });
  const lib = { vue: "A ouvert la démo", video: "A lancé la vidéo", calcul: "A manipulé le simulateur" };
  for (const v of p.sig.vis) items.push({ d: v.d, h: `<li><span>${v.e === "vue" ? "👀" : v.e === "video" ? "▶️" : "🧮"}</span><span>${lib[v.e] || v.e} <span class="doux petit">(${esc([v.appareil, v.ville].filter(Boolean).join(", "))})</span></span><span class="q">${esc(quandCourt(v.d))}</span></li>` });
  items.sort((a, b) => b.d - a.d);
  return items.length ? `<ul class="chrono">${items.map((x) => x.h).join("")}</ul>` : `<p class="vide">Rien pour l'instant.</p>`;
}

function formAppel(p) {
  const defaut = prochainOuvre(auj());
  return `<form id="f-appel" data-cle="${esc(p.cle)}">
    <div class="choix">${RESULTATS.map((r) => `<label class="g-${r.g}"><input type="radio" name="resultat" value="${r.k}" required> ${esc(r.l)}</label>`).join("")}</div>
    <div class="ligne-champs" id="f-appel-date" hidden>
      <label class="champ"><span id="f-appel-date-l">Rappeler le</span><input type="date" name="date" value="${defaut}"></label>
      <label class="champ">Heure<input type="time" name="heure" value="${p.tel_type === "mobile" ? "08:00" : "09:00"}"></label>
    </div>
    ${p.tel_type === "mobile" ? `<div class="case" id="f-appel-sms" hidden><label><input type="checkbox" name="sms"> SMS du §2.5 bis envoyé</label><span class="petit">· ${lienSms(p, "ouvrir le SMS prérempli")}</span></div>` : ""}
    <label class="champ">Note (ce qu'il a dit, ses mots exacts, le prénom du standard…)<textarea name="texte" placeholder="Ex. : rappeler après 17 h, c'est sa femme qui gère les devis"></textarea></label>
    <div class="raccourcis" id="f-appel-obj" hidden>${OBJECTIONS.map((o) => `<button type="button" data-ajout="${esc(o)}">${esc(o)}</button>`).join("")}</div>
    <div class="barre-actions"><button class="bouton plein" type="submit">Enregistrer l'appel</button></div>
  </form>`;
}
function lienSms(p, txt) {
  return `<a href="sms:${esc(telUri(p.tel))}?&body=${encodeURIComponent(texteSms(p))}" data-stop>${esc(txt)}</a>`;
}
function formAutre(p) {
  return `<form id="f-autre" data-cle="${esc(p.cle)}">
    <div class="ligne-champs">
      <label class="champ">Action<select name="type">${AUTRES.map((a) => `<option value="${a.k}">${a.ic} ${esc(a.l)}</option>`).join("")}</select></label>
    </div>
    <div class="ligne-champs" id="f-autre-date" hidden>
      <label class="champ">Date<input type="date" name="date" value="${prochainOuvre(auj())}"></label>
      <label class="champ">Heure (facultatif)<input type="time" name="heure"></label>
    </div>
    <label class="champ">Note<textarea name="texte"></textarea></label>
    <div class="barre-actions"><button class="bouton" type="submit">Enregistrer</button></div>
  </form>`;
}

function ouvrirFiche(cle, garderScroll = false) {
  const p = tous().find((x) => x.cle === cle);
  if (!p) return;
  S.ouvert = cle;
  S.saisie = false;
  const v = $("#volet");
  const boite = $(".volet-boite", v);
  const y = garderScroll ? boite.scrollTop : 0;
  const google = p.note_google ? `${p.note_google.replace(".", ",")}/5${p.avis_google ? ` (${p.avis_google} avis)` : ""}` : "";
  const contacts = [
    p.tel ? `<a class="bouton plein" href="tel:${esc(telUri(p.tel))}">📞 ${esc(p.tel)}</a>` : "",
    p.tel && p.tel_type === "mobile" ? `<a class="bouton" href="sms:${esc(telUri(p.tel))}?&body=${encodeURIComponent(texteSms(p))}">💬 SMS</a>` : "",
    p.apercu ? `<a class="bouton" href="${esc(avecMoi(p.apercu))}" target="_blank" rel="noopener noreferrer">▶ Démo</a>` : "",
    p.site ? `<a class="bouton" href="${esc(p.site)}" target="_blank" rel="noopener noreferrer">🌐 Site</a>` : "",
    p.email ? `<a class="bouton" href="mailto:${esc(p.email)}">✉ Mail</a>` : "",
    `<button class="bouton" data-script="${esc(p.cle)}">✆ Script</button>`,
  ].join("");
  const clo = texteCloture(p);
  const h = `<div class="volet-tete">
      <div><h2 id="volet-titre">${p.n ? `<span class="num">${p.n}.</span> ` : ""}${esc(p.nom)}</h2>
      <div class="doux petit">${esc([p.ville, p.gerant ? "gérant : " + p.gerant : "gérant à confirmer", p.tel_type].filter(Boolean).join(" · "))}</div></div>
      <button class="bouton rond fermer" data-fermer aria-label="Fermer">✕</button>
    </div>
    <div class="volet-corps">
      <div class="puces">${puceEtat(p)}${p.prochaine ? `<span class="puce ${classeProchaine(p)}">${esc(libProchaine(p))}</span>` : ""}${puceDemo(p)}${p.priorite ? `<span class="puce">Prio ${esc(p.priorite)}</span>` : ""}${google ? `<span class="puce">★ ${esc(google)}</span>` : ""}</div>
      <div class="contact">${contacts}</div>
      ${p.contacte ? `<section class="bloc" style="margin-top:12px"><h2>Noter un appel</h2>${formAppel(p)}</section>` : `<div class="alerte" style="margin-top:12px">Pas encore contacté : ${esc(p.statut_csv || "")}</div>`}
      ${p.fiche_md ? `<section class="bloc"><h2>Fiche d'appel</h2>${md(p.fiche_md)}${p.notes_md ? `<p><b>Notes (§4) :</b> ${inline(p.notes_md)}</p>` : ""}</section>` : ""}
      <section class="bloc"><h2>Historique et signaux</h2>${chronologie(p)}</section>
      ${p.contacte ? `<details class="sec"><summary>Autre action (SMS, clôture, rappel, RDV fait, signé, note)</summary><div class="contenu">${formAutre(p)}</div></details>` : ""}
      ${clo && p.contacte ? `<details class="sec"><summary>Mail de clôture prêt à copier</summary><div class="contenu md"><div class="copiable"><pre>${esc(clo)}</pre>${boutonCopier(clo)}</div><p class="doux petit">À envoyer depuis Zoho, dans le fil du premier mail (objet « Re: … »), puis Autre action → Mail de clôture envoyé.</p></div></details>` : ""}
      <details class="sec"><summary>Coordonnées et infos</summary><div class="contenu"><dl class="infos">
        <dt>Entreprise</dt><dd>${esc(p.entreprise)}</dd>
        <dt>E-mail</dt><dd>${esc(p.email)}</dd>
        <dt>Site</dt><dd>${p.site ? lien(p.site, esc(p.site)) : ""}</dd>
        <dt>Prestations</dt><dd>${esc(p.prestations)}</dd>
        <dt>Démo</dt><dd>${p.apercu ? lien(p.apercu, esc(p.apercu)) : "—"}</dd>
        <dt>Statut CSV</dt><dd>${esc(p.statut_csv)}</dd>
        <dt>Plan</dt><dd>${ETAPES.map((e) => (p.plan || {})[e] ? `${ETAPE_L[e]} ${jourCourt(p.plan[e])}` : "").filter(Boolean).join(" · ") || "—"}</dd>
        <dt>Source</dt><dd>${esc(p.source || "liste jour 1")}</dd>
      </dl></div></details>
    </div>`;
  $("#volet-contenu").innerHTML = h;
  v.hidden = false;
  document.body.style.overflow = "hidden";
  boite.scrollTop = y;
  if (!garderScroll && location.hash !== `#p=${encodeURIComponent(cle)}`) history.pushState({ fiche: cle }, "", `#p=${encodeURIComponent(cle)}`);
}
function fermerFiche(depuisHistorique = false) {
  S.ouvert = null;
  S.saisie = false;
  $("#volet").hidden = true;
  document.body.style.overflow = "";
  if (!depuisHistorique && location.hash.startsWith("#p=")) history.back();
}

// ---------------------------------------------------------------------------------------------------------------------
// Vue « Script »
// ---------------------------------------------------------------------------------------------------------------------
function rendreScript() {
  const P = tous().filter((p) => p.contacte && ouvert(p)).sort((a, b) => (a.n || 999) - (b.n || 999));
  const p = P.find((x) => x.cle === S.scriptPour) || tous().find((x) => x.cle === S.scriptPour);
  const perso = persoScript(p);
  let h = `<div class="titre-page"><h1>Script d'appel</h1></div>
    <div class="outils"><select id="script-pour"><option value="">Script générique</option>${P.map((x) => `<option value="${esc(x.cle)}" ${x.cle === S.scriptPour ? "selected" : ""}>${x.n}. ${esc(x.nom)}</option>`).join("")}</select>
    ${p ? `<button class="bouton" data-fiche="${esc(p.cle)}">Ouvrir sa fiche</button>${p.tel ? `<a class="bouton plein" href="tel:${esc(telUri(p.tel))}">📞 ${esc(p.tel)}</a>` : ""}` : ""}</div>`;
  if (p && p.fiche_md) {
    const acc = /\*\*Accroche :\*\*\s*(.*)/.exec(p.fiche_md);
    const inf = /\*\*Infos pour improviser :\*\*\s*(.*)/.exec(p.fiche_md);
    h += `<section class="bloc"><h2>Pour ${esc(p.nom)}</h2>${acc ? `<p><b>Accroche :</b> ${inline(acc[1])}</p>` : ""}${inf ? `<p><b>Infos :</b> ${inline(inf[1])}</p>` : ""}${puceDemo(p)}</section>`;
  }
  const secs = (S.donnees && S.donnees.script) || [];
  secs.forEach((s, i) => {
    const ouvre = i < 3 || /Objections/i.test(s.titre);
    h += `<details class="sec" ${ouvre ? "open" : ""}><summary>${inline(s.titre)}</summary>${md(s.md, perso)}</details>`;
  });
  return h;
}

// ---------------------------------------------------------------------------------------------------------------------
// Vue « Pilotage »
// ---------------------------------------------------------------------------------------------------------------------
function rendrePilotage() {
  const d = S.donnees;
  const au = d.automatisation || {};
  const P = tous();
  const envoyes = P.filter((p) => p.contacte);
  const etages = [
    ["Mails envoyés", envoyes.length],
    ["Démo ouverte", envoyes.filter((p) => p.sig.chaleur >= 1).length],
    ["Appelés", envoyes.filter((p) => p.appels.length).length],
    ["Joints", envoyes.filter((p) => p.joint).length],
    ["Intéressés", envoyes.filter((p) => ["interesse", "rdv", "client"].includes(p.etat) || p.evs.some((e) => ["interesse", "rdv"].includes(e.resultat) || e.type === "rdv_fait")).length],
    ["RDV", envoyes.filter((p) => p.evs.some((e) => e.resultat === "rdv" || e.type === "rdv_fait")).length],
    ["Clients", envoyes.filter((p) => p.etat === "client").length],
  ];
  const max = Math.max(1, etages[0][1]);
  const pil = au.pilotage || {};
  let h = `<div class="titre-page"><h1>Pilotage</h1><span class="doux">données des agents : ${esc(quandCourt(d.genere))} (${esc(d.par || "?")})</span></div>`;
  h += alertes();
  h += `<div class="grille">`;
  h += `<section class="bloc"><h2>Entonnoir</h2><div class="entonnoir">${etages.map(([l, n]) => `<div class="etage"><span>${l}</span><span class="barre"><span style="width:${Math.round((100 * n) / max)}%"></span></span><span class="n">${n}</span></div>`).join("")}</div>
    <p class="doux petit">Repère : sur 15 appels, 6 à 9 joints, 2 à 4 qui veulent voir la démo, 0 à 1 client. Offre pionnier : ${Math.max(0, 3 - etages[6][1])} place(s) restante(s) sur 3.</p></section>`;
  h += `<section class="bloc"><h2>Agent du matin</h2>
    <div class="barre-actions" style="margin-bottom:10px">
      <button class="bouton ${pil.actif ? "plein" : ""}" data-pilote="actif">${pil.actif ? "● Automatisation ON" : "○ Automatisation OFF"}</button>
      <button class="bouton ${pil.envoi_mails ? "plein" : ""}" data-pilote="envoi_mails">${pil.envoi_mails ? "● Envoi des mails ON" : "○ Envoi des mails OFF"}</button>
      <button class="bouton ${pil.sms_auto !== false ? "plein" : ""}" data-pilote="sms_auto">${pil.sms_auto !== false ? "● SMS auto ON" : "○ SMS auto OFF"}</button>
    </div>
    <dl class="infos"><dt>Mails / jour</dt><dd>${esc(pil.mails_par_jour)} (${esc(pil.envoi_debut)}–${esc(pil.envoi_fin)})</dd>
    <dt>Jours off</dt><dd>${esc((pil.jours_off || []).join(", ") || "aucun")}</dd>
    <dt>Stock</dt><dd>${esc(au.stock ? `${au.stock.total} « À contacter » (${Object.entries(au.stock.par_priorite || {}).map(([k, v]) => `${k} ${v}`).join(", ") || "—"}) · ~${au.stock.jours} j · cible ${pil.stock_cible}` : "?")}</dd>
    <dt>Démos prêtes</dt><dd>${esc(au.pretes ?? "?")} en attente d'envoi</dd>
    <dt>Délivrabilité</dt><dd>${au.zoho && !au.zoho.erreur ? esc(`feu ${au.zoho.feu} · ${au.zoho.mails_14j} mails (14 j) · rebonds ${au.zoho.rebonds} (${au.zoho.taux_rebond_pct} %) · alertes ${au.zoho.alertes}`) : `<span class="doux">non lue (${esc((au.zoho || {}).erreur || "?")})</span>`}</dd>
    <dt>Exclusivités</dt><dd>${esc((au.exclusivites || []).map((x) => x.client || x.nom || JSON.stringify(x)).join(", ") || "aucune")}</dd></dl>
    <p class="petit"><a href="https://github.com/${CONFIG.depot}/edit/${CONFIG.branche}/${CONFIG.pilotage}" target="_blank" rel="noopener">Modifier pilotage.toml</a> · <a href="https://claude.ai/code/routines" target="_blank" rel="noopener">Tâches planifiées</a></p></section>`;
  h += `</div>`;
  if ((au.validations || []).length) h += `<section class="bloc"><h2>🎬 Vidéos à valider</h2><ul class="chrono">${au.validations.map((v) => `<li><span>🎬</span><span>${esc(v.entreprise)} · ${v.etat === "en_attente" ? "réponds « ok » au mail [Validation vidéo] ou donne tes consignes" : "consignes reçues, refaite au prochain 4 h"}</span><span class="q">${lien(v.lien, "voir")}</span></li>`).join("")}</ul></section>`;
  h += `<section class="bloc"><h2>Comptes rendus des agents</h2>${(au.journaux || []).map((j, i) => `<details class="sec" ${i === 0 ? "open" : ""}><summary>${esc(jourCourt(j.date))} ${esc(j.date.slice(8, 10) + "/" + j.date.slice(5, 7))} · ${j.type === "reappro" ? "réappro du dimanche" : `agent de 4 h${j.decision ? " : " + esc(j.decision) : ""}`}</summary>${md(j.md)}</details>`).join("") || `<p class="vide">Aucun journal.</p>`}</section>`;
  h += `<details class="sec"><summary>Calendrier des vagues</summary><div class="contenu md"><table><thead><tr><th>Jour</th><th>Quoi</th><th>Qui</th></tr></thead><tbody>${(d.calendrier || []).map((c) => `<tr><td>${inline(c.jour)}</td><td>${inline(c.quoi)}</td><td>${inline(c.qui)}</td></tr>`).join("")}</tbody></table></div></details>`;
  h += `<details class="sec"><summary>Suppression des démos non converties (J+45)</summary><div class="contenu md"><table><thead><tr><th>Vague</th><th>Envoi</th><th>Clôture</th><th>À supprimer à partir du</th></tr></thead><tbody>${(d.suppression || []).map((c) => `<tr><td>${inline(c.vague)}</td><td>${inline(c.envoi)}</td><td>${inline(c.cloture)}</td><td>${inline(c.supprimer)}</td></tr>`).join("")}</tbody></table><p class="doux petit">Garder les démos des prospects qui ont répondu, pris RDV ou signé.</p></div></details>`;
  h += `<section class="bloc"><h2>Cet appareil</h2>
    <p class="petit">Appareil : <b>${esc(appareil())}</b> · visites en direct : ${S.visites ? "OK" : `<span class="doux">indisponibles (${esc(S.erreurVisites || "?")}), celles des agents sont affichées</span>`} · ${attente().length} saisie(s) en attente d'envoi.</p>
    <div class="barre-actions"><button class="bouton" data-action="qr">📱 Connecter mon téléphone</button><button class="bouton" data-action="renommer">Renommer cet appareil</button><button class="bouton danger" data-action="oublier">Déconnecter cet appareil</button></div>
    <div id="qr-zone" hidden></div></section>`;
  return h;
}

function appliquerPilotage(toml) {
  const au = (S.donnees.automatisation ||= {});
  const pil = (au.pilotage ||= {});
  const val = (k) => { const m = new RegExp(`^${k}\\s*=\\s*(.+?)\\s*(#.*)?$`, "m").exec(toml); return m ? m[1] : null; };
  for (const k of ["actif", "envoi_mails", "sms_auto"]) { const v = val(k); if (v === "true" || v === "false") pil[k] = v === "true"; }
  const n = val("mails_par_jour");
  if (n && /^\d+$/.test(n)) pil.mails_par_jour = +n;
  const off = val("jours_off");
  if (off) pil.jours_off = [...off.matchAll(/"(\d{4}-\d{2}-\d{2})"/g)].map((x) => x[1]);
}

function basculerPilotage(cle) {
  const pil = (S.donnees.automatisation || {}).pilotage || {};
  const nv = !pil[cle];
  const libs = {
    actif: ["l'automatisation (agent du matin)", "Automatisation"],
    envoi_mails: ["l'envoi des mails par l'agent", "Envoi des mails"],
    sms_auto: ["l'envoi automatique des SMS", "SMS auto"],
    triage_ia: ["le triage IA des réponses", "Triage IA"],
  };
  const [lib, labelToast] = libs[cle] || [cle, cle];
  return (async () => {
    if (!confirm(`${nv ? "Rallumer" : "Couper"} ${lib} ?`)) return;
    try {
      etatSync("attente", "Écriture…");
      const { texte, sha } = await lireFichier(CONFIG.pilotage);
      const re = new RegExp(`^${cle}\\s*=\\s*(true|false)`, "m");
      if (!texte || !re.test(texte)) throw new Error(`ligne « ${cle} = … » introuvable`);
      const r = await ecrireFichier(CONFIG.pilotage, texte.replace(re, `${cle} = ${nv}`), sha, `pilotage (tableau, ${appareil()}) : ${cle} = ${nv}`);
      if (r.conflit) throw new Error("fichier modifié entre-temps, réessaie");
      pil[cle] = nv;
      ecrireLS(LS.donnees, S.donnees);
      toast(`${labelToast} : ${nv ? "ON" : "OFF"} ✓`);
      etatSync("ok", "À jour");
      rendre();
    } catch (e) {
      if (e instanceof ErreurAcces) return rendreAcces("Jeton refusé par GitHub.");
      etatSync("erreur", "Erreur");
      toast(`Impossible : ${e.message || e}`);
    }
  })();
}

// ---------------------------------------------------------------------------------------------------------------------
// Accès (jeton) et appairage du téléphone
// ---------------------------------------------------------------------------------------------------------------------
function rendreAcces(message = "") {
  const lienJeton = "https://github.com/settings/personal-access-tokens/new?name=Tableau%2004&description=Tableau%20de%20bord%20projet%2004%20(PC%20et%20t%C3%A9l%C3%A9phone)&target_name=Pierre38610&expires_in=365&contents=write";
  $("#onglets").hidden = true;
  $("#app").innerHTML = `<div class="acces bloc">
    <h2>🔒 Appareil non autorisé</h2>
    ${message ? `<div class="alerte rouge" style="margin-top:10px">${esc(message)}</div>` : ""}
    <p>Ce tableau lit et écrit le dépôt privé <b>${esc(CONFIG.depot)}</b>. Il ne contient aucune donnée : il faut un jeton GitHub, enregistré une seule fois sur chaque appareil (PC, téléphone).</p>
    <ol>
      <li><a href="${lienJeton}" target="_blank" rel="noopener">Créer le jeton sur GitHub</a> (une seule fois) :
        <b>Repository access</b> → <i>Only select repositories</i> → <b>paysagistes-automatisation</b> ;
        <b>Permissions</b> → <i>Contents</i> : <b>Read and write</b> ; expiration 1 an. Puis <i>Generate token</i> et copie-le.</li>
      <li>Colle-le ici :</li>
    </ol>
    <form id="f-jeton" class="ligne-champs"><input class="champ" type="password" name="jeton" placeholder="github_pat_…" autocomplete="off" required style="flex:3 1 260px;padding:10px;border:1px solid var(--ligne);border-radius:9px;background:var(--surface)"><button class="bouton plein" type="submit">Autoriser cet appareil</button></form>
    <p class="doux petit">Téléphone : sur le PC déjà autorisé, onglet <b>Pilotage → Connecter mon téléphone</b>, puis scanne le QR code avec l'appareil photo.
    Sur iPhone, si tu ajoutes le site à l'écran d'accueil, fais-le avant, puis colle le jeton dans l'appli de l'écran d'accueil (elle a sa propre mémoire).</p>
  </div>`;
}
async function validerJeton(j) {
  const r = await fetch(`https://api.github.com/repos/${CONFIG.depot}`, { headers: { Authorization: `Bearer ${j}`, Accept: "application/vnd.github+json" }, cache: "no-store" });
  if (!r.ok) return false;
  const x = await r.json();
  return x.full_name === CONFIG.depot && (!x.permissions || x.permissions.push !== false);
}
async function enregistrerJeton(j) {
  j = j.trim();
  if (!(await validerJeton(j))) { toast("Jeton refusé : vérifie le dépôt choisi et la permission Contents (Read and write)", 5000); return false; }
  S.jeton = j;
  localStorage.setItem(LS.jeton, j);
  $("#onglets").hidden = false;
  toast("Appareil autorisé ✓");
  $("#app").innerHTML = `<p class="vide">Chargement…</p>`;
  await synchroniser();
  return true;
}
function afficherQr() {
  const z = $("#qr-zone");
  if (!z) return;
  if (!z.hidden) { z.hidden = true; z.innerHTML = ""; return; }
  const url = `${location.origin}${location.pathname}#jeton=${encodeURIComponent(S.jeton)}`;
  const qr = qrcode(0, "L");
  qr.addData(url);
  qr.make();
  z.innerHTML = `<div class="alerte" style="margin-top:12px">Scanne avec l'appareil photo du téléphone. <b>Ce QR contient ton jeton : ne le montre à personne.</b> Il disparaît dans 60 s.</div><div class="qr"><img alt="QR code d'appairage" src="${qr.createDataURL(6, 3)}"></div>`;
  z.hidden = false;
  clearTimeout(afficherQr.t);
  afficherQr.t = setTimeout(() => { z.hidden = true; z.innerHTML = ""; }, 60000);
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendu général et événements
// ---------------------------------------------------------------------------------------------------------------------
function rendre() {
  if (!S.jeton) return rendreAcces();
  COPIES.length = 0;
  document.querySelectorAll("#onglets button").forEach((b) => b.classList.toggle("actif", b.dataset.vue === S.vue));
  if (!S.donnees) { $("#app").innerHTML = `<p class="vide">${S.enCours ? "Chargement des données…" : "Pas encore de données (suivi/donnees.json absent du dépôt : lance « python automation/daily.py tableau » puis publie)."}</p>`; return; }
  const P = tous();
  const a = auj();
  const planJour = planPourDate(a, P);
  const restPlan = planJour.toi.filter((t) => !tacheEtat(t.id)).length + planJour.missions.filter((m) => !tacheEtat(m.id)).length;
  const restPros = P.filter((p) => p.contacte && ouvert(p) && p.prochaine && p.prochaine.date && p.prochaine.date <= a).length;
  const n = restPlan + restPros;
  const b = $('#onglets button[data-vue="jour"]');
  let badge = $(".badge", b);
  if (n) { if (!badge) { badge = document.createElement("span"); badge.className = "badge"; b.appendChild(badge); } badge.textContent = n; } else if (badge) badge.remove();
  const focus = document.activeElement && document.activeElement.id === "recherche";
  majBadgeBrief();
  majBadgeNotifs();
  const html = { brief: rendreBrief, jour: rendreJour, avenir: rendreAvenir, prospects: rendreProspects, script: rendreScript, pilotage: rendrePilotage }[S.vue]();
  $("#app").innerHTML = html;
  if (focus) { const r = $("#recherche"); r.focus(); r.setSelectionRange(r.value.length, r.value.length); }
  if (S.ouvert && !$("#volet").hidden && !S.saisie) ouvrirFiche(S.ouvert, true);
}

document.addEventListener("click", async (ev) => {
  const t = ev.target;
  const stop = t.closest("[data-stop], a[href]");
  const c = t.closest("[data-copier]");
  if (c) {
    ev.preventDefault();
    try { await navigator.clipboard.writeText(COPIES[+c.dataset.copier]); toast("Copié ✓"); } catch { toast("Copie impossible"); }
    return;
  }
  const fa = t.closest("[data-fermer-alerte]");
  if (fa) {
    fermerAlerte(fa.dataset.fermerAlerte);
    const el = fa.closest(".alerte");
    if (el) el.remove();
    return;
  }
  if (t.closest("[data-fermer]")) return fermerFiche();
  if (t.closest("#btn-notifs")) return ouvrirNotifs();
  const nf = t.closest("[data-notif-filtre]");
  if (nf) { S.notifFiltre = nf.dataset.notifFiltre; return ouvrirNotifs(true); }
  const cf = t.closest("[data-checklist-filtre]");
  if (cf) { S.checklistFiltre = cf.dataset.checklistFiltre; return rendre(); }
  const ah = t.closest("[data-avenir-horizon]");
  if (ah) { S.avenirHorizon = ah.dataset.avenirHorizon; return rendre(); }
  const af = t.closest("[data-avenir-filtre]");
  if (af) { S.avenirFiltre = af.dataset.avenirFiltre; return rendre(); }
  const nv = t.closest("[data-notif-vue]");
  if (nv) { S.vue = nv.dataset.notifVue; fermerFiche(); window.scrollTo(0, 0); return rendre(); }
  const vue = t.closest("[data-vue]");
  if (vue) { S.vue = vue.dataset.vue; window.scrollTo(0, 0); return rendre(); }
  const flt = t.closest("[data-filtre]");
  if (flt) { S.filtre = flt.dataset.filtre; return rendre(); }
  const scr = t.closest("[data-script]");
  if (scr) { S.scriptPour = scr.dataset.script; S.vue = "script"; fermerFiche(); window.scrollTo(0, 0); return rendre(); }
  const sup = t.closest("[data-suppr]");
  if (sup) {
    if (!confirm("Annuler cette saisie ?")) return;
    return enregistrerSuppression(S.ouvert, sup.dataset.suppr);
  }
  const aj = t.closest("[data-ajout]");
  if (aj) { const ta = $('#f-appel textarea[name="texte"]'); ta.value = (ta.value ? ta.value.replace(/\s*$/, " · ") : "") + aj.dataset.ajout; return; }
  const pil = t.closest("[data-pilote]");
  if (pil) return basculerPilotage(pil.dataset.pilote);
  const act = t.closest("[data-action]");
  if (act) {
    if (act.dataset.action === "qr") return afficherQr();
    if (act.dataset.action === "renommer") { const n = prompt("Nom de cet appareil (affiché dans l'historique) :", appareil()); if (n) { localStorage.setItem(LS.appareil, n.trim()); rendre(); } return; }
    if (act.dataset.action === "oublier") {
      if (!confirm("Retirer le jeton et les données de cet appareil ?")) return;
      if (attente().length && !confirm(`${attente().length} saisie(s) pas encore envoyée(s) seront perdues. Continuer ?`)) return;
      Object.values(LS).forEach((k) => localStorage.removeItem(k));
      location.reload();
    }
    return;
  }
  if (stop) return;
  const f = t.closest("[data-fiche]");
  if (f) return ouvrirFiche(f.dataset.fiche);
});
$("#sync").addEventListener("click", () => synchroniser());

async function enregistrerSuppression(cle, id) {
  const f = attente();
  f.push({ cle, ev: { id, supprime: true } });
  ecrireLS(LS.attente, f);
  S.journal = fusion(S.journal, journalAttente());
  rendre();
  await synchroniser(true);
  toast("Saisie annulée");
}

document.addEventListener("change", async (ev) => {
  const t = ev.target;
  if (t.matches("input[data-tache-id]")) {
    return basculerTache(t.dataset.tacheId, t.checked, t.dataset.tacheLabel || t.dataset.tacheId);
  }
  if (t.matches("input[data-check-prospect]")) {
    const cle = t.dataset.checkProspect;
    const etape = t.dataset.etape || "appel1";
    const canal = t.dataset.canal || "sms";
    if (t.checked) {
      if (etape === "rappel" || etape === "rdv") {
        t.checked = false;
        return ouvrirFiche(cle);
      }
      const type = etape === "cloture" ? "mail_cloture" : (canal === "sms" ? "sms" : "message");
      return enregistrer(cle, { type, texte: "Coché depuis la checklist" });
    }
    const p = tous().find((x) => x.cle === cle);
    const evFait = p ? evFaitAujourdhui(p, auj()) : null;
    if (!evFait || !evFait.id) {
      t.checked = true;
      return toast("Enregistré dans le CSV par l'agent (non modifiable ici)", 3500);
    }
    if (/MacroDroid|Agent/i.test(evFait.par || "") && !confirm(`Décocher cette action enregistrée par ${evFait.par} ?`)) {
      t.checked = true;
      return;
    }
    return enregistrerSuppression(cle, evFait.id);
  }
  if (t.closest("#volet form")) S.saisie = true;
  if (t.id === "vague") { S.vague = t.value; return rendre(); }
  if (t.id === "tri") { S.tri = t.value; return rendre(); }
  if (t.id === "script-pour") { S.scriptPour = t.value; return rendre(); }
  if (t.name === "resultat") {
    const r = RES[t.value];
    $("#f-appel-date").hidden = !r.date;
    $("#f-appel-date-l").textContent = t.value === "rdv" ? "RDV le" : "Rappeler le";
    $('#f-appel input[name="date"]').required = r.date === "obligatoire";
    $("#f-appel-obj").hidden = r.g !== "fin";
    const sms = $("#f-appel-sms");
    if (sms) sms.hidden = r.g !== "non";
  }
  if (t.closest("#f-autre") && t.name === "type") {
    const a = TYPES[t.value];
    $("#f-autre-date").hidden = !a.date;
    $('#f-autre input[name="date"]').required = a.date === "obligatoire";
  }
});
document.addEventListener("input", (ev) => {
  if (ev.target.id === "recherche") { S.recherche = ev.target.value; rendre(); }
  if (ev.target.closest("#volet form")) S.saisie = true;
});
document.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const fd = new FormData(f);
  if (f.id === "f-jeton") return enregistrerJeton(fd.get("jeton") || "");
  const cle = f.dataset.cle;
  const quand = (d, h) => (d ? (h ? `${d}T${h}` : d) : null);
  if (f.id === "f-appel") {
    const r = RES[fd.get("resultat")];
    if (!r) return toast("Choisis le résultat de l'appel");
    const ev2 = { type: "appel", resultat: r.k };
    const rap = r.date ? quand(fd.get("date"), fd.get("heure")) : null;
    if (rap) ev2.rappel = rap;
    if (fd.get("sms") && r.g === "non") ev2.sms = true;
    if ((fd.get("texte") || "").trim()) ev2.texte = fd.get("texte").trim();
    if (r.k === "ne_plus_contacter") toast("Pense aussi au CSV : Statut = « Ne plus contacter »", 4000);
    return enregistrer(cle, ev2);
  }
  if (f.id === "f-autre") {
    const a = TYPES[fd.get("type")];
    const ev2 = { type: a.k };
    const rap = a.date ? quand(fd.get("date"), fd.get("heure")) : null;
    if (rap) ev2.rappel = rap;
    if ((fd.get("texte") || "").trim()) ev2.texte = fd.get("texte").trim();
    if (a.k === "note" && !ev2.texte) return toast("Écris la note");
    return enregistrer(cle, ev2);
  }
});
window.addEventListener("popstate", () => { if (!location.hash.startsWith("#p=") && S.ouvert) fermerFiche(true); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && S.ouvert) fermerFiche(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && (!S.sync.quand || Date.now() - S.sync.quand > 60000)) synchroniser(true);
});
window.addEventListener("online", () => synchroniser(true));
setInterval(() => { if (document.visibilityState === "visible") synchroniser(true); }, CONFIG.rafraichir);

// Démarrage
(async function demarrer() {
  const m = /#jeton=([^&]+)/.exec(location.hash);
  if (m) {
    history.replaceState(null, "", location.pathname);
    await enregistrerJeton(decodeURIComponent(m[1]));
    return;
  }
  if (!S.jeton) return rendreAcces();
  if (location.hash.startsWith("#p=")) history.replaceState(null, "", location.pathname);
  etatSync("attente", "Chargement…");
  rendre();
  await synchroniser();
})();

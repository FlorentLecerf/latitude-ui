#!/usr/bin/env bun
// Monte une vidéo face caméra de Florent : coupes, sous-titres calés au mot, titre d'accroche, incrustations du moteur.
// L'agent fait le montage lui-même, avec ffmpeg, whisper.cpp et le Chrome installé ; rien ne passe par un logiciel de montage.
//
//   bun montage.ts <montage.json> --sortie <dossier> [--nom <base>] [--transcription]
//
//   --transcription  coupe et transcrit seulement, puis affiche les sous-titres avec leurs temps (sur la vidéo coupée) :
//                    on relit le texte (corrections) et on choisit les moments des incrustations avant le rendu
//
// Le fichier de montage (JSON, seul ou dans le premier bloc ```json d'un Markdown) :
// {
//   "source": "/chemin/du/rush.mov",                      la prise de Florent, 9x16
//   "coupes": [[0, 1.3], [94.35, 95.25]],                  passages à retirer, en secondes de la PRISE
//   "titre": { "lignes": ["Tout était prêt.", "*Sauf moi.*"], "jusqua": 5, "fin": 4 },   accroche en haut, *accent* terracotta :
//            les « jusqua » premières secondes, puis de retour sur les « fin » dernières (0 : pas de retour)
//   "sous_titres": { "decalage": 0.3, "corrections": { "boîtes en": "watts en" } },   false pour s'en passer
//   "incrustations": [ { "fond": "plafond", "debut": 20.5, "duree": 6 } ],          en secondes de la vidéo COUPÉE
//   "miniature": 1.0,                                       instant de la miniature (défaut : 1 s)
//   "ecrans": { ... }                                        reel TEXTE sur la prise (voir plus bas), à la place des sous-titres
// }
// Un reel texte (« "ecrans" », validé par Florent le 07/12/2026 sur la prise du footing) : la prise en fond, sans son, et
// des écrans de texte noir sur bandeaux blancs arrondis qui prennent TOUTE la hauteur de l'image, par-dessus Florent
// (« il faut que le texte prenne toute la hauteur de l'écran ») ; la même taille de texte sur chaque écran, ajustée pour
// remplir le plus chargé ; chaque écran reste « duree_min » secondes au moins (8 par défaut) : la prise trop courte se
// BOUCLE, jamais ralentie (le ralenti saccade).
//   "ecrans": { "titre": "Faire du sport quand on dirige : du temps perdu ?", "titre_lignes": ["Faire du sport", "quand on dirige :", "du temps perdu ?"],
//               "pages": [ { "blocs": [ { "h": "CE QU'ON ENTEND", "items": ["1/ « … »", "…"] } ], "cta": "…" } ],
//               "duree_min": 8, "son": false }
//
// Une prise HDR de l'iPhone (HLG ou PQ) est d'abord passée en SDR par la conversion d'Apple (avconvert) : ffmpeg seul la
// convertit sans adapter les couleurs, image délavée (Florent, 07/12/2026 : « la qualité de la vidéo est vraiment pas bonne »).
// Une incrustation est le décor seul d'un fond du moteur (« "fond" », deux tons), sur fond transparent, posé en bas du
// cadre sous les sous-titres. "plein": "<scénario.md>" pose à la place une courte vidéo animée en plein écran (le son
// de Florent continue dessous).
//
// Sorties : <nom>.mp4 (H.264, son AAC) et <nom>-miniature.jpg. Le travail intermédiaire (prise coupée, transcription,
// images des sous-titres, incrustations) reste dans <sortie>/.travail-<nom>/ et sert de cache d'un passage à l'autre.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { ouvrirChrome, lireScenario, rendreIncrustation, preparer, image, ffmpeg } from "./rendre.ts";

const ICI = import.meta.dir, FONTS = join(ICI, "../tools/fonts"), FPS = 30;
const MODELE = join(process.env.HOME!, ".cache/whisper.cpp/ggml-medium.bin");
const BT709 = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"];
const Y_SOUS_TITRES = 1380, Y_TITRE = 130; // centre des sous-titres (sous le menton, validé le 20/11/2026), haut du filet du titre (registre fin, 23/11)

const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`${cmd} : ${(r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" ")}`);
  return r.stdout;
};
const duree = (f: string) => parseFloat(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]));
const typo = (s: string) => s.replace(/'/g, "’").replace(/\s*([?!:;»])/g, " $1").replace(/«\s*/g, "« ").replace(/\s+/g, " ").trim();
const echap = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

// 1. la prise coupée : on garde le complément des coupes
// 0. la prise HDR de l'iPhone (HLG « arib-std-b67 » ou PQ « smpte2084 ») passe en SDR par la conversion d'Apple, qui adapte
// les couleurs (ffmpeg seul les délave). Plafond d'Apple : 10,5 Mb/s en H.264, quel que soit le réglage (testé le 07/12).
function versSdr(src: string, travail: string) {
  const trc = run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", src]).trim();
  if (!/arib-std-b67|smpte2084/.test(trc)) return src;
  const sdr = join(travail, "sdr.mp4");
  if (!existsSync(sdr) || Bun.file(sdr).lastModified < Bun.file(src).lastModified) {
    run("avconvert", ["--source", src, "--preset", "Preset1920x1080", "--output", sdr, "--replace"]);
    console.log(`prise HDR (${trc}) passée en SDR par avconvert`);
  }
  return sdr;
}

function couper(m: any, travail: string) {
  let src = resolve(m.source.replace(/^~/, process.env.HOME!)), sortie = join(travail, "coupe.mp4"), cle = join(travail, "coupe.cle");
  if (!existsSync(src)) throw new Error(`rush introuvable : ${src}`);
  const signature = JSON.stringify([src, m.coupes || [], m.ecrans ? "ecrans" : ""]);
  if (existsSync(sortie) && existsSync(cle) && readFileSync(cle, "utf8") === signature) return sortie;
  src = versSdr(src, travail);
  const D = duree(src), coupes = [...(m.coupes || [])].sort((a: number[], b: number[]) => a[0] - b[0]);
  const garde: number[][] = []; let t = 0;
  for (const [a, b] of coupes) { if (a > t) garde.push([t, a]); t = Math.max(t, b); }
  if (t < D) garde.push([t, D]);
  const fc = garde.map(([a, b], i) => `[0:v]trim=${a}:${b},setpts=PTS-STARTPTS[v${i}];[0:a]atrim=${a}:${b},asetpts=PTS-STARTPTS[a${i}]`).join(";")
    + ";" + garde.map((_, i) => `[v${i}][a${i}]`).join("") + `concat=n=${garde.length}:v=1:a=1[v][a]`;
  run("ffmpeg", ["-y", "-loglevel", "error", "-i", src, "-filter_complex", fc, "-map", "[v]", "-map", "[a]", "-r", String(FPS), "-c:v", "libx264", "-preset", "medium", "-crf", "14", "-pix_fmt", "yuv420p", ...BT709, "-c:a", "aac", "-b:a", "192k", sortie]);
  writeFileSync(cle, signature);
  return sortie;
}

// 2. la transcription au mot (whisper.cpp, modèle medium, en français), en cache
function transcrire(coupe: string, travail: string): [number, number, string][] {
  const json = join(travail, "mots.json");
  if (existsSync(json) && Bun.file(json).lastModified > Bun.file(coupe).lastModified) return JSON.parse(readFileSync(json, "utf8"));
  if (!existsSync(MODELE)) throw new Error(`modèle whisper absent : ${MODELE} (curl -L -o "${MODELE}" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin)`);
  const wav = join(travail, "son.wav");
  run("ffmpeg", ["-y", "-loglevel", "error", "-i", coupe, "-ar", "16000", "-ac", "1", wav]);
  run("whisper-cli", ["-m", MODELE, "-l", "fr", "-ml", "1", "-sow", "-oj", "-of", join(travail, "whisper"), "-f", wav]);
  const brut = JSON.parse(readFileSync(join(travail, "whisper.json"), "utf8")).transcription;
  const mots = brut.map((x: any) => [x.offsets.from / 1000, x.offsets.to / 1000, x.text.trim()]).filter((x: any) => x[2]);
  writeFileSync(json, JSON.stringify(mots));
  return mots;
}

// 3. les sous-titres : des groupes de 4 mots ou 22 signes au plus, coupés après la ponctuation, retardés de « decalage »
function grouper(mots: [number, number, string][], st: any) {
  const groupes: [number, number, string][] = []; let cur: [number, number, string][] = [];
  const vider = () => { if (cur.length) groupes.push([cur[0][0], cur[cur.length - 1][1], cur.map((c) => c[2]).join(" ")]); cur = []; };
  for (const w of mots) {
    if (cur.length && ([...cur.map((c) => c[2]), w[2]].join(" ").length > 22 || cur.length >= 4)) vider();
    cur.push(w);
    if (/[.,?!»:]$/.test(w[2])) vider();
  }
  vider();
  const dec = st?.decalage ?? 0.3, corr = Object.entries(st?.corrections || {}) as [string, string][];
  return groupes.map(([a, b, t], k) => {
    for (const [de, vers] of corr) t = t.split(de).join(vers);
    const suivant = k + 1 < groupes.length ? groupes[k + 1][0] + dec : b + dec + 0.6;
    return [a + dec, suivant - (b + dec) > 0.5 ? b + dec + 0.5 : suivant - 0.01, typo(t)] as [number, number, string];
  });
}

// 4. les images fixes (sous-titres, titre), rendues par Chrome aux polices de la marque, fond transparent
async function rendreImages(c: any, groupes: [number, number, string][], titre: any, travail: string) {
  const page = join(travail, "textes.html");
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>
@font-face{font-family:"DM Serif Display";src:url("file://${FONTS}/DMSerifDisplay-Regular.ttf")}
@font-face{font-family:"DM Sans";font-weight:800;src:url("file://${FONTS}/DMSans-ExtraBold.ttf")}
html,body{margin:0;background:transparent}
#b{position:absolute;left:0;top:0;display:inline-block;white-space:nowrap}
.st{font:800 72px/1 "DM Sans";color:#E07855;background:rgba(17,17,17,.92);border-radius:24px;padding:20px 36px 24px}
/* le titre, au registre fin (Florent, 23/11 : le bandeau noir « pas assez raffiné ») : pas d'aplat, un voile dégradé très doux
   sur le haut de l'image, un filet terracotta de 2 px, le serif plus fin, l'accent en couleur de texte */
.ti{width:1080px;height:520px;box-sizing:border-box;padding-top:${Y_TITRE}px;text-align:center;white-space:normal;
  background:linear-gradient(to bottom,rgba(20,19,18,.62),rgba(20,19,18,.36) 50%,rgba(20,19,18,0));
  font:400 72px/1.1 "DM Serif Display";letter-spacing:-.005em;color:#FBF8F4;text-shadow:0 2px 22px rgba(0,0,0,.35)}
.ti::before{content:"";display:block;width:72px;height:2px;background:#E07855;margin:0 auto 30px}
.ti i{font-style:normal;color:#E07855}
</style><div id="b"></div>`);
  await c.cdp("Emulation.setDeviceMetricsOverride", { width: 1080, height: 1920, deviceScaleFactor: 1, mobile: false });
  await c.cdp("Page.navigate", { url: "file://" + encodeURI(page) });
  for (let i = 0; i < 50 && (await c.js(`!!document.getElementById("b") && document.readyState === "complete"`).catch(() => false)) !== true; i++) await Bun.sleep(100);
  await c.js(`document.fonts.load('800 72px "DM Sans"').then(() => document.fonts.load('72px "DM Serif Display"'))`);
  await c.cdp("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  const cliche = async (cls: string, html: string, fichier: string) => {
    const r = await c.js(`(() => { const b = document.getElementById("b"); b.className = ${JSON.stringify(cls)}; b.innerHTML = ${JSON.stringify(html)}; const r = b.getBoundingClientRect(); return [r.width, r.height]; })()`);
    if (cls === "st" && r[0] > 1000) throw new Error(`texte trop large pour l'écran (${Math.round(r[0])} px) : ${html.replace(/<[^>]+>/g, "")}`);
    const shot = await c.cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: Math.ceil(r[0]), height: Math.ceil(r[1]), scale: 1 } });
    writeFileSync(fichier, Buffer.from(shot.result.data, "base64"));
  };
  mkdirSync(join(travail, "st"), { recursive: true });
  const fichiers: string[] = [];
  for (const [k, g] of groupes.entries()) { const f = join(travail, "st", `${String(k).padStart(3, "0")}.png`); await cliche("st", echap(g[2]), f); fichiers.push(f); }
  let titrePng: string | null = null;
  if (titre?.lignes?.length) {
    titrePng = join(travail, "titre.png");
    await cliche("ti", titre.lignes.map((l: string) => echap(typo(l)).replace(/\*([^*]+)\*/g, "<i>$1</i>")).join("<br>"), titrePng);
  }
  await c.cdp("Emulation.setDefaultBackgroundColorOverride", {});
  return { fichiers, titrePng };
}

// 4 bis. les écrans d'un reel texte : bandeaux blancs, texte noir, sur toute la hauteur (Florent, 07/12/2026). Une seule taille
// de texte pour tous les écrans, la plus grande qui fait tenir le plus chargé ; espaces insécables du français (« », : ? ! %),
// et les deux derniers mots d'un élément liés pour ne jamais laisser un mot seul sur sa ligne.
const NBSP = "\u00a0";
const insecables = (s: string) => echap(s.replace(/'/g, "’")).replace(/«\s*/g, "«" + NBSP).replace(/\s*([»:;?!%])/g, NBSP + "$1")
  .replace(/(\d+) sur (\d+)/g, "$1" + NBSP + "sur" + NBSP + "$2").replace(/ ([^ ]+)$/, NBSP + "$1");
async function rendreEcrans(c: any, e: any, travail: string) {
  const page = join(travail, "ecrans.html"), HAUT = 150, ZONE = 1560; // de 150 à 1 710 px : sous la barre du haut, au-dessus des boutons du bas
  const titre = (e.titre_lignes || [e.titre]).map(insecables).join("<br>");
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>
@font-face{font-family:"DM Sans";font-weight:500;src:url("file://${FONTS}/dm-sans-500.woff")}
@font-face{font-family:"DM Sans";font-weight:800;src:url("file://${FONTS}/DMSans-ExtraBold.ttf")}
html,body{margin:0;width:1080px;height:1920px;background:transparent;overflow:hidden;font-family:"DM Sans";color:#111}
#z{position:absolute;top:${HAUT}px;left:44px;right:44px;height:${ZONE}px;display:flex;flex-direction:column;justify-content:space-between}
.t{text-align:center;font-weight:800;font-size:66px;line-height:1.36}
p{margin:0 0 .22em;line-height:1.36;font-weight:500}
p.h{font-weight:800;font-size:.92em;letter-spacing:.05em;margin-top:.7em}
p.h:first-child{margin-top:0}
p.c{font-weight:800;text-align:center}
span{background:#fff;padding:.08em .4em;border-radius:.32em;-webkit-box-decoration-break:clone;box-decoration-break:clone}
</style><div id="z"></div>`);
  await c.cdp("Emulation.setDeviceMetricsOverride", { width: 1080, height: 1920, deviceScaleFactor: 1, mobile: false });
  await c.cdp("Page.navigate", { url: "file://" + encodeURI(page) });
  for (let i = 0; i < 50 && (await c.js(`!!document.getElementById("z") && document.readyState === "complete"`).catch(() => false)) !== true; i++) await Bun.sleep(100);
  await c.js(`document.fonts.load('500 40px "DM Sans"').then(() => document.fonts.load('800 40px "DM Sans"'))`);
  const html = (pg: any) => `<div class="t"><span>${titre}</span></div><div>` + (pg.blocs || []).map((b: any) =>
      (b.h ? `<p class="h"><span>${insecables(b.h)}</span></p>` : "") + (b.items || []).map((x: string) => `<p><span>${insecables(x)}</span></p>`).join("")).join("")
    + `</div>` + (pg.cta ? `<p class="c"><span>${insecables(pg.cta)}</span></p>` : "");
  // la plus grande taille qui laisse au moins 130 px d'air entre les blocs, page par page, puis la plus petite des pages
  const tailles: number[] = [];
  for (const pg of e.pages) tailles.push(await c.js(`(() => { const z = document.getElementById("z"); z.innerHTML = ${JSON.stringify(html(pg))};
    let f = 30; const tient = () => [...z.children].reduce((a, x) => a + x.offsetHeight, 0) + 130 <= z.clientHeight;
    z.style.fontSize = f + "px"; while (f < 80) { z.style.fontSize = (f + 0.5) + "px"; if (!tient()) break; f += 0.5; } return f; })()`));
  const f = Math.min(...tailles);
  await c.cdp("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  const cliche = async (inner: string, fichier: string, haut = HAUT) => {
    await c.js(`(() => { const z = document.getElementById("z"); z.style.top = "${haut}px"; z.style.fontSize = "${f}px"; z.innerHTML = ${JSON.stringify(inner)}; })()`);
    const shot = await c.cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 1080, height: 1920, scale: 1 } });
    writeFileSync(fichier, Buffer.from(shot.result.data, "base64"));
  };
  const fichiers: string[] = [];
  for (const [k, pg] of e.pages.entries()) { const fi = join(travail, `ecran-${k + 1}.png`); await cliche(html(pg), fi); fichiers.push(fi); }
  // la miniature : le titre seul, descendu dans la zone centrale 3:4 que gardent les grilles des profils (240 à 1 680 px)
  const titreMini = join(travail, "ecran-titre.png");
  await cliche(`<div class="t"><span>${titre}</span></div>`, titreMini, 330);
  await c.cdp("Emulation.setDefaultBackgroundColorOverride", {});
  console.log(`écrans : ${fichiers.length}, texte à ${f} px (tailles possibles par écran : ${tailles.join(", ")})`);
  return { fichiers, titreMini };
}

// le reel texte : la prise (bouclée si elle est trop courte pour laisser chaque écran « duree_min » secondes), sans son par
// défaut, et les écrans en fondu, à parts égales
async function reelTexte(m: any, coupe: string, D0: number, sortie: string, nom: string, travail: string) {
  const e = m.ecrans, N = e.pages.length, D = Math.max(D0, N * Number(e.duree_min ?? 8));
  const c = await ouvrirChrome();
  try {
    const { fichiers, titreMini } = await rendreEcrans(c, e, travail);
    const P = D / N, entrees = [...(D > D0 ? ["-stream_loop", "-1"] : []), "-i", coupe], fc: string[] = [];
    let v = "[0:v]";
    fichiers.forEach((fi, k) => {
      entrees.push("-loop", "1", "-t", String(D), "-i", fi);
      const a = k * P, b = (k + 1) * P, fin = k < N - 1 ? `,fade=out:st=${(b - 0.25).toFixed(2)}:d=0.25:alpha=1` : "";
      fc.push(`[${k + 1}:v]format=rgba,fade=in:st=${a.toFixed(2)}:d=${k ? 0.25 : 0.3}:alpha=1${fin}[e${k}]`, `${v}[e${k}]overlay=0:0[o${k}]`);
      v = `[o${k}]`;
    });
    fc.push(`${v}format=yuv420p[v]`);
    const son = e.son === true ? ["-map", "0:a"] : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
    if (e.son !== true) entrees.push(...son);
    const mp4 = join(sortie, `${nom}.mp4`);
    run("ffmpeg", ["-y", "-loglevel", "error", ...entrees, "-filter_complex", fc.join(";"), "-map", "[v]", ...(e.son === true ? ["-map", "0:a"] : ["-map", `${N + 1}:a`]),
      "-t", String(D), "-c:v", "libx264", "-preset", "slow", "-crf", "15", "-profile:v", "high", "-pix_fmt", "yuv420p", ...BT709,
      "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", mp4]);
    const jpg = join(sortie, `${nom}-miniature.jpg`);
    run("ffmpeg", ["-y", "-loglevel", "error", "-ss", String(m.miniature ?? Math.min(7, D0 / 2)), "-i", coupe, "-i", titreMini, "-filter_complex", "[0:v][1:v]overlay", "-frames:v", "1", "-q:v", "2", jpg]);
    console.log(`reel texte : ${D.toFixed(1)} s${D > D0 ? " (prise bouclée)" : ""}, ${N} écrans de ${P.toFixed(1)} s\nvidéo : ${mp4}\nminiature : ${jpg}`);
  } finally { c.fermer(); }
}

if (import.meta.main) {
  const args = process.argv.slice(2), opt = (n: string) => { const i = args.indexOf("--" + n); return i >= 0 ? args[i + 1] : undefined; };
  const fichier = args.find((a, i) => !a.startsWith("--") && !(args[i - 1] || "").match(/^--(sortie|nom)$/));
  if (!fichier || !opt("sortie")) { console.error("usage : bun montage.ts <montage.json|md> --sortie <dossier> [--nom <base>] [--transcription]"); process.exit(2); }
  const chemin = resolve(fichier), m = lireScenario(chemin), sortie = resolve(opt("sortie")!.replace(/^~/, process.env.HOME!));
  const nom = opt("nom") || basename(chemin, extname(chemin)).replace(/-montage$/, ""), travail = join(sortie, `.travail-${nom}`);
  mkdirSync(travail, { recursive: true });
  const debut = Date.now();
  let c: any;
  try {
    const coupe = couper(m, travail), D0 = duree(coupe);
    if (m.ecrans) { await reelTexte(m, coupe, D0, sortie, nom, travail); process.exit(0); }
    const D = D0;
    const groupes = m.sous_titres === false ? [] : grouper(transcrire(coupe, travail), m.sous_titres);
    console.log(`prise coupée : ${D.toFixed(1)} s, ${groupes.length} sous-titres`);
    if (args.includes("--transcription")) {
      for (const g of groupes) console.log(`${g[0].toFixed(2).padStart(6)}  ${g[2]}`);
      process.exit(0);
    }
    c = await ouvrirChrome();
    const { fichiers, titrePng } = await rendreImages(c, groupes, m.titre, travail);
    // les incrustations : le décor seul (transparent, en bas) ou une animation plein écran
    const incs: { f: string; debut: number; plein: boolean }[] = [];
    for (const [k, inc] of (m.incrustations || []).entries()) {
      const f = join(travail, `incrustation-${k}.${inc.plein ? "mp4" : "mov"}`);
      if (inc.plein) {
        const sc = lireScenario(resolve(dirname(chemin), inc.plein)), info = await preparer(c, sc, "9x16");
        const enc = ffmpeg(["-framerate", String(FPS), "-i", "-", "-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p", f]);
        for (let n = 0; n < Math.round(info.duree * FPS); n++) await enc.ecrire(await image(c, n / FPS));
        await enc.fermer();
      } else await rendreIncrustation(c, { fond: inc.fond || "courbe", duree: inc.duree || 6 }, f);
      if (inc.debut < 0 || inc.debut > D) throw new Error(`incrustation ${k + 1} : début ${inc.debut} s hors de la vidéo (${D.toFixed(1)} s)`);
      incs.push({ f, debut: inc.debut, plein: !!inc.plein });
      console.log(`incrustation ${k + 1} : ${inc.plein ? "plein écran " + inc.plein : "fond « " + (inc.fond || "courbe") + " »"} à ${inc.debut} s`);
    }
    // l'assemblage : incrustations (sous les textes), sous-titres, titre
    const entrees = ["-i", coupe], fc: string[] = []; let v = "[0:v]", n = 1;
    for (const x of incs) {
      entrees.push("-i", x.f);
      fc.push(`[${n}:v]setpts=PTS-STARTPTS+${x.debut}/TB[i${n}]`, `${v}[i${n}]overlay=eof_action=pass:format=auto[o${n}]`); v = `[o${n}]`; n++;
    }
    groupes.forEach((g, k) => {
      entrees.push("-i", fichiers[k]);
      fc.push(`${v}[${n}:v]overlay=x=(W-w)/2:y=${Y_SOUS_TITRES}-h/2:enable='between(t,${g[0].toFixed(2)},${g[1].toFixed(2)})'[o${n}]`); v = `[o${n}]`; n++;
    });
    if (titrePng) {
      // le titre et son voile, en fondu : au début (« jusqua », 5 s par défaut), puis de retour sur la fin (« fin » : les
      // dernières secondes, 4 par défaut ; 0 pour ne pas le remettre). Florent, 23/11 : plus longtemps en haut, et à la fin.
      const jusqua = Number(m.titre.jusqua ?? 5), retour = Number(m.titre.fin ?? 4);
      entrees.push("-loop", "1", "-t", String(jusqua + 0.1), "-i", titrePng);
      fc.push(`[${n}:v]format=rgba,fade=in:st=0:d=0.3:alpha=1,fade=out:st=${(jusqua - 0.5).toFixed(2)}:d=0.5:alpha=1[t${n}]`, `${v}[t${n}]overlay=0:0:eof_action=pass[o${n}]`); v = `[o${n}]`; n++;
      if (retour > 0) {
        const a = Math.max(jusqua + 1, D - retour);
        entrees.push("-loop", "1", "-t", String(D - a + 0.1), "-i", titrePng);
        fc.push(`[${n}:v]format=rgba,fade=in:st=0:d=0.5:alpha=1,setpts=PTS-STARTPTS+${a.toFixed(2)}/TB[t${n}]`, `${v}[t${n}]overlay=0:0:eof_action=pass[o${n}]`); v = `[o${n}]`; n++;
      }
    }
    const graphe = join(travail, "graphe.txt"); writeFileSync(graphe, fc.join(";") || "[0:v]null[o0]");
    const mp4 = join(sortie, `${nom}.mp4`);
    run("ffmpeg", ["-y", "-loglevel", "error", ...entrees, "-filter_complex_script", graphe, "-map", fc.length ? v : "[o0]", "-map", "0:a", "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-profile:v", "high", "-pix_fmt", "yuv420p", ...BT709, "-c:a", "copy", "-movflags", "+faststart", "-t", String(D), mp4]);
    // la miniature : la prise coupée sans sous-titre, le titre descendu dans la zone 3:4 (240 à 1 680 px) que gardent les grilles
    // des profils TikTok et Instagram (vu le 02/12 : le titre tout en haut sautait au recadrage)
    const jpg = join(sortie, `${nom}-miniature.jpg`);
    if (titrePng) run("ffmpeg", ["-y", "-loglevel", "error", "-ss", String(m.miniature ?? 1), "-i", coupe, "-i", titrePng, "-filter_complex", "[0:v][1:v]overlay=0:110", "-frames:v", "1", "-q:v", "2", jpg]);
    else run("ffmpeg", ["-y", "-loglevel", "error", "-ss", String(m.miniature ?? 1), "-i", mp4, "-frames:v", "1", "-q:v", "2", jpg]);
    console.log(`vidéo : ${mp4}\nminiature : ${jpg}\nfait en ${((Date.now() - debut) / 1000).toFixed(0)} s`);
  } catch (e: any) {
    console.error("ÉCHEC : " + (e?.message || e));
    process.exitCode = 1;
  } finally {
    c?.fermer();
  }
}

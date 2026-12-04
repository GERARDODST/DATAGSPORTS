/**
 * Simulador de partido por posesiones para parlays del mismo partido con piezas de jugadores.
 *
 * El marcador esperado de cada equipo lo fija el mercado (spread y total: en la validación del
 * protocolo las medias del mercado ganaron a las del modelo en el log-score del marcador exacto).
 * El análisis de jugadas y jugadores de la temporada decide CÓMO se llega a ese marcador:
 *
 *  1. Posesiones: mismo número para los dos equipos (ritmo del partido), y cada posesión termina en
 *     TD, intento de gol de campo o nada, con las tasas de la ofensiva contra las de la defensa rival
 *     (log5 contra la liga, encogidas con k posesiones), escaladas para que los puntos esperados sean
 *     los del mercado. El gol de campo se mete con la precisión del equipo (pateador).
 *  2. Jugadas: las posesiones que anotan son más largas; los pases y acarreos del equipo salen de
 *     las jugadas y de su proporción de pase, corregida por el guion (quien gana corre más).
 *  3. Jugadores: targets y acarreos por cuota reciente (los que no juegan se quitan), recepciones
 *     por % de atrapadas, yardas por recepción y por acarreo con su variabilidad; los TD por pase van
 *     al receptor según su cuota en zona roja y los TD por tierra al corredor según la suya.
 *  4. Yardas del QB = suma de las yardas de sus receptores (mismo partido simulado).
 *
 * Todo sale de la misma simulación: el TD de un corredor, las yardas de un receptor y los goles de
 * campo quedan correlacionados como en un partido real.
 */
export type TeamSimParams = {
  team: string;
  pTD: number; pFGA: number; fgAcc: number; tdPassShare: number; passRate: number;
  players: SimPlayer[];
  qb: { id: string; name: string } | null;
};
export type SimPlayer = {
  id: string; name: string; pos: string;
  tShare: number; cShare: number; rzRec: number; rzRush: number;
  catchRate: number; ypr: number; ypc: number;
  status: string | null;
};
export type GameSimParams = { home: TeamSimParams; away: TeamSimParams; muH: number; muA: number; drives: number; playsPerDrive: { td: number; fg: number; other: number } };
/** Variabilidad partido a partido: uso de cada jugador (cuota × gamma de media 1) y jugadas del equipo. */
export const SIM_NOISE = { usageCv: 0.35, playsCv: 0.1, passEffCv: 0.2, rushEffCv: 0.3 };

/** Generador reproducible (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function normal(r: () => number) {
  const u = Math.max(1e-12, r()), v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
/** Gamma(forma k, escala θ) — Marsaglia–Tsang. */
function gamma(r: () => number, k: number, theta: number): number {
  if (k < 1) return gamma(r, k + 1, theta) * Math.pow(r(), 1 / k);
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number, v: number;
    do { x = normal(r); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = r();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v * theta;
  }
}
const gammaMean = (r: () => number, mean: number, cv: number) => (mean <= 0 ? 0 : gamma(r, 1 / (cv * cv), mean * cv * cv));
const pick = (r: () => number, cum: number[]) => { const u = r() * cum[cum.length - 1]; let i = 0; while (i < cum.length - 1 && cum[i] < u) i++; return i; };
const cumOf = (w: number[]) => { const c: number[] = []; let s = 0; for (const x of w) { s += Math.max(0, x); c.push(s); } return c; };

/** Escala las tasas de TD e intento de FG para que los puntos esperados sean μ. */
function calibrate(t: TeamSimParams, drives: number, mu: number) {
  const ppd = t.pTD * 6.95 + t.pFGA * t.fgAcc * 3;
  let s = ppd > 0 ? mu / (drives * ppd) : 1;
  if ((t.pTD + t.pFGA) * s > 0.92) s = 0.92 / (t.pTD + t.pFGA);
  return { pTD: t.pTD * s, pFGA: t.pFGA * s };
}

export type SimOut = {
  n: number; h: Int16Array; a: Int16Array;
  /** Por equipo: goles de campo metidos. */
  fgH: Int8Array; fgA: Int8Array;
  players: { id: string; name: string; team: string; pos: string; td: Int8Array; rushYds: Int16Array; recYds: Int16Array; rec: Int8Array; passYds?: Int16Array; passTd?: Int8Array }[];
};

export function simulate(p: GameSimParams, n: number, seed = 1): SimOut {
  const r = rng(seed);
  const teams = [p.home, p.away];
  const cal = [calibrate(p.home, p.drives, p.muH), calibrate(p.away, p.drives, p.muA)];
  const out: SimOut = { n, h: new Int16Array(n), a: new Int16Array(n), fgH: new Int8Array(n), fgA: new Int8Array(n), players: [] };
  const slots = teams.map((t) => t.players.map((pl) => {
    const o = { id: pl.id, name: pl.name, team: t.team, pos: pl.pos, td: new Int8Array(n), rushYds: new Int16Array(n), recYds: new Int16Array(n), rec: new Int8Array(n) };
    out.players.push(o);
    return o;
  }));
  const qbSlots = teams.map((t, k) => {
    if (!t.qb) return null;
    const existing = slots[k].find((x) => x.id === t.qb!.id) as (SimOut["players"][number] | undefined);
    if (existing) { existing.passYds = new Int16Array(n); existing.passTd = new Int8Array(n); return existing; }
    const o = { id: t.qb.id, name: t.qb.name, team: t.team, pos: "QB", td: new Int8Array(n), rushYds: new Int16Array(n), recYds: new Int16Array(n), rec: new Int8Array(n), passYds: new Int16Array(n), passTd: new Int8Array(n) };
    out.players.push(o);
    return o;
  });
  // Pesos fijos por equipo (el resto de la cuota va a "otros").
  const prep = teams.map((t) => {
    const tw = t.players.map((x) => x.tShare), cw = t.players.map((x) => x.cShare);
    const tOther = Math.max(0.02, 1 - tw.reduce((s, x) => s + x, 0)), cOther = Math.max(0.02, 1 - cw.reduce((s, x) => s + x, 0));
    const rzT = t.players.map((x) => 0.7 * x.rzRec + 0.3 * x.tShare), rzC = t.players.map((x) => x.rzRush);
    const rzTOther = Math.max(0.03, 1 - rzT.reduce((s, x) => s + x, 0)), rzCOther = Math.max(0.03, 1 - rzC.reduce((s, x) => s + x, 0));
    return { tCum: cumOf([...tw, tOther]), cCum: cumOf([...cw, cOther]), rzTCum: cumOf([...rzT, rzTOther]), rzCCum: cumOf([...rzC, rzCOther]) };
  });
  for (let i = 0; i < n; i++) {
    const drives = Math.max(7, Math.round(p.drives + 1.1 * normal(r)));
    const pts = [0, 0], fg = [0, 0], plays = [0, 0], tdPass = [0, 0], tdRush = [0, 0];
    for (let k = 0; k < 2; k++) {
      const t = teams[k], c = cal[k];
      for (let d = 0; d < drives; d++) {
        const u = r();
        if (u < c.pTD) {
          pts[k] += r() < 0.94 ? 7 : 6; plays[k] += p.playsPerDrive.td;
          if (r() < t.tdPassShare) tdPass[k]++; else tdRush[k]++;
        } else if (u < c.pTD + c.pFGA) {
          plays[k] += p.playsPerDrive.fg;
          if (r() < t.fgAcc) { pts[k] += 3; fg[k]++; }
        } else plays[k] += p.playsPerDrive.other;
      }
    }
    out.h[i] = pts[0]; out.a[i] = pts[1]; out.fgH[i] = fg[0]; out.fgA[i] = fg[1];
    for (let k = 0; k < 2; k++) {
      const t = teams[k], pr = prep[k], lead = pts[k] - pts[1 - k];
      // Guion: quien va ganando corre más (±8 puntos porcentuales como máximo).
      const passRate = Math.min(0.75, Math.max(0.35, t.passRate - Math.max(-0.08, Math.min(0.08, 0.004 * lead))));
      const totalPlays = Math.max(20, Math.round(plays[k] * (1 + SIM_NOISE.playsCv * normal(r))));
      // Uso de este partido: cada jugador recibe más o menos que su cuota habitual.
      const uk = 1 / (SIM_NOISE.usageCv * SIM_NOISE.usageCv), ut = SIM_NOISE.usageCv * SIM_NOISE.usageCv;
      const tW = t.players.map((x) => x.tShare * gamma(r, uk, ut)), cW = t.players.map((x) => x.cShare * gamma(r, uk, ut));
      const tCum = cumOf([...tW, Math.max(0.02, 1 - t.players.reduce((s0, x) => s0 + x.tShare, 0))]);
      const cCum = cumOf([...cW, Math.max(0.02, 1 - t.players.reduce((s0, x) => s0 + x.cShare, 0))]);
      const att = Math.round(totalPlays * passRate), car = totalPlays - att;
      const sl = slots[k];
      let teamRecYds = 0;
      // Eficiencia del día: todo el ataque aéreo (o terrestre) rinde más o menos a la vez.
      const pe = gamma(r, 1 / SIM_NOISE.passEffCv ** 2, SIM_NOISE.passEffCv ** 2), re = gamma(r, 1 / SIM_NOISE.rushEffCv ** 2, SIM_NOISE.rushEffCv ** 2);
      for (let j = 0; j < att; j++) {
        const who = pick(r, tCum);
        if (who >= sl.length) { if (r() < 0.62) teamRecYds += gammaMean(r, 9.5 * pe, 0.9); continue; }
        const pl = t.players[who];
        if (r() < pl.catchRate) { const y = gammaMean(r, pl.ypr * pe, 0.85); sl[who].rec[i]++; sl[who].recYds[i] += Math.round(y); teamRecYds += y; }
      }
      for (let j = 0; j < car; j++) {
        const who = pick(r, cCum);
        if (who >= sl.length) continue;
        const y = gammaMean(r, Math.max(0.5, t.players[who].ypc * re + 1.5), 1.1) - 1.5; // permite acarreos negativos
        sl[who].rushYds[i] += Math.round(y);
      }
      for (let j = 0; j < tdPass[k]; j++) { const who = pick(r, pr.rzTCum); if (who < sl.length) sl[who].td[i]++; }
      for (let j = 0; j < tdRush[k]; j++) { const who = pick(r, pr.rzCCum); if (who < sl.length) sl[who].td[i]++; }
      const q = qbSlots[k];
      if (q) { q.passYds![i] = Math.round(teamRecYds); q.passTd![i] = tdPass[k]; }
    }
  }
  return out;
}

/**
 * Parlay del mismo partido (SGP): probabilidad CONJUNTA de varias piezas de un mismo partido.
 *
 * En un mismo partido las piezas están correlacionadas (si el favorito se despega, el total suele
 * subir), así que no se pueden multiplicar como si fueran independientes. Se modela el marcador
 * exacto de los dos equipos:
 *
 *  1. Puntos de un equipo: distribución discreta medida en los partidos ya jugados (2025 en
 *     adelante, solo anteriores al partido), con sus picos naturales (0, 3, 7, 10, 13, 14, 17, 20,
 *     21, 24, 27…), inclinada exponencialmente para que su media sea la proyectada:
 *        p_μ(s) ∝ base(s)·e^{λs},   λ tal que Σ s·p_μ(s) = μ        (máxima entropía)
 *  2. Partido: los dos marcadores son independientes dado un "ritmo" común k (las dos medias se
 *     multiplican por k, con log k ~ Normal y desviación σ_env):
 *        P(H = h, A = a) = Σ_j w_j · p_{k_j·μ_H}(h) · p_{k_j·μ_A}(a)
 *     La correlación entre piezas sale sola: el equipo que anota más tiene más varianza
 *     (favorito cubre ↔ Over) y el ritmo común mueve los dos marcadores juntos.
 *  3. Medias conservadoras: μ = μ_mercado + β·(μ_modelo − μ_mercado). β y σ_env se eligen con la
 *     validación del protocolo maximizando el log-score del marcador exacto.
 *
 * Se usa en el laboratorio para medir si modelar la correlación de las líneas del partido (lado +
 * total) mejora a multiplicarlas como independientes. Las combinaciones con jugadores salen del
 * simulador por posesiones (game-sim.ts).
 */
export const MAX_PTS = 70;
const NS = MAX_PTS + 1;
export type SgpParams = { beta: number; sigmaEnv: number; hold: number };
export const DEFAULT_SGP: SgpParams = { beta: 0.45, sigmaEnv: 0.08, hold: 0.025 };

/** Histograma de puntos por equipo con suavizado aditivo pequeño (no borra los picos). */
export function baseFromScores(scores: number[], alpha = 0.3) {
  const c = new Float64Array(NS).fill(alpha);
  for (const s of scores) c[Math.max(0, Math.min(MAX_PTS, Math.round(s)))] += 1;
  const z = c.reduce((a, b) => a + b, 0);
  return c.map((v) => v / z);
}

/** Inclinación exponencial: misma forma, media μ. */
export function tilt(base: Float64Array, mu: number) {
  let lam = 0;
  const out = new Float64Array(NS);
  for (let it = 0; it < 60; it++) {
    let z = 0;
    for (let s = 0; s < NS; s++) { out[s] = base[s] * Math.exp(lam * s); z += out[s]; }
    let m = 0, v = 0;
    for (let s = 0; s < NS; s++) { out[s] /= z; m += s * out[s]; }
    for (let s = 0; s < NS; s++) v += (s - m) ** 2 * out[s];
    const step = (mu - m) / Math.max(v, 1e-6);
    lam += Math.max(-0.5, Math.min(0.5, step));
    if (Math.abs(mu - m) < 1e-6) break;
  }
  return out;
}

// Gauss–Hermite (5 puntos) para log k ~ N(−σ²/2, σ²): media de k igual a 1.
const GH_X = [-2.0201828705, -0.9585724646, 0, 0.9585724646, 2.0201828705];
const GH_W = [0.0199532421, 0.3936193232, 0.9453087205, 0.3936193232, 0.0199532421].map((w) => w / Math.sqrt(Math.PI));

/** Distribución conjunta del marcador (fila = local, columna = visita). */
export function jointGrid(base: Float64Array, muH: number, muA: number, sigmaEnv: number) {
  const g = new Float64Array(NS * NS);
  const pts = sigmaEnv > 0 ? GH_X.map((x, j) => ({ k: Math.exp(Math.SQRT2 * sigmaEnv * x - sigmaEnv * sigmaEnv / 2), w: GH_W[j] })) : [{ k: 1, w: 1 }];
  for (const { k, w } of pts) {
    const ph = tilt(base, Math.max(1, muH * k)), pa = tilt(base, Math.max(1, muA * k));
    for (let h = 0; h < NS; h++) { const x = w * ph[h]; if (x < 1e-12) continue; for (let a = 0; a < NS; a++) g[h * NS + a] += x * pa[a]; }
  }
  return g;
}
export const scoreLogLik = (g: Float64Array, h: number, a: number) => Math.log(Math.max(1e-12, g[Math.min(MAX_PTS, h) * NS + Math.min(MAX_PTS, a)]));

/** Pieza: gana si s·valor + L > 0. valor: margen (local − visita), total, puntos del local o de la visita. */
export type Leg = {
  key: string; label: string; kind: "margin" | "total" | "home" | "away"; s: 1 | -1; L: number;
  market: string; team: string | null; real: number | null; alt: boolean;
};
const valueOf = (kind: Leg["kind"], h: number, a: number) => (kind === "margin" ? h - a : kind === "total" ? h + a : kind === "home" ? h : a);
/** Máscara de celdas ganadoras (el push cuenta como no ganada: estimación conservadora). */
export function legMask(leg: Leg) {
  const m = new Uint8Array(NS * NS);
  for (let h = 0; h < NS; h++) for (let a = 0; a < NS; a++) m[h * NS + a] = leg.s * valueOf(leg.kind, h, a) + leg.L > 0 ? 1 : 0;
  return m;
}
export function probAll(g: Float64Array, masks: Uint8Array[]) {
  let p = 0;
  outer: for (let i = 0; i < g.length; i++) {
    if (g[i] < 1e-12) continue;
    for (const m of masks) if (!m[i]) continue outer;
    p += g[i];
  }
  return p;
}

const fmtLine = (v: number) => (v === 0 ? "PK" : v > 0 ? `+${v}` : `${v}`);
export const decOf = (a: number) => (a > 0 ? 1 + a / 100 : 1 + 100 / -a);
export const amOfDec = (d: number) => (d >= 2 ? Math.round((d - 1) * 100) : Math.round(-100 / (d - 1)));
export const fairAm = (p: number) => amOfDec(1 / Math.max(1e-6, Math.min(0.999999, p)));

/** Piezas candidatas del partido: las 6 con momio real, spreads y totales alternativos y team totals. */
export function buildLegs(x: {
  home: string; away: string; spread: number; total: number;
  odds: { homeMl: number | null; awayMl: number | null; homeSpread: number | null; awaySpread: number | null; over: number | null; under: number | null };
}): Leg[] {
  const legs: Leg[] = [];
  const { home, away, spread, total, odds } = x;
  legs.push({ key: "ml-h", label: `${home} gana`, kind: "margin", s: 1, L: 0, market: "Moneyline", team: home, real: odds.homeMl, alt: false });
  legs.push({ key: "ml-a", label: `${away} gana`, kind: "margin", s: -1, L: 0, market: "Moneyline", team: away, real: odds.awayMl, alt: false });
  for (const [team, s, base, price, k] of [[home, 1, -spread, odds.homeSpread, "h"], [away, -1, spread, odds.awaySpread, "a"]] as const) {
    legs.push({ key: `sp-${k}`, label: `${team} ${fmtLine(base)}`, kind: "margin", s, L: base, market: "Spread", team, real: price ?? -110, alt: false });
    for (const d of [-7, -3, 3, 7, 10]) {
      const L = base + d;
      if (L === 0) continue;
      legs.push({ key: `sp-${k}${d > 0 ? "+" : ""}${d}`, label: `${team} ${fmtLine(L)}`, kind: "margin", s, L, market: "Spread alt.", team, real: null, alt: true });
    }
  }
  legs.push({ key: "o", label: `Over ${total}`, kind: "total", s: 1, L: -total, market: "Total", team: null, real: odds.over ?? -110, alt: false });
  legs.push({ key: "u", label: `Under ${total}`, kind: "total", s: -1, L: total, market: "Total", team: null, real: odds.under ?? -110, alt: false });
  for (const d of [-10, -6, -3, 3, 6, 10]) {
    legs.push({ key: `o${d}`, label: `Over ${total + d}`, kind: "total", s: 1, L: -(total + d), market: "Total alt.", team: null, real: null, alt: true });
    legs.push({ key: `u${d}`, label: `Under ${total + d}`, kind: "total", s: -1, L: total + d, market: "Total alt.", team: null, real: null, alt: true });
  }
  // Team totals: línea implícita del mercado (total/2 ± spread/2) redondeada a .5, y ±3.
  for (const [team, kind, implied] of [[home, "home", total / 2 + spread / 2], [away, "away", total / 2 - spread / 2]] as const) {
    const c = Math.floor(implied) + 0.5;
    for (const L of [c - 3, c, c + 3]) {
      legs.push({ key: `tt-${kind}-o${L}`, label: `${team} más de ${L} pts`, kind, s: 1, L: -L, market: "Team total", team, real: null, alt: true });
      legs.push({ key: `tt-${kind}-u${L}`, label: `${team} menos de ${L} pts`, kind, s: -1, L, market: "Team total", team, real: null, alt: true });
    }
  }
  return legs.filter((l) => l.real !== null || l.alt);
}

/** Marcador medio de cada equipo a partir del margen y el total. */
export const meansOf = (margin: number, total: number) => ({ h: Math.max(3, (total + margin) / 2), a: Math.max(3, (total - margin) / 2) });

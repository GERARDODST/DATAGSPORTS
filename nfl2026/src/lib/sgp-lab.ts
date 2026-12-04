/**
 * Laboratorio de parlays del mismo partido (SGP): ajuste, medición y combinaciones por partido.
 *
 *  - Ajuste (validación del protocolo: 2025 semana 10+ y 2026 hasta el corte): β (cuánto se mueve la
 *    media del marcador del mercado hacia la del modelo) y σ_env (ritmo común de los dos equipos),
 *    maximizando el log-score del marcador exacto.
 *  - En vivo solo se mide: log-score del marcador y combinaciones lado + total con la correlación
 *    contra multiplicarlas como independientes. (Las combinaciones con jugadores están en
 *    sgp-sim-lab.ts, con el simulador por posesiones.)
 */
import type { Records } from "./models/backtest";
import { inLive, inValid, inValidAux } from "./models/protocol";
import { baseFromScores, buildLegs, DEFAULT_SGP, jointGrid, legMask, meansOf, probAll, scoreLogLik, type SgpParams } from "./sgp-model";

const r4 = (v: number) => Number(v.toFixed(4));

export function sgpLab(run: { records: Records }, season: number) {
  const recs = run.records
    .filter((r) => r.g.spread !== null && r.g.total !== null && r.preds.final?.margin !== null && r.preds.final?.margin !== undefined && r.preds.final?.total !== null && r.preds.final?.total !== undefined)
    .sort((a, b) => (a.g.date < b.g.date ? -1 : a.g.date > b.g.date ? 1 : 0));
  const played = run.records.filter((r) => r.g.played).map((r) => ({ date: r.g.date, s: [r.g.hs, r.g.as] }));
  const baseCache = new Map<string, Float64Array>();
  // Puntos por equipo de los partidos jugados ANTES de la fecha (sin mirar el partido ni el futuro).
  const baseFor = (date: string) => {
    let b = baseCache.get(date);
    if (!b) { b = baseFromScores(played.filter((x) => x.date < date).flatMap((x) => x.s)); baseCache.set(date, b); }
    return b;
  };
  const means = (r: Records[number], beta: number) => {
    const mo = meansOf(r.preds.final.margin as number, r.preds.final.total as number);
    const mk = meansOf(r.g.spread as number, r.g.total as number);
    return { h: mk.h + beta * (mo.h - mk.h), a: mk.a + beta * (mo.a - mk.a), model: mo, market: mk };
  };
  const scored = (filter: (r: Records[number]) => boolean) => recs.filter((r) => r.g.played && filter(r));
  const valid = scored((r) => inValid(r.g) || inValidAux(r.g));
  const live = scored((r) => inLive(r.g) && r.g.season === season);
  const logScore = (rows: Records, beta: number, sigma: number) =>
    rows.reduce((s, r) => { const m = means(r, beta); return s + scoreLogLik(jointGrid(baseFor(r.g.date), m.h, m.a, sigma), r.g.hs, r.g.as); }, 0) / Math.max(1, rows.length);

  // Ajuste por cuadrícula en la validación.
  const grid = { beta: [0, 0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1], sigmaEnv: [0, 0.05, 0.1, 0.15, 0.2] };
  let best = { beta: DEFAULT_SGP.beta, sigmaEnv: DEFAULT_SGP.sigmaEnv, ll: -Infinity };
  for (const beta of grid.beta) for (const sigmaEnv of grid.sigmaEnv) {
    const ll = logScore(valid, beta, sigmaEnv);
    if (ll > best.ll) best = { beta, sigmaEnv, ll };
  }
  const params: SgpParams = { beta: best.beta, sigmaEnv: best.sigmaEnv, hold: DEFAULT_SGP.hold };
  const metric = (rows: Records) => ({
    games: rows.length,
    conservative: r4(logScore(rows, params.beta, params.sigmaEnv)),
    market: r4(logScore(rows, 0, params.sigmaEnv)),
    model: r4(logScore(rows, 1, params.sigmaEnv)),
    noPace: r4(logScore(rows, params.beta, 0)),
  });

  // Combinaciones lado + total (líneas principales) en vivo: conjunta contra producto de marginales.
  const pairs: { pJoint: number; pIndep: number; y: number }[] = [];
  for (const r of live) {
    const m = means(r, params.beta);
    const g = jointGrid(baseFor(r.g.date), m.h, m.a, params.sigmaEnv);
    const legs = buildLegs({ home: r.g.home, away: r.g.away, spread: r.g.spread as number, total: r.g.total as number, odds: { homeMl: null, awayMl: null, homeSpread: -110, awaySpread: -110, over: -110, under: -110 } });
    const sides = legs.filter((l) => l.key === "sp-h" || l.key === "sp-a"), tots = legs.filter((l) => l.key === "o" || l.key === "u");
    for (const sd of sides) for (const t of tots) {
      const ms = legMask(sd), mt = legMask(t);
      const pJ = probAll(g, [ms, mt]), pI = probAll(g, [ms]) * probAll(g, [mt]);
      const win = (l: typeof sd) => l.s * (l.kind === "margin" ? r.g.hs - r.g.as : r.g.hs + r.g.as) + l.L > 0;
      pairs.push({ pJoint: pJ, pIndep: pI, y: win(sd) && win(t) ? 1 : 0 });
    }
  }
  const ll = (p: number, y: number) => -(y ? Math.log(Math.max(1e-6, p)) : Math.log(Math.max(1e-6, 1 - p)));
  const pairMetrics = {
    n: pairs.length,
    logLossJoint: r4(pairs.reduce((s, x) => s + ll(x.pJoint, x.y), 0) / Math.max(1, pairs.length)),
    logLossIndep: r4(pairs.reduce((s, x) => s + ll(x.pIndep, x.y), 0) / Math.max(1, pairs.length)),
    hit: r4(pairs.reduce((s, x) => s + x.y, 0) / Math.max(1, pairs.length)),
    meanJoint: r4(pairs.reduce((s, x) => s + x.pJoint, 0) / Math.max(1, pairs.length)),
    meanIndep: r4(pairs.reduce((s, x) => s + x.pIndep, 0) / Math.max(1, pairs.length)),
    buckets: [[0, 0.2], [0.2, 0.25], [0.25, 0.3], [0.3, 0.35], [0.35, 1]].map(([lo, hi]) => {
      const sel = pairs.filter((x) => x.pJoint >= lo && x.pJoint < hi);
      return { range: `${Math.round(lo * 100)}–${Math.round(hi * 100)}%`, n: sel.length, p: sel.length ? r4(sel.reduce((s, x) => s + x.pJoint, 0) / sel.length) : null, hit: sel.length ? r4(sel.reduce((s, x) => s + x.y, 0) / sel.length) : null };
    }),
  };

  return {
    params, fit: { grid, logScore: r4(best.ll) },
    metrics: { valid: metric(valid), live: metric(live) },
    pairs: pairMetrics,
  };
}

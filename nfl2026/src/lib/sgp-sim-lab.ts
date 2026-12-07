/**
 * Laboratorio de SGP con jugadores: parámetros del simulador por partido (solo datos anteriores al
 * partido), prueba con la temporada en vivo, paquetes de simulaciones de los próximos partidos para
 * el constructor del sitio y combinaciones sugeridas con momio justo positivo.
 */
import { prisma } from "./prisma";
import { inLive, VALID_CUTOFF } from "./models/protocol";
import { simulate, type GameSimParams, type SimOut, type SimPlayer, type TeamSimParams } from "./game-sim";

const r4 = (v: number) => Number(v.toFixed(4));
const OUT_STATUS = new Set(["Out", "Doubtful"]);
type G = { gameId: string; season: number; week: number; date: string; home: string; away: string; hs: number | null; as: number | null; spread: number | null; total: number | null; kickoff: Date | null };

export async function loadSimData(seasons: number[]) {
  const games = (await prisma.game.findMany({ where: { season: { in: seasons } }, select: { gameId: true, season: true, week: true, gameDate: true, homeTeamAbbr: true, awayTeamAbbr: true, homeScore: true, awayScore: true, spreadLine: true, totalLine: true, kickoff: true } }))
    .filter((g) => g.gameDate)
    .map((g) => ({ gameId: g.gameId, season: g.season, week: g.week, date: g.gameDate!.toISOString().slice(0, 10), home: g.homeTeamAbbr, away: g.awayTeamAbbr, hs: g.homeScore, as: g.awayScore, spread: g.spreadLine, total: g.totalLine, kickoff: g.kickoff })) as G[];
  const byId = new Map(games.map((g) => [g.gameId, g]));
  const drives = (await prisma.drive.findMany({ where: { season: { in: seasons } }, select: { gameId: true, possessionTeamAbbr: true, result: true } }))
    .filter((d) => d.possessionTeamAbbr && byId.has(d.gameId)).map((d) => ({ ...d, g: byId.get(d.gameId)! }));
  const stats = (await prisma.playerWeekStat.findMany({ where: { season: { in: seasons } }, select: { playerId: true, gameId: true, teamAbbr: true, targets: true, receptions: true, receivingYards: true, carries: true, rushingYards: true, attempts: true, passingYards: true, rushingTds: true, receivingTds: true, passingTds: true, player: { select: { fullName: true, position: true } } } }))
    .filter((s) => s.gameId && byId.has(s.gameId) && s.teamAbbr).map((s) => ({ ...s, g: byId.get(s.gameId!)! }));
  const rz = (await prisma.play.findMany({ where: { season: { in: seasons }, yardLine100: { lte: 20 }, OR: [{ isPassAttempt: true }, { isRushAttempt: true }] }, select: { gameId: true, possessionTeamAbbr: true, receiverPlayerId: true, rusherPlayerId: true, isPassAttempt: true, isRushAttempt: true } }))
    .filter((p) => byId.has(p.gameId)).map((p) => ({ ...p, g: byId.get(p.gameId)! }));
  const injuries = await prisma.injuryReport.findMany({ where: { season: { in: seasons } }, select: { season: true, week: true, teamAbbr: true, gsisId: true, reportStatus: true } });
  return { games, drives, stats, rz, injuries };
}
type SimData = Awaited<ReturnType<typeof loadSimData>>;

const ew = (vals: number[], hl = 3) => { if (!vals.length) return 0; const w = vals.map((_, i) => 0.5 ** ((vals.length - 1 - i) / hl)); return vals.reduce((s, v, i) => s + v * w[i], 0) / w.reduce((s, x) => s + x, 0); };
const before = (g: G, x: { g: G }) => x.g.date < g.date;

/** Parámetros del simulador para un partido con lo publicado antes de su fecha. */
export function paramsFor(D: SimData, g: G): GameSimParams | null {
  if (g.spread === null || g.total === null) return null;
  const drv = D.drives.filter((d) => before(g, d) && d.result !== "End of half");
  const sw = (x: { g: G }) => (x.g.season === g.season ? 1 : 0.4); // la temporada anterior pesa menos
  const tally = (f: (d: (typeof drv)[number]) => boolean) => {
    let n = 0, td = 0, fga = 0, fg = 0;
    for (const d of drv) { if (!f(d)) continue; const w = sw(d); n += w; if (d.result === "Touchdown") td += w; if (d.result === "Field goal") { fga += w; fg += w; } if (d.result === "Missed field goal") fga += w; }
    return { n, td, fga, fg };
  };
  const lg = tally(() => true);
  const lgTD = lg.td / lg.n, lgFGA = lg.fga / lg.n, lgAcc = lg.fg / Math.max(1, lg.fga);
  const defOf = (d: (typeof drv)[number]) => (d.possessionTeamAbbr === d.g.home ? d.g.away : d.g.home);
  const K = 40;
  const team = (t: string, opp: string): Omit<TeamSimParams, "players" | "qb"> & { drivesPerGame: number } => {
    const o = tally((d) => d.possessionTeamAbbr === t), df = tally((d) => defOf(d) === opp);
    const sh = (x: number, n: number, p: number) => (x + p * K) / (n + K);
    const pTD = (sh(o.td, o.n, lgTD) * sh(df.td, df.n, lgTD)) / lgTD;
    // Los goles de campo varían poco de verdad entre equipos: se encogen mucho más hacia la liga.
    const KF = 150, shf = (x: number, n: number, p: number) => (x + p * KF) / (n + KF);
    const pFGA = (shf(o.fga, o.n, lgFGA) * shf(df.fga, df.n, lgFGA)) / lgFGA;
    const fgAcc = (o.fg + lgAcc * 30) / (o.fga + 30);
    // Proporción de pase y TD por pase de la temporada actual.
    const st = D.stats.filter((s) => before(g, s) && s.teamAbbr === t && s.g.season === g.season);
    const perGame = new Map<string, { att: number; car: number; ptd: number; rtd: number; date: string }>();
    for (const s of st) { const x = perGame.get(s.gameId!) ?? { att: 0, car: 0, ptd: 0, rtd: 0, date: s.g.date }; x.att += s.attempts ?? 0; x.car += s.carries ?? 0; x.ptd += s.passingTds ?? 0; x.rtd += s.rushingTds ?? 0; perGame.set(s.gameId!, x); }
    const gamesT = [...perGame.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
    const passRate = gamesT.length ? ew(gamesT.map((x) => x.att / Math.max(1, x.att + x.car)), 4) : 0.56;
    const ptd = gamesT.reduce((s, x) => s + x.ptd, 0), rtd = gamesT.reduce((s, x) => s + x.rtd, 0);
    const tdPassShare = (ptd + 0.6 * 6) / (ptd + rtd + 6);
    const teamDrives = drv.filter((d) => d.possessionTeamAbbr === t && d.g.season === g.season);
    const drivesPerGame = teamDrives.length ? teamDrives.length / new Set(teamDrives.map((d) => d.gameId)).size : 11;
    return { team: t, pTD, pFGA, fgAcc, tdPassShare, passRate, drivesPerGame };
  };
  const injuredOut = new Set(D.injuries.filter((i) => i.season === g.season && i.week === g.week && i.reportStatus && OUT_STATUS.has(i.reportStatus) && i.gsisId).map((i) => i.gsisId as string));
  const players = (t: string) => {
    const st = D.stats.filter((s) => before(g, s) && s.teamAbbr === t && s.g.season === g.season);
    const gameIds = [...new Set(st.sort((a, b) => (a.g.date < b.g.date ? -1 : 1)).map((s) => s.gameId!))];
    if (!gameIds.length) return { list: [] as SimPlayer[], qb: null as TeamSimParams["qb"] };
    const recent = new Set(gameIds.slice(-2));
    const teamTot = new Map(gameIds.map((id) => [id, st.filter((s) => s.gameId === id).reduce((a, s) => ({ t: a.t + (s.targets ?? 0), c: a.c + (s.carries ?? 0) }), { t: 0, c: 0 })]));
    const rzT = D.rz.filter((p) => before(g, p) && p.possessionTeamAbbr === t && p.g.season === g.season);
    const rzTt = rzT.filter((p) => p.isPassAttempt && p.receiverPlayerId).length, rzTc = rzT.filter((p) => p.isRushAttempt && p.rusherPlayerId).length;
    const byP = new Map<string, typeof st>();
    for (const s of st) byP.set(s.playerId, [...(byP.get(s.playerId) ?? []), s]);
    const all: (SimPlayer & { att: number })[] = [];
    for (const [id, rows] of byP) {
      if (!rows.some((s) => recent.has(s.gameId!))) continue; // sin rol reciente
      const pos = rows[0].player?.position ?? "";
      const tgt = rows.reduce((a, s) => a + (s.targets ?? 0), 0), rec = rows.reduce((a, s) => a + (s.receptions ?? 0), 0);
      const ry = rows.reduce((a, s) => a + (s.receivingYards ?? 0), 0), car = rows.reduce((a, s) => a + (s.carries ?? 0), 0), rush = rows.reduce((a, s) => a + (s.rushingYards ?? 0), 0);
      const att = rows.reduce((a, s) => a + (s.attempts ?? 0), 0);
      const tShare = ew(rows.map((s) => (s.targets ?? 0) / Math.max(1, teamTot.get(s.gameId!)!.t)));
      const cShare = ew(rows.map((s) => (s.carries ?? 0) / Math.max(1, teamTot.get(s.gameId!)!.c)));
      const rzr = rzT.filter((p) => p.isPassAttempt && p.receiverPlayerId === id).length, rzc = rzT.filter((p) => p.isRushAttempt && p.rusherPlayerId === id).length;
      const cr0 = pos === "TE" ? 0.72 : pos === "RB" || pos === "FB" ? 0.78 : 0.64, ypr0 = pos === "TE" ? 10 : pos === "RB" || pos === "FB" ? 7.5 : 12.5;
      all.push({
        id, name: rows[0].player?.fullName ?? id, pos, tShare, cShare, att,
        rzRec: (rzr + 16 * tShare) / (rzTt + 16), rzRush: (rzc + 16 * cShare) / (rzTc + 16),
        catchRate: (rec + cr0 * 20) / (tgt + 20), ypr: (ry + ypr0 * 15) / (rec + 15), ypc: (rush + 4.3 * 40) / (car + 40),
        status: null,
      });
    }
    // QB titular: el que más pases tiró en el último partido del equipo (cambios de titular, QB liberados).
    const lastGame = gameIds[gameIds.length - 1];
    const lastAtt = new Map(st.filter((s) => s.gameId === lastGame).map((s) => [s.playerId, s.attempts ?? 0]));
    const qbC = all.filter((p) => p.pos === "QB" && !injuredOut.has(p.id)).sort((a, b) => (lastAtt.get(b.id) ?? 0) - (lastAtt.get(a.id) ?? 0) || b.att - a.att)[0];
    // Quitar a los que no juegan y repartir su cuota entre los que sí, en proporción.
    const sumT = all.reduce((s, p) => s + p.tShare, 0), sumC = all.reduce((s, p) => s + p.cShare, 0);
    const active = all.filter((p) => !injuredOut.has(p.id) && (p.pos !== "QB" || p.id === qbC?.id));
    const aT = active.reduce((s, p) => s + p.tShare, 0) || 1, aC = active.reduce((s, p) => s + p.cShare, 0) || 1;
    const fT = Math.min(sumT / aT, 0.97 / aT), fC = Math.min(sumC / aC, 0.97 / aC);
    for (const p of active) { p.tShare *= fT; p.cShare *= fC; }
    const list = active.filter((p) => p.tShare >= 0.05 || p.cShare >= 0.08 || p.rzRush >= 0.08).sort((a, b) => b.tShare + b.cShare - (a.tShare + a.cShare)).slice(0, 10);
    return { list: list.map(({ att: _att, ...p }) => p), qb: qbC ? { id: qbC.id, name: qbC.name } : null };
  };
  const th = team(g.home, g.away), ta = team(g.away, g.home);
  const ph = players(g.home), pa = players(g.away);
  if (!ph.list.length || !pa.list.length) return null;
  return {
    home: { ...th, players: ph.list, qb: ph.qb }, away: { ...ta, players: pa.list, qb: pa.qb },
    muH: g.total / 2 + g.spread / 2, muA: g.total / 2 - g.spread / 2,
    drives: (th.drivesPerGame + ta.drivesPerGame) / 2,
    playsPerDrive: { td: 7.6, fg: 8.4, other: 4.4 },
  };
}

/** Pieza evaluable sobre las simulaciones. */
type SimLeg = { key: string; label: string; group: string; player?: string; mask: Uint8Array; p: number };
function legsOf(sim: SimOut, g: G, P: GameSimParams): SimLeg[] {
  const n = sim.n, legs: SimLeg[] = [];
  const add = (key: string, label: string, group: string, f: (i: number) => boolean, player?: string) => {
    const m = new Uint8Array(n); let c = 0;
    for (let i = 0; i < n; i++) if (f(i)) { m[i] = 1; c++; }
    legs.push({ key, label, group, player, mask: m, p: c / n });
  };
  const sp = g.spread as number, tot = g.total as number;
  const line = (v: number) => (v > 0 ? `+${v}` : `${v}`);
  add("ml-h", `${g.home} gana`, "Partido", (i) => sim.h[i] > sim.a[i]);
  add("ml-a", `${g.away} gana`, "Partido", (i) => sim.a[i] > sim.h[i]);
  add("sp-h", `${g.home} ${line(-sp)}`, "Partido", (i) => sim.h[i] - sim.a[i] > sp);
  add("sp-a", `${g.away} ${line(sp)}`, "Partido", (i) => sim.a[i] - sim.h[i] > -sp);
  add("o", `Over ${tot}`, "Partido", (i) => sim.h[i] + sim.a[i] > tot);
  add("u", `Under ${tot}`, "Partido", (i) => sim.h[i] + sim.a[i] < tot);
  add("fg2-h", `${g.home}: 2+ goles de campo`, "Pateadores", (i) => sim.fgH[i] >= 2);
  add("fg2-a", `${g.away}: 2+ goles de campo`, "Pateadores", (i) => sim.fgA[i] >= 2);
  const med = (arr: Int16Array | Int8Array) => { const s = Array.from(arr).sort((a, b) => a - b); return Math.floor(s[Math.floor(s.length / 2)]) + 0.5; };
  for (const pl of sim.players) {
    const meta = [...P.home.players, ...P.away.players].find((x) => x.id === pl.id);
    if (pl.passYds) { const L = med(pl.passYds); add(`py-o-${pl.id}`, `${pl.name} más de ${L} yardas por pase`, "Jugadores", (i) => pl.passYds![i] > L, pl.id); add(`py-u-${pl.id}`, `${pl.name} menos de ${L} yardas por pase`, "Jugadores", (i) => pl.passYds![i] < L, pl.id); }
    if (pl.pos === "QB" && !meta) continue;
    const pTd = pl.td.reduce((s, v) => s + (v > 0 ? 1 : 0), 0) / n;
    if (pTd >= 0.12) add(`td-${pl.id}`, `${pl.name} anota TD`, "Jugadores", (i) => pl.td[i] > 0, pl.id);
    if (meta && meta.cShare >= 0.25) { const L = med(pl.rushYds); add(`ry-o-${pl.id}`, `${pl.name} más de ${L} yardas por tierra`, "Jugadores", (i) => pl.rushYds[i] > L, pl.id); add(`ry-u-${pl.id}`, `${pl.name} menos de ${L} yardas por tierra`, "Jugadores", (i) => pl.rushYds[i] < L, pl.id); }
    if (meta && meta.tShare >= 0.12) { const L = med(pl.recYds); add(`rc-o-${pl.id}`, `${pl.name} más de ${L} yardas recibidas`, "Jugadores", (i) => pl.recYds[i] > L, pl.id); add(`rc-u-${pl.id}`, `${pl.name} menos de ${L} yardas recibidas`, "Jugadores", (i) => pl.recYds[i] < L, pl.id); }
  }
  return legs;
}
const fairAm = (p: number) => { const d = 1 / Math.max(1e-6, p); return d >= 2 ? Math.round((d - 1) * 100) : Math.round(-100 / (d - 1)); };

/** Combinaciones de 2 y 3 piezas con momio justo positivo (P ≤ 50%), las más probables. */
function suggest(legs: SimLeg[], n: number) {
  const out: { legs: string[]; keys: string[]; p: number; pIndep: number; lift: number; fair: number }[] = [];
  const conflict = (a: SimLeg, b: SimLeg) => (a.player && a.player === b.player && a.key.slice(0, 2) === b.key.slice(0, 2)) || (a.group === "Partido" && b.group === "Partido" && (a.key.startsWith("ml") || a.key.startsWith("sp")) === (b.key.startsWith("ml") || b.key.startsWith("sp")));
  const ok = legs.filter((l) => l.p >= 0.12 && l.p <= 0.9);
  const joint = (set: SimLeg[]) => { let c = 0; outer: for (let i = 0; i < n; i++) { for (const l of set) if (!l.mask[i]) continue outer; c++; } return c / n; };
  const consider = (set: SimLeg[]) => {
    for (let x = 0; x < set.length; x++) for (let y = x + 1; y < set.length; y++) if (conflict(set[x], set[y])) return;
    const p = joint(set);
    if (p < 0.12 || p > 0.5) return;
    if (p > Math.min(...set.map((l) => l.p)) - 0.01) return; // redundante
    const pIndep = set.reduce((a, l) => a * l.p, 1);
    out.push({ legs: set.map((l) => l.label), keys: set.map((l) => l.key), p: r4(p), pIndep: r4(pIndep), lift: r4(p / pIndep), fair: fairAm(p) });
  };
  for (let i = 0; i < ok.length; i++) for (let j = i + 1; j < ok.length; j++) {
    consider([ok[i], ok[j]]);
    for (let k = j + 1; k < ok.length; k++) consider([ok[i], ok[j], ok[k]]);
  }
  // Más probables primero; entre parecidos, los que más ganan con la correlación. Variedad de piezas.
  out.sort((a, b) => b.p * Math.min(1.3, b.lift) - a.p * Math.min(1.3, a.lift));
  const kindOf = (k: string) => (k.startsWith("ml") || k.startsWith("sp") ? "lado" : k === "o" || k === "u" ? "total" : k.split("-")[0]);
  const chosen: typeof out = [], used = new Map<string, number>(), patterns = new Map<string, number>();
  let triples = 0;
  for (const c of out) {
    const pat = c.keys.map(kindOf).sort().join("+");
    if (c.keys.some((k) => (used.get(k) ?? 0) >= 2) || (patterns.get(pat) ?? 0) >= 2 || (c.keys.length === 3 && triples >= 2)) continue;
    chosen.push(c); c.keys.forEach((k) => used.set(k, (used.get(k) ?? 0) + 1)); patterns.set(pat, (patterns.get(pat) ?? 0) + 1);
    if (c.keys.length === 3) triples++;
    if (chosen.length >= 8) break;
  }
  return chosen;
}

const b64 = (arr: Int16Array | Int8Array) => Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString("base64");

/** Prueba en vivo, paquetes de los próximos partidos y combinaciones sugeridas. */
export async function sgpSimLab(season: number, upcomingWeeks: number[], N = 3000) {
  const D = await loadSimData([season - 1, season]);
  const t0 = Date.now();
  // --- Prueba: calibración de TD, yardas, goles de campo y pares conjuntos en un conjunto de partidos.
  const evaluate = (evalGames: G[]) => {
  const tdRows: { p: number; y: number; naive: number }[] = [];
  const pit: { kind: string; u: number }[] = [];
  const fgRows: { p: number; y: number }[] = [];
  const pairRows: { pj: number; pi: number; y: number }[] = [];
  const statsBy = new Map<string, (typeof D.stats)[number][]>();
  for (const s of D.stats) statsBy.set(s.gameId!, [...(statsBy.get(s.gameId!) ?? []), s]);
  const fgBy = new Map<string, { h: number; a: number }>();
  for (const d of D.drives) if (d.result === "Field goal") { const x = fgBy.get(d.gameId) ?? { h: 0, a: 0 }; if (d.possessionTeamAbbr === d.g.home) x.h++; else x.a++; fgBy.set(d.gameId, x); }
  for (const [gi, g] of evalGames.entries()) {
    const P = paramsFor(D, g);
    if (!P) continue;
    const sim = simulate(P, 2000, 1000 + gi);
    const real = statsBy.get(g.gameId) ?? [];
    const priorStats = D.stats.filter((s) => s.g.season === season && s.g.date < g.date);
    for (const pl of sim.players) {
      const row = real.find((s) => s.playerId === pl.id);
      if (!row) continue; // no jugó: no se evalúa
      const pTd = pl.td.reduce((s, v) => s + (v > 0 ? 1 : 0), 0) / sim.n;
      const y = (row.rushingTds ?? 0) + (row.receivingTds ?? 0) > 0 ? 1 : 0;
      const prev = priorStats.filter((s) => s.playerId === pl.id);
      const naive = prev.length ? Math.min(0.9, prev.reduce((s, x) => s + ((x.rushingTds ?? 0) + (x.receivingTds ?? 0) > 0 ? 1 : 0), 0) / prev.length) : 0.1;
      if (pl.pos !== "QB" || pTd > 0.05) tdRows.push({ p: pTd, y, naive: (naive * prev.length + 0.15 * 3) / (prev.length + 3) });
      const meta = [...P.home.players, ...P.away.players].find((x) => x.id === pl.id);
      const u = (arr: Int16Array, v: number) => { let below = 0, eq = 0; for (let i = 0; i < arr.length; i++) { if (arr[i] < v) below++; else if (arr[i] === v) eq++; } return (below + eq / 2) / arr.length; };
      if (meta && meta.cShare >= 0.25) pit.push({ kind: "Yardas por tierra", u: u(pl.rushYds, row.rushingYards ?? 0) });
      if (meta && meta.tShare >= 0.12) pit.push({ kind: "Yardas recibidas", u: u(pl.recYds, row.receivingYards ?? 0) });
      if (pl.passYds && row.attempts && row.attempts >= 15) pit.push({ kind: "Yardas por pase", u: u(pl.passYds, row.passingYards ?? 0) });
    }
    const fg = fgBy.get(g.gameId) ?? { h: 0, a: 0 };
    fgRows.push({ p: Array.from(sim.fgH).filter((v) => v >= 2).length / sim.n, y: fg.h >= 2 ? 1 : 0 });
    fgRows.push({ p: Array.from(sim.fgA).filter((v) => v >= 2).length / sim.n, y: fg.a >= 2 ? 1 : 0 });
    // Pares conjuntos: el jugador con más zona roja anota TD Y su equipo gana.
    for (const [k, T] of [[0, P.home], [1, P.away]] as const) {
      const top = [...T.players].sort((a, b) => b.rzRush + b.rzRec - (a.rzRush + a.rzRec))[0];
      const pl = top && sim.players.find((x) => x.id === top.id);
      const row = pl && real.find((s) => s.playerId === pl.id);
      if (!pl || !row) continue;
      let both = 0, td = 0, win = 0;
      for (let i = 0; i < sim.n; i++) { const w = k === 0 ? sim.h[i] > sim.a[i] : sim.a[i] > sim.h[i]; const t = pl.td[i] > 0; if (w) win++; if (t) td++; if (w && t) both++; }
      const yWin = k === 0 ? (g.hs as number) > (g.as as number) : (g.as as number) > (g.hs as number);
      const yTd = (row.rushingTds ?? 0) + (row.receivingTds ?? 0) > 0;
      pairRows.push({ pj: both / sim.n, pi: (td / sim.n) * (win / sim.n), y: yWin && yTd ? 1 : 0 });
    }
  }
  const brier = (rows: { y: number }[], f: (r: never) => number) => r4(rows.reduce((s, r) => s + (f(r as never) - r.y) ** 2, 0) / Math.max(1, rows.length));
  const ll = (p: number, y: number) => -(y ? Math.log(Math.max(1e-4, p)) : Math.log(Math.max(1e-4, 1 - p)));
  const bucket = (rows: { p: number; y: number }[], cuts: number[]) => cuts.slice(0, -1).map((lo, i) => {
    const sel = rows.filter((r) => r.p >= lo && r.p < cuts[i + 1]);
    return { range: `${Math.round(lo * 100)}–${Math.round(cuts[i + 1] * 100)}%`, n: sel.length, p: sel.length ? r4(sel.reduce((s, r) => s + r.p, 0) / sel.length) : null, hit: sel.length ? r4(sel.reduce((s, r) => s + r.y, 0) / sel.length) : null };
  });
  const pitBy = [...new Set(pit.map((x) => x.kind))].map((k) => {
    const us = pit.filter((x) => x.kind === k).map((x) => x.u);
    return { kind: k, n: us.length, belowMedian: r4(us.filter((u) => u < 0.5).length / us.length), in2080: r4(us.filter((u) => u >= 0.2 && u <= 0.8).length / us.length), in1090: r4(us.filter((u) => u >= 0.1 && u <= 0.9).length / us.length) };
  });
  return {
    games: evalGames.length,
    td: { n: tdRows.length, brierSim: brier(tdRows, (r: { p: number }) => r.p), brierNaive: brier(tdRows, (r: { naive: number }) => r.naive), buckets: bucket(tdRows, [0, 0.15, 0.25, 0.35, 0.45, 0.6, 1.01]) },
    yards: pitBy,
    fg2: { n: fgRows.length, brier: brier(fgRows, (r: { p: number }) => r.p), buckets: bucket(fgRows, [0, 0.3, 0.45, 0.6, 1.01]) },
    pairs: { n: pairRows.length, llJoint: r4(pairRows.reduce((s, r) => s + ll(r.pj, r.y), 0) / Math.max(1, pairRows.length)), llIndep: r4(pairRows.reduce((s, r) => s + ll(r.pi, r.y), 0) / Math.max(1, pairRows.length)), hit: r4(pairRows.reduce((s, r) => s + r.y, 0) / Math.max(1, pairRows.length)), pJoint: r4(pairRows.reduce((s, r) => s + r.pj, 0) / Math.max(1, pairRows.length)), pIndep: r4(pairRows.reduce((s, r) => s + r.pi, 0) / Math.max(1, pairRows.length)) },
  };
  };
  // Ajuste (lo que decidió los parámetros del simulador): validación del protocolo. En vivo: solo medición.
  const isValid = (g: G) => g.hs !== null && ((g.season === season && g.date <= VALID_CUTOFF) || (g.season === season - 1 && g.week >= 10));
  const isLive = (g: G) => g.hs !== null && g.season === season && g.date > VALID_CUTOFF && inLive({ season: g.season, date: g.date } as never);
  const validation = { valid: evaluate(D.games.filter(isValid)), live: evaluate(D.games.filter(isLive)), seconds: Math.round((Date.now() - t0) / 1000) };
  // --- Próximos partidos: paquete de simulaciones y combinaciones sugeridas.
  const packs: Record<string, unknown>[] = [];
  const upcoming = D.games.filter((g) => g.season === season && g.hs === null && upcomingWeeks.includes(g.week)).sort((a, b) => (a.date < b.date ? -1 : 1));
  for (const [gi, g] of upcoming.entries()) {
    const P = paramsFor(D, g);
    if (!P) continue;
    const sim = simulate(P, N, 77 + gi);
    const legs = legsOf(sim, g, P);
    // Columnas: marcador y goles de campo en 16 bits; TD en 8 bits; yardas solo de quien tiene rol.
    const cols: Record<string, string> = { h: b64(sim.h), a: b64(sim.a), fgH: b64(sim.fgH), fgA: b64(sim.fgA) };
    const players = sim.players.map((pl, k) => {
      const meta = [...P.home.players, ...P.away.players].find((x) => x.id === pl.id);
      cols[`td${k}`] = b64(pl.td);
      if (meta && meta.cShare >= 0.1) cols[`ry${k}`] = b64(pl.rushYds);
      if (meta && meta.tShare >= 0.05) cols[`rc${k}`] = b64(pl.recYds);
      if (pl.passYds) cols[`py${k}`] = b64(pl.passYds);
      return { k, id: pl.id, name: pl.name, team: pl.team, pos: pl.pos, qb: Boolean(pl.passYds), tShare: meta ? r4(meta.tShare) : 0, cShare: meta ? r4(meta.cShare) : 0, rzRec: meta ? r4(meta.rzRec) : 0, rzRush: meta ? r4(meta.rzRush) : 0 };
    });
    packs.push({
      id: g.gameId, week: g.week, date: g.date, kickoff: g.kickoff?.toISOString() ?? null, home: g.home, away: g.away, spread: g.spread, total: g.total, n: N,
      team: { [g.home]: { pTD: r4(P.home.pTD), pFGA: r4(P.home.pFGA), fgAcc: r4(P.home.fgAcc), passRate: r4(P.home.passRate), tdPassShare: r4(P.home.tdPassShare) }, [g.away]: { pTD: r4(P.away.pTD), pFGA: r4(P.away.pFGA), fgAcc: r4(P.away.fgAcc), passRate: r4(P.away.passRate), tdPassShare: r4(P.away.tdPassShare) } },
      drives: r4(P.drives), muH: P.muH, muA: P.muA,
      players, cols,
      legs: legs.map((l) => ({ key: l.key, label: l.label, group: l.group, p: r4(l.p) })),
      suggestions: suggest(legs, sim.n),
    });
  }
  return { validation, packs };
}

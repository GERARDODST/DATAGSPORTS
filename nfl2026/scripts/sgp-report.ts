/**
 * Reporte del simulador de SGP con jugadores: prueba en vivo y combinaciones sugeridas de los
 * próximos partidos.  Uso: npm run models:sgp -- --weeks=13
 */
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { sgpSimLab } from "../src/lib/sgp-sim-lab";

async function main() {
  const weeks = (process.argv.find((a) => a.startsWith("--weeks="))?.split("=")[1] ?? "13").split(",").map(Number);
  const t = Date.now();
  const r = await sgpSimLab(2026, weeks, 4000);
  for (const [k, v] of Object.entries({ "validación": r.validation.valid, "en vivo": r.validation.live })) {
    console.log(`\n== ${k}: ${v.games} partidos`);
    console.log(`  TD: Brier simulador ${v.td.brierSim} vs tasa del jugador ${v.td.brierNaive} · ` + v.td.buckets.map((b) => `${b.range}: ${b.p === null ? "—" : (b.p * 100).toFixed(0)}→${b.hit === null ? "—" : (b.hit * 100).toFixed(0)}% (${b.n})`).join(" · "));
    for (const y of v.yards) console.log(`  ${y.kind}: bajo la mediana ${(y.belowMedian * 100).toFixed(0)}% · en 20–80% ${(y.in2080 * 100).toFixed(0)}% (60) · en 10–90% ${(y.in1090 * 100).toFixed(0)}% (80) · n ${y.n}`);
    console.log(`  2+ FG: Brier ${v.fg2.brier} · ` + v.fg2.buckets.map((b) => `${b.range}: ${b.p === null ? "—" : (b.p * 100).toFixed(0)}→${b.hit === null ? "—" : (b.hit * 100).toFixed(0)}% (${b.n})`).join(" · "));
    console.log(`  Par TD + gana: log-loss conjunta ${v.pairs.llJoint} vs independientes ${v.pairs.llIndep} · P conjunta ${v.pairs.pJoint} · indep ${v.pairs.pIndep} · real ${v.pairs.hit}`);
  }
  for (const p of r.packs as { away: string; home: string; spread: number; total: number; drives: number; players: unknown[]; legs: { label: string; group: string; p: number }[]; suggestions: { legs: string[]; p: number; pIndep: number; lift: number; fair: number }[] }[]) {
    console.log(`\n${p.away} @ ${p.home} · spread ${p.spread} · total ${p.total} · posesiones ${p.drives.toFixed(1)} · ${p.players.length} jugadores · ${p.legs.length} piezas`);
    for (const l of p.legs.filter((l) => l.group !== "Partido" && !/más de|menos de/.test(l.label))) console.log(`   ${l.label}: ${(l.p * 100).toFixed(0)}%`);
    for (const s of p.suggestions.slice(0, 5)) console.log(`  SGP ${s.legs.join(" + ")} · P ${(s.p * 100).toFixed(1)}% (independientes ${(s.pIndep * 100).toFixed(1)}%, ×${s.lift}) · justo ${s.fair > 0 ? "+" : ""}${s.fair}`);
  }
  console.log(`\n${(JSON.stringify(r.packs).length / 1024).toFixed(0)} KB de paquetes · ${((Date.now() - t) / 1000).toFixed(0)} s`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

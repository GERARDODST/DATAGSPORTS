# DATAGSPORTS · edición NFL 2026

Picks previos de **todos los partidos** de la temporada 2026 de la NFL. Para cada partido el
modelo da su probabilidad de victoria, el lado del spread y el del total, con solo la información
publicada antes de la patada inicial. Cuando el partido se juega, el pick se compara con el resultado.

Es una copia independiente de `nfl2024/`: mismo tipo de programación, pero su propio código, su
propia base de datos (`datagsports_2026`) y sus propios archivos publicados. **No usa datos
anteriores a 2025.** Todos los comandos se corren dentro de `nfl2026/` (las dependencias se
instalan una vez en la raíz).

## Puesta en marcha

```bash
npm install            # en la raíz del repositorio
cd nfl2026
cp .env.example .env   # base datagsports_2026
npm run db:generate    # cliente de Prisma de esta edición (src/generated/prisma)
npm run db:push

for s in 2025 2026; do
  npm run data:extract -- --season=$s          # equipos, rosters, calendario, stats semanales
  npm run data:extract-pbp -- --season=$s      # play-by-play (EPA)
  npm run data:extract-context -- --season=$s  # lesiones, depth charts, inactivos, PFR, QBR
done

npm run models:optimize   # parámetros de los modelos → data/model-params.json
npm run snapshot:export   # visor estático → snapshot/dist/
```

Desde 2025 nflverse publica los depth charts como capturas diarias de ESPN (sin semana). El
extractor toma, para cada partido de cada equipo, la última captura anterior a la patada y la
traduce al formato anterior (LT → T, LCB/NB → CB…). Las estadísticas semanales se leen del release
`stats_player`.

## Protocolo (`src/lib/models/protocol.ts`)

| Periodo | Partidos | Uso |
| --- | --- | --- |
| Calentamiento | 2025, semanas 1–4 | Los modelos aprenden desde cero (todos los equipos iguales); no se puntúa |
| Entrenamiento | 2025, semana 5 a playoffs | Hiperparámetros de cada modelo |
| Validación | 2026, semanas 1–3 jugadas al corte (`VALID_CUTOFF`) + 2025 semana 10+ | Ensamble (η, γ) y capas (valor de QB, cambio de QB, bajas y clima, números clave), cada bloque con la mitad del peso |
| En vivo | 2026 después del corte | Nada se ajusta: cada pick queda fijo antes del partido |

Los partidos por jugar entran al walk-forward con `played = false`: se predicen con lo aprendido
hasta la última fecha jugada y ningún modelo ni capa se actualiza con ellos. Si nflverse todavía no
publica el QB titular, se usa el último titular del equipo (marcado como proyectado).

Resultado de la optimización del 27 de septiembre de 2026 (semanas 1–3, 33 partidos): el modelo
final acierta 20 ganadores (mercado 23), log-loss 0.673 (mercado 0.653). La validación apagó la
capa binaria de QB y la de bajas y clima (con una sola temporada no mejoran), y mantuvo el valor
por QB y los números clave.

## Mejor pick del partido (`src/lib/best-pick.ts`)

Aplica las secciones 5.5–5.6, 6.11–6.12, 7.2–7.8 y 8.2–8.6 del framework a los 6 lados con cuota
(moneyline, spread y total, ambos lados) de cada partido:

- **Tres filtros (8.3.13)**: estadístico (edge ≥ 3 pp contra la implícita sin margen), guion (la
  proyección pasa la línea por 3 pts en moneyline, 1.5 en spread y 2 en total) y cuota (valor esperado
  positivo al momio real, con el margen de la casa).
- **Contradicciones por pick**: cada regla se evalúa contra ese lado en particular (modelos del torneo
  que lo respaldan y su dispersión, divergencia de la triangulación, edge > 10 pp, QB sin confirmar,
  titulares en duda o fuera, favorito caro, spread grande con total bajo, presión y defensas top-10
  contra el Over, viento y frío, divisional, Under + favorito). 0 = Baja, 1 = Media, 2+ = Alta.
- **Semáforo y decisión (8.4, 6.12)**: Verde / Amarillo / Rojo (evitar) / Gris, clasificación Pick
  fuerte / Pick moderado / Lean / Esperar información / No bet, confianza 1–10, momio justo y
  momio mínimo aceptable, stake de Kelly fraccional (¼ Verde, ⅛ Lean).
- **Mejor pick**: el lado jugable con mejor semáforo, menor contradicción, mayor confianza y, al
  final, mayor valor esperado; con dependencia de supuestos (8.2), correlación (5.7.10) y la
  recomendación final 8.5–8.6. Si nada pasa, **No bet** con la razón.

**Los 2 mejores picks de cada partido**: uno por mercado (dos lados del mismo mercado se
contradicen), en el orden del framework; el segundo prefiere uno que no dependa del mismo supuesto
que el primero (5.7.10) y, si depende, se muestra sin stake propio. Si ningún lado es jugable, el
partido es **No bet** y los dos se marcan como no recomendados.

**Top 3 de la semana** (arriba en Inicio y en Picks): de los 2 picks de cada partido, los tres
jugables con mejor semáforo, primero lo que se puede jugar ya (Pick y Lean antes que "Esperar
información"), luego menor contradicción y mayor confianza; máximo uno por partido. Semanas 1–2
de 2026: 2–4, −2.26 unidades (muestra de 6 picks).

El marcador de la página de Picks lleva el récord del mejor pick (1 unidad por pick y con el stake
de Kelly). Semanas 1–3 de 2026: 7–9, −2.9 unidades, 17 partidos sin pick.

## Modelo de piezas de parlay (`src/lib/parlay-model.ts`)

Busca en cada partido las piezas más seguras que todavía tienen valor.

**Candidatas**:
- las 6 líneas con momio (ambos moneylines, spreads y totales);
- spreads alternativos comprados a favor de cada lado: +3, +6 y +10 (cruzan los números clave 3 y 7);
- totales alternativos: Over −3/−6/−10 y Under +3/+6/+10.

**Probabilidades de cada pieza**:

| Probabilidad | Cómo se calcula |
|---|---|
| Modelo (p_mod) | Distribución discreta del margen o del total del modelo final: mezcla de los 5 modelos del torneo, capas de QB, ajustes 5.3 y pesos de números clave. Condicionada a que no haya push. |
| Mercado (p_mkt) | La misma forma centrada en la línea del mercado. En las 6 líneas con momio, la implícita sin margen. |
| Conservadora (p_cons) | `logit p_cons = logit p_mkt + β·(logit p_mod − logit p_mkt)` |
| Piso del torneo | La del 2.º más pesimista de los 5 modelos (informativa). |

β es cuánto se le cree al modelo cuando se separa del mercado:
`β = β₀ − β_c·contradicciones de dato − β_i·avisos de información − β_q·QB sin confirmar − β_d·dispersión de los 5 modelos`,
acotado entre 0 y 1. Hay un β₀ para las líneas con momio y otro para las alternativas.

**Ajuste**: `npm run models:parlay` escribe `data/parlay-params.json`.
- Elige los β por cuadrícula, minimizando la log-loss de todas las piezas de la validación del
  protocolo (2025 semana 10+ y 2026 hasta el corte).
- En vivo solo mide.
- Con los datos actuales salió β₀ = 0.45 en líneas con momio, 0.30 en alternativas y β_d = 1.5;
  β_c = β_i = β_q = 0, porque las contradicciones no mejoraron la probabilidad.
- Las contradicciones funcionan como veto: con 2 o más de dato o información, la pieza queda fuera.
  En vivo, las vetadas ganaron bastante menos de lo prometido.

**Precio**:
- Real en las 6 líneas.
- En las alternativas es estimado: p_mkt + 2.5 pp de margen de la casa.
- Momio mínimo = momio justo de p_cons.

**Etiquetas**:

| Etiqueta | Regla |
|---|---|
| Conservadora | p_cons ≥ 70% y valor esperado ≥ 0 |
| Sólida | 55–70% con valor |
| Precio a revisar | Alternativa sin valor al precio estimado: sirve si tu casa paga el mínimo |
| Cara | Línea con momio real que no paga su probabilidad |
| Contradicción alta | Veto: 2 o más contradicciones de dato o información |
| Poco probable | p_cons < 55% |

**Piezas por partido**: cada partido da 2, un lado y un total.
- Primero va la más segura que tiene valor.
- Si ninguna tiene valor, va la que más cerca está de tenerlo.

**Boletos sugeridos**:
- 2, 3 y 4 piezas con valor, una por partido.
- "Conservador · revisa precios": 3 piezas, la más probable sin veto de cada partido.

## Parlay del mismo partido con jugadores (`src/lib/game-sim.ts`, `src/lib/sgp-sim-lab.ts`)

Simulador del partido posesión por posesión: el TD de un corredor, las yardas de un receptor y los
goles de campo salen del mismo partido simulado, así que su correlación es real.

**Cómo simula** (solo con lo publicado antes de cada partido):

| Paso | Qué hace |
|---|---|
| Marcador | Media de puntos de cada equipo = la del mercado (spread y total). |
| Posesiones | Mismas para los dos equipos. Cada una termina en TD, intento de gol de campo o nada: tasa de la ofensiva contra la defensa rival (log5 contra la liga), encogida hacia la liga. Los goles de campo se encogen mucho más. |
| Jugadas | Las posesiones que anotan son más largas. La proporción de pase cambia con el marcador. |
| Jugadores | Targets y acarreos por cuota reciente, con variación de uso por partido. Recepción con su %, yardas por recepción y por acarreo, más una eficiencia del día común a todo el ataque. |
| TD | Por pase al receptor según su zona roja; por tierra al corredor según la suya. |
| Lesionados | Out y Doubtful se quitan y su cuota se reparte. |

**Prueba**:
- Ajustes decididos con la validación del protocolo (2025 semana 10+ y 2026 hasta el corte).
- En vivo solo se mide: calibración de TD, cobertura de las yardas (mediana, rangos 20–80% y 10–90%),
  2+ goles de campo, y TD del jugador clave + gana su equipo contra multiplicarlas como independientes.
- Con solo líneas del partido (`src/lib/sgp-model.ts`, `src/lib/sgp-lab.ts`), la correlación lado +
  total es casi nula y el marcador esperado del mercado ganó al del modelo.

**Sitio**:
- Cada partido de las 2 próximas semanas tiene 3,000 simulaciones en `data/sgp/<gameId>.json`.
- Sugerencias: combinaciones con momio justo positivo.
- Constructor: líneas y lados editables, probabilidad conjunta contra independiente, y valor contra
  el momio que escribas de tu casa.
- `npm run models:sgp -- --weeks=13` imprime la prueba y las sugerencias.

## Resultados en vivo y momios actuales

| Fuente | Script | Qué trae | Requisito |
| --- | --- | --- | --- |
| ESPN (`site.api.espn.com`) | `npm run data:scores` | Estado (por jugar / en juego / final), marcador en vivo, marcador final apenas termina y la línea de ESPN | Dominio permitido en la red |
| The Odds API (`api.the-odds-api.com`) | `npm run data:odds` | Moneyline, spread y total de varias casas | `ODDS_API_KEY` en `.env` (gratis 500 créditos/mes; 3 por consulta) y dominio permitido |
| nflverse (GitHub) | `npm run data:extract` | Calendario, cierre oficial, marcador oficial, jugadas | — |

- **Marcador**: un final de ESPN cuenta como resultado de inmediato (el modelo aprende de él); un
  partido en juego solo muestra su marcador en vivo y no cuenta. Cuando nflverse publica el marcador
  oficial, manda.
- **Momios**: cada consulta guarda los momios por casa (`odds_snapshots`). El partido usa el
  **consenso** (mediana de las casas; los precios, de las casas que ofrecen esa línea) como mercado y
  el **mejor momio por lado** para el valor esperado y el stake. Con 2 o más casas se cumple el campo
  obligatorio de la sección 9.3. La primera línea registrada permite medir el **movimiento** (regla 7.7:
  si la línea se movió en contra del pick, cuenta como contradicción).
- Solo se guardan momios de partidos que no han empezado. nflverse no pisa los momios de varias casas
  de un partido por jugar; ya jugado, se queda nuestra línea si se tomó el mismo día y si no, el cierre
  de nflverse.
- Sin red o sin clave, cada script avisa y el proceso sigue con los datos que ya hay.
- `--file=respuesta.json` carga una respuesta guardada (prueba o carga manual).

Desde la raíz: `npm run 2026:refresh` (ESPN + momios + exportar + sitio, rápido, para el día de
partido) y `npm run 2026:update` (además vuelve a bajar nflverse completo).

## Visor

`snapshot/viewer.html` → `snapshot/dist/`:

- **Hoy** (`#hoy`, portada; `#hoy-AAAAMMDD` para otro día): los picks del día en hora de la Ciudad
  de México. Si hoy no hay partidos abre la siguiente jornada. Trae:
  - un tablero del día: partidos, para jugar (Lean o Pick), en espera, no bet, stake total y la
    próxima patada (o el resultado del día ya jugado);
  - el top 3 del día, con el mismo orden que el top 3 semanal;
  - los partidos agrupados por hora de patada, cada uno con su veredicto (Jugar / Esperar /
    No bet), el pick #1 (semáforo, clase, confianza, modelo contra mercado, edge, stake, momio mínimo,
    lo que tiene que pasar y el riesgo) y el #2 en una línea;
  - filtros por veredicto y una cuenta regresiva que se recalcula en el navegador.

  La hora de patada sale de `gametime` de nflverse (hora del Este, convertida con horario de verano)
  y ESPN la corrige cuando está disponible. Si la hora ya pasó y la foto del sitio no trae el
  marcador, el partido dice "Ya empezó" en vez de fingir que sigue por jugar.
- **Parlay** (`#parlay`, `#parlay-AAAAMMDD`): boletos sugeridos, constructor "Arma tu parlay",
  récord en vivo, calibración de las piezas y el panel del modelo de piezas (ver abajo). Las 2
  piezas de cada partido también aparecen en su análisis (`#piezas-parlay`, con la tabla de todas
  las piezas evaluadas) y en las tarjetas de "Hoy".
- **Partidos**: los picks más firmes de la semana y todos los partidos con su pick.
- **Picks** (`#picks`): marcador de la temporada (en vivo y validación, modelo contra mercado,
  spread y over/under) y una tarjeta por partido con el pick de ganador, spread y total.
- **Análisis previo** (`#p-<gameId>`): el análisis completo del framework para cada partido con
  línea publicada, en `data/pregame/<gameId>.json` (se carga bajo demanda).
- **Laboratorio**: cadena de Markov (construida con 2025), torneo de modelos, investigación y
  **Parlay mismo partido** (`#lab-sgp`, `#lab-sgp-<gameId>`; ver abajo).

## Scripts

| Comando | Descripción |
| --- | --- |
| `npm run db:generate` / `db:push` | Cliente de Prisma y tablas de `datagsports_2026` |
| `npm run data:extract -- --season=YYYY` | Equipos, rosters, calendario y stats semanales |
| `npm run data:extract-pbp -- --season=YYYY` | Play-by-play |
| `npm run data:extract-context -- --season=YYYY` | Lesiones, depth charts, presión (PFR), QBR e inactivos |
| `npm run models:optimize` | Optimiza modelos y ensamble con el protocolo de esta edición |
| `npm run models:report` | Tabla del torneo por periodo |
| `npm run models:parlay` | Ajusta el modelo de piezas de parlay → `data/parlay-params.json` |
| `npm run models:sgp -- --weeks=N` | Prueba del simulador de SGP con jugadores y combinaciones sugeridas |
| `npm run snapshot:export` | Genera el visor estático con los picks de toda la temporada |

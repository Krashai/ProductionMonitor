'use server'

import { prisma } from '@/lib/prisma';
import { revalidatePath, revalidateTag, unstable_cache } from 'next/cache';
import { format } from 'date-fns';
import {
  computeLineReport,
  aggregatePlannedLines,
  buildHealthDistribution,
  type LineComputed,
} from '@/lib/reporting/oee';
import type {
  ImportConflict,
  ImportLine,
  ImportPreview,
  ImportRow,
} from '@/lib/import-types';
import { requirePlanningAccess } from '@/lib/auth';
import { emitRealtimeEvent } from '@/lib/events';
import {
  findOverlapsInFile,
  isValidSpeed,
  splitImportConflicts,
  validatePlan,
} from '@/lib/plan-rules';

/**
 * Pobiera wszystkie hale wraz z liniami i ich aktualnym stanem
 * ZOPTYMALIZOWANE CACHE'OWANIEM
 */
export const getHallsWithLines = unstable_cache(
  async () => {
    const now = new Date();

    // UWAGA: NIE łapiemy błędu DB cichym `return []` — pusta tablica jest
    // nie do odróżnienia od stanu "brak hali" i wprowadzała operatora w błąd
    // ("Brak danych. Uruchom seed bazy danych" przy padniętym Postgresie).
    // Rzucamy dalej, error boundary Next.js pokaże komunikat awarii.
    console.log('--- FETCHING HALLS START (DB QUERY) ---');
    const halls = await prisma.hall.findMany({
      include: {
        lines: {
          orderBy: { name: 'asc' },
          // Ekrany są publiczne, więc jawna lista pól: bez adresów
          // i tagów sterowników PLC.
          select: {
            id: true,
            name: true,
            plcId: true,
            isOnline: true,
            lastSeenAt: true,
            history: {
              orderBy: [
                { time: 'desc' },
              ],
              take: 1,
            },
            plans: {
              where: {
                startTime: { lte: now },
                endTime: { gte: now },
              },
              take: 1,
            },
            _count: {
              select: {
                scrap: {
                  where: {
                    time: {
                      gte: new Date(Date.now() - 60 * 60 * 1000),
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    console.log(`--- FETCHED ${halls.length} HALLS ---`);
    return JSON.parse(JSON.stringify(halls));
  },
  ['halls-overview'],
  { revalidate: 2, tags: ['halls-data'] }
);

/**
 * Po zmianie planu odświeża strony i powiadamia ekrany na hali.
 * Najpierw unieważnienie danych, potem zdarzenie, tak jak w /api/notify.
 */
function refreshPlanViews() {
  revalidatePath('/');
  revalidatePath('/planning');
  revalidateTag('halls-data');
  emitRealtimeEvent({ type: 'PLAN_UPDATE', timestamp: new Date().toISOString() });
}

/**
 * Dodaje nowe zlecenie do planu produkcji
 */
export async function addProductionPlan(data: {
  lineId: string;
  productIndex: string;
  startTime: Date;
  endTime: Date;
  plannedSpeed: number;
  ignoreWarning?: boolean; // Pozwala wymusić zapis mimo kolizji
}) {
  const gate = await requirePlanningAccess();
  if (gate) return gate;
  const invalid = validatePlan(data);
  if (invalid) return { success: false, error: invalid };
  try {
    // 1. Sprawdź kolizje
    const overlap = await prisma.productionPlan.findFirst({
      where: {
        lineId: data.lineId,
        AND: [
          { startTime: { lt: data.endTime } },
          { endTime: { gt: data.startTime } }
        ]
      }
    });

    if (overlap && !data.ignoreWarning) {
      return { 
        success: false, 
        warning: true, 
        message: `Wykryto kolizję z indeksem ${overlap.productIndex} (${format(overlap.startTime, 'HH:mm')} - ${format(overlap.endTime, 'HH:mm')}). Czy na pewno chcesz dodać plan jako kolejny wiersz?` 
      };
    }

    // 2. Jeśli brak kolizji lub zignorowano - zapisz
    const plan = await prisma.productionPlan.create({
      data: {
        lineId: data.lineId,
        productIndex: data.productIndex,
        startTime: data.startTime,
        endTime: data.endTime,
        plannedSpeed: data.plannedSpeed,
      },
    });
    refreshPlanViews();
    return { success: true, plan };
  } catch (error) {
    console.error('Error adding production plan:', error);
    return { success: false, error: 'Nie udało się dodać planu.' };
  }
}

/**
 * Aktualizuje istniejące zlecenie
 */
export async function updateProductionPlan(id: string, data: {
  productIndex?: string;
  startTime?: Date;
  endTime?: Date;
  plannedSpeed?: number;
  lineId?: string;
}) {
  const gate = await requirePlanningAccess();
  if (gate) return gate;
  try {
    const current = await prisma.productionPlan.findUnique({ where: { id } });
    if (!current) return { success: false, error: 'Nie znaleziono planu.' };

    // Jawna lista pól: Prisma odrzuca cały zapis, gdy dostanie nieznane pole.
    const next = {
      lineId: data.lineId ?? current.lineId,
      productIndex: data.productIndex ?? current.productIndex,
      startTime: data.startTime ?? current.startTime,
      endTime: data.endTime ?? current.endTime,
      plannedSpeed: data.plannedSpeed ?? current.plannedSpeed,
    };
    const invalid = validatePlan(next);
    if (invalid) return { success: false, error: invalid };

    // Kolizję sprawdzamy tylko po zmianie linii lub czasu. Plan świadomie
    // dodany mimo kolizji musi dać się dalej edytować.
    const moved =
      next.lineId !== current.lineId ||
      next.startTime.getTime() !== current.startTime.getTime() ||
      next.endTime.getTime() !== current.endTime.getTime();
    if (moved) {
      const overlap = await prisma.productionPlan.findFirst({
        where: {
          id: { not: id },
          lineId: next.lineId,
          startTime: { lt: next.endTime },
          endTime: { gt: next.startTime },
        },
      });

      if (overlap) {
        return { success: false, error: `Kolizja z indeksem ${overlap.productIndex}` };
      }
    }

    const updated = await prisma.productionPlan.update({
      where: { id },
      data: next,
    });

    refreshPlanViews();
    revalidatePath(`/line/${updated.lineId}`);
    return { success: true, plan: updated };
  } catch (error) {
    console.error('Error updating production plan:', error);
    return { success: false, error: 'Błąd podczas aktualizacji.' };
  }
}

/**
 * Usuwa zlecenie z planu
 */
export async function deleteProductionPlan(id: string) {
  const gate = await requirePlanningAccess();
  if (gate) return gate;
  try {
    const deleted = await prisma.productionPlan.delete({
      where: { id },
    });
    refreshPlanViews();
    revalidatePath(`/line/${deleted.lineId}`);
    return { success: true };
  } catch (error) {
    console.error('Error deleting production plan:', error);
    return { success: false, error: 'Nie udało się usunąć zlecenia.' };
  }
}

/**
 * Pobiera wszystkie plany dla wszystkich linii w danym zakresie.
 * Błąd bazy trafia do error boundary, tak jak w getHallsWithLines: pusta
 * lista wyglądałaby jak skasowany harmonogram. Dotyczy też getLines,
 * getHalls i getImportLines.
 */
export async function getAllProductionPlans(from: Date, to: Date) {
  const plans = await prisma.productionPlan.findMany({
    where: {
      OR: [
        { startTime: { lte: to }, endTime: { gte: from } }
      ]
    },
    include: {
      line: {
        select: { name: true, hall: { select: { name: true } } }
      }
    },
    orderBy: { startTime: 'asc' }
  });
  return JSON.parse(JSON.stringify(plans));
}

/**
 * Pobiera prostą listę wszystkich linii
 */
export async function getLines() {
  const lines = await prisma.line.findMany({
    select: {
      id: true,
      name: true,
      hallId: true,
      hall: { select: { name: true } },
    },
  });
  console.log(`Fetched ${lines.length} lines for dropdown.`);
  return JSON.parse(JSON.stringify(lines));
}

/**
 * Pobiera listę hal dla zakładek
 */
export async function getHalls() {
  return await prisma.hall.findMany({
    orderBy: { name: 'asc' }
  });
}

/**
 * Pobiera szczegółowe dane linii dla osi czasu
 * ZOPTYMALIZOWANE: Pobiera tylko zmiany stanu (status/speed), nie wszystkie punkty
 */
export async function getLineDetails(lineId: string, from: Date, to: Date) {
  // Bez try/catch: jeśli DB padnie, error propaguje do error boundary Next.js
  // i operator dostanie wyraźny komunikat awarii zamiast 404 "Nie znaleziono linii".
  const linePromise = prisma.line.findUnique({
    where: { id: lineId },
    include: {
      plans: {
        where: {
          OR: [
            { startTime: { lte: to }, endTime: { gte: from } }
          ]
        },
        orderBy: { startTime: 'asc' }
      },
      scrap: {
        where: {
          time: { gte: from, lte: to }
        }
      },
      comments: {
        where: {
          OR: [
            { startTime: { lte: to }, endTime: { gte: from } }
          ]
        }
      }
    }
  });

  const historyPromise = prisma.$queryRaw<any[]>`
    WITH raw_history AS (
      (
        SELECT "id", "time", "status", "speed"
        FROM machine_status_history
        WHERE "lineId" = ${lineId} AND "time" < ${from}
        ORDER BY "time" DESC
        LIMIT 1
      )
      UNION ALL
      (
        SELECT "id", "time", "status", "speed"
        FROM machine_status_history
        WHERE "lineId" = ${lineId} AND "time" >= ${from} AND "time" <= ${to}
        ORDER BY "time" ASC
      )
    ),
    changes AS (
      SELECT
        "id", "time", "status", "speed",
        LAG("status") OVER (ORDER BY "time") as "prev_status",
        LAG("speed") OVER (ORDER BY "time") as "prev_speed"
      FROM raw_history
    )
    SELECT "id", "time", "status", "speed"
    FROM changes
    WHERE "prev_status" IS NULL
       OR "status" IS DISTINCT FROM "prev_status"
       OR ABS("speed" - "prev_speed") >= 0.5
    ORDER BY "time" ASC;
  `;

  const [line, history] = await Promise.all([linePromise, historyPromise]);

  // `null` zarezerwowane dla "linia nie istnieje" — caller robi notFound().
  if (!line) return null;

  return {
    ...line,
    history: history.map(h => ({
      ...h,
      time: h.time.toISOString()
    }))
  };
}

/**
 * Dodaje komentarz do przestoju
 */
export async function addDowntimeComment(data: {
  lineId: string;
  startTime: Date;
  endTime: Date;
  comment: string;
}) {
  try {
    const comment = await prisma.downtimeComment.create({
      data,
    });
    revalidatePath(`/line/${data.lineId}`);
    return { success: true, comment };
  } catch (error) {
    console.error('Error adding comment:', error);
    return { success: false, error: 'Nie udało się zapisać komentarza.' };
  }
}

/**
 * Aktualizuje istniejący komentarz
 */
export async function updateDowntimeComment(id: string, comment: string) {
  try {
    const updated = await prisma.downtimeComment.update({
      where: { id },
      data: { comment },
    });
    revalidatePath(`/line/${updated.lineId}`);
    return { success: true, updated };
  } catch (error) {
    console.error('Error updating comment:', error);
    return { success: false, error: 'Nie udało się zaktualizować komentarza.' };
  }
}

/**
 * Shape returned by {@link getReportingData}. When the query fails,
 * `factorySummary` is `null` and `halls` is `[]` so the page can render
 * a helpful empty state instead of crashing on destructured fields.
 *
 * `avgOee`, `avgAvailability`, and `prevAvgOee` are `null` when the
 * scope contains zero lines with production plans — averaging "no
 * plan" into the factory KPI would be misleading.
 */
export type ReportingLineStats = {
  scrapCount: number;
  workingTimeMs: number;
  plannedTimeMs: number;
  availability: number | null;
  oee: number | null;
  hasPlan: boolean;
  isUnplanned: boolean;
};

export type ReportingLine = {
  id: string;
  name: string;
  stats: ReportingLineStats;
  prevStats: ReportingLineStats;
  incidents: Array<{
    startTime: Date;
    endTime: Date;
    durationMs: number;
    comment: string | null;
  }>;
};

export type ReportingHall = {
  id: string;
  name: string;
  stats: {
    avgOee: number | null;
    avgAvailability: number | null;
    totalScrap: number;
    integrityScore: number;
    plannedLineCount: number;
  };
  prevStats: {
    avgOee: number | null;
    totalScrap: number;
  };
  pareto: Array<{ name: string; downtimeMs: number }>;
  topScrapLine: { name: string; count: number } | null;
  lines: ReportingLine[];
};

export type ReportingFactorySummary = {
  avgOee: number | null;
  prevAvgOee: number | null;
  totalScrap: number;
  healthDistribution: {
    green: number;
    yellow: number;
    red: number;
    total: number;
  };
};

export type ReportingData = {
  factorySummary: ReportingFactorySummary | null;
  halls: ReportingHall[];
};

function toLineStats(computed: LineComputed): ReportingLineStats {
  return {
    scrapCount: computed.scrapCount,
    workingTimeMs: computed.workingTimeMs,
    plannedTimeMs: computed.plannedTimeMs,
    availability: computed.availability,
    oee: computed.oee,
    hasPlan: computed.hasPlan,
    isUnplanned: !computed.hasPlan,
  };
}

/**
 * Pobiera dane raportowe dla wszystkich hal w podanym zakresie czasu
 */
export async function getReportingData(from: Date, to: Date): Promise<ReportingData> {
  try {
    const duration = to.getTime() - from.getTime();
    const prevFrom = new Date(from.getTime() - duration);
    const prevTo = new Date(to.getTime() - duration);

    const halls = await prisma.hall.findMany({
      include: {
        lines: {
          include: {
            comments: {
              where: {
                OR: [
                  { startTime: { lte: to }, endTime: { gte: from } }
                ]
              }
            }
          }
        }
      }
    });

    const reportData: ReportingHall[] = await Promise.all(halls.map(async (hall) => {
      // Pobieramy wszystkie statystyki linii w hali równolegle, potem
      // osobno incydenty (raw samples to jedyne źródło różne od OEE).
      type LineWithStats = {
        id: string;
        name: string;
        current: LineComputed;
        prev: LineComputed;
        incidents: Array<{ startTime: Date; endTime: Date; durationMs: number }>;
        comments: typeof hall.lines[number]['comments'];
      };

      const enriched: LineWithStats[] = await Promise.all(
        hall.lines.map(async (line) => {
          const [current, prev, incidents] = await Promise.all([
            getLineStats(line.id, from, to),
            getLineStats(line.id, prevFrom, prevTo),
            getLineIncidents(line.id, from, to),
          ]);
          return {
            id: line.id,
            name: line.name,
            current,
            prev,
            incidents,
            comments: line.comments,
          };
        })
      );

      const lineReports = enriched.map(e => ({
        id: e.id,
        name: e.name,
        stats: toLineStats(e.current),
        prevStats: toLineStats(e.prev),
        incidents: e.incidents.map(inc => ({
          ...inc,
          comment: e.comments.find(c =>
            c.startTime <= inc.endTime && c.endTime >= inc.startTime
          )?.comment || null,
        })),
      }));

      // Agregacja przy pomocy czystych funkcji z modułu reporting/oee.
      // Oba aggregatory ignorują linie bez planu — to jest świadoma
      // decyzja produktowa: linia bez planu nie jest "słaba", po prostu
      // nie ma jak ocenić jej wydajności w danym oknie.
      const currentComputed = enriched.map(e => e.current);
      const prevComputed = enriched.map(e => e.prev);

      const hallAgg = aggregatePlannedLines(currentComputed);
      const prevHallAgg = aggregatePlannedLines(prevComputed);

      const totalIncidents = lineReports.reduce((acc, l) => acc + l.incidents.length, 0);
      const commentedIncidents = lineReports.reduce((acc, l) =>
        acc + l.incidents.filter(i => i.comment).length, 0);

      // Pareto: TOP 3 linie o największym skumulowanym czasie przestoju
      const paretoLines = [...lineReports]
        .map(l => ({
          name: l.name,
          downtimeMs: l.incidents.reduce((acc, i) => acc + i.durationMs, 0)
        }))
        .sort((a, b) => b.downtimeMs - a.downtimeMs)
        .slice(0, 3)
        .filter(l => l.downtimeMs > 0);

      // Lider Odrzutów — tylko linie, które w ogóle miały zlecenia
      // w tym oknie. Inaczej linia bez planu i zerowym scrapem może
      // wygrać tę kategorię remisem, co jest mylące.
      const topScrapCandidate = [...lineReports]
        .filter(l => l.stats.hasPlan)
        .sort((a, b) => b.stats.scrapCount - a.stats.scrapCount)[0];

      return {
        id: hall.id,
        name: hall.name,
        stats: {
          avgOee: hallAgg.avgOee,
          avgAvailability: hallAgg.avgAvailability,
          totalScrap: hallAgg.totalScrap,
          integrityScore: totalIncidents > 0 ? (commentedIncidents / totalIncidents) * 100 : 100,
          plannedLineCount: hallAgg.plannedLineCount,
        },
        prevStats: {
          avgOee: prevHallAgg.avgOee,
          totalScrap: prevHallAgg.totalScrap,
        },
        pareto: paretoLines,
        topScrapLine: topScrapCandidate ? {
          name: topScrapCandidate.name,
          count: topScrapCandidate.stats.scrapCount,
        } : null,
        lines: lineReports,
      };
    }));

    // AGREGACJA GLOBALNA (DLA CAŁEJ FABRYKI) — rekonstruujemy
    // LineComputed z tego, co zapisaliśmy na poziomie hali.
    const allComputed: LineComputed[] = reportData
      .flatMap(h => h.lines)
      .map(l => ({
        hasPlan: l.stats.hasPlan,
        plannedTimeMs: l.stats.plannedTimeMs,
        workingTimeMs: l.stats.workingTimeMs,
        availability: l.stats.availability,
        oee: l.stats.oee,
        scrapCount: l.stats.scrapCount,
      }));
    const allPrevComputed: LineComputed[] = reportData
      .flatMap(h => h.lines)
      .map(l => ({
        hasPlan: l.prevStats.hasPlan,
        plannedTimeMs: l.prevStats.plannedTimeMs,
        workingTimeMs: l.prevStats.workingTimeMs,
        availability: l.prevStats.availability,
        oee: l.prevStats.oee,
        scrapCount: l.prevStats.scrapCount,
      }));

    const factoryAgg = aggregatePlannedLines(allComputed);
    const prevFactoryAgg = aggregatePlannedLines(allPrevComputed);
    const healthDistribution = buildHealthDistribution(allComputed);

    const factorySummary: ReportingFactorySummary = {
      avgOee: factoryAgg.avgOee,
      prevAvgOee: prevFactoryAgg.avgOee,
      totalScrap: factoryAgg.totalScrap,
      healthDistribution,
    };

    // JSON round-trip serializes Date → string for the Client Component
    // boundary. Prisma Date objects can't cross it otherwise.
    return JSON.parse(JSON.stringify({
      factorySummary,
      halls: reportData,
    }));
  } catch (error) {
    console.error('Error generating report:', error);
    // Return a typed empty shape so the Client Component can render
    // "no data" instead of crashing on `data.factorySummary.avgOee`.
    return { factorySummary: null, halls: [] };
  }
}

/**
 * Pomocnicza funkcja do wyliczania aktywności godzinowej hali (Heatmapa)
 */
async function getHallHourlyActivity(hallId: string, from: Date, to: Date) {
  // Pobieramy historię statusów dla wszystkich linii w danej hali
  const history = await prisma.machineStatusHistory.findMany({
    where: {
      line: { hallId },
      time: { gte: from, lte: to }
    },
    orderBy: { time: 'asc' }
  });

  const hoursMap: Record<string, { total: number, active: number }> = {};
  
  // Inicjalizacja mapy godzinowej
  let current = new Date(from);
  current.setMinutes(0, 0, 0);
  while (current <= to) {
    const key = current.toISOString();
    hoursMap[key] = { total: 0, active: 0 };
    current = new Date(current.getTime() + 60 * 60 * 1000);
  }

  // Grupowanie aktywności (uproszczone zliczanie próbek jako wskaźnik aktywności)
  history.forEach(entry => {
    const h = new Date(entry.time);
    h.setMinutes(0, 0, 0);
    const key = h.toISOString();
    if (hoursMap[key]) {
      hoursMap[key].total++;
      if (entry.status) hoursMap[key].active++;
    }
  });

  return Object.entries(hoursMap).map(([time, stats]) => ({
    time,
    intensity: stats.total > 0 ? stats.active / stats.total : 0
  }));
}

/**
 * Loads the raw data needed by {@link computeLineReport} and delegates
 * the actual math to the pure module in `@/lib/reporting/oee`. Keeping
 * the SQL here and the arithmetic there lets the calculation be unit
 * tested without a database.
 *
 * Query plan per call: one `findMany` for plans, one `findFirst` for
 * the prior status sample, one `findMany` for in-window history, one
 * `count` for scrap — four round-trips, all run in parallel where
 * possible. This replaces the previous N-plans raw-SQL loop.
 */
async function getLineStats(lineId: string, from: Date, to: Date): Promise<LineComputed> {
  const now = new Date();
  const upperBound = new Date(Math.min(to.getTime(), now.getTime()));

  // Plans must load first — scrap clipping uses their bounds.
  const plans = await prisma.productionPlan.findMany({
    where: {
      lineId,
      startTime: { lt: upperBound },
      endTime: { gt: from },
    },
    select: { startTime: true, endTime: true },
  });

  // No plan overlap → short-circuit via the pure module so we don't
  // hit the DB for history or scrap we'd never use.
  if (plans.length === 0) {
    return computeLineReport({
      from,
      to,
      now,
      plans: [],
      history: [],
      priorStatus: false,
      scrapCount: 0,
    });
  }

  // Clip plan ranges to the computable window for scrap filtering.
  const clippedPlans = plans
    .map(p => ({
      start: new Date(Math.max(p.startTime.getTime(), from.getTime())),
      end: new Date(Math.min(p.endTime.getTime(), upperBound.getTime())),
    }))
    .filter(p => p.end > p.start);

  const [priorSample, history, scrapCount] = await Promise.all([
    prisma.machineStatusHistory.findFirst({
      where: { lineId, time: { lt: from } },
      orderBy: { time: 'desc' },
      select: { status: true },
    }),
    prisma.machineStatusHistory.findMany({
      where: { lineId, time: { gte: from, lte: upperBound } },
      orderBy: { time: 'asc' },
      select: { time: true, status: true },
    }),
    clippedPlans.length > 0
      ? prisma.scrapEvent.count({
          where: {
            lineId,
            OR: clippedPlans.map(p => ({ time: { gte: p.start, lte: p.end } })),
          },
        })
      : Promise.resolve(0),
  ]);

  return computeLineReport({
    from,
    to,
    now,
    plans: plans.map(p => ({ startTime: p.startTime, endTime: p.endTime })),
    history: history.map(h => ({ time: h.time, status: h.status })),
    priorStatus: priorSample?.status ?? false,
    scrapCount,
  });
}

/**
 * Pomocnicza funkcja do wykrywania incydentów (TYLKO W TRAKCIE PLANU)
 */
async function getLineIncidents(lineId: string, from: Date, to: Date) {
  const THRESHOLD_SECONDS = 10 * 60; // 10 minut
  const now = new Date();

  // Pobieramy plany
  const plans = await prisma.productionPlan.findMany({
    where: {
      lineId,
      startTime: { lt: to },
      endTime: { gt: from },
    }
  });

  const allIncidents: any[] = [];

  for (const p of plans) {
    const pStart = new Date(Math.max(p.startTime.getTime(), from.getTime()));
    const pEnd = new Date(Math.min(p.endTime.getTime(), to.getTime(), now.getTime()));
    
    if (pEnd <= pStart) continue;

    const incidents = await prisma.$queryRaw<any[]>`
      WITH bounds AS (
        SELECT ${pStart}::timestamptz as start_time, ${pEnd}::timestamptz as end_time
      ),
      initial_state AS (
        SELECT status
        FROM machine_status_history
        WHERE "lineId" = ${lineId} AND "time" < (SELECT start_time FROM bounds)
        ORDER BY "time" DESC
        LIMIT 1
      ),
      timeline AS (
        SELECT (SELECT start_time FROM bounds) as time, COALESCE((SELECT status FROM initial_state), false) as status
        UNION ALL
        SELECT "time", status
        FROM machine_status_history
        WHERE "lineId" = ${lineId} 
          AND "time" >= (SELECT start_time FROM bounds) 
          AND "time" <= (SELECT end_time FROM bounds)
        UNION ALL
        SELECT (SELECT end_time FROM bounds) as time, true as status
      )
      SELECT 
        time as "startTime",
        next_time as "endTime",
        duration * 1000 as "durationMs"
      FROM (
        SELECT 
          time,
          status,
          LEAD(time) OVER (ORDER BY time) as next_time,
          EXTRACT(EPOCH FROM (LEAD(time) OVER (ORDER BY time) - time)) as duration
        FROM timeline
      ) sub
      WHERE status = false 
        AND duration >= ${THRESHOLD_SECONDS};
    `;
    
    allIncidents.push(...incidents.map(inc => ({
      startTime: new Date(inc.startTime),
      endTime: new Date(inc.endTime),
      durationMs: Number(inc.durationMs)
    })));
  }

  return allIncidents;
}

// ─── Import planu produkcji z Excela ─────────────────────────────────────────

/**
 * Pobiera listę linii (id, plcId, name, hallName) potrzebną do mapowania
 * zasobów z pliku Excel na linie z bazy.
 */
export async function getImportLines(): Promise<ImportLine[]> {
  const lines = await prisma.line.findMany({
    select: {
      id: true,
      plcId: true,
      name: true,
      hall: { select: { name: true } },
    },
    orderBy: [{ hall: { name: 'asc' } }, { name: 'asc' }],
  });
  return lines.map((l) => ({
    id: l.id,
    plcId: l.plcId,
    name: l.name,
    hallName: l.hall.name,
  }));
}

// Limity zabezpieczające serwerową ścieżkę importu przed nadużyciem
const IMPORT_MAX_ROWS = 5000;
const IMPORT_HORIZON_MS = 365 * 24 * 60 * 60 * 1000; // ±1 rok od „teraz"

/**
 * Sprawdza konflikty i (opcjonalnie) wykonuje import planu produkcji.
 *
 * `confirmed=false`: zwraca podgląd (nowe / kolidujące),
 * `confirmed=true`: w jednej transakcji usuwa stare kolidujące plany i zapisuje nowe.
 *
 * Gdy `confirmed=true`, klient musi przekazać `approvedConflictIds` z poprzedniego
 * podglądu — jeśli baza zawiera teraz dodatkowe konflikty (inny użytkownik
 * dodał plan), action odmówi wykonania, żeby nie usunąć nic, czego użytkownik
 * nie zatwierdził.
 */
export async function checkAndExecuteImport(
  rows: ImportRow[],
  confirmed: boolean = false,
  approvedConflictIds?: string[]
): Promise<
  | { success: true; preview: ImportPreview }
  | { success: true; imported: number }
  | { success: false; error: string }
> {
  const gate = await requirePlanningAccess();
  if (gate) return gate;
  try {
    if (rows.length === 0) {
      return { success: false, error: 'Brak wierszy do importu.' };
    }
    if (rows.length > IMPORT_MAX_ROWS) {
      return {
        success: false,
        error: `Za dużo wierszy do importu (max ${IMPORT_MAX_ROWS}).`,
      };
    }

    // Walidacja prędkości — finite + dolny i górny limit
    const invalidSpeed = rows.filter((r) => !isValidSpeed(r.plannedSpeed));
    if (invalidSpeed.length > 0) {
      return {
        success: false,
        error: `Nieprawidłowa prędkość dla ${invalidSpeed.length} zleceń.`,
      };
    }

    // Walidacja zakresu dat — chroni `deleteMany` przed sterowanym przez klienta
    // szerokim oknem czasowym (klient nie może wymusić skasowania planów spoza
    // sensownego horyzontu planowania).
    const now = Date.now();
    const horizonStart = now - IMPORT_HORIZON_MS;
    const horizonEnd = now + IMPORT_HORIZON_MS;
    const invalidDate = rows.some((r) => {
      const s = new Date(r.startTime).getTime();
      const e = new Date(r.endTime).getTime();
      if (!Number.isFinite(s) || !Number.isFinite(e)) return true;
      if (s >= e) return true;
      if (s < horizonStart || e > horizonEnd) return true;
      return false;
    });
    if (invalidDate) {
      return {
        success: false,
        error:
          'Nieprawidłowy zakres dat (start ≥ koniec lub poza horyzontem ±1 rok).',
      };
    }

    const lineIds = [...new Set(rows.map((r) => r.lineId))];

    // Walidacja istnienia linii — odrzucamy podrobione lub usunięte lineId
    const validLines = await prisma.line.findMany({
      where: { id: { in: lineIds } },
      select: { id: true },
    });
    if (validLines.length !== lineIds.length) {
      return {
        success: false,
        error: 'Nieznana linia produkcyjna w danych do importu.',
      };
    }

    const allStarts = rows.map((r) => new Date(r.startTime).getTime());
    const allEnds = rows.map((r) => new Date(r.endTime).getTime());
    const rangeStart = new Date(Math.min(...allStarts));
    const rangeEnd = new Date(Math.max(...allEnds));

    // Zapytanie zawęża tylko okno czasu; faktyczne kolizje wybiera
    // splitImportConflicts.
    const existingInRange = await prisma.productionPlan.findMany({
      where: {
        lineId: { in: lineIds },
        AND: [{ startTime: { lt: rangeEnd } }, { endTime: { gt: rangeStart } }],
      },
      include: { line: { include: { hall: true } } },
      orderBy: { startTime: 'asc' },
    });

    const candidates: ImportConflict[] = existingInRange.map((p) => ({
      id: p.id,
      lineId: p.lineId,
      lineName: `${p.line.hall.name} — ${p.line.name}`,
      productIndex: p.productIndex,
      startTime: p.startTime,
      endTime: p.endTime,
    }));
    const { newRows, conflictingNew, conflictingExisting } =
      splitImportConflicts(rows, candidates);

    if (!confirmed) {
      return {
        success: true,
        preview: {
          newRows,
          conflictingExisting,
          conflictingNew,
          overlapsInFile: findOverlapsInFile(rows),
        },
      };
    }

    // Race-condition guard: na confirm sprawdzamy, że konflikty pokrywają się z tymi
    // zaaprobowanymi w podglądzie. Jeśli ktoś dorzucił plan między preview a confirm,
    // odmawiamy importu, żeby nie skasować nic, czego użytkownik nie widział.
    const approvedSet = new Set(approvedConflictIds ?? []);
    const unexpectedConflicts = conflictingExisting.filter(
      (c) => !approvedSet.has(c.id)
    );
    if (unexpectedConflicts.length > 0) {
      return {
        success: false,
        error:
          'W bazie pojawiły się nowe kolidujące plany od ostatniego podglądu. Wykonaj „Sprawdź konflikty" ponownie.',
      };
    }

    await prisma.$transaction(async (tx) => {
      if (conflictingExisting.length > 0) {
        await tx.productionPlan.deleteMany({
          where: { id: { in: conflictingExisting.map((c) => c.id) } },
        });
      }
      await tx.productionPlan.createMany({
        data: rows.map((r) => ({
          lineId: r.lineId,
          productIndex: r.productIndex,
          startTime: new Date(r.startTime),
          endTime: new Date(r.endTime),
          plannedSpeed: r.plannedSpeed,
        })),
      });
    });

    refreshPlanViews();

    return { success: true, imported: rows.length };
  } catch (error) {
    console.error('Error during import:', error);
    return { success: false, error: 'Błąd podczas importu. Spróbuj ponownie.' };
  }
}

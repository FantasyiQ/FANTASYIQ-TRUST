// FantasyiQ Trust — Real Playoff Odds Simulation
//
// Monte Carlo playoff-odds + championship-odds per team, built entirely from
// real inputs: current record/points-for, the league's real remaining
// schedule (Sleeper publishes the full season up front, not just the
// current week), real FiQ season-long per-game projections, each player's
// real per-week opponent-defense strength (see defenseVsPosition.ts), and
// each team's own best-possible lineup every week (optimizeLineup) — never
// a team's actual/current bench decisions. Scoring variance per team comes
// from that team's own real historical week-to-week scores, not a flat
// league-wide guess.
//
// Scope, stated plainly rather than silently assumed:
//   - Sleeper only (ESPN roster-fetching for this isn't built yet — same
//     scope boundary Trade Evaluator already uses).
//   - Head-to-head scoring, with real support for Sleeper's "Record vs.
//     League Average" setting (settings.league_average_match) layered on
//     top — each remaining week gives every team a 2nd win/loss decision
//     based on whether they scored above that week's league-wide average.
//   - The playoff bracket assumes 1-week rounds with byes going to the top
//     seeds down to the next power of two (the standard Sleeper default).
//     A league using 2-week playoff rounds (settings.playoff_round_type=1)
//     is approximated as 1-week rounds starting at playoffWeekStart.

import { prisma } from '@/lib/prisma';
import {
    getNflState, getLeague, getLeagueRosters, getLeagueUsers, getRemainingSeasonMatchups,
    getWeekOpponents,
} from '@/lib/sleeper';
import { deriveChampWeek } from '@/lib/leaguePhase';
import {
    assembleOptimalWeekScore, type OptimalWeekInputs,
} from './playoffOddsScoring';
import { getDefenseRankByPosition } from '@/lib/rankings/defenseVsPosition';
import { computeRealPoints, STANDARD_SCORING } from '@/lib/rankings/leagueScoringPoints';
import { parseLineupRules } from '@/lib/projection-engine';

export interface TeamPlayoffOdds {
    rosterId:        number;
    teamName:        string;
    username?:       string;
    currentWins:     number;
    currentLosses:   number;
    currentFpts:     number;
    projRemainingPpg: number; // FiQ-projected, best-lineup, points per remaining game
    avgFinalSeed:    number;
    makePlayoffsPct: number;
    champPct:        number;
}

const TRIALS = 10_000;

function nextPowerOfTwo(n: number): number {
    let p = 1;
    while (p < n) p *= 2;
    return p;
}

function gaussian(mean: number, sd: number): number {
    // Box-Muller
    const u1 = Math.random() || 1e-9;
    const u2 = Math.random();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return Math.max(mean + z * sd, 0);
}

/**
 * Computes real playoff + championship odds for every team in a Sleeper
 * league. Returns null when the league doesn't have enough real playoff
 * configuration to simulate (no playoffWeekStart/champWeek/playoffTeams —
 * the dashboard's own lazy-backfill already tries to fill these in from
 * Sleeper on read) or isn't a Sleeper league.
 */
export async function computePlayoffOdds(leagueDbId: string): Promise<TeamPlayoffOdds[] | null> {
    const league = await prisma.league.findUnique({
        where:  { id: leagueDbId },
        select: {
            leagueId: true, platform: true, season: true, totalRosters: true,
            rosterPositions: true, scoringType: true, scoringSettings: true,
            standings: true, playoffWeekStart: true, champWeek: true, playoffTeams: true,
        },
    });
    if (!league || league.platform !== 'sleeper') return null;

    // Fetched once, unconditionally — used both for the self-heal below and
    // to detect Sleeper's "Record vs. League Average" setting, which gives
    // every team a 2nd win/loss decision each week (median/average-score
    // mechanic). Must be known regardless of whether playoff config is
    // already backfilled, so this can't stay inside the self-heal block.
    let sleeperLeague: Awaited<ReturnType<typeof getLeague>> | null = null;
    try {
        sleeperLeague = await getLeague(league.leagueId);
    } catch { /* Sleeper unreachable — fall through; self-heal/median both degrade gracefully */ }
    const leagueAverageMatch = !!sleeperLeague?.settings?.league_average_match;

    // Self-heal missing playoff config rather than depending on the user
    // having already visited the league overview page (whose own lazy-
    // backfill only fires when playoffWeekStart/champWeek are null — a
    // league synced before playoffTeams existed can have those two set
    // and playoffTeams still null forever otherwise).
    if (!league.playoffWeekStart || !league.champWeek || !league.playoffTeams) {
        if (sleeperLeague) {
            const playoffWeekStart = sleeperLeague.settings?.playoff_week_start ?? null;
            const playoffTeams     = sleeperLeague.settings?.playoff_teams ?? 4;
            const roundType        = sleeperLeague.settings?.playoff_round_type ?? 0;
            const champWeek        = playoffWeekStart && playoffWeekStart > 0
                ? deriveChampWeek(playoffWeekStart, playoffTeams, roundType)
                : null;
            if (playoffWeekStart && champWeek) {
                await prisma.league.update({
                    where: { id: leagueDbId },
                    data:  { playoffWeekStart, champWeek, playoffTeams },
                });
                league.playoffWeekStart = playoffWeekStart;
                league.champWeek        = champWeek;
                league.playoffTeams     = playoffTeams;
            }
        }
    }
    if (!league.playoffWeekStart || !league.champWeek || !league.playoffTeams) return null;

    const { leagueId, season } = league;
    const scoringSettings = (league.scoringSettings as Record<string, number> | null) ?? STANDARD_SCORING;
    const lineupRules = parseLineupRules((league.rosterPositions as string[]) ?? []);

    type StandingEntry = { rosterId: number; ownerId?: string | null; wins: number; losses: number; ties?: number; fpts: number };
    const standings = (league.standings as StandingEntry[] | null) ?? [];
    if (standings.length === 0) return null;

    const [nflState, rosters, users] = await Promise.all([
        getNflState(),
        getLeagueRosters(leagueId),
        getLeagueUsers(leagueId),
    ]);
    const currentWeek = nflState.week;
    const userMap   = new Map(users.map(u => [u.user_id, u]));
    const rosterMap = new Map(rosters.map(r => [r.roster_id, r]));

    function teamName(rosterId: number): string {
        const s = standings.find(x => x.rosterId === rosterId);
        const u = s?.ownerId ? userMap.get(s.ownerId) : undefined;
        return u?.metadata?.team_name || u?.display_name || `Team ${rosterId}`;
    }
    function username(rosterId: number): string | undefined {
        const s = standings.find(x => x.rosterId === rosterId);
        return s?.ownerId ? userMap.get(s.ownerId)?.username : undefined;
    }

    // ── Gather every rostered player across the league ─────────────────────────
    const allPlayerIds = new Set<string>();
    for (const r of rosters) for (const pid of r.players ?? []) allPlayerIds.add(pid);

    const [seasonProjections, players, defenseRanking] = await Promise.all([
        prisma.playerSeasonProjection.findMany({
            where:  { season, playerId: { in: [...allPlayerIds] } },
            select: { playerId: true, gamesPlayed: true, rawStats: true },
        }),
        prisma.sleeperPlayer.findMany({
            where:  { playerId: { in: [...allPlayerIds] } },
            select: { playerId: true, fullName: true, position: true, team: true, injuryStatus: true },
        }),
        getDefenseRankByPosition(season),
    ]);

    const playerInfoById = new Map(players.map(p => [p.playerId, p]));
    const basePerGame = new Map<string, number>();
    for (const sp of seasonProjections) {
        const total = computeRealPoints(sp.rawStats as Record<string, number>, scoringSettings);
        basePerGame.set(sp.playerId, total / Math.max(sp.gamesPlayed, 1));
    }

    // ── Real historical week-to-week scores (already-played weeks only) —
    // used for each team's own scoring variance, not a flat league guess.
    const playedWeeksMap = currentWeek > 1
        ? await getRemainingSeasonMatchups(leagueId, 1, currentWeek - 1)
        : {};
    const historyByRoster = new Map<number, number[]>();
    for (const wk of Object.keys(playedWeeksMap)) {
        for (const m of playedWeeksMap[Number(wk)]) {
            const pts = m.custom_points ?? m.points;
            if (!historyByRoster.has(m.roster_id)) historyByRoster.set(m.roster_id, []);
            historyByRoster.get(m.roster_id)!.push(pts);
        }
    }
    const DEFAULT_SD_FRACTION = 0.17; // fallback when too little history exists yet
    function sdFor(rosterId: number, projMean: number): number {
        const hist = historyByRoster.get(rosterId) ?? [];
        if (hist.length >= 3) {
            const mean = hist.reduce((s, v) => s + v, 0) / hist.length;
            const variance = hist.reduce((s, v) => s + (v - mean) ** 2, 0) / hist.length;
            return Math.sqrt(variance);
        }
        return projMean * DEFAULT_SD_FRACTION;
    }

    // ── Real remaining regular-season schedule ──────────────────────────────────
    const regSeasonEndWeek = league.playoffWeekStart - 1;
    const remainingWeeks = currentWeek <= regSeasonEndWeek
        ? await getRemainingSeasonMatchups(leagueId, currentWeek, regSeasonEndWeek)
        : {};

    // Real per-week NFL opponents, fetched once per distinct week needed
    // (remaining regular season + one approximate week per playoff round).
    const numRounds = Math.ceil(Math.log2(league.playoffTeams));
    const playoffRoundWeeks = Array.from({ length: numRounds }, (_, i) => league.playoffWeekStart! + i);
    const allNeededWeeks = [...new Set([...Object.keys(remainingWeeks).map(Number), ...playoffRoundWeeks])];
    const opponentsByWeek = new Map<number, Record<string, string>>();
    await Promise.all(allNeededWeeks.map(async wk => {
        opponentsByWeek.set(wk, await getWeekOpponents(season, wk));
    }));

    // Projected mean score for a roster in a specific week, using real
    // per-week opponent-defense strength and that roster's own best lineup.
    function projectedMean(rosterId: number, week: number): number {
        const roster = rosterMap.get(rosterId);
        if (!roster) return 0;
        const opponentByTeam = opponentsByWeek.get(week) ?? {};
        const inputs: OptimalWeekInputs = {
            playerIds: roster.players ?? [],
            playerInfoById, basePerGame, opponentByTeam, defenseRanking,
        };
        return assembleOptimalWeekScore(inputs, lineupRules);
    }

    const rosterIds = standings.map(s => s.rosterId);
    const baseWins   = new Map(standings.map(s => [s.rosterId, s.wins]));
    const baseLosses = new Map(standings.map(s => [s.rosterId, s.losses]));
    const baseFpts    = new Map(standings.map(s => [s.rosterId, s.fpts]));

    // Pre-compute each roster's projected mean for every remaining regular
    // week + playoff round week, and its scoring SD, once — reused across
    // all trials rather than recomputed per trial.
    const meanByRosterWeek = new Map<string, number>();
    for (const rid of rosterIds) {
        for (const wk of allNeededWeeks) {
            meanByRosterWeek.set(`${rid}|${wk}`, projectedMean(rid, wk));
        }
    }
    const sdByRoster = new Map<number, number>();
    for (const rid of rosterIds) {
        const avgMean = allNeededWeeks.reduce((s, wk) => s + (meanByRosterWeek.get(`${rid}|${wk}`) ?? 0), 0) / allNeededWeeks.length;
        sdByRoster.set(rid, sdFor(rid, avgMean));
    }

    const champCount = new Map<number, number>(rosterIds.map(r => [r, 0]));
    const playoffCount = new Map<number, number>(rosterIds.map(r => [r, 0]));
    const seedSum = new Map<number, number>(rosterIds.map(r => [r, 0]));
    const projRemainingSum = new Map<number, number>(rosterIds.map(r => [r, 0]));

    const regWeekNumbers = Object.keys(remainingWeeks).map(Number).sort((a, b) => a - b);

    for (let trial = 0; trial < TRIALS; trial++) {
        const wins = new Map(rosterIds.map(r => [r, baseWins.get(r) ?? 0]));
        const fpts = new Map(rosterIds.map(r => [r, baseFpts.get(r) ?? 0]));

        for (const wk of regWeekNumbers) {
            const weekScores = new Map<number, number>();
            for (const rid of rosterIds) {
                const mean = meanByRosterWeek.get(`${rid}|${wk}`) ?? 0;
                const score = gaussian(mean, sdByRoster.get(rid) ?? mean * DEFAULT_SD_FRACTION);
                weekScores.set(rid, score);
                fpts.set(rid, (fpts.get(rid) ?? 0) + score);
                if (trial === 0) projRemainingSum.set(rid, (projRemainingSum.get(rid) ?? 0) + mean);
            }
            const pairs = new Map<number, number[]>();
            for (const m of remainingWeeks[wk] ?? []) {
                if (m.matchup_id === null) continue;
                if (!pairs.has(m.matchup_id)) pairs.set(m.matchup_id, []);
                pairs.get(m.matchup_id)!.push(m.roster_id);
            }
            for (const [, pair] of pairs) {
                if (pair.length !== 2) continue;
                const [a, b] = pair;
                const winner = (weekScores.get(a) ?? 0) > (weekScores.get(b) ?? 0) ? a : b;
                wins.set(winner, (wins.get(winner) ?? 0) + 1);
            }

            // Sleeper's "Record vs. League Average" setting: a 2nd win/loss
            // decision each week, independent of the real H2H pairing,
            // based on whether a team scored above that week's league-wide
            // average. Without this, a league using it (confirmed here via
            // settings.league_average_match) gets a modeled max-possible-
            // wins ceiling half of what's really achievable.
            if (leagueAverageMatch) {
                const scores = rosterIds.map(rid => weekScores.get(rid) ?? 0);
                const avg = scores.reduce((s, v) => s + v, 0) / scores.length;
                for (const rid of rosterIds) {
                    if ((weekScores.get(rid) ?? 0) > avg) wins.set(rid, (wins.get(rid) ?? 0) + 1);
                }
            }
        }

        const seeded = [...rosterIds].sort((a, b) =>
            (wins.get(b) ?? 0) - (wins.get(a) ?? 0) || (fpts.get(b) ?? 0) - (fpts.get(a) ?? 0),
        );
        seeded.forEach((rid, i) => seedSum.set(rid, (seedSum.get(rid) ?? 0) + i + 1));
        const playoffField = seeded.slice(0, league.playoffTeams!);
        for (const rid of playoffField) playoffCount.set(rid, (playoffCount.get(rid) ?? 0) + 1);

        // ── Bracket: byes down to the next power of two, reseed each round ──────
        const bracketSize = nextPowerOfTwo(league.playoffTeams!);
        const byes = bracketSize - league.playoffTeams!;
        let roundTeams: number[] = playoffField; // seed order preserved
        for (let round = 0; round < numRounds; round++) {
            const wk = playoffRoundWeeks[round];
            const byeCount = round === 0 ? byes : 0;
            const byeTeams = roundTeams.slice(0, byeCount);
            const playing   = roundTeams.slice(byeCount);
            // Pair highest remaining seed vs lowest remaining seed among those playing.
            const winners: number[] = [];
            for (let i = 0; i < playing.length / 2; i++) {
                const high = playing[i];
                const low  = playing[playing.length - 1 - i];
                const sHigh = gaussian(meanByRosterWeek.get(`${high}|${wk}`) ?? 0, sdByRoster.get(high) ?? 1);
                const sLow  = gaussian(meanByRosterWeek.get(`${low}|${wk}`) ?? 0, sdByRoster.get(low) ?? 1);
                winners.push(sHigh > sLow ? high : low);
            }
            // Reassemble in seed order for the next round's reseed.
            const advancing = [...byeTeams, ...winners];
            roundTeams = seeded.filter(rid => advancing.includes(rid));
        }
        if (roundTeams.length === 1) {
            champCount.set(roundTeams[0], (champCount.get(roundTeams[0]) ?? 0) + 1);
        }
    }

    return rosterIds.map(rid => ({
        rosterId: rid,
        teamName: teamName(rid),
        username: username(rid),
        currentWins:   baseWins.get(rid) ?? 0,
        currentLosses: baseLosses.get(rid) ?? 0,
        currentFpts:   baseFpts.get(rid) ?? 0,
        projRemainingPpg: regWeekNumbers.length > 0 ? (projRemainingSum.get(rid) ?? 0) / regWeekNumbers.length : 0,
        avgFinalSeed:    Math.round(((seedSum.get(rid) ?? 0) / TRIALS) * 100) / 100,
        makePlayoffsPct: Math.round(((playoffCount.get(rid) ?? 0) / TRIALS) * 1000) / 10,
        champPct:        Math.round(((champCount.get(rid) ?? 0) / TRIALS) * 1000) / 10,
    })).sort((a, b) => b.champPct - a.champPct);
}

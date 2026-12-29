// POST /api/leagues/[leagueId]/start-sit
// Body: { playerIds: string[] (2-4), week? }

import { type NextRequest } from 'next/server';
import { auth } from '@/lib/auth';
import { requireLeaguePaidAccess } from '@/lib/access';
import { prisma } from '@/lib/prisma';
import { getNflState, getWeekOpponents } from '@/lib/sleeper';
import {
    computeModifiers,
    positionVolatility,
    winProbability,
} from '@/lib/projection-engine';
import { checkMutationLimit, getClientIp } from '@/lib/ratelimit';
import { computeRealProjectedPoints } from '@/lib/rankings/leagueScoringPoints';
import { getDefenseRankByPosition, realDefRankFor } from '@/lib/rankings/defenseVsPosition';

// ── Types ─────────────────────────────────────────────────────────────────────

export type RiskLabel = 'Low' | 'Medium' | 'High';
export type MatchupLabel = 'Favorable' | 'Neutral' | 'Difficult';
export type SlotType = 'direct' | 'flex' | 'conflict';

export interface StartSitPlayer {
    id:           string;
    name:         string;
    position:     string;
    team:         string;
    injuryStatus: string | null;
    proj:         number;
    baseProj:     number;
    risk:         number;       // positional volatility 0–1
    riskLabel:    RiskLabel;
    riskVariance: number;       // vol² × baseProj
    matchup:      MatchupLabel;
}

export interface SlotInfo {
    type:  SlotType;
    label: string;
}

export interface WinProbEntry {
    playerId: string;
    winProb:  number;
}

export interface StartSitResult {
    players:        StartSitPlayer[]; // same order as submitted playerIds
    winnerId:       string | null;    // best-projected player's id, or null if top two are a toss-up
    confidence:     number;           // confidence of the #1 pick over the #2 pick
    delta:          number;           // #1 proj minus #2 proj
    slotInfo:       SlotInfo;
    winProbImpacts: WinProbEntry[] | null;
    explanation:    string[];
}

// ── Flex eligibility ──────────────────────────────────────────────────────────

const FLEX_SLOTS: Record<string, string[]> = {
    FLEX:       ['RB', 'WR', 'TE'],
    SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'],
    REC_FLEX:   ['WR', 'TE'],
    WRRB_FLEX:  ['RB', 'WR'],
};

function isFlexCompatible(posA: string, posB: string, rosterPositions: string[]): boolean {
    return rosterPositions.some(slot => {
        const eligible = FLEX_SLOTS[slot];
        return eligible && eligible.includes(posA.toUpperCase()) && eligible.includes(posB.toUpperCase());
    });
}

function isFlexCompatibleMulti(positions: string[], rosterPositions: string[]): boolean {
    return rosterPositions.some(slot => {
        const eligible = FLEX_SLOTS[slot];
        return eligible && positions.every(p => eligible.includes(p));
    });
}

function slotCompatibility(positions: string[], rosterPositions: string[]): SlotInfo {
    const upper   = positions.map(p => p.toUpperCase());
    const distinct = [...new Set(upper)];
    if (distinct.length === 1) return { type: 'direct', label: `Direct ${distinct[0]} matchup` };
    if (isFlexCompatibleMulti(upper, rosterPositions)) {
        return { type: 'flex', label: upper.length > 2 ? 'All FLEX-eligible' : 'Both FLEX-eligible' };
    }
    return { type: 'conflict', label: `${distinct.join(' / ')} — different roster slots` };
}

// ── Risk calculation ──────────────────────────────────────────────────────────

function computeRiskLabel(volatility: number, baseProj: number): RiskLabel {
    const variance = volatility * volatility * baseProj;
    if (variance < 2.0) return 'Low';
    if (variance <= 4.0) return 'Medium';
    return 'High';
}

// ── Matchup label (derived from baseProj vs positional average) ───────────────
// Sleeper's projections encode NFL opponent strength — a high baseProj signals
// a favourable NFL matchup for that player's specific week.

const POS_AVG: Record<string, number> = { QB: 22, RB: 12, WR: 11, TE: 8, K: 7, DEF: 8 };

function matchupLabel(baseProj: number, position: string): MatchupLabel {
    const avg   = POS_AVG[position.toUpperCase()] ?? 10;
    const ratio = baseProj / avg;
    if (ratio >= 1.15) return 'Favorable';
    if (ratio <= 0.85) return 'Difficult';
    return 'Neutral';
}

// ── Confidence (normalCDF of projection delta) ────────────────────────────────

function normalCDF(z: number): number {
    const a1 =  0.254829592, a2 = -0.284496736, a3 = 1.421413741;
    const a4 = -1.453152027, a5 =  1.061405429, p  = 0.3275911;
    const sign = z < 0 ? -1 : 1;
    const x    = Math.abs(z) / Math.SQRT2;
    const t    = 1 / (1 + p * x);
    const erf  = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
    return 0.5 * (1 + sign * erf);
}

// ── Explanation builder ───────────────────────────────────────────────────────

function buildExplanation(
    ranked:         StartSitPlayer[], // sorted best → worst by FiQ projection
    slotInfo:       SlotInfo,
    winProbImpacts: WinProbEntry[] | null,
): string[] {
    const lines: string[] = [];
    const top    = ranked[0]!;
    const second = ranked[1]!;
    const delta  = top.proj - second.proj;

    if (Math.abs(delta) < 1.0) {
        lines.push(ranked.length > 2
            ? 'Projections are tightly bunched at the top — this is a close call.'
            : 'Projections are nearly identical — this is a close call.');
    } else {
        lines.push(`${top.name} projects ${Math.abs(delta).toFixed(1)} more points than the next-best option (${second.name}) this week.`);
    }

    const favoured = [...ranked].filter(p => p.matchup === 'Favorable').sort((a, b) => b.proj - a.proj)[0];
    const tough    = [...ranked].filter(p => p.matchup === 'Difficult').sort((a, b) => b.proj - a.proj)[0];
    const matchupsDiffer = new Set(ranked.map(p => p.matchup)).size > 1;
    if (matchupsDiffer && favoured) lines.push(`${favoured.name} draws a favorable defensive matchup this week.`);
    if (matchupsDiffer && tough && tough.id !== favoured?.id) lines.push(`${tough.name} faces a difficult defensive matchup this week.`);

    const injured = ranked.filter(p => p.injuryStatus);
    if (injured.length === 1) {
        lines.push(`${injured[0]!.name} carries injury risk (${injured[0]!.injuryStatus}).`);
    } else if (injured.length > 1 && injured.length < ranked.length) {
        lines.push(`${injured.map(p => p.name).join(', ')} carry injury risk this week — monitor game-time reports.`);
    } else if (injured.length === ranked.length && injured.length > 1) {
        lines.push('All options carry injury risk this week — monitor game-time reports.');
    }

    if (new Set(ranked.map(p => p.riskLabel)).size > 1) {
        const safest   = [...ranked].sort((a, b) => a.riskVariance - b.riskVariance)[0]!;
        const riskiest = [...ranked].sort((a, b) => b.riskVariance - a.riskVariance)[0]!;
        if (safest.id !== riskiest.id) {
            lines.push(`${safest.name} is the lower-variance play (${safest.riskLabel} risk) vs ${riskiest.name} (${riskiest.riskLabel} risk).`);
        }
    }

    if (winProbImpacts && winProbImpacts.length > 0) {
        const bestWp     = [...winProbImpacts].sort((a, b) => b.winProb - a.winProb)[0]!;
        const bestPlayer = ranked.find(p => p.id === bestWp.playerId);
        if (bestPlayer) {
            const pct = Math.round(bestWp.winProb * 100);
            lines.push(bestPlayer.id === top.id
                ? `Starting ${bestPlayer.name} also gives you the highest win probability (${pct}%) this week.`
                : `Starting ${bestPlayer.name} gives you the highest win probability (${pct}%) based on this week's matchup.`);
        }
    }

    if (slotInfo.type === 'conflict') {
        lines.push(`Note: ${slotInfo.label.replace(' — different roster slots', '')} occupy different roster slots — verify eligibility for your open slot(s).`);
    }

    if (lines.length < 3 && Math.abs(delta) < 3.0 && Math.abs(delta) >= 1.0) {
        lines.push('The gap is small enough that game-time injury updates could flip this decision.');
    }

    return lines;
}

// ── Sleeper matchup type ──────────────────────────────────────────────────────

interface SleeperMatchupFull {
    matchup_id: number | null;
    roster_id:  number;
    starters:   string[];
    players:    string[];
    players_points: Record<string, number>;
}

// ── Route ─────────────────────────────────────────────────────────────────────

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ leagueId: string }> },
): Promise<Response> {

    const rl = await checkMutationLimit(getClientIp(request));
    if (rl.limited) return rl.response!;

    const session = await auth();
    if (!session?.user?.id) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const { leagueId: dbLeagueId } = await params;
    const body = await request.json() as { playerIds?: string[]; week?: number };
    const playerIds = [...new Set((body.playerIds ?? []).filter((id): id is string => !!id))];

    if (playerIds.length < 2 || playerIds.length > 4) {
        return Response.json({ error: 'Select between 2 and 4 players to compare' }, { status: 400 });
    }

    // ── Load league ───────────────────────────────────────────────────────────
    const league = await prisma.league.findUnique({
        where:  { id: dbLeagueId },
        select: {
            id:              true,
            userId:          true,
            leagueId:        true,
            scoringType:     true,
            totalRosters:    true,
            platform:        true,
            rosterPositions: true,
            standings:       true,
            sleeperUserId:   true,
            assignedPlanId:   true,
            assignedPlanType: true,
            scoringSettings:  true,
        },
    });

    if (!league || league.userId !== session.user.id) {
        return Response.json({ error: 'League not found' }, { status: 404 });
    }

    const deny = await requireLeaguePaidAccess(session.user.id, league.assignedPlanId, league.assignedPlanType);
    if (deny) return deny;

    // ── Determine week / season ───────────────────────────────────────────────
    let week   = body.week ?? 0;
    let season = '';
    if (!week) {
        const nflState = await getNflState();
        week   = nflState.week;
        season = nflState.season;
    } else {
        season = String(new Date().getFullYear());
    }

    // ── Scoring settings ─────────────────────────────────────────────────────
    const scoringSettings = league.scoringSettings as Record<string, number> | null;

    // ── Fetch all players ─────────────────────────────────────────────────────
    const [players, projections, opponentByTeam, defenseRanking] = await Promise.all([
        prisma.sleeperPlayer.findMany({
            where:  { playerId: { in: playerIds } },
            select: { playerId: true, fullName: true, position: true, team: true, injuryStatus: true },
        }),
        prisma.playerProjection.findMany({
            where:  { season, week, playerId: { in: playerIds } },
            select: { playerId: true, pointsPpr: true, pointsStd: true, pointsHalfPpr: true, rawProjection: true },
        }),
        getWeekOpponents(season, week),
        getDefenseRankByPosition(season),
    ]);

    const playerMap = new Map(players.map(p => [p.playerId, p]));
    const projMap   = new Map(projections.map(p => [
        p.playerId,
        computeRealProjectedPoints(p.rawProjection as Record<string, number> | null, scoringSettings, p, league.scoringType),
    ]));

    for (const id of playerIds) {
        if (!playerMap.has(id)) return Response.json({ error: 'One or more players not found' }, { status: 404 });
    }

    type PlayerInfo = { playerId: string; fullName: string | null; position: string | null; team: string | null; injuryStatus: string | null };

    function buildPlayer(info: PlayerInfo, baseProj: number): StartSitPlayer {
        const { rank, total } = realDefRankFor(info.team ?? undefined, info.position ?? '', opponentByTeam, defenseRanking);
        const mods       = computeModifiers(info.injuryStatus, rank, total);
        const fiqProj    = Math.round(baseProj * (1 + mods.total) * 100) / 100;
        const vol        = positionVolatility(info.position ?? '');
        return {
            id:           info.playerId,
            name:         info.fullName ?? `Player ${info.playerId}`,
            position:     info.position ?? 'UNK',
            team:         info.team ?? '',
            injuryStatus: info.injuryStatus ?? null,
            proj:         fiqProj,
            baseProj:     Math.round(baseProj * 100) / 100,
            risk:         vol,
            riskLabel:    computeRiskLabel(vol, baseProj),
            riskVariance: Math.round(vol * vol * baseProj * 100) / 100,
            matchup:      matchupLabel(baseProj, info.position ?? ''),
        };
    }

    const built = playerIds.map(id => buildPlayer(playerMap.get(id)!, projMap.get(id) ?? 0));

    const ranked = [...built].sort((a, b) => b.proj - a.proj);
    const top    = ranked[0]!;
    const second = ranked[1]!;
    const delta      = Math.round((top.proj - second.proj) * 100) / 100;
    const confidence = Math.round(normalCDF(delta / 3.0) * 100) / 100;
    const winnerId   = Math.abs(delta) < 0.5 ? null : top.id;

    // ── Slot compatibility ────────────────────────────────────────────────────
    const slotInfo = slotCompatibility(built.map(p => p.position), league.rosterPositions);

    // ── Win probability impact (Sleeper leagues only) ─────────────────────────
    let winProbImpacts: WinProbEntry[] | null = null;

    if (league.platform === 'sleeper') {
        try {
            type StandingEntry = { rosterId: number; ownerId?: string | null; fpts?: number };
            const standings = (league.standings as StandingEntry[] | null) ?? [];

            const [dbUser, rawMatchupsRes] = await Promise.all([
                prisma.user.findUnique({ where: { id: session.user.id }, select: { sleeperUserId: true } }),
                fetch(`https://api.sleeper.app/v1/league/${league.leagueId}/matchups/${week}`, { cache: 'no-store' }),
            ]);

            if (rawMatchupsRes.ok) {
                const rawMatchups = await rawMatchupsRes.json() as SleeperMatchupFull[];
                const mySleeperUserId = dbUser?.sleeperUserId ?? league.sleeperUserId;
                const myRosterId = standings.find(s => s.ownerId === mySleeperUserId)?.rosterId;

                if (myRosterId) {
                    const userMatchup = rawMatchups.find(m => m.roster_id === myRosterId);
                    const oppMatchup  = rawMatchups.find(m =>
                        m.matchup_id !== null &&
                        m.matchup_id === userMatchup?.matchup_id &&
                        m.roster_id !== myRosterId,
                    );

                    if (userMatchup && oppMatchup) {
                        // Collect all player IDs across both rosters + every candidate
                        const allIds = new Set([
                            ...userMatchup.starters.filter(id => id !== '0'),
                            ...oppMatchup.starters.filter(id => id !== '0'),
                            ...playerIds,
                        ]);

                        const [allProjs, allInfo] = await Promise.all([
                            prisma.playerProjection.findMany({
                                where:  { season, week, playerId: { in: [...allIds] } },
                                select: { playerId: true, pointsPpr: true, pointsStd: true, pointsHalfPpr: true, rawProjection: true },
                            }),
                            prisma.sleeperPlayer.findMany({
                                where:  { playerId: { in: [...allIds] } },
                                select: { playerId: true, fullName: true, position: true, team: true, injuryStatus: true },
                            }),
                        ]);

                        const allProjMap = new Map(allProjs.map(p => [
                            p.playerId,
                            computeRealProjectedPoints(p.rawProjection as Record<string, number> | null, scoringSettings, p, league.scoringType),
                        ]));
                        const allInfoMap = new Map(allInfo.map(p => [p.playerId, p]));

                        const rosterPositions = league.rosterPositions;

                        // Opponent team (fixed) — each player's real defRank
                        // comes from their OWN real NFL opponent + position,
                        // not a single value shared across the whole roster.
                        const oppRows = oppMatchup.starters
                            .filter(id => id !== '0')
                            .map(pid => {
                                const info = allInfoMap.get(pid);
                                const base = allProjMap.get(pid) ?? 0;
                                const { rank, total } = realDefRankFor(info?.team ?? undefined, info?.position ?? '', opponentByTeam, defenseRanking);
                                const mods = computeModifiers(info?.injuryStatus, rank, total);
                                const fiq  = base * (1 + mods.total);
                                const vol  = positionVolatility(info?.position ?? '');
                                return { proj: fiq, variance: vol * vol * Math.max(0, fiq) };
                            });
                        const oppTotalProj = oppRows.reduce((s, r) => s + r.proj, 0);
                        const oppVariance  = oppRows.reduce((s, r) => s + r.variance, 0);

                        // User's starters with projections
                        type StarterRow = { pid: string; pos: string; proj: number; variance: number };
                        const userStarters: StarterRow[] = userMatchup.starters
                            .filter(id => id !== '0')
                            .map(pid => {
                                const info = allInfoMap.get(pid);
                                const base = allProjMap.get(pid) ?? 0;
                                const { rank, total } = realDefRankFor(info?.team ?? undefined, info?.position ?? '', opponentByTeam, defenseRanking);
                                const mods = computeModifiers(info?.injuryStatus, rank, total);
                                const fiq  = base * (1 + mods.total);
                                const vol  = positionVolatility(info?.position ?? '');
                                return { pid, pos: info?.position ?? '', proj: fiq, variance: vol * vol * Math.max(0, fiq) };
                            });

                        function userTeamWith(candidateId: string, candidateInfo: PlayerInfo): { totalProj: number; variance: number } {
                            // If candidate already starting, return baseline as-is
                            if (userStarters.some(r => r.pid === candidateId)) {
                                return {
                                    totalProj: userStarters.reduce((s, r) => s + r.proj, 0),
                                    variance:  userStarters.reduce((s, r) => s + r.variance, 0),
                                };
                            }

                            const candidateBase = allProjMap.get(candidateId) ?? 0;
                            const { rank: candRank, total: candTotal } = realDefRankFor(candidateInfo.team ?? undefined, candidateInfo.position ?? '', opponentByTeam, defenseRanking);
                            const candidateMods = computeModifiers(candidateInfo.injuryStatus, candRank, candTotal);
                            const candidateProj = candidateBase * (1 + candidateMods.total);
                            const candidateVol  = positionVolatility(candidateInfo.position ?? '');
                            const candidateVar  = candidateVol * candidateVol * Math.max(0, candidateProj);
                            const candidatePos  = (candidateInfo.position ?? '').toUpperCase();

                            // Find the worst-projected compatible starter to replace
                            const compatible = userStarters
                                .filter(r => r.pos.toUpperCase() === candidatePos || isFlexCompatible(r.pos, candidatePos, rosterPositions))
                                .sort((a, b) => a.proj - b.proj);

                            if (compatible.length === 0) {
                                // No compatible slot — add on top (edge case)
                                return {
                                    totalProj: userStarters.reduce((s, r) => s + r.proj, 0) + candidateProj,
                                    variance:  userStarters.reduce((s, r) => s + r.variance, 0) + candidateVar,
                                };
                            }

                            const toReplace = compatible[0]!;
                            return {
                                totalProj: userStarters.reduce((s, r) => s + (r.pid === toReplace.pid ? candidateProj : r.proj), 0),
                                variance:  userStarters.reduce((s, r) => s + (r.pid === toReplace.pid ? candidateVar  : r.variance), 0),
                            };
                        }

                        winProbImpacts = playerIds.map(id => {
                            const info   = playerMap.get(id)!;
                            const team   = userTeamWith(id, info);
                            const margin = team.totalProj - oppTotalProj;
                            const wp     = Math.round(winProbability(margin, team.variance, oppVariance) * 1000) / 1000;
                            return { playerId: id, winProb: wp };
                        });
                    }
                }
            }
        } catch { /* win prob impact is optional — silently skip on any error */ }
    }

    const result: StartSitResult = {
        players: built,
        winnerId,
        confidence,
        delta,
        slotInfo,
        winProbImpacts,
        explanation: buildExplanation(ranked, slotInfo, winProbImpacts),
    };

    return Response.json(result);
}

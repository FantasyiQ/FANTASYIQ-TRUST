import {
    getEspnLeagueSettings,
    getEspnWeekRoster,
    normalizeEspnWeekRoster,
} from '@/lib/espn';

const BENCH_SLOTS = new Set(['BN', 'IR']);
const MAX_WEEK = 14;

export interface AllProSlot {
    category:   string; // QB, RB, WR, TE, FLEX, K, DEF, ...
    playerId:   number;
    playerName: string;
    points:     number;
    week:       number;
}

export interface AllProTeamLineup {
    teamId:      number;
    teamName:    string;
    ownerName:   string | null;
    slots:       AllProSlot[]; // this team's own best started game at each position
    totalPoints: number;
}

export interface AllProResult {
    weeksCounted: number;
    teams:        AllProTeamLineup[]; // every team in the league, sorted by totalPoints desc
    winner:       AllProTeamLineup | null;
}

interface Candidate {
    category:   string;
    playerId:   number;
    playerName: string;
    points:     number;
    week:       number;
    teamId:     number;
    teamName:   string;
    ownerName:  string | null;
}

/**
 * Builds each team's own "All-Pro lineup" — independently, per team, the
 * single highest-scoring started game at each position across weeks 1-14
 * (no player can fill more than one slot on the same team's lineup — this
 * only matters intra-team, e.g. one RB's best outing landing in both the RB
 * slot and the FLEX slot). Teams are then ranked by their own lineup's total
 * points; the top team wins the award. This does NOT compare individual
 * slots across teams — every team fills its own 7 slots independently.
 */
export async function getAllProTeam(
    leagueId:        string, // real ESPN league id
    season:          number,
    rosterPositions: string[],
    espnS2:          string,
    swid:            string,
): Promise<AllProResult> {
    // Keep duplicate slots (e.g. two RB spots, two WR spots) instead of collapsing
    // them into one category — a team that starts 2 RBs needs 2 RB slots filled.
    const slotCounts = new Map<string, number>();
    for (const p of rosterPositions) {
        if (BENCH_SLOTS.has(p)) continue;
        slotCounts.set(p, (slotCounts.get(p) ?? 0) + 1);
    }
    const categories = [...slotCounts.keys()];

    const settings = await getEspnLeagueSettings(leagueId, season, espnS2, swid);
    const weeksCounted = Math.max(0, Math.min(MAX_WEEK, settings.status?.currentMatchupPeriod ?? 0));

    const candidatesByTeam = new Map<number, { teamName: string; ownerName: string | null; candidates: Candidate[] }>();

    for (let week = 1; week <= weeksCounted; week++) {
        const raw   = await getEspnWeekRoster(leagueId, season, week, espnS2, swid);
        const teams = normalizeEspnWeekRoster(raw, week);

        for (const team of teams) {
            let bucket = candidatesByTeam.get(team.teamId);
            if (!bucket) {
                bucket = { teamName: team.name, ownerName: team.ownerName, candidates: [] };
                candidatesByTeam.set(team.teamId, bucket);
            }

            for (const player of team.roster) {
                if (!categories.includes(player.lineupSlot)) continue; // bench/IR or a slot this league doesn't have
                bucket.candidates.push({
                    category:   player.lineupSlot,
                    playerId:   player.playerId,
                    playerName: player.fullName,
                    points:     player.points,
                    week,
                    teamId:     team.teamId,
                    teamName:   team.name,
                    ownerName:  team.ownerName,
                });
            }
        }
    }

    const teamLineups: AllProTeamLineup[] = [];

    for (const [teamId, bucket] of candidatesByTeam) {
        // Highest individual game first, so a conflict (one player's best
        // game qualifying for two of this team's slots) resolves in favor
        // of his bigger game.
        const sorted = [...bucket.candidates].sort((a, b) => b.points - a.points);

        const remaining  = new Map(slotCounts);
        const totalSlots = categories.reduce((sum, cat) => sum + (slotCounts.get(cat) ?? 0), 0);
        const usedPlayers = new Set<number>();
        const slots: AllProSlot[] = [];

        for (const c of sorted) {
            if (slots.length === totalSlots) break;
            if ((remaining.get(c.category) ?? 0) === 0) continue;
            if (usedPlayers.has(c.playerId)) continue;

            remaining.set(c.category, remaining.get(c.category)! - 1);
            usedPlayers.add(c.playerId);
            slots.push({ category: c.category, playerId: c.playerId, playerName: c.playerName, points: c.points, week: c.week });
        }

        // Keep category order consistent with the league's roster positions
        slots.sort((a, b) => categories.indexOf(a.category) - categories.indexOf(b.category));

        teamLineups.push({
            teamId,
            teamName:    bucket.teamName,
            ownerName:   bucket.ownerName,
            slots,
            totalPoints: slots.reduce((sum, s) => sum + s.points, 0),
        });
    }

    teamLineups.sort((a, b) => b.totalPoints - a.totalPoints);

    return {
        weeksCounted,
        teams:  teamLineups,
        winner: teamLineups[0] ?? null,
    };
}

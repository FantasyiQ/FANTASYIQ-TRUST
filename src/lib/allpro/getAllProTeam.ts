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
    teamId:     number;
    teamName:   string;
    ownerName:  string | null;
}

export interface AllProOwnerStanding {
    teamId:    number;
    teamName:  string;
    ownerName: string | null;
    slotsWon:  number;
    totalPoints: number;
}

export interface AllProResult {
    weeksCounted: number;
    slots:        AllProSlot[];   // one per starting position category, empty entries omitted
    standings:    AllProOwnerStanding[]; // sorted by totalPoints desc
    winner:       AllProOwnerStanding | null;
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
 * Builds the "All-Pro Team" for a league — one representative per starting
 * roster position, taken from whichever started player at that slot posted
 * the single highest score anywhere in the league across weeks 1-14. No
 * player can fill more than one slot; ties for a player's best game across
 * two categories are resolved in favor of his higher-scoring slot via a
 * single global sort (see assignment loop below), not per-category order.
 */
export async function getAllProTeam(
    leagueId:        string, // real ESPN league id
    season:          number,
    rosterPositions: string[],
    espnS2:          string,
    swid:            string,
): Promise<AllProResult> {
    const categories = [...new Set(rosterPositions.filter(p => !BENCH_SLOTS.has(p)))];

    const settings = await getEspnLeagueSettings(leagueId, season, espnS2, swid);
    const weeksCounted = Math.max(0, Math.min(MAX_WEEK, settings.status?.currentMatchupPeriod ?? 0));

    const candidates: Candidate[] = [];

    for (let week = 1; week <= weeksCounted; week++) {
        const raw   = await getEspnWeekRoster(leagueId, season, week, espnS2, swid);
        const teams = normalizeEspnWeekRoster(raw, week);

        for (const team of teams) {
            for (const player of team.roster) {
                if (!categories.includes(player.lineupSlot)) continue; // bench/IR or a slot this league doesn't have
                candidates.push({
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

    // Global greedy assignment: highest individual performance anywhere
    // wins its category first, so a conflict (one player qualifying for two
    // categories) always resolves in favor of his bigger game.
    candidates.sort((a, b) => b.points - a.points);

    const filledCategories = new Set<string>();
    const usedPlayers      = new Set<number>();
    const slots: AllProSlot[] = [];

    for (const c of candidates) {
        if (filledCategories.size === categories.length) break;
        if (filledCategories.has(c.category)) continue;
        if (usedPlayers.has(c.playerId)) continue;

        filledCategories.add(c.category);
        usedPlayers.add(c.playerId);
        slots.push({ ...c });
    }

    const standingsByTeam = new Map<number, AllProOwnerStanding>();
    for (const slot of slots) {
        const existing = standingsByTeam.get(slot.teamId);
        if (existing) {
            existing.slotsWon    += 1;
            existing.totalPoints += slot.points;
        } else {
            standingsByTeam.set(slot.teamId, {
                teamId:      slot.teamId,
                teamName:    slot.teamName,
                ownerName:   slot.ownerName,
                slotsWon:    1,
                totalPoints: slot.points,
            });
        }
    }

    const standings = [...standingsByTeam.values()].sort((a, b) => b.totalPoints - a.totalPoints);

    return {
        weeksCounted,
        slots: categories.map(cat => slots.find(s => s.category === cat)).filter((s): s is AllProSlot => !!s),
        standings,
        winner: standings[0] ?? null,
    };
}

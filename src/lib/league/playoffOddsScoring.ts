// Builds one roster's best-possible-lineup projected score for a single
// future week, for playoffOdds.ts. Reuses the same real modifier pipeline
// (injury + real per-week opponent-defense strength) and the same optimal-
// lineup selector the rest of the app already uses for live weeks — the
// only difference here is the baseline projection is a season-long
// per-game rate (no week-specific Sleeper projection exists that far out)
// and there's no live/in-progress-game component, since these are all
// future weeks.

import {
    computeModifiers, positionVolatility, optimizeLineup,
    type PlayerProjectionRow, type LineupRules,
} from '@/lib/projection-engine';
import { realDefRankFor, type DefenseRanking } from '@/lib/rankings/defenseVsPosition';

interface PlayerInfo {
    playerId: string;
    position: string;
    team: string;
    injuryStatus: string | null;
}

export interface OptimalWeekInputs {
    playerIds:        string[];
    playerInfoById:   Map<string, PlayerInfo>;
    basePerGame:       Map<string, number>;
    opponentByTeam:    Record<string, string>;
    defenseRanking:    DefenseRanking;
}

const UNAVAILABLE_STATUS = new Set(['Out', 'IR', 'PUP']);

/** Returns the roster's optimizeLineup()-best total projected score for one future week. */
export function assembleOptimalWeekScore(inputs: OptimalWeekInputs, rules: LineupRules): number {
    const { playerIds, playerInfoById, basePerGame, opponentByTeam, defenseRanking } = inputs;

    const rows: PlayerProjectionRow[] = playerIds.map(pid => {
        const info = playerInfoById.get(pid);
        const baseProj = basePerGame.get(pid) ?? 0;
        const position = info?.position ?? 'UNK';
        const { rank, total } = realDefRankFor(info?.team, position, opponentByTeam, defenseRanking);
        const mods = computeModifiers(info?.injuryStatus, rank, total);
        // Out/IR/PUP players can't be newly selected into a "best possible
        // lineup" — zero them out rather than excluding the row entirely,
        // so optimizeLineup's own isSelectable gate matches real behavior.
        const injuryBlocked = UNAVAILABLE_STATUS.has(info?.injuryStatus ?? '');
        const fantasyIqProj = injuryBlocked ? 0 : baseProj * (1 + mods.total);
        return {
            playerId: pid,
            name:     pid,
            position,
            team:     info?.team ?? '',
            isStarter: false, // irrelevant here — optimizeLineup ignores current starter status for the "optimized" total
            injuryStatus: info?.injuryStatus ?? null,
            livePts:   0,
            baseProj:  Math.round(baseProj * 100) / 100,
            rosProj:   Math.round(baseProj * 100) / 100,
            fantasyIqProj: Math.round(fantasyIqProj * 100) / 100,
            projTotal: Math.round(fantasyIqProj * 100) / 100,
            volatility: positionVolatility(position),
            modifiers: mods,
        };
    });

    return optimizeLineup(rows, rules).optimizedTotalProj;
}

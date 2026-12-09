import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { getLeague, getLeagueUsers } from '@/lib/sleeper';
import { deriveChampWeek } from '@/lib/leaguePhase';
import { normalizeLeagueName } from '@/lib/normalizeLeagueName';
import { getLeagueParticipantUserIds } from '@/lib/access';

export type LeagueData = {
    league: {
        id:               string;
        leagueName:       string;
        season:           string;
        leagueId:         string;
        platform:         string;
        is_owner:         boolean;
        playoffWeekStart: number | null;
        champWeek:        number | null;
    };
    dues: { id: string } | null;
};

export async function getLeagueData(id: string): Promise<LeagueData> {
    const session = await auth();
    if (!session?.user?.id) redirect('/sign-in');

    const [league, dbUser] = await Promise.all([
        prisma.league.findUnique({
            where:  { id },
            select: { id: true, userId: true, leagueId: true, leagueName: true, season: true, sleeperUserId: true, platform: true, playoffWeekStart: true, champWeek: true, playoffTeams: true, assignedPlanType: true },
        }),
        prisma.user.findUnique({
            where:  { id: session.user.id },
            select: { sleeperUserId: true },
        }),
    ]);

    if (!league || league.userId !== session.user.id) notFound();

    // ── Auto-persist Sleeper playoff settings if DB is missing them ───────────
    // Sleeper leagues carry playoff_week_start in their settings.  On first load
    // (or if the initial sync pre-dated this field) the DB may still be null.
    // Rather than forcing the commissioner to manually save every time, we fetch
    // from Sleeper once and write the values so the card shows "Configured".
    if (league.platform === 'sleeper' && (league.playoffWeekStart === null || league.champWeek === null || league.playoffTeams === null)) {
        try {
            const sleeperLeague   = await getLeague(league.leagueId);
            const playoffWeekStart = sleeperLeague.settings?.playoff_week_start ?? null;
            const playoffTeams     = sleeperLeague.settings?.playoff_teams ?? 4;
            const roundType        = sleeperLeague.settings?.playoff_round_type ?? 0;
            const champWeek        = playoffWeekStart && playoffWeekStart > 0
                ? deriveChampWeek(playoffWeekStart, playoffTeams, roundType)
                : null;

            if (playoffWeekStart && champWeek) {
                await prisma.league.update({
                    where: { id: league.id },
                    data:  { playoffWeekStart, champWeek, playoffTeams },
                });
                league.playoffWeekStart = playoffWeekStart;
                league.champWeek        = champWeek;
            }
        } catch { /* Sleeper unreachable — leave as null, card stays editable */ }
    }

    // Commissioner check.
    // Sleeper: verify via the Sleeper API (is_owner field on league members).
    // ESPN / NFL / Yahoo: no external API — gate on having a commissioner plan assigned.
    // (league.userId === session.user.id is always true by line 36, so ownership alone
    // is not a reliable signal; we need the plan-level assignment instead.)
    let is_owner = false;
    if (league.platform === 'sleeper') {
        const mySleeperUserId = dbUser?.sleeperUserId ?? league.sleeperUserId ?? null;
        try {
            const members = await getLeagueUsers(league.leagueId);
            // Use .some() — both primary commissioner and co-commissioners have is_owner: true.
            // .find() only checks the first match and locks out co-commissioners listed second.
            is_owner = !!mySleeperUserId && members.some(
                m => m.is_owner && String(m.user_id).trim() === String(mySleeperUserId).trim()
            );
        } catch { /* Sleeper unreachable */ }
    } else {
        // ESPN, NFL Fantasy, Yahoo
        is_owner = league.assignedPlanType === 'commissioner';
    }

    // See getLeagueDues.ts — leagueName matching must tolerate whitespace
    // drift, not just casing, so compare normalized rather than relying on
    // Prisma's `equals`. Also scoped to commissioners who are also synced
    // participants of this exact external league, or a different
    // commissioner's identically-named league could cross-match.
    const duesCandidates = await prisma.leagueDues.findMany({
        where:  { season: league.season, commissionerId: { in: await getLeagueParticipantUserIds(league.leagueId) } },
        select: { id: true, leagueName: true },
    });
    const dues = duesCandidates.find(d => normalizeLeagueName(d.leagueName) === normalizeLeagueName(league.leagueName)) ?? null;

    return {
        league: {
            id:               league.id,
            leagueName:       league.leagueName,
            season:           league.season,
            leagueId:         league.leagueId,
            platform:         league.platform,
            is_owner,
            playoffWeekStart: league.playoffWeekStart ?? null,
            champWeek:        league.champWeek        ?? null,
        },
        dues: dues ?? null,
    };
}

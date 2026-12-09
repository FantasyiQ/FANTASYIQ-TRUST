import Image from 'next/image';
import Link from 'next/link';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { tierBadgeProps } from '@/lib/tier-badge';
import LeagueResyncButton from '@/app/dashboard/league/[id]/LeagueResyncButton';
import EspnRefreshButton from '@/app/dashboard/league/[id]/EspnRefreshButton';
import { getNflState } from '@/lib/sleeper';
import { getLeaguePhaseResult, phaseLabel } from '@/lib/leaguePhase';
import type { LeaguePhase } from '@/lib/leaguePhase';
import LeagueSupportContextPusher from '@/components/support/LeagueSupportContextPusher';
import CommissionerQuickActions from '@/components/league/CommissionerQuickActions';
import type { SupportPlatform, SupportSeasonPhase } from '@/lib/support/SupportContextStore';
import { normalizeLeagueName } from '@/lib/normalizeLeagueName';
import { getLeagueParticipantUserIds } from '@/lib/access';

type DraftVariant = 'none' | 'upcoming' | 'urgent' | 'done';

function getDraftDisplay(
    draftStartTime: bigint | null,
    draftStatus: string | null,
    now: number,
): { text: string; variant: DraftVariant } {
    if (!draftStartTime) return { text: 'Draft Date: Not Scheduled', variant: 'none' };

    if (draftStatus === 'complete') return { text: 'Draft Completed', variant: 'done' };

    const draftMs  = Number(draftStartTime);
    const msUntil  = draftMs - now;

    // Draft time already passed and not yet marked complete — treat as done
    if (msUntil <= 0 && draftStatus !== 'drafting') return { text: 'Draft Completed', variant: 'done' };

    if (draftStatus === 'drafting') return { text: 'Draft In Progress', variant: 'urgent' };

    const draftDate = new Date(draftMs);
    const timeStr   = new Intl.DateTimeFormat('en-US', {
        hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short',
    }).format(draftDate);

    // Compare calendar days in ET so "Today" only shows on the actual draft day
    const etFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
    const nowDay      = etFormatter.format(new Date(now));
    const draftDay    = etFormatter.format(draftDate);

    if (nowDay === draftDay) {
        return { text: `Draft Today · ${timeStr}`, variant: 'urgent' };
    }

    // Every other upcoming case shows the exact date and time — a relative
    // countdown ("in 28 days") doesn't tell you what day of the week or what
    // time to actually block off.
    const dateStr = new Intl.DateTimeFormat('en-US', {
        month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York',
    }).format(draftDate);

    return { text: `Draft Date: ${dateStr} · ${timeStr}`, variant: 'upcoming' };
}

function draftBadgeClass(variant: DraftVariant) {
    switch (variant) {
        case 'upcoming': return 'bg-[#D4AF37]/10 text-[#D4AF37] border-[#D4AF37]/40';
        case 'urgent':   return 'bg-red-900/30 text-red-400 border-red-800';
        case 'done':     return 'bg-gray-800 text-gray-500 border-gray-700';
        default:         return 'bg-gray-800/50 text-gray-600 border-gray-700/50';
    }
}

function phaseBadgeClass(phase: LeaguePhase): string {
    switch (phase) {
        case 'PRE_DRAFT':      return 'bg-indigo-900/30 text-indigo-300 border-indigo-700/50';
        case 'OFFSEASON':      return 'bg-gray-800 text-gray-400 border-gray-700';
        case 'REGULAR_SEASON': return 'bg-green-900/30 text-green-400 border-green-700/50';
        case 'PLAYOFFS':       return 'bg-[#D4AF37]/10 text-[#D4AF37] border-[#D4AF37]/40';
        case 'CHAMPIONSHIP':   return 'bg-red-900/20 text-red-400 border-red-700/40';
    }
}

export default async function LeagueHeader({ leagueId }: { leagueId: string }) {
    const session = await auth();

    const [league, dbUser, manualDraftEvent] = await Promise.all([
        prisma.league.findUnique({
            where:  { id: leagueId },
            select: {
                leagueName: true, season: true, status: true,
                totalRosters: true, scoringType: true,
                avatar: true, lastSyncedAt: true,
                sleeperUserId: true, platform: true, userId: true,
                leagueId: true,
                draftStartTime: true, draftStatus: true, draftType: true,
                playoffWeekStart: true, champWeek: true,
                syncStatus: true, syncErrorCount: true,
            },
        }),
        session?.user?.id
            ? prisma.user.findUnique({
                where:  { id: session.user.id },
                select: { subscriptionTier: true, sleeperUserId: true },
            })
            : null,
        // Commissioner-set draft date (Calendar feature) — the only source for
        // platforms without a live-synced draft time (ESPN/Yahoo/NFL), and a
        // useful fallback for Sleeper leagues before Sleeper's own draft is
        // scheduled. Prefer the nearest upcoming one; fall back to the most
        // recent past one so a completed draft still displays sensibly.
        prisma.leagueCalendarEvent.findFirst({
            where:   { leagueDbId: leagueId, type: 'draft', date: { gte: new Date() } },
            orderBy: { date: 'asc' },
            select:  { date: true },
        }).then(upcoming => upcoming ?? prisma.leagueCalendarEvent.findFirst({
            where:   { leagueDbId: leagueId, type: 'draft' },
            orderBy: { date: 'desc' },
            select:  { date: true },
        })),
    ]);

    if (!league) return null;

    // Sleeper's live-synced draftStartTime wins when present; otherwise fall
    // back to a commissioner-set manual draft date, which carries no live
    // "drafting"/"complete" status of its own.
    const effectiveDraftStartTime = league.draftStartTime
        ?? (manualDraftEvent ? BigInt(manualDraftEvent.date.getTime()) : null);
    const effectiveDraftStatus = league.draftStartTime ? league.draftStatus : null;

    // Compute phase using the same engine as Trade Evaluator / Draft Strategy
    let currentWeek = 0;
    if (league.platform !== 'espn') {
        try {
            const nflState = await getNflState();
            currentWeek = nflState.week ?? 0;
        } catch { /* keep 0 */ }
    }
    const phaseResult = getLeaguePhaseResult({
        season:           league.season ?? String(new Date().getFullYear()),
        currentWeek,
        draftStatus:      league.draftStatus,
        playoffWeekStart: league.playoffWeekStart,
        champWeek:        league.champWeek,
    });

    // Normalise for SupportContext
    const supportPlatform: SupportPlatform =
        league.platform === 'espn'    ? 'ESPN'   :
        league.platform === 'sleeper' ? 'SLEEPER' : 'OTHER';
    const supportPhase = phaseResult.phase as SupportSeasonPhase;
    const draftCompleted = league.draftStatus === 'complete';

    const scoringDisplay =
        league.scoringType === 'ppr'      ? 'PPR'   :
        league.scoringType === 'half_ppr' ? '½ PPR' : 'Standard';

    const tierStr = dbUser?.subscriptionTier ?? 'FREE';
    const badge   = tierBadgeProps(tierStr);
    const isElite = tierStr.includes('ELITE');

    const isCommissioner = league.platform === 'espn'
        ? league.userId === session?.user?.id
        : !!league.sleeperUserId &&
          !!dbUser?.sleeperUserId &&
          String(league.sleeperUserId).trim() === String(dbUser.sleeperUserId).trim();

    // Fetch dues status for this member. See getLeagueDues.ts — leagueName
    // matching must tolerate whitespace drift, not just casing. Also scoped
    // to commissioners who are also synced participants of this exact
    // external league, or a different commissioner's identically-named
    // league could cross-match and leak/misattribute this member's dues status.
    const duesCandidates = session?.user?.id ? await prisma.leagueDues.findMany({
        where:  { season: league.season, commissionerId: { in: await getLeagueParticipantUserIds(league.leagueId) } },
        select: {
            id:         true,
            leagueName: true,
            members: {
                where:  { userId: session.user.id },
                select: { duesStatus: true },
                take:   1,
            },
        },
    }) : [];
    const dues = duesCandidates.find(d => normalizeLeagueName(d.leagueName) === normalizeLeagueName(league.leagueName)) ?? null;

    const memberStatus  = dues?.members?.[0]?.duesStatus ?? null;
    const duesPaid      = memberStatus === 'paid';
    const duesOwed      = dues && !duesPaid;

    return (
        <div className="bg-gray-900 border border-gray-800 rounded-2xl p-6 flex flex-col gap-4">
            {/* Top row: avatar + league name + info pills (left) · tier badge (right) */}
            <div className="flex items-start gap-4">
                {league.avatar && league.platform !== 'espn' ? (
                    <Image
                        src={`https://sleepercdn.com/avatars/thumbs/${league.avatar}`}
                        alt={league.leagueName}
                        width={64} height={64}
                        className="rounded-xl shrink-0"
                    />
                ) : (
                    <div className="w-16 h-16 rounded-xl bg-gray-800 shrink-0 flex items-center justify-center text-2xl font-bold text-gray-600">
                        {league.platform === 'espn' ? 'ESPN' : 'FF'}
                    </div>
                )}

                <div className="flex-1 min-w-0">
                    <h1 className="text-2xl font-bold truncate">
                        <Link href={`/dashboard/league/${leagueId}/overview`} className="hover:text-yellow-400 transition">
                            {league.leagueName}
                        </Link>
                    </h1>
                    <div className="flex items-center gap-2 mt-2 flex-wrap">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-800 border border-gray-700 text-xs font-semibold text-gray-300">
                            {league.platform === 'espn' ? 'ESPN' : 'Fantasy'}
                        </span>
                        <span className="inline-flex items-center px-2 py-0.5 rounded bg-gray-800 border border-gray-700 text-xs font-semibold text-gray-300">
                            {scoringDisplay}
                        </span>
                        <span className="text-gray-500 text-xs">
                            {league.totalRosters} teams · {league.season}
                        </span>
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border ${phaseBadgeClass(phaseResult.phase)}`}>
                            {phaseLabel(phaseResult.phase)}
                        </span>
                    </div>
                </div>

                {/* Tier badge — top-right */}
                <div className="shrink-0">
                    {badge ? (
                        isElite ? (
                            <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border ${badge.className}`}>
                                {badge.label}
                            </span>
                        ) : (
                            <Link href="/pricing" className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border hover:opacity-80 transition ${badge.className}`}>
                                {badge.label} ↑
                            </Link>
                        )
                    ) : (
                        <Link href="/pricing" className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border bg-gray-800 text-gray-400 border-gray-700 hover:opacity-80 transition">
                            Upgrade ↑
                        </Link>
                    )}
                </div>
            </div>

            {/* Bottom row: sync (left) · draft date (center) · dues pill (right) */}
            <div className="flex items-center gap-3 flex-wrap">
                {league.platform === 'espn' ? (
                    <EspnRefreshButton leagueDbId={leagueId} />
                ) : (
                    <LeagueResyncButton
                        leagueId={leagueId}
                        lastSyncedAt={league.lastSyncedAt?.toISOString() ?? null}
                    />
                )}

                {/* Draft date — Sleeper's live-synced time, or a commissioner-set
                    manual date (Calendar) for platforms without one */}
                {(() => {
                    const { text, variant } = getDraftDisplay(
                        effectiveDraftStartTime,
                        effectiveDraftStatus ?? null,
                        Date.now(),
                    );
                    return (
                        <span
                            title={
                                effectiveDraftStartTime
                                    ? new Date(Number(effectiveDraftStartTime)).toLocaleString('en-US', { timeZone: 'America/New_York', timeZoneName: 'long' })
                                    : undefined
                            }
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border transition ${draftBadgeClass(variant)} ${variant === 'urgent' ? 'animate-pulse' : ''}`}
                        >
                            {variant === 'upcoming' && <span className="w-1.5 h-1.5 rounded-full bg-[#D4AF37] shrink-0" />}
                            {variant === 'urgent'   && <span className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0" />}
                            {text}
                        </span>
                    );
                })()}

                <div className="ml-auto">
                    {duesPaid ? (
                        <span className="inline-flex items-center px-3 py-1.5 rounded-full text-xs font-semibold border bg-green-900/40 text-green-400 border-green-800">
                            Dues Paid ✓
                        </span>
                    ) : duesOwed ? (
                        <Link
                            href={`/dashboard/league/${leagueId}/dues/pay`}
                            className="inline-flex items-center px-3 py-1.5 rounded-full text-xs font-semibold border bg-[#D4AF37]/10 text-[#D4AF37] border-[#D4AF37]/40 hover:bg-[#D4AF37]/20 transition"
                        >
                            Pay Dues →
                        </Link>
                    ) : null}
                </div>
            </div>

            {/* ESPN credentials warning */}
            {league.platform === 'espn' && (league.syncStatus === 'failing' || league.syncStatus === 'failed' || (league.syncErrorCount ?? 0) >= 2) && (
                <div className="border-t border-yellow-800/40 pt-3">
                    <div className="flex items-center justify-between gap-3 bg-yellow-900/20 border border-yellow-800/50 rounded-xl px-4 py-3">
                        <div className="flex items-center gap-2.5">
                            <span className="text-yellow-400 text-base shrink-0">⚠</span>
                            <div>
                                <p className="text-yellow-300 text-sm font-semibold leading-tight">ESPN credentials may be expired</p>
                                <p className="text-yellow-500/80 text-xs mt-0.5">League data hasn&apos;t synced recently — refresh your ESPN credentials to resume updates.</p>
                            </div>
                        </div>
                        <Link
                            href={`/dashboard/sync/espn?leagueId=${league.leagueId}&refresh=1`}
                            className="shrink-0 text-xs font-semibold text-yellow-300 border border-yellow-700/60 hover:border-yellow-500 px-3 py-1.5 rounded-lg transition"
                        >
                            Update →
                        </Link>
                    </div>
                </div>
            )}

            {/* Commissioner quick-share tools — invite link + dues pay link */}
            {isCommissioner && (
                <div className="border-t border-gray-800 pt-3">
                    <CommissionerQuickActions
                        leagueDbId={leagueId}
                        sleeperLeagueId={league.leagueId ?? null}
                        leagueName={league.leagueName ?? ''}
                        season={league.season ?? ''}
                        hasDues={!!dues}
                    />
                </div>
            )}

            {/* Push league context into FiQ Support Assistant */}
            <LeagueSupportContextPusher
                platform={supportPlatform}
                seasonPhase={supportPhase}
                draftCompleted={draftCompleted}
                hasDraftReport={draftCompleted}
                playoffStartWeek={league.playoffWeekStart ?? undefined}
                championshipWeek={league.champWeek ?? undefined}
            />
        </div>
    );
}

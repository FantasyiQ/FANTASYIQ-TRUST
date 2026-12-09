export const dynamic = 'force-dynamic';
export const maxDuration = 60;

import { notFound, redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { normalizeLeagueName } from '@/lib/normalizeLeagueName';
import { getLeagueParticipantUserIds } from '@/lib/access';
import {
    getSafeSleeperLeague, getPlayers,
    summariseRosterPositions,
    type SleeperLeagueMember, type SleeperRoster,
} from '@/lib/sleeper';
import type { TeamRosterData } from '../RosterCards';
import { type StandingRow, type AnnouncementData, type SleeperSettings } from '../LeagueDetailTabs';
import type { DocumentData } from '../LeagueOverviewCards';
import type { DuesManagerData } from '../DuesManager';
import type { LeagueMemberData } from '../MembersCard';
import LeagueOverviewCards from '../LeagueOverviewCards';

const BENCH_SLOTS = new Set(['BN', 'IR']);

function fpts(r: SleeperRoster) {
    return (r.settings?.fpts ?? 0) + (r.settings?.fpts_decimal ?? 0) / 100;
}

export default async function LeagueOverviewPage({
    params,
    searchParams,
}: {
    params:       Promise<{ id: string }>;
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    const { id } = await params;
    const sp = await searchParams;
    const showPlanModal                = sp.showPlanModal === '1';
    const showCommissionerPlanModal    = sp.showCommissionerPlanModal === '1';
    const duesPaid                     = sp.dues_paid === 'true';
    const duesCancelled                = sp.dues_cancelled === 'true';
    const payoutsRecorded              = sp.payouts_recorded === 'true';
    const payoutMarkedPaid             = sp.payout_marked_paid === 'true';
    const noPermissionManagePayouts    = sp.no_permission_manage_payouts === 'true';

    const session = await auth();
    if (!session?.user?.id) redirect('/sign-in');

    const league = await prisma.league.findUnique({
        where:  { id },
        select: {
            id: true, userId: true, leagueId: true, leagueName: true,
            season: true, totalRosters: true, scoringType: true,
            rosterPositions: true, sleeperUserId: true,
            platform: true, standings: true, currentMatchup: true,
        },
    });

    if (!league || league.userId !== session.user.id) notFound();

    // Scope every LeagueDues lookup below to commissioners who are also
    // synced participants of this exact external league (leagueId) —
    // otherwise matching by leagueName alone could cross-match a different
    // commissioner's identically-named league and leak their dues data.
    const participantUserIds = await getLeagueParticipantUserIds(league.leagueId);

    // ESPN leagues use stored DB data — skip all Sleeper API calls
    if (league.platform === 'espn') {
        type EspnStandingRow = { teamId: number; name: string; abbrev: string; ownerId: string | null; ownerName?: string | null; wins: number; losses: number; ties: number; fpts: number; fptsAgainst: number; rosterSize: number };
        const espnTeams = (league.standings as EspnStandingRow[] | null) ?? [];
        const rosterPositions = (league.rosterPositions as string[]) ?? [];

        const standingRows: StandingRow[] = espnTeams.map((t, i) => ({
            rosterId: t.teamId,
            rank:     i + 1,
            teamName: t.name,
            username: undefined,
            avatar:   null,
            wins:     t.wins,
            losses:   t.losses,
            ties:     t.ties,
            fpts:     t.fpts,
        }));

        const teamRosters: TeamRosterData[] = espnTeams.map((t, i) => ({
            rosterId:    t.teamId,
            rank:        i + 1,
            teamName:    t.name,
            username:    undefined,
            avatar:      undefined,
            wins:        t.wins,
            losses:      t.losses,
            ties:        t.ties ?? 0,
            fpts:        t.fpts,
            starters:    [],
            bench:       [],
            starterSlots: rosterPositions.filter(p => !BENCH_SLOTS.has(p)),
        }));

        // Match ESPN owners to FiQ accounts by SWID
        const ownerSwids = espnTeams.map(t => t.ownerId).filter(Boolean) as string[];
        const fiqBySwid  = ownerSwids.length > 0
            ? new Map((await prisma.user.findMany({
                where:  { swid: { in: ownerSwids } },
                select: { id: true, swid: true, prsScore: true, trustScore: true },
              })).map(u => [u.swid!, u]))
            : new Map<string, { id: string; swid: string | null; prsScore: number | null; trustScore: number | null }>();

        // Fallback match: DuesMember doesn't store an ESPN owner ID (only
        // Sleeper gets that), but it does link userId once someone pays — cross-
        // reference by team name against this league's dues roster so a real,
        // paid-up member whose User.swid is blank doesn't wrongly show as
        // unregistered.
        // See getLeagueDues.ts — leagueName matching must tolerate whitespace
        // drift, not just casing.
        const espnDuesCandidates = await prisma.leagueDues.findMany({
            where:   { commissionerId: { in: participantUserIds } },
            orderBy: { season: 'desc' },
            select:  { id: true, leagueName: true },
        });
        const espnDues = espnDuesCandidates.find(d => normalizeLeagueName(d.leagueName) === normalizeLeagueName(league.leagueName)) ?? null;
        const fiqByTeamName = new Map<string, { id: string; prsScore: number | null; trustScore: number | null }>();
        if (espnDues) {
            const duesLinks = await prisma.duesMember.findMany({
                where:  { leagueDuesId: espnDues.id, userId: { not: null } },
                select: { displayName: true, userId: true, user: { select: { id: true, prsScore: true, trustScore: true } } },
            });
            for (const d of duesLinks) {
                if (d.user) fiqByTeamName.set(d.displayName.toLowerCase(), d.user);
            }
        }

        // Pre-fetch commissioner vouches for this league so the member card shows existing vouches.
        const existingEspnVouches = await prisma.commissionerVouch.findMany({
            where:  { fromUserId: session.user.id },
            select: { toUserId: true, vouchType: true },
        });
        const espnVouchByUserId = new Map(existingEspnVouches.map(v => [v.toUserId, v.vouchType]));

        const membersData: LeagueMemberData[] = espnTeams.map(t => {
            const displayName = t.ownerName ?? (t.name || t.abbrev || `Team ${t.teamId}`);
            const fiq = (t.ownerId ? fiqBySwid.get(t.ownerId) : null) ?? fiqByTeamName.get(displayName.toLowerCase());
            return {
                sleeperUserId:    String(t.teamId),
                displayName,
                username:         null,
                sleeperAvatarId:  null,
                isCommissioner:   fiq?.id === session.user.id,
                isCoCommissioner: false,
                userId:           fiq?.id ?? null,
                prsScore:         fiq?.prsScore ?? null,
                trustScore:       fiq?.trustScore ?? null,
                lfCommissioner:   null,
                existingVouch:    (fiq?.id ? (espnVouchByUserId.get(fiq.id) as LeagueMemberData['existingVouch'] ?? null) : null),
            };
        });

        const [leagueDuesCandidates, leagueAnnouncements, leagueDocs] = await Promise.all([
            // See getLeagueDues.ts — leagueName matching must tolerate
            // whitespace drift, not just casing.
            prisma.leagueDues.findMany({
                where:   { commissionerId: { in: participantUserIds } },
                orderBy: { season: 'desc' },
                select: {
                    id: true, leagueName: true, commissionerId: true, buyInAmount: true, collectedAmount: true,
                    potTotal: true, status: true, teamCount: true,
                    payoutSpots: { select: { label: true, amount: true, sortOrder: true }, orderBy: { sortOrder: 'asc' } },
                    winners: { select: { rank: true, teamName: true, displayName: true, amount: true, paidOut: true, paidAt: true }, orderBy: { rank: 'asc' } },
                    members: { select: { id: true, userId: true, displayName: true, teamName: true, duesStatus: true, paymentMethod: true, stripeReceiptUrl: true }, orderBy: { displayName: 'asc' } },
                },
            }),
            prisma.announcement.findMany({
                where:   { leagueId: league.id },
                orderBy: [{ pinned: 'desc' }, { createdAt: 'desc' }],
                select:  { id: true, body: true, mediaUrl: true, pinned: true, createdAt: true, author: { select: { name: true } } },
            }),
            prisma.leagueDocument.findMany({
                where:   { leagueId: league.id },
                select:  { id: true, label: true, url: true, createdAt: true },
                orderBy: { createdAt: 'asc' },
            }),
        ]);
        const leagueDuesRecord = leagueDuesCandidates.find(
            d => normalizeLeagueName(d.leagueName) === normalizeLeagueName(league.leagueName),
        ) ?? null;

        const duesData: DuesManagerData | null = leagueDuesRecord ? {
            id: leagueDuesRecord.id, buyInAmount: leagueDuesRecord.buyInAmount,
            collectedAmount: leagueDuesRecord.collectedAmount, potTotal: leagueDuesRecord.potTotal,
            status: leagueDuesRecord.status, teamCount: leagueDuesRecord.teamCount,
            payoutSpots: leagueDuesRecord.payoutSpots,
            members: leagueDuesRecord.members.map(m => ({ id: m.id, userId: m.userId ?? null, displayName: m.displayName, teamName: m.teamName ?? null, duesStatus: m.duesStatus, paymentMethod: m.paymentMethod ?? null, receiptUrl: m.stripeReceiptUrl ?? null })),
            winners: leagueDuesRecord.winners.map(w => ({ rank: w.rank, teamName: w.teamName, displayName: w.displayName ?? null, amount: w.amount, paidOut: w.paidOut, paidAt: w.paidAt?.toISOString() ?? null })),
        } : null;

        const announcements: AnnouncementData[] = leagueAnnouncements.map(a => ({
            id: a.id, body: a.body, mediaUrl: a.mediaUrl ?? null, pinned: a.pinned,
            createdAt: a.createdAt.toISOString(), authorName: a.author.name ?? null,
        }));
        const documents: DocumentData[] = leagueDocs.map(d => ({
            id: d.id, label: d.label, url: d.url, createdAt: d.createdAt.toISOString(),
        }));

        return (
            <LeagueOverviewCards
                leagueId={id}
                leagueName={league.leagueName}
                season={league.season}
                scoringType={league.scoringType ?? null}
                totalRosters={league.totalRosters}
                standingRows={standingRows}
                hasTies={espnTeams.some(t => (t.ties ?? 0) > 0)}
                hasPA={espnTeams.some(t => t.fpts > 0)}
                teamRosters={teamRosters}
                players={{}}
                rosterPositions={rosterPositions}
                rosterPositionsSummary={summariseRosterPositions(rosterPositions)}
                sleeperSettings={{}}
                duesData={duesData}
                announcements={announcements}
                documents={documents}
                isCommissioner={league.userId === session.user.id}
                currentUserId={session.user.id}
                membersData={membersData}
            />
        );
    }

    const safeLeagueP = getSafeSleeperLeague(league.leagueId);
    const [allPlayers, dbUser, leagueDuesCandidates, leagueAnnouncements, leagueDocs] = await Promise.all([
        getPlayers(),
        prisma.user.findUnique({
            where:  { id: session.user.id },
            select: { sleeperUserId: true },
        }),
        // See getLeagueDues.ts — leagueName matching must tolerate
        // whitespace drift, not just casing.
        prisma.leagueDues.findMany({
            where:   { commissionerId: { in: participantUserIds } },
            orderBy: { season: 'desc' },
            select: {
                id:              true,
                leagueName:      true,
                commissionerId:  true,
                buyInAmount:     true,
                collectedAmount: true,
                potTotal:        true,
                status:          true,
                teamCount:       true,
                payoutSpots: {
                    select:  { label: true, amount: true, sortOrder: true },
                    orderBy: { sortOrder: 'asc' },
                },
                winners: {
                    select:  { rank: true, teamName: true, displayName: true, amount: true, paidOut: true, paidAt: true },
                    orderBy: { rank: 'asc' },
                },
                members: {
                    select:  { id: true, userId: true, displayName: true, teamName: true, duesStatus: true, paymentMethod: true, stripeReceiptUrl: true },
                    orderBy: { displayName: 'asc' },
                },
            },
        }),
        prisma.announcement.findMany({
            where:   { leagueId: league.id },
            orderBy: [{ pinned: 'desc' }, { createdAt: 'desc' }],
            select:  { id: true, body: true, mediaUrl: true, pinned: true, createdAt: true, author: { select: { name: true } } },
        }),
        prisma.leagueDocument.findMany({
            where:   { leagueId: league.id },
            select:  { id: true, label: true, url: true, createdAt: true },
            orderBy: { createdAt: 'asc' },
        }),
    ]);
    const leagueDuesRecord = leagueDuesCandidates.find(
        d => normalizeLeagueName(d.leagueName) === normalizeLeagueName(league.leagueName),
    ) ?? null;

    const sleeperLeague = await safeLeagueP;
    const rosters       = sleeperLeague.rosters;
    const members       = sleeperLeague.users;
    const isDrafting    = sleeperLeague.isDrafting;

    // ── Derived data ──────────────────────────────────────────────────────────
    const memberMap = new Map<string, SleeperLeagueMember>(members.map(m => [m.user_id, m]));

    const rows = rosters
        .map(roster => {
            const member   = roster.owner_id ? memberMap.get(roster.owner_id) : undefined;
            const teamName = member?.metadata?.team_name || member?.display_name || `Team ${roster.roster_id}`;
            return { roster, member, teamName, wins: roster.settings?.wins ?? 0, losses: roster.settings?.losses ?? 0, ties: roster.settings?.ties ?? 0, fpts: fpts(roster) };
        })
        .sort((a, b) => b.wins - a.wins || b.fpts - a.fpts)
        .map((row, i) => ({ ...row, rank: i + 1 }));

    const rosterPositions = (league.rosterPositions as string[]) ?? sleeperLeague.roster_positions ?? [];
    const starterSlots    = rosterPositions.filter(pos => !BENCH_SLOTS.has(pos));

    const neededIds = new Set<string>();
    for (const r of rosters) {
        for (const pid of r.players  ?? []) neededIds.add(pid);
        for (const pid of r.starters ?? []) neededIds.add(pid);
    }
    neededIds.delete('0');
    const players: Record<string, typeof allPlayers[string]> = {};
    for (const pid of neededIds) { if (allPlayers[pid]) players[pid] = allPlayers[pid]; }

    const teamRosters: TeamRosterData[] = rows.map(row => {
        const starterSet = new Set((row.roster.starters ?? []).filter(pid => pid !== '0'));
        const bench      = (row.roster.players ?? []).filter(pid => !starterSet.has(pid));
        return {
            rosterId:    row.roster.roster_id,
            rank:        row.rank,
            teamName:    row.teamName,
            username:    row.member?.username,
            avatar:      row.member?.avatar,
            wins:        row.wins,
            losses:      row.losses,
            ties:        row.ties,
            fpts:        row.fpts,
            starters:    row.roster.starters ?? [],
            bench,
            starterSlots,
        };
    });

    // ── Serialise ─────────────────────────────────────────────────────────────
    const sleeperSettings: SleeperSettings = {
        playoff_teams:  sleeperLeague.settings?.playoff_teams,
        type:           sleeperLeague.settings?.type,
        trade_deadline: sleeperLeague.settings?.trade_deadline,
    };

    const mySleeperUserId           = dbUser?.sleeperUserId ?? league.sleeperUserId ?? null;
    const commissionerSleeperUserId = members.find(m => m.is_owner)?.user_id;
    // Use .some() — both primary commissioner and co-commissioners have is_owner: true.
    const isCommissioner = !!mySleeperUserId && members.some(
        m => m.is_owner && String(m.user_id).trim() === String(mySleeperUserId).trim()
    );

    const standingRows: StandingRow[] = rows.map(row => ({
        rosterId: row.roster.roster_id,
        rank:     row.rank,
        teamName: row.teamName,
        username: row.member?.username,
        avatar:   row.member?.avatar ?? null,
        wins:     row.wins,
        losses:   row.losses,
        ties:     row.ties,
        fpts:     row.fpts,
    }));

    const duesData: DuesManagerData | null = leagueDuesRecord ? {
        id:              leagueDuesRecord.id,
        buyInAmount:     leagueDuesRecord.buyInAmount,
        collectedAmount: leagueDuesRecord.collectedAmount,
        potTotal:        leagueDuesRecord.potTotal,
        status:          leagueDuesRecord.status,
        teamCount:       leagueDuesRecord.teamCount,
        payoutSpots:     leagueDuesRecord.payoutSpots,
        members:         leagueDuesRecord.members.map(m => ({
            id:            m.id,
            userId:        m.userId ?? null,
            displayName:   m.displayName,
            teamName:      m.teamName ?? null,
            duesStatus:    m.duesStatus,
            paymentMethod: m.paymentMethod ?? null,
            receiptUrl:    m.stripeReceiptUrl ?? null,
        })),
        winners: leagueDuesRecord.winners.map(w => ({
            rank:        w.rank,
            teamName:    w.teamName,
            displayName: w.displayName ?? null,
            amount:      w.amount,
            paidOut:     w.paidOut,
            paidAt:      w.paidAt?.toISOString() ?? null,
        })),
    } : null;

    const announcements: AnnouncementData[] = leagueAnnouncements.map(a => ({
        id:         a.id,
        body:       a.body,
        mediaUrl:   a.mediaUrl ?? null,
        pinned:     a.pinned,
        createdAt:  a.createdAt.toISOString(),
        authorName: a.author.name ?? null,
    }));

    const documents: DocumentData[] = leagueDocs.map(d => ({
        id:        d.id,
        label:     d.label,
        url:       d.url,
        createdAt: d.createdAt.toISOString(),
    }));

    // ── Member credibility data ────────────────────────────────────────────────
    // Match Sleeper members → registered users for PRS / trust scores.
    const memberSleeperIds = members.map(m => m.user_id);

    const [registeredUsers, commissionerLF] = await (async () => {
        const dbUsers = await prisma.user.findMany({
            where:  { sleeperUserId: { in: memberSleeperIds } },
            select: { id: true, sleeperUserId: true, prsScore: true, trustScore: true },
        });
        const commUserId   = dbUsers.find(u => u.sleeperUserId === commissionerSleeperUserId)?.id;
        const lfProfile    = commUserId
            ? await prisma.lFCommissioner.findUnique({
                where:  { ownerId: commUserId },
                select: { id: true, avgRating: true, reviewsCount: true },
            })
            : null;
        return [dbUsers, lfProfile] as const;
    })();

    const dbUserBySleeperId = new Map(registeredUsers.map(u => [u.sleeperUserId!, u]));

    // Fallback match: User.sleeperUserId is blank for anyone who registered
    // another way (email/Google) instead of connecting Sleeper directly — but
    // DuesMember already links sleeperUserId -> userId once they pay dues, so
    // a fully real, paid-up FiQ user doesn't wrongly show as unregistered here.
    const unmatchedSleeperIds = memberSleeperIds.filter(id => !dbUserBySleeperId.has(id));
    if (unmatchedSleeperIds.length > 0) {
        const duesLinks = await prisma.duesMember.findMany({
            where:  { sleeperUserId: { in: unmatchedSleeperIds }, userId: { not: null } },
            select: { sleeperUserId: true, userId: true },
        });
        const fallbackUserIds = [...new Set(duesLinks.map(d => d.userId!))];
        if (fallbackUserIds.length > 0) {
            const fallbackUsers = await prisma.user.findMany({
                where:  { id: { in: fallbackUserIds } },
                select: { id: true, prsScore: true, trustScore: true },
            });
            const fallbackUserById = new Map(fallbackUsers.map(u => [u.id, u]));
            for (const link of duesLinks) {
                if (!link.sleeperUserId) continue;
                const u = fallbackUserById.get(link.userId!);
                if (u) dbUserBySleeperId.set(link.sleeperUserId, { id: u.id, sleeperUserId: link.sleeperUserId, prsScore: u.prsScore, trustScore: u.trustScore });
            }
        }
    }

    // Pre-fetch commissioner vouches for this league so the member card shows existing vouches.
    const commissionerUserId = session?.user?.id ?? null;
    const existingVouches = commissionerUserId
        ? await prisma.commissionerVouch.findMany({
            where:  { fromUserId: commissionerUserId },
            select: { toUserId: true, vouchType: true },
        })
        : [];
    const vouchByUserId = new Map(existingVouches.map(v => [v.toUserId, v.vouchType]));

    const membersData: LeagueMemberData[] = members.map(m => {
        const dbUser = dbUserBySleeperId.get(m.user_id);
        const isComm = !!m.is_owner;
        return {
            sleeperUserId:    m.user_id,
            displayName:      m.display_name,
            username:         m.username || null,
            sleeperAvatarId:  m.avatar ?? null,
            isCommissioner:   isComm,
            isCoCommissioner: false,
            userId:           dbUser?.id ?? null,
            prsScore:         dbUser?.prsScore ?? null,
            trustScore:       dbUser?.trustScore ?? null,
            lfCommissioner:   (isComm && commissionerLF) ? commissionerLF : null,
            existingVouch:    (dbUser?.id ? (vouchByUserId.get(dbUser.id) as LeagueMemberData['existingVouch'] ?? null) : null),
        };
    });

    return (
        <>
        {showCommissionerPlanModal && (
            <div className="rounded-xl bg-[#D4AF37]/10 border border-[#D4AF37]/30 px-5 py-4 mb-4 flex items-center justify-between gap-4">
                <div>
                    <p className="text-[#D4AF37] font-semibold text-sm">You&apos;re the commissioner — choose a plan to unlock the full toolkit</p>
                    <p className="text-gray-400 text-xs mt-0.5">
                        Dues management, member invites, announcements, and payouts are included with a commissioner plan.
                    </p>
                </div>
                <a href="/pricing?tab=commissioner" className="shrink-0 bg-[#D4AF37] hover:bg-[#BF9D2F] text-gray-950 font-bold px-4 py-2 rounded-lg transition text-xs whitespace-nowrap">
                    View Commissioner Plans
                </a>
            </div>
        )}
        {showPlanModal && (
            <div className="rounded-xl bg-[#D4AF37]/10 border border-[#D4AF37]/30 px-5 py-4 mb-4 flex items-center justify-between gap-4">
                <div>
                    <p className="text-[#D4AF37] font-semibold text-sm">League synced — add it to a plan to unlock features</p>
                    <p className="text-gray-400 text-xs mt-0.5">
                        Standings and rosters are always free. Trade evaluator, rankings, and dues management require a plan.
                    </p>
                </div>
                <a href="/pricing?tab=player" className="shrink-0 bg-[#D4AF37] hover:bg-[#BF9D2F] text-gray-950 font-bold px-4 py-2 rounded-lg transition text-xs">
                    View Plans
                </a>
            </div>
        )}
        {duesPaid && (
            <div className="rounded-xl bg-green-900/20 border border-green-700/50 px-5 py-4 mb-4 flex items-center gap-3">
                <span className="text-green-400 text-lg">✓</span>
                <div>
                    <p className="text-green-400 font-semibold text-sm">Dues paid — you&apos;re all set!</p>
                    <p className="text-gray-400 text-xs mt-0.5">Your payment was received and your status has been updated.</p>
                </div>
            </div>
        )}
        {duesCancelled && (
            <div className="rounded-xl bg-gray-800/60 border border-gray-700 px-5 py-4 mb-4 flex items-center gap-3">
                <span className="text-gray-400 text-lg">✕</span>
                <p className="text-gray-400 text-sm">Payment cancelled — no charge was made. You can pay when you&apos;re ready.</p>
            </div>
        )}
        {payoutsRecorded && (
            <div className="rounded-xl bg-[#0F3D2E] border border-emerald-700/50 px-5 py-4 mb-4 flex items-center gap-3">
                <span className="text-emerald-400 text-lg">🏆</span>
                <div>
                    <p className="text-emerald-400 font-semibold text-sm">Payouts recorded — winners will be paid.</p>
                    <p className="text-gray-400 text-xs mt-0.5">The payout breakdown is now visible to all league members.</p>
                </div>
            </div>
        )}
        {payoutMarkedPaid && (
            <div className="rounded-xl bg-[#0F3D2E] border border-emerald-700/50 px-5 py-4 mb-4 flex items-center gap-3">
                <span className="text-emerald-400 text-lg">✓</span>
                <p className="text-emerald-400 font-semibold text-sm">Payout marked as paid.</p>
            </div>
        )}
        {noPermissionManagePayouts && (
            <div className="rounded-xl bg-gray-800/60 border border-gray-700 px-5 py-4 mb-4 flex items-center gap-3">
                <span className="text-gray-400 text-lg">🔒</span>
                <p className="text-gray-400 text-sm">Only the league commissioner can manage payouts.</p>
            </div>
        )}
        {isDrafting && (
            <div className="rounded-md bg-yellow-100 border border-yellow-300 p-3 text-yellow-900 mb-4 text-sm">
                This league is currently drafting. Sleeper may return incomplete data — picks and team names are shown using fallback mode.
            </div>
        )}
        <LeagueOverviewCards
            leagueId={id}
            leagueName={league.leagueName}
            season={league.season}
            scoringType={league.scoringType ?? null}
            totalRosters={league.totalRosters}
            standingRows={standingRows}
            hasTies={rows.some(r => r.ties > 0)}
            hasPA={rows.some(r => r.fpts > 0)}
            teamRosters={teamRosters}
            players={players}
            rosterPositions={rosterPositions}
            rosterPositionsSummary={summariseRosterPositions(rosterPositions)}
            sleeperSettings={sleeperSettings}
            duesData={duesData}
            announcements={announcements}
            documents={documents}
            isCommissioner={isCommissioner}
            currentUserId={session.user.id}
            membersData={membersData}
        />
        </>
    );
}

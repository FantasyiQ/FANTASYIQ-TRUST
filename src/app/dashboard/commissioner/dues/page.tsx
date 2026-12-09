import Link from 'next/link';
import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { normalizeLeagueName } from '@/lib/normalizeLeagueName';

function potProgress(paid: number, total: number): number {
    if (total <= 0) return 0;
    return Math.min(100, Math.round((paid / total) * 100));
}

function statusLabel(status: string): { label: string; className: string } {
    switch (status) {
        case 'setup':              return { label: 'Setup',             className: 'bg-gray-800 text-gray-400 border-gray-700' };
        case 'active':             return { label: 'Active',            className: 'bg-green-900/40 text-green-400 border-green-800' };
        case 'season_ended':       return { label: 'Season Ended',      className: 'bg-blue-900/40 text-blue-400 border-blue-800' };
        case 'pending_approval':   return { label: 'Awaiting Approval', className: 'bg-yellow-900/40 text-yellow-400 border-yellow-800' };
        case 'approved':           return { label: 'Approved',          className: 'bg-[#D4AF37]/20 text-[#D4AF37] border-[#D4AF37]/40' };
        case 'paid_out':           return { label: 'Paid Out',          className: 'bg-gray-800 text-gray-500 border-gray-700' };
        default:                   return { label: status,              className: 'bg-gray-800 text-gray-400 border-gray-700' };
    }
}

const COMPLETED_STATUSES = new Set(['paid_out', 'season_ended']);

export default async function DuesPage() {
    const session = await auth();
    if (!session?.user?.email) redirect('/sign-in');

    const user = await prisma.user.findUnique({
        where: { email: session.user.email },
        select: { id: true },
    });

    if (!user) redirect('/sign-in');

    const subs = await prisma.subscription.findMany({
        where: { userId: user.id, type: 'commissioner', status: { in: ['active', 'trialing'] } },
        select: { id: true, leagueName: true, leagueSize: true, tier: true },
    });

    // All dues by commissionerId — survives subscription recreation (subscriptionId may be null)
    const allDues = await prisma.leagueDues.findMany({
        where: { commissionerId: user.id },
        select: {
            id: true, leagueName: true, season: true, buyInAmount: true,
            teamCount: true, potTotal: true, status: true,
            members: { select: { duesStatus: true } },
        },
        orderBy: [{ season: 'desc' }, { createdAt: 'desc' }],
    });

    // Deduplicate: one entry per league name (highest season first, already sorted)
    const seenLeagues = new Set<string>();
    const primaryDues = allDues.filter(d => {
        const key = normalizeLeagueName(d.leagueName);
        if (seenLeagues.has(key)) return false;
        seenLeagues.add(key);
        return true;
    });

    const activeDues    = primaryDues.filter(d => !COMPLETED_STATUSES.has(d.status));
    const completedDues = primaryDues.filter(d => COMPLETED_STATUSES.has(d.status));

    // "Set Up Tracker" only for subscriptions with zero dues records (any season)
    const allDuesLeagueNames = new Set(allDues.map(d => normalizeLeagueName(d.leagueName)));
    const subsNeedingSetup   = subs.filter(
        s => s.leagueName && !allDuesLeagueNames.has(normalizeLeagueName(s.leagueName))
    );

    const hasPlan = subs.length > 0;

    function DuesCard({ dues }: { dues: typeof primaryDues[0] }) {
        const fullPot   = dues.buyInAmount * dues.teamCount;
        const paidCount = dues.members.filter(m => m.duesStatus === 'paid').length;
        const total     = dues.members.length;
        const progress  = potProgress(dues.potTotal, fullPot);
        const st        = statusLabel(dues.status);
        const matchedSub = subs.find(
            s => !!s.leagueName && normalizeLeagueName(s.leagueName) === normalizeLeagueName(dues.leagueName)
        );

        return (
            <div className="bg-gray-900 border border-gray-800 rounded-2xl p-6">
                <div className="flex items-start justify-between gap-4 flex-wrap">
                    <div>
                        <p className="font-bold text-white text-lg">{dues.leagueName}</p>
                        <p className="text-gray-500 text-sm mt-0.5">
                            {dues.season} Season
                            {matchedSub?.leagueSize ? ` · ${matchedSub.leagueSize}-Team League` : ''}
                        </p>
                    </div>
                    <div className="flex items-center gap-3">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border ${st.className}`}>
                            {st.label}
                        </span>
                        <Link href={`/dashboard/commissioner/dues/${dues.id}`}
                            className="bg-[#D4AF37] hover:bg-[#BF9D2F] text-black font-bold px-4 py-2 rounded-lg text-sm transition">
                            Open Tracker
                        </Link>
                    </div>
                </div>
                <div className="mt-5 space-y-3">
                    <div className="flex items-center justify-between text-sm">
                        <span className="text-gray-400">${dues.buyInAmount}/team · {dues.teamCount} teams</span>
                        <span className="text-gray-300 font-semibold">${dues.potTotal.toFixed(2)} / ${fullPot.toFixed(2)}</span>
                    </div>
                    <div className="w-full bg-gray-800 rounded-full h-2">
                        <div className="bg-[#D4AF37] h-2 rounded-full transition-all" style={{ width: `${progress}%` }} />
                    </div>
                    <div className="flex gap-4 text-xs text-gray-500">
                        <span>{paidCount}/{total} members paid</span>
                        <span>{progress}% of pot collected</span>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <main className="min-h-screen bg-gray-950 text-white pt-24 pb-16 px-6">
            <div className="max-w-4xl mx-auto space-y-6">

                <div>
                    <Link href="/dashboard/commissioner" className="text-gray-500 hover:text-gray-300 text-sm transition">
                        ← Back to Commissioner Hub
                    </Link>
                    <h1 className="text-2xl font-bold mt-3">League Dues & Payout Tracker</h1>
                    <p className="text-gray-400 text-sm mt-1">Track buy-ins, manage payouts, and run polls for your commissioner leagues.</p>
                </div>

                {!hasPlan && allDues.length === 0 ? (
                    <div className="bg-gray-900 border border-gray-800 rounded-2xl p-10 text-center">
                        <div className="text-4xl mb-4">🏆</div>
                        <h2 className="text-lg font-bold mb-2">No Commissioner Plans</h2>
                        <p className="text-gray-400 text-sm mb-6">You need an active commissioner plan to use the dues tracker.</p>
                        <Link href="/pricing?tab=commissioner"
                            className="inline-block bg-[#D4AF37] hover:bg-[#BF9D2F] text-black font-bold px-6 py-2.5 rounded-lg transition text-sm">
                            View Commissioner Plans
                        </Link>
                    </div>
                ) : (
                    <div className="space-y-4">

                        {/* Active trackers */}
                        {activeDues.map(dues => <DuesCard key={dues.id} dues={dues} />)}

                        {/* New leagues that genuinely have no tracker yet */}
                        {subsNeedingSetup.map(sub => (
                            <div key={sub.id} className="bg-gray-900 border border-gray-800 rounded-2xl p-6">
                                <div className="flex items-start justify-between gap-4 flex-wrap">
                                    <div>
                                        <p className="font-bold text-white text-lg">{sub.leagueName ?? 'Unnamed League'}</p>
                                        <p className="text-gray-500 text-sm mt-0.5">{sub.leagueSize}-Team League</p>
                                    </div>
                                    <Link
                                        href={`/dashboard/commissioner/dues/setup?subId=${sub.id}&leagueName=${encodeURIComponent(sub.leagueName ?? '')}&leagueSize=${sub.leagueSize ?? ''}`}
                                        className="bg-[#D4AF37] hover:bg-[#BF9D2F] text-black font-bold px-4 py-2 rounded-lg text-sm transition">
                                        Set Up Tracker
                                    </Link>
                                </div>
                                <p className="mt-4 text-gray-500 text-sm">No tracker set up yet. Click Set Up Tracker to get started.</p>
                            </div>
                        ))}

                        {activeDues.length === 0 && subsNeedingSetup.length === 0 && completedDues.length > 0 && (
                            <p className="text-gray-500 text-sm text-center py-4">All trackers are from past seasons.</p>
                        )}

                        {/* Past seasons — collapsed */}
                        {completedDues.length > 0 && (
                            <details className="group">
                                <summary className="cursor-pointer text-sm text-gray-500 hover:text-gray-300 transition list-none flex items-center gap-2 py-2">
                                    <span className="group-open:rotate-90 transition-transform inline-block">›</span>
                                    Past Seasons ({completedDues.length})
                                </summary>
                                <div className="mt-3 space-y-4">
                                    {completedDues.map(dues => <DuesCard key={dues.id} dues={dues} />)}
                                </div>
                            </details>
                        )}

                    </div>
                )}
            </div>
        </main>
    );
}

export const dynamic    = 'force-dynamic';
export const maxDuration = 60;

import { notFound, redirect } from 'next/navigation';
import { auth }   from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { getAllProTeam } from '@/lib/allpro/getAllProTeam';

export default async function AllProTeamPage({
    params,
}: {
    params: Promise<{ id: string }>;
}) {
    const { id } = await params;

    const session = await auth();
    if (!session?.user?.id) redirect('/sign-in');

    const league = await prisma.league.findUnique({
        where:  { id },
        select: {
            id: true, userId: true, leagueId: true, leagueName: true,
            season: true, platform: true, rosterPositions: true,
        },
    });

    if (!league || league.userId !== session.user.id) notFound();

    if (league.platform !== 'espn') {
        return (
            <div className="rounded-2xl bg-gray-900 border border-gray-800 px-6 py-12 text-center">
                <p className="text-gray-400 text-sm font-semibold">All-Pro Team is only available for ESPN leagues.</p>
            </div>
        );
    }

    const dbUser = await prisma.user.findUnique({
        where:  { id: session.user.id },
        select: { espnS2: true, swid: true },
    });

    if (!dbUser?.espnS2 || !dbUser?.swid) {
        return (
            <div className="rounded-2xl bg-gray-900 border border-gray-800 px-6 py-12 text-center space-y-2">
                <p className="text-gray-400 text-sm font-semibold">Could not load ESPN data.</p>
                <p className="text-gray-600 text-xs">Your ESPN credentials may have expired. Try reconnecting your ESPN account from the sync page.</p>
            </div>
        );
    }

    const season = parseInt(league.season ?? '2026');
    const rosterPositions = (league.rosterPositions as string[]) ?? [];

    let result;
    try {
        result = await getAllProTeam(league.leagueId, season, rosterPositions, dbUser.espnS2, dbUser.swid);
    } catch {
        return (
            <div className="rounded-2xl bg-gray-900 border border-gray-800 px-6 py-12 text-center space-y-2">
                <p className="text-gray-400 text-sm font-semibold">Could not load ESPN data.</p>
                <p className="text-gray-600 text-xs">Your ESPN credentials may have expired. Try reconnecting your ESPN account from the sync page.</p>
            </div>
        );
    }

    const { slots, standings, winner, weeksCounted } = result;

    return (
        <div className="space-y-6">
            <div className="flex items-start justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-bold text-white">All-Pro Team</h1>
                    <p className="text-gray-500 text-sm mt-0.5">{league.leagueName} · weeks 1–{weeksCounted}</p>
                </div>
                <div className="shrink-0 text-right">
                    <div className="text-[10px] font-bold tracking-widest text-[#D4AF37]">FantasyiQ</div>
                </div>
            </div>

            {weeksCounted === 0 ? (
                <div className="rounded-2xl bg-gray-900 border border-gray-800 px-6 py-12 text-center">
                    <p className="text-gray-400 text-sm font-semibold">No weeks played yet.</p>
                </div>
            ) : (
                <>
                    {winner && (
                        <div className="border-2 border-[#D4AF37]/50 bg-[#D4AF37]/5 rounded-2xl p-6 flex items-center justify-between gap-6">
                            <div>
                                <p className="text-[11px] text-[#D4AF37]/70 font-semibold uppercase tracking-widest mb-2">
                                    Leading the All-Pro Team
                                </p>
                                <p className="text-3xl font-black text-[#D4AF37]">{winner.teamName}</p>
                                {winner.ownerName && <p className="text-sm text-gray-500 mt-1">{winner.ownerName}</p>}
                            </div>
                            <div className="text-right">
                                <p className="text-4xl font-black text-white tabular-nums">{winner.totalPoints.toFixed(1)}</p>
                                <p className="text-xs text-gray-500 mt-1">{winner.slotsWon} slot{winner.slotsWon !== 1 ? 's' : ''} won</p>
                            </div>
                        </div>
                    )}

                    {/* Composite All-Pro roster */}
                    <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
                        <div className="px-5 py-4 border-b border-gray-800">
                            <p className="text-sm font-semibold text-white">All-Pro Roster</p>
                            <p className="text-xs text-gray-600">Best started performance at each position, weeks 1–{weeksCounted}</p>
                        </div>
                        <div className="divide-y divide-gray-800">
                            {slots.map(slot => (
                                <div key={slot.category} className="px-5 py-3 flex items-center justify-between gap-4">
                                    <div className="w-14 shrink-0">
                                        <span className="text-[10px] font-bold uppercase tracking-wider text-[#D4AF37] bg-[#D4AF37]/10 rounded px-2 py-1">
                                            {slot.category}
                                        </span>
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <p className="text-sm text-white font-medium truncate">{slot.playerName}</p>
                                        <p className="text-xs text-gray-600 truncate">{slot.teamName}{slot.ownerName ? ` · ${slot.ownerName}` : ''} · Week {slot.week}</p>
                                    </div>
                                    <div className="text-right shrink-0">
                                        <p className="text-lg font-bold text-white tabular-nums">{slot.points.toFixed(1)}</p>
                                    </div>
                                </div>
                            ))}
                            {slots.length === 0 && (
                                <p className="px-5 py-4 text-sm text-gray-600">No qualifying performances yet.</p>
                            )}
                        </div>
                    </div>

                    {/* Owner standings */}
                    <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
                        <div className="px-5 py-4 border-b border-gray-800">
                            <p className="text-sm font-semibold text-white">Standings</p>
                            <p className="text-xs text-gray-600">Combined points from each owner&apos;s All-Pro slots</p>
                        </div>
                        <div className="divide-y divide-gray-800">
                            {standings.map((s, i) => (
                                <div key={s.teamId} className="px-5 py-3 flex items-center justify-between gap-4">
                                    <div className="flex items-center gap-3 min-w-0 flex-1">
                                        <span className="text-xs font-bold text-gray-600 w-5 shrink-0">{i + 1}</span>
                                        <div className="min-w-0">
                                            <p className="text-sm text-white truncate">{s.teamName}</p>
                                            {s.ownerName && <p className="text-xs text-gray-600 truncate">{s.ownerName}</p>}
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-4 shrink-0 text-right">
                                        <span className="text-xs text-gray-500">{s.slotsWon} slot{s.slotsWon !== 1 ? 's' : ''}</span>
                                        <span className="text-sm font-bold text-white tabular-nums w-16">{s.totalPoints.toFixed(1)}</span>
                                    </div>
                                </div>
                            ))}
                            {standings.length === 0 && (
                                <p className="px-5 py-4 text-sm text-gray-600">No standings yet.</p>
                            )}
                        </div>
                    </div>
                </>
            )}
        </div>
    );
}

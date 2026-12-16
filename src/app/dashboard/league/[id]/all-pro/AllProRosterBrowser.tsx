'use client';

import { useState } from 'react';
import type { AllProTeamLineup } from '@/lib/allpro/getAllProTeam';

export default function AllProRosterBrowser({ teams }: { teams: AllProTeamLineup[] }) {
    const [selectedId, setSelectedId] = useState(teams[0]?.teamId);
    const selected = teams.find(t => t.teamId === selectedId) ?? teams[0];

    if (!selected) return null;

    return (
        <div className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-gray-800 flex items-center justify-between gap-4 flex-wrap">
                <div>
                    <p className="text-sm font-semibold text-white">Best Lineup</p>
                    <p className="text-xs text-gray-600">Each owner&apos;s own highest started performance at every position</p>
                </div>
                <select
                    value={selectedId}
                    onChange={e => setSelectedId(Number(e.target.value))}
                    className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-1.5 text-sm text-white focus:outline-none focus:border-[#D4AF37]/50"
                >
                    {teams.map((t, i) => (
                        <option key={t.teamId} value={t.teamId}>
                            {i + 1}. {t.teamName} — {t.totalPoints.toFixed(1)}
                        </option>
                    ))}
                </select>
            </div>
            <div className="divide-y divide-gray-800">
                {selected.slots.map((slot, i) => (
                    <div key={`${slot.category}-${i}`} className="px-5 py-3 flex items-center justify-between gap-4">
                        <div className="w-14 shrink-0">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-[#D4AF37] bg-[#D4AF37]/10 rounded px-2 py-1">
                                {slot.category}
                            </span>
                        </div>
                        <div className="min-w-0 flex-1">
                            <p className="text-sm text-white font-medium truncate">{slot.playerName}</p>
                            <p className="text-xs text-gray-600 truncate">Week {slot.week}</p>
                        </div>
                        <div className="text-right shrink-0">
                            <p className="text-lg font-bold text-white tabular-nums">{slot.points.toFixed(1)}</p>
                        </div>
                    </div>
                ))}
                {selected.slots.length === 0 && (
                    <p className="px-5 py-4 text-sm text-gray-600">No qualifying performances yet.</p>
                )}
            </div>
            <div className="px-5 py-3 border-t border-gray-800 flex items-center justify-between">
                <span className="text-xs text-gray-500">{selected.ownerName ?? selected.teamName}</span>
                <span className="text-sm font-bold text-[#D4AF37] tabular-nums">{selected.totalPoints.toFixed(1)} total</span>
            </div>
        </div>
    );
}

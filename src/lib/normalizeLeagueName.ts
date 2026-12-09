// League names are free text synced from external platforms (Sleeper/ESPN)
// or typed by a commissioner at dues setup / Stripe checkout — either side
// can carry stray leading/trailing/double whitespace (confirmed live: a
// Sleeper-synced "Any Given Sunday " broke a leagueName-based commissioner
// lookup, see feedback_commissioner_coverage_namematch_bug). Prisma's
// `mode: 'insensitive'` handles casing but not whitespace, so any
// leagueName-based match must normalize through this first.
export function normalizeLeagueName(name: string): string {
    return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

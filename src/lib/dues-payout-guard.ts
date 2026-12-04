import { prisma } from '@/lib/prisma';

// Est. Stripe Connect payout fee, charged when funds transfer to winners —
// not yet deducted from the balance at collection time, so anything sweeping
// money OUT of Stripe (e.g. the daily platform-payout cron) must hold this
// much extra back on top of the gross dues owed, or it can drain the balance
// to exactly "gross owed" with zero cushion for this fee. Single source of
// truth — also used by admin/revenue's fee breakdown.
export const STRIPE_PAYOUT_FEE_RATE = 0.015;

// The platform-wide Stripe balance check alone can't tell one league's real
// Stripe money apart from another league's — or from cash/Venmo dues that
// were only ever logged in FiQ's ledger (collectedAmount) and never actually
// touched Stripe. Without this, a payout for League A could silently be
// funded by League B's dues, or by FiQ's own subscription revenue, as long
// as the platform's overall balance happened to cover it.
//
// This computes what's actually safe to transfer for a given league: dues
// collected through the LEGACY pooled-model Stripe flow only (paymentMethod
// stripe_direct / stripe_on_behalf — never 'manual', and deliberately never
// stripe_connect_direct / stripe_connect_on_behalf either). Those two route
// straight into the commissioner's own Connect account at payment time and
// never touch FiQ's platform balance at all, so they must never be counted
// as available for this platform-initiated transfer — that money isn't
// FiQ's to move.
// One-time exception, 2026 season only: Draft Day had one member's $50 dues
// recorded manually (cash) rather than through Stripe. Russell is personally
// depositing real money into Stripe to back that gap so the league's full
// pot can be paid out automatically rather than handled manually. Scoped to
// this one season's LeagueDues row — do NOT extend this pattern to any other
// league/season without the same explicit, deliberate sign-off; the whole
// point of the Stripe-only check below is that manually-recorded dues are
// normally never trusted as fundable money.
const DRAFT_DAY_2026_MANUAL_OVERRIDE_ID = 'cmo79w77b000004juk0cwcn4c';

export async function getStripeAvailableForLeaguePayout(leagueDuesId: string): Promise<number> {
    const [dues, stripePaidCount, alreadyTransferred] = await Promise.all([
        prisma.leagueDues.findUnique({
            where:  { id: leagueDuesId },
            select: { buyInAmount: true, potTotal: true },
        }),
        prisma.duesMember.count({
            where: {
                leagueDuesId,
                duesStatus:    'paid',
                paymentMethod: { in: ['stripe_direct', 'stripe_on_behalf'] },
            },
        }),
        prisma.payoutProposalItem.aggregate({
            where: {
                proposal: { leagueDuesId },
                status:   { in: ['transfer_initiated', 'paid_out'] },
            },
            _sum: { amount: true },
        }),
    ]);

    if (!dues) return 0;

    const alreadyPaidOut = alreadyTransferred._sum.amount ?? 0;

    if (leagueDuesId === DRAFT_DAY_2026_MANUAL_OVERRIDE_ID) {
        return Math.max(0, dues.potTotal - alreadyPaidOut);
    }

    const stripeCollected = stripePaidCount * dues.buyInAmount;
    return Math.max(0, stripeCollected - alreadyPaidOut);
}

// FiQ isn't a licensed money transmitter, so FiQ's own platform Stripe
// balance may only ever hold money for leagues the platform owner personally
// commissions — never a third-party commissioner's dues. This single check
// gates both directions of that boundary:
//   - Dues collection: whether a league's checkout session is allowed to
//     skip transfer_data.destination and let the charge land in FiQ's own
//     balance (pay/route.ts, members & future-dues pay-on-behalf routes).
//   - Payouts: whether the automated claim-link flow may transfer out of
//     FiQ's own balance for this league (winner-onboard/winner-callback/
//     winner-retry/payout-retry cron).
// Every other commissioner's dues must route straight to their own Connect
// account and are their own responsibility to pay out. Deny by default if
// PLATFORM_OWNER_USER_ID isn't configured.
export function isPlatformOwnedLeague(commissionerId: string): boolean {
    const ownerId = process.env.PLATFORM_OWNER_USER_ID;
    return !!ownerId && commissionerId === ownerId;
}

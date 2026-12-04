import { prisma } from '@/lib/prisma';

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
export async function getStripeAvailableForLeaguePayout(leagueDuesId: string): Promise<number> {
    const [dues, stripePaidCount, alreadyTransferred] = await Promise.all([
        prisma.leagueDues.findUnique({
            where:  { id: leagueDuesId },
            select: { buyInAmount: true },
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

    const stripeCollected = stripePaidCount * dues.buyInAmount;
    const alreadyPaidOut  = alreadyTransferred._sum.amount ?? 0;
    return Math.max(0, stripeCollected - alreadyPaidOut);
}

// FiQ isn't a licensed money transmitter — the automated claim-link payout
// flow (winner-onboard/winner-callback/winner-retry/payout-retry cron) draws
// from FiQ's own platform Stripe balance, which is only acceptable for
// leagues the platform owner personally commissions. Any other commissioner's
// dues already route straight to their own Connect account (transfer_data.
// destination) and never touch FiQ's balance — paying their winners out is
// their own responsibility, not something FiQ's automation should attempt.
// Deny by default if PLATFORM_OWNER_USER_ID isn't configured.
export function isAutomatedPayoutAllowed(commissionerId: string): boolean {
    const ownerId = process.env.PLATFORM_OWNER_USER_ID;
    return !!ownerId && commissionerId === ownerId;
}

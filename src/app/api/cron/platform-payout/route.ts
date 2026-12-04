import { prisma } from '@/lib/prisma';
import { stripe } from '@/lib/stripe';
import { captureError } from '@/lib/sentry';
import { getStripeAvailableForLeaguePayout, isPlatformOwnedLeague, STRIPE_PAYOUT_FEE_RATE } from '@/lib/dues-payout-guard';

export const maxDuration = 60;

// GET /api/cron/platform-payout
// FiQ's platform Stripe balance holds two kinds of money commingled together:
// collected league dues for leagues FiQ itself commissions (which must stay put
// until winners are paid out) and membership/subscription revenue (which is
// FiQ's own money and belongs in the bank, not sitting on Stripe). Daily, this
// sweeps out everything above what's still owed to winners.
export async function GET(request: Request): Promise<Response> {
    if (request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
        const [balance, platformOwnedLeagues] = await Promise.all([
            stripe.balance.retrieve(),
            prisma.leagueDues.findMany({
                select: { id: true, commissionerId: true },
            }),
        ]);

        const availableCents = balance.available.find(b => b.currency === 'usd')?.amount ?? 0;

        const reservedAmounts = await Promise.all(
            platformOwnedLeagues
                .filter(l => isPlatformOwnedLeague(l.commissionerId))
                .map(l => getStripeAvailableForLeaguePayout(l.id)),
        );
        const grossOwedCents = Math.round(reservedAmounts.reduce((sum, a) => sum + a, 0) * 100);
        // Hold back an extra cushion for the Stripe payout fee, not yet deducted
        // at collection time — otherwise this could sweep the balance down to
        // exactly "gross owed" with zero room for that fee at transfer time.
        const reservedCents = Math.round(grossOwedCents * (1 + STRIPE_PAYOUT_FEE_RATE));

        const payoutCents = availableCents - reservedCents;

        // Stripe's own minimum payout is $1; skip anything below that so we're
        // not firing off payouts for a few stray cents.
        if (payoutCents < 100) {
            return Response.json({ ok: true, payout: false, availableCents, grossOwedCents, reservedCents, payoutCents });
        }

        const today = new Date().toISOString().slice(0, 10);
        const payout = await stripe.payouts.create(
            {
                amount:      payoutCents,
                currency:    'usd',
                description: `FiQ daily sweep — membership/subscription revenue (${today})`,
                metadata:    { grossOwedCents: String(grossOwedCents), reservedCents: String(reservedCents), availableCents: String(availableCents) },
            },
            { idempotencyKey: `platform-payout-${today}` },
        );

        return Response.json({ ok: true, payout: true, payoutId: payout.id, availableCents, grossOwedCents, reservedCents, payoutCents });
    } catch (err) {
        captureError(err instanceof Error ? err : new Error(String(err)), { context: 'platform-payout cron' });
        return Response.json({ error: 'Internal server error' }, { status: 500 });
    }
}

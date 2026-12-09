import type { NextRequest } from 'next/server';
import { redirect } from 'next/navigation';
import { prisma } from '@/lib/prisma';
import { stripe } from '@/lib/stripe';
import { isPlatformOwnedLeague } from '@/lib/dues-payout-guard';
import { normalizeLeagueName } from '@/lib/normalizeLeagueName';

export async function GET(request: NextRequest): Promise<never> {
    const { searchParams } = request.nextUrl;
    const sessionId    = searchParams.get('session_id');
    const obligationId = searchParams.get('obligationId');
    const duesId       = searchParams.get('duesId');

    if (!sessionId || !obligationId || !duesId) {
        redirect('/dashboard/commissioner/dues');
    }

    try {
        const cs = await stripe.checkout.sessions.retrieve(sessionId);
        if (cs.payment_status === 'paid') {
            // Validate session was created for this exact obligation — prevents IDOR
            // where an attacker reuses a valid paid session_id with a different obligationId.
            if (cs.metadata?.obligationId !== obligationId || cs.metadata?.duesId !== duesId) {
                redirect('/dashboard/commissioner/dues');
            }

            const obligation = await prisma.futureDuesObligation.findUnique({
                where: { id: obligationId },
                select: {
                    status: true,
                    season: true,
                    amount: true,
                    leagueDues: { select: { commissionerId: true, leagueName: true } },
                },
            });

            if (obligation && obligation.status !== 'paid') {
                const piId = typeof cs.payment_intent === 'string' ? cs.payment_intent : null;
                const paymentMethod = isPlatformOwnedLeague(obligation.leagueDues.commissionerId) ? 'stripe_on_behalf' : 'stripe_connect_on_behalf';
                await prisma.futureDuesObligation.update({
                    where: { id: obligationId },
                    data: {
                        status:               'paid',
                        paidAt:               new Date(),
                        paymentMethod,
                        stripePaymentIntentId: piId,
                    },
                });

                // Credit the future season's tracker pot if it exists. Compare
                // normalized, not Prisma `equals` — see normalizeLeagueName.ts.
                const futureTrackerCandidates = await prisma.leagueDues.findMany({
                    where: { commissionerId: obligation.leagueDues.commissionerId, season: obligation.season },
                    select: { id: true, leagueName: true, potTotal: true },
                });
                const futureTracker = futureTrackerCandidates.find(
                    t => normalizeLeagueName(t.leagueName) === normalizeLeagueName(obligation.leagueDues.leagueName),
                );
                if (futureTracker) {
                    await prisma.leagueDues.update({
                        where: { id: futureTracker.id },
                        data: { potTotal: futureTracker.potTotal + obligation.amount, status: 'active' },
                    });
                }
            } else if (obligation === null) {
                // Fallback: just mark paid without pot credit
                await prisma.futureDuesObligation.update({
                    where: { id: obligationId },
                    data: { status: 'paid', paidAt: new Date(), paymentMethod: 'stripe_connect_on_behalf' },
                });
            }
        }
    } catch { /* non-fatal — obligation stays pending */ }

    redirect(`/dashboard/commissioner/dues/${duesId}/future-dues`);
}

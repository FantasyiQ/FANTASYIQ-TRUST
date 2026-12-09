import type { NextRequest } from 'next/server';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { stripe } from '@/lib/stripe';
import { checkMutationLimit, getClientIp } from '@/lib/ratelimit';
import { isPlatformOwnedLeague } from '@/lib/dues-payout-guard';
import { normalizeLeagueName } from '@/lib/normalizeLeagueName';

function appUrl() {
    return (() => { const u = process.env.NEXTAUTH_URL ?? process.env.AUTH_URL; if (!u) throw new Error('NEXTAUTH_URL is not configured'); return u; })();
}

// POST /api/dues/[duesId]/pay
// Creates a Stripe Checkout session for the authenticated member's buy-in.
// Funds route directly into the commissioner's own Stripe Connect account
// via transfer_data.destination — the commissioner holds true custody of
// their own league's dues, not FiQ. Requires the commissioner to have
// completed Connect onboarding first (see commissioner-onboard route).
export async function POST(
    req: NextRequest,
    { params }: { params: Promise<{ duesId: string }> },
): Promise<Response> {
    const rl = await checkMutationLimit(getClientIp(req));
    if (rl.limited) return rl.response;

    const { duesId } = await params;
    const session = await auth();
    if (!session?.user?.email) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const user = await prisma.user.findUnique({
        where: { email: session.user.email },
        select: { id: true, email: true, name: true, stripeCustomerId: true },
    });
    if (!user) return Response.json({ error: 'User not found' }, { status: 404 });

    const dues = await prisma.leagueDues.findUnique({
        where: { id: duesId },
        select: { id: true, leagueName: true, season: true, buyInAmount: true, commissionerId: true },
    });
    if (!dues) return Response.json({ error: 'Dues not found' }, { status: 404 });

    if (dues.commissionerId === user.id) {
        return Response.json({ error: 'Commissioners use Record Cash Received.' }, { status: 403 });
    }

    // FiQ-owned leagues: the charge lands straight in FiQ's own platform
    // Stripe balance and sits there until winnings are paid out — no Connect
    // account involved, since FiQ is both the platform and the commissioner.
    // Every other commissioner's dues must route to their own Connect
    // account (FiQ isn't a licensed money transmitter for third parties).
    const poolInPlatformBalance = isPlatformOwnedLeague(dues.commissionerId);

    let commissionerConnectAccountId: string | null = null;
    if (!poolInPlatformBalance) {
        const commissioner = await prisma.user.findUnique({
            where:  { id: dues.commissionerId },
            select: { stripeConnectAccountId: true },
        });
        if (!commissioner?.stripeConnectAccountId) {
            return Response.json({ error: "This league's commissioner hasn't connected their Stripe account yet." }, { status: 409 });
        }
        commissionerConnectAccountId = commissioner.stripeConnectAccountId;
    }

    const member = await prisma.duesMember.findFirst({
        where: { leagueDuesId: duesId, userId: user.id },
        select: { id: true, duesStatus: true, displayName: true },
    });
    if (!member) return Response.json({ error: 'Member record not found for your account.' }, { status: 403 });
    if (member.duesStatus === 'paid') return Response.json({ error: 'Already paid.' }, { status: 400 });

    // Only affects which page the post-payment redirect lands on — see
    // normalizeLeagueName.ts for why `equals` alone isn't reliable here.
    const userLeagueCandidates = await prisma.league.findMany({
        where:  { userId: user.id, season: dues.season },
        select: { id: true, leagueName: true },
    });
    const userLeague = userLeagueCandidates.find(
        l => normalizeLeagueName(l.leagueName) === normalizeLeagueName(dues.leagueName),
    ) ?? null;

    let customerId = user.stripeCustomerId;
    if (!customerId) {
        const customer = await stripe.customers.create({
            email: user.email ?? undefined,
            name: user.name ?? undefined,
            metadata: { userId: user.id },
        });
        customerId = customer.id;
        await prisma.user.update({ where: { id: user.id }, data: { stripeCustomerId: customerId } });
    }

    const base = appUrl();
    const leagueDbId = userLeague?.id;
    const amountCents = Math.round(dues.buyInAmount * 100);

    const cs = await stripe.checkout.sessions.create({
        customer: customerId,
        mode: 'payment',
        payment_intent_data: {
            receipt_email: user.email ?? undefined,
            ...(commissionerConnectAccountId && { transfer_data: { destination: commissionerConnectAccountId } }),
        },
        line_items: [{
            quantity: 1,
            price_data: {
                currency: 'usd',
                unit_amount: amountCents,
                product_data: {
                    name: `League Dues — ${dues.leagueName}`,
                    description: `${dues.season} season buy-in · ${member.displayName}`,
                },
            },
        }],
        success_url: leagueDbId
            ? `${base}/api/dues/${duesId}/pay-confirm?session_id={CHECKOUT_SESSION_ID}&memberId=${member.id}&leagueId=${leagueDbId}`
            : `${base}/dashboard?dues_paid=true`,
        cancel_url: leagueDbId
            ? `${base}/dashboard/league/${leagueDbId}?dues_cancelled=true`
            : `${base}/dashboard`,
        metadata: {
            type:     'LEAGUE_DUES',
            duesId,
            memberId: member.id,
        },
    });

    return Response.json({ url: cs.url });
}

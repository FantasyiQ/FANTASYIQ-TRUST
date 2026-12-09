import type { NextRequest } from 'next/server';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { checkMutationLimit, getClientIp } from '@/lib/ratelimit';
import { canCreateDuesTracker } from '@/lib/dues-access';
import { normalizeLeagueName } from '@/lib/normalizeLeagueName';

export async function POST(request: NextRequest): Promise<Response> {
    const rl = await checkMutationLimit(getClientIp(request));
    if (rl.limited) return rl.response;

    const session = await auth();
    if (!session?.user?.email) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json() as {
        subscriptionId?: string;
        leagueName?: string;
        seasons?: string[];   // multi-year: e.g. ["2025","2026","2027"]
        buyInAmount?: number;
        teamCount?: number;
        paymentModel?: 'stripe' | 'manual';
    };

    const { subscriptionId, leagueName, seasons, buyInAmount, teamCount, paymentModel } = body;

    if (!(await canCreateDuesTracker(session.user.email, paymentModel))) {
        return Response.json({
            error: paymentModel === 'stripe'
                ? 'Connect your Stripe account before creating a Stripe-backed dues tracker.'
                : 'Dues collection is not yet available for your account.',
        }, { status: 403 });
    }

    // subscriptionId is optional — omitted when creating from Commissioner Hub without a plan link
    const subId = subscriptionId || null;

    if (!leagueName || !seasons?.length || !buyInAmount || !teamCount) {
        return Response.json({ error: 'All fields are required.' }, { status: 400 });
    }
    if (leagueName.length > 100) {
        return Response.json({ error: 'League name must be 100 characters or fewer.' }, { status: 400 });
    }
    if (buyInAmount <= 0 || teamCount < 2) {
        return Response.json({ error: 'Invalid buy-in or team count.' }, { status: 400 });
    }

    const user = await prisma.user.findUnique({
        where: { email: session.user.email },
        select: { id: true },
    });
    if (!user) return Response.json({ error: 'User not found.' }, { status: 404 });

    // Only validate subscription if one was provided
    if (subId) {
        const sub = await prisma.subscription.findUnique({
            where:  { id: subId },
            select: { id: true, userId: true, type: true, status: true },
        });
        if (!sub) return Response.json({ error: 'Subscription not found.' }, { status: 404 });
        if (sub.userId !== user.id) return Response.json({ error: 'Forbidden.' }, { status: 403 });
        if (sub.type !== 'commissioner') return Response.json({ error: 'Only commissioner plans can use the dues tracker.' }, { status: 400 });
        if (sub.status !== 'active' && sub.status !== 'trialing') return Response.json({ error: 'Subscription is not active.' }, { status: 400 });
    }

    // Prevent duplicates: check by commissioner + league name + season.
    // Compare normalized, not just case-insensitive — see normalizeLeagueName.ts.
    const [primarySeason, ...extraSeasons] = seasons;
    const sameSeasonTrackers = await prisma.leagueDues.findMany({
        where:  { commissionerId: user.id, season: primarySeason },
        select: { id: true, leagueName: true },
    });
    const duplicateCheck = sameSeasonTrackers.find(
        d => normalizeLeagueName(d.leagueName) === normalizeLeagueName(leagueName),
    );
    if (duplicateCheck) {
        return Response.json({ error: `A tracker for ${leagueName} (${primarySeason}) already exists.` }, { status: 400 });
    }

    // Create one tracker per season. First season links to the subscription;
    // additional seasons are standalone (commissionerId only).
    const primary = await prisma.leagueDues.create({
        data: {
            ...(subId ? { subscriptionId: subId } : {}),
            commissionerId: user.id,
            leagueName,
            season: primarySeason,
            buyInAmount,
            teamCount,
            potTotal: 0,
            status: 'setup',
        },
    });

    const extraIds: string[] = [];
    for (const season of extraSeasons) {
        const extra = await prisma.leagueDues.create({
            data: {
                commissionerId: user.id,
                leagueName,
                season,
                buyInAmount,
                teamCount,
                potTotal: 0,
                status: 'setup',
            },
        });
        extraIds.push(extra.id);
    }

    return Response.json({ id: primary.id, ids: [primary.id, ...extraIds] });
}

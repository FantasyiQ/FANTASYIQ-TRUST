import { auth } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { stripe, priceIdToTier } from '@/lib/stripe';
import { tierLevel } from '@/lib/league-limits';

/** Returns the current user's effective subscription tier level (0–3). */
export async function getUserSubscriptionTier(): Promise<number> {
    const session = await auth();
    if (!session?.user?.id) return 0;

    const sub = await prisma.subscription.findFirst({
        where:   { userId: session.user.id, type: 'player', status: { in: ['active', 'trialing'] } },
        orderBy: { createdAt: 'desc' },
        select:  { tier: true, stripeSubscriptionId: true },
    });

    if (sub) {
        let tier = sub.tier;
        if (sub.stripeSubscriptionId) {
            try {
                const stripeSub  = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId);
                const priceId    = stripeSub.items.data[0]?.price.id;
                const stripeTier = priceId ? priceIdToTier(priceId) : null;
                if (stripeTier) tier = stripeTier;
            } catch { /* fall back to DB tier */ }
        }
        return tierLevel(tier);
    }

    // No player plan — check for an active commissioner plan.
    // Commissioner plan holders get the equivalent feature access as their tier level.
    const commSub = await prisma.subscription.findFirst({
        where:   { userId: session.user.id, type: 'commissioner', status: { in: ['active', 'trialing'] } },
        orderBy: { createdAt: 'desc' },
        select:  { tier: true },
    });
    if (commSub) return tierLevel(commSub.tier);

    // No real Subscription row of either type — fall back to User.subscriptionTier
    // for a comped/manually-granted tier. Without this, a comped Elite account
    // sees the "Unlock" paywall screen instead of real content; see
    // getTradeEvaluatorContent.ts and getLeagueRankings.ts, which already carry
    // this same fallback for their own (deeper) tier gates.
    const user = await prisma.user.findUnique({
        where:  { id: session.user.id },
        select: { subscriptionTier: true },
    });
    return user ? tierLevel(user.subscriptionTier) : 0;
}

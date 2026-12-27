import { NextResponse } from 'next/server'
import { z } from 'zod'
import { currentMember } from '@/lib/session'
import { plans } from '@/lib/plans'
import { appUrl, stripe } from '@/lib/stripe'
import { db } from '@/lib/db'
const Body = z.object({ plan: z.enum(['pro', 'team']), seats: z.number().int().default(1), ref: z.string().optional() })
export async function POST(request: Request) {
  const member = await currentMember()
  if (!member || member.role !== 'owner') return NextResponse.json({ error: 'Only the owner can do this' }, { status: 403 })
  const parsed = Body.safeParse(await request.json())
  if (!parsed.success) return NextResponse.json({ error: 'Unknown plan' }, { status: 400 })
  const { plan, seats, ref } = parsed.data
  let customer = member.team.stripeCustomerId
  if (!customer) {
    customer = (await stripe.customers.create({ email: member.email, name: member.team.name, metadata: { teamId: member.teamId } }, { idempotencyKey: `customer-${member.teamId}` })).id
    await db.team.update({ where: { id: member.teamId }, data: { stripeCustomerId: customer } })
  }
  if (ref) await db.team.updateMany({ where: { id: member.teamId, referredById: null }, data: { referredById: ref } })
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer,
    line_items: [{ price: plans[plan].price, quantity: seats }],
    subscription_data: { trial_period_days: 14 },
    metadata: { teamId: member.teamId, plan },
    success_url: `${appUrl}/welcome?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${appUrl}/pricing`,
  })
  return NextResponse.json({ url: session.url })
}

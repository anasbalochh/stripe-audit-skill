import { NextResponse } from 'next/server'
import { z } from 'zod'
import { currentMember } from '@/lib/session'
import { plans } from '@/lib/plans'
import { stripe } from '@/lib/stripe'
import { db } from '@/lib/db'
const Body = z.object({ seats: z.number().int().min(plans.team.minSeats).max(plans.team.maxSeats) })
export async function POST(request: Request) {
  const member = await currentMember()
  if (!member || member.role !== 'owner') return NextResponse.json({ error: 'Only the owner can do this' }, { status: 403 })
  const parsed = Body.safeParse(await request.json())
  if (!parsed.success || member.team.plan !== 'team' || !member.team.subscriptionId) return NextResponse.json({ error: 'Not possible' }, { status: 400 })
  const { seats } = parsed.data
  const used = await db.member.count({ where: { teamId: member.teamId } })
  if (seats < used) return NextResponse.json({ error: `You have ${used} members` }, { status: 409 })
  await db.team.update({ where: { id: member.teamId }, data: { seats } })
  const subscription = await stripe.subscriptions.retrieve(member.team.subscriptionId)
  await stripe.subscriptions.update(subscription.id, { items: [{ id: subscription.items.data[0].id, quantity: seats }], proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete' })
  return NextResponse.json({ seats })
}

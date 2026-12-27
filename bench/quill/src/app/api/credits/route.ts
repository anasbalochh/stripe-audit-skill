import { NextResponse } from 'next/server'
import { currentMember } from '@/lib/session'
import { packs } from '@/lib/plans'
import { appUrl, stripe } from '@/lib/stripe'
import { db } from '@/lib/db'
export async function POST(request: Request) {
  const member = await currentMember()
  if (!member) return NextResponse.json({ error: 'Log in first' }, { status: 401 })
  const { pack } = (await request.json()) as { pack: keyof typeof packs }
  if (!Object.hasOwn(packs, pack)) return NextResponse.json({ error: 'Unknown pack' }, { status: 400 })
  const { credits, price } = packs[pack]
  const { currency } = member.team
  const order = await db.order.create({ data: { teamId: member.teamId, pack, credits, amount: price * 100, currency } })
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer_email: member.email,
    client_reference_id: order.id,
    line_items: [{ quantity: 1, price_data: { currency, unit_amount: order.amount, product_data: { name: `${credits} credits` } } }],
    metadata: { orderId: order.id },
    success_url: `${appUrl}/welcome?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${appUrl}/pricing`,
  })
  return NextResponse.json({ url: session.url })
}

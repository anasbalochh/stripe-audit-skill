import { NextResponse } from 'next/server'
import { z } from 'zod'
import { currentMember } from '@/lib/session'
import { again } from '@/lib/again'
import { stripe } from '@/lib/stripe'
import { db } from '@/lib/db'
const Body = z.object({ orderId: z.string(), amount: z.number().int().positive() })
export async function POST(request: Request) {
  const member = await currentMember()
  if (member?.role !== 'staff') return NextResponse.json({ error: 'Staff only' }, { status: 403 })
  const { orderId, amount } = Body.parse(await request.json())
  const order = await db.order.findUnique({ where: { id: orderId } })
  if (!order?.paymentIntent || amount > order.amount - order.refunded) return NextResponse.json({ error: 'Not possible' }, { status: 400 })
  const refund = await again(() => stripe.refunds.create({ payment_intent: order.paymentIntent!, amount }, { idempotencyKey: crypto.randomUUID() }))
  return NextResponse.json({ id: refund.id })
}

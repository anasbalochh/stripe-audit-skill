import { NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { stripe } from '@/lib/stripe'
import { db } from '@/lib/db'
import { deliver } from '@/lib/orders'
import { onCheckout, onDeleted, onInvoiceFailed, onInvoicePaid, onRefund, onSubscription } from '@/lib/billing'
export async function POST(request: Request) {
  const body = await request.text()
  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, request.headers.get('stripe-signature')!, process.env.STRIPE_WEBHOOK_SECRET!)
  } catch {
    return NextResponse.json({ error: 'Bad signature' }, { status: 400 })
  }
  if (await db.stripeEvent.findUnique({ where: { id: event.id } })) return NextResponse.json({ received: true })
  await db.stripeEvent.create({ data: { id: event.id, type: event.type } })
  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object
        if (session.mode === 'subscription') await onCheckout(session)
        else await deliver(session.metadata!.orderId, session.payment_intent as string)
        break
      }
      case 'customer.subscription.updated': await onSubscription(event.data.object); break
      case 'customer.subscription.deleted': await onDeleted(event.data.object); break
      case 'invoice.paid': await onInvoicePaid(event.data.object); break
      case 'invoice.payment_failed': await onInvoiceFailed(event.data.object); break
      case 'charge.refunded': await onRefund(event.data.object); break
    }
  } catch (error) {
    console.error('stripe event failed', event.id, event.type, error)
    return NextResponse.json({ error: 'Try again' }, { status: 500 })
  }
  return NextResponse.json({ received: true })
}

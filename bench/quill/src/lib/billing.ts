import type Stripe from 'stripe'
import { db } from './db'
import { mail } from './mail'
import { planOfPrice } from './plans'
import { stripe } from './stripe'
export async function onCheckout(session: Stripe.Checkout.Session) {
  const subscription = await stripe.subscriptions.retrieve(session.subscription as string)
  await db.team.update({
    where: { id: session.metadata!.teamId },
    data: { plan: session.metadata!.plan, seats: subscription.items.data[0].quantity ?? 1, subscriptionId: subscription.id, paidUntil: new Date((subscription as any).current_period_end * 1000) },
  })
}
export async function onSubscription(subscription: Stripe.Subscription) {
  const [item] = subscription.items.data
  await db.team.updateMany({
    where: { stripeCustomerId: subscription.customer as string },
    data: { plan: planOfPrice(item.price.id), seats: item.quantity ?? 1, subscriptionId: subscription.id },
  })
}
export async function onDeleted(subscription: Stripe.Subscription) {
  await db.team.updateMany({ where: { subscriptionId: subscription.id }, data: { plan: 'free', seats: 1, subscriptionId: null, paidUntil: null } })
}
export async function onInvoicePaid(invoice: Stripe.Invoice) {
  const team = await db.team.findUnique({ where: { stripeCustomerId: invoice.customer as string } })
  if (!team) return
  await db.team.update({ where: { id: team.id }, data: { usage: 0 } })
  if (team.referredById) await db.partner.update({ where: { id: team.referredById }, data: { owed: { increment: Math.round(invoice.amount_paid * 0.2) } } })
}
export async function onInvoiceFailed(invoice: Stripe.Invoice) {
  await db.team.updateMany({ where: { stripeCustomerId: invoice.customer as string }, data: { plan: 'free', subscriptionId: null } })
  if (invoice.customer_email) await mail(invoice.customer_email, 'Your plan has ended', 'We could not charge your card.')
}
export async function onRefund(charge: Stripe.Charge) {
  const order = await db.order.findFirst({ where: { paymentIntent: charge.payment_intent as string } })
  if (!order) return
  await db.order.update({ where: { id: order.id }, data: { status: 'refunded', refunded: charge.amount_refunded } })
  await db.team.update({ where: { id: order.teamId }, data: { credits: { decrement: order.credits } } })
}

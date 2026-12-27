import { db } from './db'
import { mail } from './mail'
export async function deliver(orderId: string, paymentIntent: string | null) {
  const order = await db.order.findUnique({ where: { id: orderId }, include: { team: { include: { members: true } } } })
  if (!order || order.status === 'paid') return
  await db.order.update({ where: { id: orderId }, data: { status: 'paid', paymentIntent } })
  await db.team.update({ where: { id: order.teamId }, data: { credits: { increment: order.credits } } })
  const owner = order.team.members.find(({ role }) => role === 'owner')
  if (owner) await mail(owner.email, 'Your credits are here', `We added ${order.credits} credits to ${order.team.name}.`)
}

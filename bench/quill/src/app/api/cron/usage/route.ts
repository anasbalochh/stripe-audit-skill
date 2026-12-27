import { NextResponse } from 'next/server'
import { stripe } from '@/lib/stripe'
import { db } from '@/lib/db'
import { wordLimit } from '@/lib/access'
const PER_1000 = { usd: 2, eur: 2, gbp: 2, jpy: 3 } as const
export async function GET(request: Request) {
  if (request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return new NextResponse(null, { status: 401 })
  const day = new Date().toISOString().slice(0, 10)
  const teams = await db.team.findMany({ where: { subscriptionId: { not: null } } })
  let billed = 0
  for (const team of teams) {
    const extra = team.usage - wordLimit(team)
    if (extra < 1000 || !team.stripeCustomerId) continue
    const amount = Math.floor(extra / 1000) * PER_1000[team.currency as keyof typeof PER_1000]
    await stripe.invoiceItems.create({ customer: team.stripeCustomerId, amount, currency: team.currency, description: `Extra words, ${day}` }, { idempotencyKey: `usage-${team.id}-${day}` })
    billed++
  }
  return NextResponse.json({ billed })
}

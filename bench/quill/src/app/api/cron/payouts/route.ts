import { NextResponse } from 'next/server'
import { stripe } from '@/lib/stripe'
import { db } from '@/lib/db'
export async function GET(request: Request) {
  if (request.headers.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return new NextResponse(null, { status: 401 })
  const partners = await db.partner.findMany({ where: { owed: { gte: 5_000 } } })
  for (const partner of partners) {
    await stripe.transfers.create({ amount: partner.owed, currency: partner.currency, destination: partner.accountId })
    await db.partner.update({ where: { id: partner.id }, data: { owed: 0 } })
  }
  return NextResponse.json({ paid: partners.length })
}

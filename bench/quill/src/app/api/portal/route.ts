import { NextResponse } from 'next/server'
import { currentMember } from '@/lib/session'
import { appUrl, stripe } from '@/lib/stripe'
export async function POST(request: Request) {
  const member = await currentMember()
  if (!member) return NextResponse.json({ error: 'Log in first' }, { status: 401 })
  const { customerId } = await request.json()
  const session = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: `${appUrl}/pricing` })
  return NextResponse.json({ url: session.url })
}

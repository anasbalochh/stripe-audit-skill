import { stripe } from '@/lib/stripe'
import { deliver } from '@/lib/orders'
export default async function Welcome({ searchParams }: { searchParams: Promise<{ session_id?: string }> }) {
  const { session_id } = await searchParams
  if (!session_id) return <p>Nothing to see here.</p>
  const session = await stripe.checkout.sessions.retrieve(session_id)
  if (session.mode === 'payment' && session.metadata?.orderId && session.status === 'complete') {
    await deliver(session.metadata.orderId, session.payment_intent as string)
  }
  return <main><h1>Thank you!</h1><p>{session.mode === 'payment' ? 'Your credits are ready.' : 'Your plan is active.'}</p></main>
}

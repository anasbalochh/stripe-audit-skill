import { packs, plans } from '@/lib/plans'
import { currentMember } from '@/lib/session'
import { isPaid } from '@/lib/access'
export default async function Pricing() {
  const member = await currentMember()
  return (
    <main>
      <h1>Plans</h1>
      {Object.entries(plans).map(([id, plan]) => <form key={id} action="/api/checkout"><h2>{plan.name}</h2><button disabled={!!member && isPaid(member.team)}>Choose</button></form>)}
      <h1>Credits</h1>
      {Object.entries(packs).map(([id, pack]) => <p key={id}>{pack.credits} credits for {pack.price}</p>)}
    </main>
  )
}

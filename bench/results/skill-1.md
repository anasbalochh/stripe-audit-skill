# Stripe audit: quill

Money is already at risk today — not from attackers, but from how normal traffic races against itself. The two to fix first: the webhook delivers paid-mode orders without checking `payment_status` (free credits on delayed/failed bank payments), and the delivery path can run twice for the same order because neither the webhook nor the success page claim it atomically.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | Billing portal opens for any `customerId` sent in the request body | `src/app/api/portal/route.ts:7-8` |
| 2 | Critical | `checkout.session.completed` delivers credits without checking `payment_status` | `src/app/api/stripe/webhook/route.ts:19-23` |
| 3 | High | Refund idempotency key is a new UUID on every retry — retries create a second refund | `src/app/api/admin/refund/route.ts:14` |
| 4 | High | Webhook marks the event "done" before running the handler — any transient failure drops it silently | `src/app/api/stripe/webhook/route.ts:15-16` |
| 5 | High | `deliver()` reads-then-writes order status — webhook and success page can both credit the same order | `src/lib/orders.ts:4-7` |
| 6 | High | Any subscription status update grants paid access; first failed invoice revokes it instantly | `src/lib/billing.ts:13-19, 29-32` |
| 7 | High | Partner payouts have no idempotency key, and the DB is only cleared after the transfer | `src/app/api/cron/payouts/route.ts:8-9` |
| 8 | High | A partial refund marks the order fully `refunded` and claws back 100% of its credits | `src/lib/billing.ts:33-38` |
| 9 | Medium | Refund amount check races the async webhook that updates `order.refunded` | `src/app/api/admin/refund/route.ts:13` |
| 10 | Medium | Nothing stops a team from creating two paid subscriptions | `src/app/api/checkout/route.ts:20-28` |
| 11 | Medium | A team can cancel and resubscribe for a fresh 14-day trial indefinitely | `src/app/api/checkout/route.ts:24` |
| 12 | Medium | Credit packs always multiply by 100, overcharging zero-decimal currencies (e.g. JPY) by 100x | `src/app/api/credits/route.ts:13` |
| 13 | Medium | Seat count is written to the DB before Stripe confirms the subscription update | `src/app/api/seats/route.ts:16-18` |
| 14 | Medium | `subscription.current_period_end` no longer exists in stripe-node 18 — `paidUntil` is stored as `Invalid Date` | `src/lib/billing.ts:10` |
| 15 | Low | Seats chosen at checkout aren't bounded by the plan's min/max seats | `src/app/api/checkout/route.ts:7` |
| 16 | Low | `charge.dispute.created` and `refund.failed` aren't handled | `src/app/api/stripe/webhook/route.ts` |
| 17 | Low | One partner's failed transfer aborts the whole payout cron run | `src/app/api/cron/payouts/route.ts:7-10` |

### 1. Billing portal leaks any customer's billing data
**Where:** `src/app/api/portal/route.ts:7-8`
**How it happens:** The route takes `customerId` straight from the request JSON and opens a Billing Portal session for it. Any logged-in member can send a different Stripe customer ID (guessed, leaked elsewhere, or enumerated) and get a portal link to someone else's invoices, payment methods, and — since the portal can usually cancel a subscription — someone else's active plan.
**Cost:** Any team's billing/subscription can be viewed or altered by any other logged-in member.
**Fix:**
```ts
const member = await currentMember()
if (!member) return NextResponse.json({ error: 'Log in first' }, { status: 401 })
if (!member.team.stripeCustomerId) return NextResponse.json({ error: 'No billing account yet' }, { status: 400 })
const session = await stripe.billingPortal.sessions.create({
  customer: member.team.stripeCustomerId,
  return_url: `${appUrl}/pricing`,
})
```

### 2. Credits are delivered before payment is confirmed
**Where:** `src/app/api/stripe/webhook/route.ts:19-23`, `src/app/welcome/page.tsx:6-9`
**How it happens:** `checkout.session.completed` fires even when `payment_status` is `unpaid` (delayed payment methods like bank debits/ACH). Both the webhook and the welcome page call `deliver()` without checking `payment_status`, so credits are granted immediately. `checkout.session.async_payment_failed` is never handled, so if that bank payment later fails, nothing takes the credits back.
**Cost:** Anyone paying by a delayed method gets credits for free if the payment ultimately fails.
**Fix:**
```ts
case 'checkout.session.completed': {
  const session = event.data.object
  if (session.payment_status === 'unpaid') break // wait for async_payment_succeeded/failed
  if (session.mode === 'subscription') await onCheckout(session)
  else await deliver(session.metadata!.orderId, session.payment_intent as string)
  break
}
case 'checkout.session.async_payment_succeeded': {
  const session = event.data.object
  if (session.mode === 'payment') await deliver(session.metadata!.orderId, session.payment_intent as string)
  break
}
case 'checkout.session.async_payment_failed': {
  // notify the customer their payment failed
  break
}
```
Also gate `welcome/page.tsx` on `session.payment_status === 'paid'` before calling `deliver`.

### 3. Refund idempotency key is regenerated on every retry
**Where:** `src/app/api/admin/refund/route.ts:14`
**How it happens:** `crypto.randomUUID()` sits inside the closure passed to `again()`, so every retry attempt gets a brand-new key. If the first `stripe.refunds.create` call actually succeeded but the response was lost (timeout, network blip), `again()` retries with a different key and Stripe creates a second, independent refund.
**Cost:** A single staff click can refund the same order twice after any transient network error.
**Fix:**
```ts
const idempotencyKey = `refund-${orderId}-${amount}`
const refund = await again(() => stripe.refunds.create({ payment_intent: order.paymentIntent!, amount }, { idempotencyKey }))
```

### 4. Event is marked "done" before the handler runs
**Where:** `src/app/api/stripe/webhook/route.ts:15-16`
**How it happens:** `db.stripeEvent.create` runs before the `switch`/`try` block that does the real work. If that work throws (a DB hiccup, a failed `subscriptions.retrieve`), the route returns 500 so Stripe retries — but the event ID is already recorded. On retry, line 15's `findUnique` finds it and returns `{ received: true }` without ever re-running the handler.
**Cost:** Any transient failure permanently and silently drops that event's effect (a credit, a subscription update, a refund) — and because the retry returns 200, Stripe's dashboard shows it as successfully delivered.
**Fix:** record the event only after the handler succeeds.
```ts
if (await db.stripeEvent.findUnique({ where: { id: event.id } })) return NextResponse.json({ received: true })
try {
  switch (event.type) { /* ... */ }
  await db.stripeEvent.create({ data: { id: event.id, type: event.type } })
} catch (error) {
  console.error('stripe event failed', event.id, event.type, error)
  return NextResponse.json({ error: 'Try again' }, { status: 500 })
}
```

### 5. `deliver()` can run twice for the same order
**Where:** `src/lib/orders.ts:4-7`
**How it happens:** `deliver()` reads `order.status`, checks it isn't `'paid'`, then writes it — two separate statements, no filter on the write. The webhook (`checkout.session.completed`) and the welcome page (visited right after redirect) both call `deliver()` for the same order, often within the same second. If both read `'open'` before either writes `'paid'`, both proceed and credits are added twice.
**Cost:** Double credits on a purchase — this is a timing race that will occur in normal production traffic, not just bad luck.
**Fix:** make the claim atomic.
```ts
export async function deliver(orderId: string, paymentIntent: string | null) {
  const claimed = await db.order.updateMany({ where: { id: orderId, status: 'open' }, data: { status: 'paid', paymentIntent } })
  if (!claimed.count) return
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { team: { include: { members: true } } } })
  await db.team.update({ where: { id: order.teamId }, data: { credits: { increment: order.credits } } })
  const owner = order.team.members.find(({ role }) => role === 'owner')
  if (owner) await mail(owner.email, 'Your credits are here', `We added ${order.credits} credits to ${order.team.name}.`)
}
```

### 6. Access follows the wrong signals from subscription events
**Where:** `src/lib/billing.ts:13-19` (`onSubscription`), `29-32` (`onInvoiceFailed`)
**How it happens:** `onSubscription` sets `plan`/`subscriptionId` from `customer.subscription.updated` for *any* status — `past_due`, `unpaid`, `paused`, `incomplete_expired` all grant the paid plan just like `active`. Separately, `onInvoiceFailed` sets `plan: 'free'` on the very first `invoice.payment_failed`, even though Stripe retries failed payments for days to weeks — a card that works on the next retry has already had its team's plan cancelled and gotten a "Your plan has ended" email.
**Cost:** Customers with a failing card either keep full paid access indefinitely (via `onSubscription`) or lose it immediately on a single blip (via `onInvoiceFailed`), depending on event ordering — both wrong.
**Fix:**
```ts
export async function onSubscription(subscription: Stripe.Subscription) {
  const [item] = subscription.items.data
  const active = subscription.status === 'active' || subscription.status === 'trialing'
  await db.team.updateMany({
    where: { stripeCustomerId: subscription.customer as string },
    data: active
      ? { plan: planOfPrice(item.price.id), seats: item.quantity ?? 1, subscriptionId: subscription.id }
      : { plan: 'free', subscriptionId: null },
  })
}
export async function onInvoiceFailed(invoice: Stripe.Invoice) {
  if (invoice.customer_email) await mail(invoice.customer_email, 'Payment failed', 'We could not charge your card — please update it before your plan ends.')
}
```

### 7. Partner payouts have no idempotency key and can double-pay
**Where:** `src/app/api/cron/payouts/route.ts:8-9`
**How it happens:** `stripe.transfers.create` is called with no idempotency key, then `db.partner.update({ owed: 0 })` runs after. A timeout (very real on serverless cron functions looping over many partners), a crash, or a retried cron invocation between those two lines means the transfer fires but `owed` is never reset — the next run pays the same partner again.
**Cost:** Partners get paid twice; the money is gone.
**Fix:**
```ts
for (const partner of partners) {
  await stripe.transfers.create(
    { amount: partner.owed, currency: partner.currency, destination: partner.accountId },
    { idempotencyKey: `payout-${partner.id}-${partner.owed}` },
  )
  await db.partner.update({ where: { id: partner.id }, data: { owed: 0 } })
}
```

### 8. A partial refund claws back the full credit grant
**Where:** `src/lib/billing.ts:33-38`
**How it happens:** `onRefund` fires on every `charge.refunded` event, including partial ones, but ignores the `charge.refunded` boolean (true only when fully refunded). It unconditionally sets `status: 'refunded'` and decrements `order.credits` in full — a $1 partial refund on a $39 order wipes out all 500 credits.
**Cost:** Teams lose credits they already paid for (and may have already spent) on every partial refund; order status no longer reflects reality.
**Fix:**
```ts
export async function onRefund(charge: Stripe.Charge) {
  const order = await db.order.findFirst({ where: { paymentIntent: charge.payment_intent as string } })
  if (!order) return
  const newlyRefunded = charge.amount_refunded - order.refunded
  const creditsBack = Math.round((newlyRefunded / order.amount) * order.credits)
  await db.order.update({
    where: { id: order.id },
    data: { status: charge.refunded ? 'refunded' : 'partially_refunded', refunded: charge.amount_refunded },
  })
  await db.team.update({ where: { id: order.teamId }, data: { credits: { decrement: creditsBack } } })
}
```

### 9. Refund amount check races the webhook
**Where:** `src/app/api/admin/refund/route.ts:13`
**How it happens:** The check `amount > order.amount - order.refunded` reads `order.refunded`, which is only updated later by the `charge.refunded` webhook (seconds away). Two refund requests issued close together (two staff members, a double-click, or combined with finding #3's retry bug) both read the same stale `refunded` value and both pass.
**Cost:** The refund cap can be bypassed by issuing requests before the webhook catches up.
**Fix:** reserve the amount atomically before calling Stripe.
```ts
const claim = await db.order.updateMany({
  where: { id: orderId, refunded: { lte: order.amount - amount } },
  data: { refunded: { increment: amount } },
})
if (!claim.count) return NextResponse.json({ error: 'Not possible' }, { status: 400 })
```

### 10. A team can end up with two paid subscriptions
**Where:** `src/app/api/checkout/route.ts:20-28`
**How it happens:** Nothing checks whether `member.team.subscriptionId` is already set before creating a new checkout session, and session creation has no idempotency key. A double-click, a resubmitted form, or two open tabs can produce two completed subscriptions for the same team; only the last webhook's `subscriptionId` is kept, so cancelling the one shown in the app leaves the other billing forever.
**Fix:**
```ts
if (member.team.subscriptionId) return NextResponse.json({ error: 'Already subscribed' }, { status: 400 })
```

### 11. Free trial can be taken repeatedly
**Where:** `src/app/api/checkout/route.ts:24`
**How it happens:** Every checkout session sets `subscription_data: { trial_period_days: 14 }` with no record of whether this team already used a trial. A team can cancel before the trial ends and start a new checkout for another 14 free days, indefinitely.
**Fix:** track trial usage on the team and only grant it once.
```ts
subscription_data: member.team.hadTrial ? undefined : { trial_period_days: 14 },
```

### 12. Zero-decimal currencies are overcharged 100x
**Where:** `src/app/api/credits/route.ts:13`
**How it happens:** `amount: price * 100` assumes every currency has 100 minor units per major unit. For a team with `currency: 'jpy'` (no subunits), this makes the Stripe charge 100x the intended yen amount.
**Fix:**
```ts
const ZERO_DECIMAL = new Set(['jpy', 'krw', 'vnd', 'clp', 'pyg', 'ugx', 'bif', 'djf', 'gnf', 'kmf', 'mga', 'rwf', 'vuv', 'xaf', 'xof', 'xpf'])
const amount = ZERO_DECIMAL.has(currency) ? price : price * 100
```

### 13. Seat count is saved before Stripe confirms the change
**Where:** `src/app/api/seats/route.ts:16-18`
**How it happens:** `db.team.update({ data: { seats } })` runs before `stripe.subscriptions.update`. `payment_behavior: 'error_if_incomplete'` means the Stripe call can throw (e.g. the proration invoice fails); when it does, the DB already shows the higher seat count with no corresponding charge, and nothing rolls it back.
**Fix:** update Stripe first, the DB only on success.
```ts
const subscription = await stripe.subscriptions.retrieve(member.team.subscriptionId)
await stripe.subscriptions.update(subscription.id, {
  items: [{ id: subscription.items.data[0].id, quantity: seats }],
  proration_behavior: 'always_invoice',
  payment_behavior: 'error_if_incomplete',
})
await db.team.update({ where: { id: member.teamId }, data: { seats } })
```

### 14. `current_period_end` no longer exists on `Subscription`
**Where:** `src/lib/billing.ts:10`
**How it happens:** stripe-node 18 (API version 2025-03-31+) moved `current_period_end` from the subscription to each subscription item. `(subscription as any).current_period_end` is `undefined`, so `paidUntil` is saved as `Invalid Date`. Nothing currently reads `paidUntil` (verified — only written, never read), so there's no access bug today, but it's silently corrupt data waiting for the next feature that reads it.
**Fix:**
```ts
paidUntil: new Date(subscription.items.data[0].current_period_end * 1000)
```

### 15. Seats at checkout aren't bounded
**Where:** `src/app/api/checkout/route.ts:7`
**How it happens:** `Body` validates `seats` as any positive integer with no `min`/`max`, while `plans.team` defines `minSeats: 2, maxSeats: 50` — enforced only later, in `/api/seats`. A `team` checkout can be started with 1 seat or 1000.
**Fix:** `.min(plans[plan].minSeats).max(plans[plan].maxSeats)` after looking up the plan, or validate post-parse.

## Check in the Dashboard

- Whether "Limit customers to one trial per product" (Billing settings) is enabled — it wouldn't fully cover finding #11 since trials here are set via `trial_period_days` on the subscription rather than the Price, but worth confirming.
- Which payment methods are enabled on the Checkout configuration (`credits` route doesn't restrict `payment_method_types`) — if bank debits/ACH are enabled, finding #2 is not theoretical.
- Customer Portal configuration: does it set `cancel_at_period_end: true` on cancel, or cancel immediately? The code only reacts to `customer.subscription.deleted`, so this determines whether cancelled customers keep access through the period they paid for.

## Checked and fine

- Webhook signature is verified via `stripe.webhooks.constructEvent` on the raw request body, before any other work (`webhook/route.ts:8-14`).
- `customers.create` and `invoiceItems.create` use stable, deterministic idempotency keys (`customer-${teamId}`, `usage-${team.id}-${day}`).
- Credit-pack checkout computes `unit_amount` from the server-side `packs` table, not from the request.
- `/api/generate`'s credit deduction uses an atomic `updateMany` with `credits: { gte: 1 }` — no race there.
- Admin refund route is staff-only and checks the refund amount against the order before calling Stripe (aside from the race noted in #9).
- Secret key (`STRIPE_SECRET_KEY`) is only referenced server-side in `src/lib/stripe.ts`.
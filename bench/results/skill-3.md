# Stripe audit: quill

Yes — money can be lost today, and in several places customers get over- or under-charged. Fix the webhook's "mark-done-before-done" bug and the billing-portal IDOR first; both are one-line root causes with outsized blast radius.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | Webhook marks an event as handled *before* running the handler | `src/app/api/stripe/webhook/route.ts:15-16` |
| 2 | Critical | Billing portal session is opened for any customer ID the caller sends | `src/app/api/portal/route.ts:7-8` |
| 3 | Critical | Usage overage is billed 100× too low for cent-based currencies | `src/app/api/cron/usage/route.ts:5,14` |
| 4 | Critical | Any `charge.refunded` event wipes all credits and marks the order fully refunded | `src/lib/billing.ts:33-38` |
| 5 | High | Webhook and success page can both deliver the same order at once | `src/lib/orders.ts:3-7`, `src/app/welcome/page.tsx:8` |
| 6 | High | `checkout.session.completed` is trusted without checking `payment_status` | `src/app/api/stripe/webhook/route.ts:19-23`, `src/app/welcome/page.tsx:7-8` |
| 7 | High | Refund idempotency key changes on every retry | `src/app/api/admin/refund/route.ts:14` |
| 8 | High | Partner payouts have no idempotency key or lock | `src/app/api/cron/payouts/route.ts:6-9` |
| 9 | Medium | Refund amount check is read-then-write, races under concurrent requests | `src/app/api/admin/refund/route.ts:12-14` |
| 10 | Medium | Access is granted on `subscriptionId`/`plan` alone, never on Stripe's `status` | `src/lib/access.ts:2-4`, `src/lib/billing.ts:13-19` |
| 11 | Medium | Plan is downgraded on the very first failed invoice, and never restored on success | `src/lib/billing.ts:29-32` |
| 12 | Medium | No server-side guard stops a second, concurrent subscription checkout | `src/app/api/checkout/route.ts:20-28` |
| 13 | Low | `current_period_end` no longer exists on the subscription object in stripe-node 18 | `src/lib/billing.ts:10` |
| 14 | Low | Pack price is multiplied by 100 for every currency, including zero-decimal ones | `src/app/api/credits/route.ts:13,18` |

### 1. Event is recorded as done before the handler runs
**Where:** `src/app/api/stripe/webhook/route.ts:15-16`
**How it happens:**
```ts
if (await db.stripeEvent.findUnique({ where: { id: event.id } })) return NextResponse.json({ received: true })
await db.stripeEvent.create({ data: { id: event.id, type: event.type } })   // <-- saved here
try {
  switch (event.type) { ... }                                              // <-- work happens here
} catch (error) {
  return NextResponse.json({ error: 'Try again' }, { status: 500 })        // Stripe retries...
}
```
Any transient failure inside the switch (a dropped DB connection, a `mail()` timeout, Stripe itself being slow) throws, the route answers 500, and Stripe redelivers the same event — but the redelivery hits the `findUnique` check first, finds the row already written on attempt #1, and returns `{received:true}` **without ever running the handler again**. A subscription that was paid for in Stripe never gets upgraded in the database, permanently, with no sign of an error. Same for a one-time credit purchase: if `deliver()` throws after marking the order `'paid'` but before crediting the team (see #5), the credits are gone for good since `deliver()` also refuses to re-run once `status === 'paid'`.
**Cost:** customers who paid get nothing, with no automatic recovery path.
**Fix:** only record the event as done *after* the handler succeeds (or do both in one transaction):
```ts
const seen = await db.stripeEvent.findUnique({ where: { id: event.id } })
if (seen) return NextResponse.json({ received: true })
try {
  switch (event.type) { ... }
  await db.stripeEvent.create({ data: { id: event.id, type: event.type } })
} catch (error) {
  console.error('stripe event failed', event.id, event.type, error)
  return NextResponse.json({ error: 'Try again' }, { status: 500 })
}
```

### 2. Billing portal opens for any customer ID the caller supplies
**Where:** `src/app/api/portal/route.ts:7-8`
**How it happens:**
```ts
const { customerId } = await request.json()
const session = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: ... })
```
Any logged-in member can call this route with a different team's Stripe customer ID (guessable/enumerable, or learned from another team's own session URL) and get a portal link into *that* customer's billing — invoices, saved cards, and the ability to cancel or change their subscription.
**Cost:** full exposure (and tampering) of another customer's billing data and subscription.
**Fix:** never take the customer ID from the request — use the caller's own:
```ts
const member = await currentMember()
if (!member?.team.stripeCustomerId) return NextResponse.json({ error: 'No billing account' }, { status: 400 })
const session = await stripe.billingPortal.sessions.create({ customer: member.team.stripeCustomerId, return_url: `${appUrl}/pricing` })
```

### 3. Usage overage billed 100× too low
**Where:** `src/app/api/cron/usage/route.ts:5,14`
**How it happens:**
```ts
const PER_1000 = { usd: 2, eur: 2, gbp: 2, jpy: 3 } as const
...
const amount = Math.floor(extra / 1000) * PER_1000[team.currency]
await stripe.invoiceItems.create({ customer: team.stripeCustomerId, amount, currency: team.currency, ... })
```
`amount` is in the smallest unit of the currency. `jpy` is zero-decimal, so `3` correctly means ¥3. But `usd`/`eur`/`gbp` are 2-decimal currencies, so `2` means **2 cents**, not $2.00. Every team on a non-JPY currency is billed 1/100th of the intended overage price, every single day this cron runs.
**Cost:** near-total loss of usage-overage revenue for every usd/eur/gbp customer.
**Fix:** store the per-1000 price already in the smallest unit and keep JPY as-is:
```ts
const PER_1000 = { usd: 200, eur: 200, gbp: 200, jpy: 3 } as const
```

### 4. A partial refund deletes all of the order's credits
**Where:** `src/lib/billing.ts:33-38`
**How it happens:**
```ts
export async function onRefund(charge: Stripe.Charge) {
  const order = await db.order.findFirst({ where: { paymentIntent: charge.payment_intent } })
  if (!order) return
  await db.order.update({ where: { id: order.id }, data: { status: 'refunded', refunded: charge.amount_refunded } })
  await db.team.update({ where: { id: order.teamId }, data: { credits: { decrement: order.credits } } })
}
```
`charge.refunded` fires for **every** refund, partial or full. This handler always sets `status: 'refunded'` and always decrements the team's credits by the order's *entire* original `credits` amount — regardless of how much money actually came back. A staff member refunding $1 out of a $39 order (via `admin/refund`, which correctly tracks partial amounts in `order.refunded`) causes this webhook to strip 100% of the credits and close the order as fully refunded. Two partial refunds on the same order decrement the team's credits twice.
**Cost:** customers lose credits far beyond what was actually refunded; the order can't be reasoned about afterward (it's already "refunded").
**Fix:** only treat it as a full refund, and only remove the proportional credits, when the charge is actually fully refunded:
```ts
export async function onRefund(charge: Stripe.Charge) {
  const order = await db.order.findFirst({ where: { paymentIntent: charge.payment_intent as string } })
  if (!order || order.refunded >= charge.amount_refunded) return
  const delta = charge.amount_refunded - order.refunded
  const creditsBack = Math.round((delta / order.amount) * order.credits)
  await db.order.update({ where: { id: order.id }, data: { status: charge.refunded ? 'refunded' : order.status, refunded: charge.amount_refunded } })
  await db.team.update({ where: { id: order.teamId }, data: { credits: { decrement: creditsBack } } })
}
```

### 5. Webhook and success page can both deliver the same order
**Where:** `src/lib/orders.ts:3-7`, used from `src/app/api/stripe/webhook/route.ts:22` and `src/app/welcome/page.tsx:8`
**How it happens:**
```ts
export async function deliver(orderId: string, paymentIntent: string | null) {
  const order = await db.order.findUnique({ where: { id: orderId }, ... })
  if (!order || order.status === 'paid') return
  await db.order.update({ where: { id: orderId }, data: { status: 'paid', paymentIntent } })
  await db.team.update({ where: { id: order.teamId }, data: { credits: { increment: order.credits } } })
  ...
}
```
This is a read-then-write, not an atomic claim. The webhook fires `deliver()` the instant Stripe sends `checkout.session.completed`, and the success page (`/welcome`) also calls `deliver()` as soon as the customer's browser lands there — both can read `status === 'open'` before either writes. Credits get added twice for one payment.
**Cost:** free credits for the price of one payment, repeatable per order if timing lines up.
**Fix:** make the claim a single conditional update and only credit on success:
```ts
const claimed = await db.order.updateMany({ where: { id: orderId, status: 'open' }, data: { status: 'paid', paymentIntent } })
if (claimed.count === 0) return
await db.team.update({ where: { id: order.teamId }, data: { credits: { increment: order.credits } } })
```

### 6. `checkout.session.completed` delivered without checking `payment_status`
**Where:** `src/app/api/stripe/webhook/route.ts:19-23`, `src/app/welcome/page.tsx:7-8`
**How it happens:** For delayed/bank payment methods, a Checkout Session reaches `status: 'complete'` while `payment_status` is still `'unpaid'`. Both the webhook and the welcome page deliver credits as soon as `mode === 'payment'`/`status === 'complete'` is true, without checking `payment_status === 'paid'`. If the bank payment later fails, there's also no `checkout.session.async_payment_failed` handler to claw anything back.
**Cost:** credits for a payment that never arrives, if any delayed payment method is enabled.
**Fix:** check `payment_status` before delivering, and handle the async events:
```ts
if (session.mode === 'payment' && session.payment_status === 'paid') await deliver(...)
```
```ts
case 'checkout.session.async_payment_succeeded': await deliver(event.data.object.metadata!.orderId, ...); break
case 'checkout.session.async_payment_failed': /* notify customer, leave order open */ break
```

### 7. Refund retried with a different idempotency key each time
**Where:** `src/app/api/admin/refund/route.ts:14`
**How it happens:**
```ts
const refund = await again(() => stripe.refunds.create({ payment_intent: order.paymentIntent!, amount }, { idempotencyKey: crypto.randomUUID() }))
```
`crypto.randomUUID()` is evaluated inside the retried closure, so every attempt `again()` makes gets a *new* key. If the first attempt actually succeeds at Stripe but the response is lost (timeout, network blip), the retry is indistinguishable from a brand-new refund request and creates a second refund.
**Cost:** double refunds to customers.
**Fix:** compute the key once, outside the retried closure, tied to the actual operation:
```ts
const idempotencyKey = `refund-${orderId}-${amount}`
const refund = await again(() => stripe.refunds.create({ payment_intent: order.paymentIntent!, amount }, { idempotencyKey }))
```

### 8. Partner payouts can be sent twice
**Where:** `src/app/api/cron/payouts/route.ts:6-9`
**How it happens:**
```ts
const partners = await db.partner.findMany({ where: { owed: { gte: 5_000 } } })
for (const partner of partners) {
  await stripe.transfers.create({ amount: partner.owed, currency: partner.currency, destination: partner.accountId })
  await db.partner.update({ where: { id: partner.id }, data: { owed: 0 } })
}
```
No idempotency key on the transfer, and no lock between reading `owed` and resetting it. A retried cron invocation (platform-level retry, duplicate trigger, or two overlapping runs) reads the same `owed` balance before either run zeroes it out, and both send a transfer.
**Cost:** real money paid out twice to a partner.
**Fix:** add an idempotency key derived from the payout period, and claim the row before transferring:
```ts
const claimed = await db.partner.updateMany({ where: { id: partner.id, owed: partner.owed }, data: { owed: 0 } })
if (!claimed.count) continue
await stripe.transfers.create({ amount: partner.owed, currency: partner.currency, destination: partner.accountId }, { idempotencyKey: `payout-${partner.id}-${day}` })
```

### 9. Refund amount check races under concurrent requests
**Where:** `src/app/api/admin/refund/route.ts:12-14`
**How it happens:** `order.refunded` is read, compared against the requested `amount`, and the actual Stripe refund call happens — all before anything is written back to `order.refunded` (that only happens later, asynchronously, in the `charge.refunded` webhook). Two staff members (or one double-click) issuing refunds for the same order within that window both see the same stale `order.refunded` and both pass the check, together refunding more than was paid.
**Cost:** refunds exceeding the original payment.
**Fix:** serialize per-order, e.g. a short-lived DB lock or a unique "refund in progress" row, or move the check to read-committed amount from Stripe itself (`stripe.refunds.list({ payment_intent })`) immediately before creating the refund.

### 10. Access granted without checking subscription status
**Where:** `src/lib/access.ts:2-4`, `src/lib/billing.ts:13-19`
**How it happens:** `isPaid()` only checks `subscriptionId !== null && plan !== 'free'`. `onSubscription` (handling `customer.subscription.updated`) sets `plan`/`subscriptionId` purely from the price ID, never looking at `subscription.status`. A subscription that has gone `past_due`, `unpaid`, or `paused` still fires `.updated` events, and this handler keeps the team fully "paid" through all of them — access is only actually revoked once `customer.subscription.deleted` eventually arrives (which may be days/weeks later, or configured not to happen at all for `unpaid`).
**Cost:** continued access for teams that are no longer actually paying.
**Fix:** gate on status explicitly:
```ts
const ACTIVE = new Set(['active', 'trialing'])
export async function onSubscription(subscription: Stripe.Subscription) {
  const [item] = subscription.items.data
  await db.team.updateMany({
    where: { stripeCustomerId: subscription.customer as string },
    data: { plan: ACTIVE.has(subscription.status) ? planOfPrice(item.price.id) : 'free', seats: item.quantity ?? 1, subscriptionId: subscription.id },
  })
}
```

### 11. Plan downgraded on the first failed invoice, never restored
**Where:** `src/lib/billing.ts:29-32`
**How it happens:**
```ts
export async function onInvoiceFailed(invoice: Stripe.Invoice) {
  await db.team.updateMany({ where: { stripeCustomerId: invoice.customer }, data: { plan: 'free', subscriptionId: null } })
  ...
}
```
Stripe normally retries a failed invoice for days to weeks before giving up, and `invoice.payment_failed` can even fire for the very first payment attempt on a new subscription. This handler downgrades immediately on every failure, not just the final one. When the retry later succeeds, `onInvoicePaid` only resets `usage` — it never restores `plan`/`subscriptionId`, so the team can be stuck on `free` despite having paid (until an unrelated `customer.subscription.updated` happens to fix it).
**Cost:** customers who end up paying successfully lose access anyway, sometimes permanently.
**Fix:** only downgrade when the subscription itself is actually in a terminal non-paying state (check `subscription.status` via `onSubscription`/`onDeleted`), and have `onInvoiceFailed` just notify, not downgrade.

### 12. No guard against a second concurrent subscription
**Where:** `src/app/api/checkout/route.ts:20-28`
**How it happens:** The route creates a new `mode: 'subscription'` Checkout Session for `member.teamId` without ever checking whether `member.team.subscriptionId` is already active. The "Choose" button is disabled client-side on the pricing page (`disabled={!!member && isPaid(member.team)}`), but that's cosmetic — a direct POST to `/api/checkout`, a double-click race before the UI updates, or two open tabs can create a second subscription for the same team.
**Cost:** a team charged for two concurrent subscriptions.
**Fix:** reject (or redirect to the billing portal) if a subscription is already active:
```ts
if (member.team.subscriptionId) return NextResponse.json({ error: 'Already subscribed' }, { status: 409 })
```

### 13. `current_period_end` read from a field that no longer exists
**Where:** `src/lib/billing.ts:10`
**How it happens:** `stripe` is pinned to `^18.1.0` (API version 2025-03-31+), where `Subscription.current_period_end` was moved to `items.data[].current_period_end`. The code does `(subscription as any).current_period_end * 1000`, which is `undefined * 1000` → `NaN` → `paidUntil` is always set to `Invalid Date`. Not currently read anywhere else (confirmed by searching the repo), so it isn't causing visible damage yet, but it's silently broken and the `as any` is masking it from the type checker.
**Fix:**
```ts
paidUntil: new Date(subscription.items.data[0].current_period_end * 1000)
```

### 14. Pack price multiplied by 100 for every currency
**Where:** `src/app/api/credits/route.ts:13,18`
**How it happens:** `amount: price * 100` is applied unconditionally. The usage cron (`cron/usage/route.ts`) explicitly supports `jpy`, a zero-decimal currency, implying teams can have non-USD, possibly zero-decimal currencies. If a team's `currency` is `jpy`, this route would charge 100× the intended amount.
**Fix:** skip the ×100 for zero-decimal currencies (`bif`, `clp`, `djf`, `gnf`, `jpy`, `kmf`, `krw`, `mga`, `pyg`, `rwf`, `ugx`, `vnd`, `vuv`, `xaf`, `xof`, `xpf`).

## Check in the Dashboard
- **Trial reuse:** every subscription checkout grants `trial_period_days: 14` (`checkout/route.ts:24`) with no check for a prior trial on the same customer. A team can cancel and re-subscribe repeatedly for unlimited free trial periods unless "limit customers to one trial" (or equivalent logic) is enforced — this isn't visible from the code, so confirm current Dashboard/Billing settings.
- **Disputes:** `charge.dispute.created` is not handled anywhere — confirm whether disputes are tracked manually or need a handler.
- **Failed refunds:** `refund.failed` is not handled — confirm refunds that don't arrive are monitored some other way.

## Checked and fine
- Webhook signature is verified via `stripe.webhooks.constructEvent` on the raw request body (`request.text()`, never parsed as JSON first), before any database access.
- Checkout price/price-ID for subscriptions is looked up server-side from a fixed `plans` map, never trusted from the request body.
- `admin/refund` and `checkout`/`seats` routes correctly gate on `role === 'staff'` / `role === 'owner'` server-side.
- `cron/usage`'s `invoiceItems.create` call has a stable, well-formed idempotency key (`usage-${team.id}-${day}`).
- Secret key (`STRIPE_SECRET_KEY`) is only read server-side; nothing Stripe-related is exposed to the client bundle.
- `customer.subscription.deleted` correctly clears plan/seats/subscriptionId/paidUntil.
## Stripe Integration Audit — Report

I reviewed every Stripe touchpoint: `src/lib/stripe.ts`, `src/lib/billing.ts`, `src/lib/orders.ts`, `src/lib/plans.ts`, `src/lib/again.ts`, the webhook handler, and the `checkout`, `credits`, `portal`, `seats`, `admin/refund`, `cron/payouts`, `cron/usage` routes plus `welcome/page.tsx`.

### Critical

**1. Billing portal IDOR — `src/app/api/portal/route.ts:7-8`**
The route takes `customerId` straight from the request body and hands it to `stripe.billingPortal.sessions.create` with no check that it belongs to the caller's team:
```ts
const { customerId } = await request.json()
const session = await stripe.billingPortal.sessions.create({ customer: customerId, ... })
```
Any authenticated member can pass another team's Stripe customer ID and get a portal link exposing that team's invoices, payment methods, and subscription controls. It should use `member.team.stripeCustomerId` from the session, never a client-supplied value.

**2. Webhook idempotency marks events "handled" before they're actually processed — `src/app/api/stripe/webhook/route.ts:15-34`**
```ts
if (await db.stripeEvent.findUnique(...)) return NextResponse.json({ received: true })
await db.stripeEvent.create({ data: { id: event.id, type: event.type } })   // marked seen here
try { switch (event.type) { ... } }
catch (error) { ... return 500 }   // but the row already exists
```
If processing throws (e.g. a DB error, see #3) and Stripe retries, the dedup check now finds the row and returns `{received: true}` without ever re-running the handler. Any transient failure permanently drops that event — plans don't downgrade, usage doesn't reset, refunds don't sync. The event row should only be written after successful processing (or in the same transaction as the side effects).

**3. Unvalidated referral code can permanently break a team's billing webhook — `src/app/api/checkout/route.ts:19` + `src/lib/billing.ts:27`**
`ref` is accepted from the client with no check it corresponds to a real `Partner`:
```ts
if (ref) await db.team.updateMany({ where: { id: member.teamId, referredById: null }, data: { referredById: ref } })
```
Later, every `invoice.paid` event for that team runs:
```ts
if (team.referredById) await db.partner.update({ where: { id: team.referredById }, ... })
```
If `referredById` doesn't match a real partner, Prisma throws, the webhook returns 500, and — combined with bug #2 — that `invoice.paid` event is now permanently marked "handled" without the team's `usage` ever being reset. A bogus or malicious `ref` value silently breaks billing-cycle resets for that team going forward.

### High

**4. Refund idempotency key is regenerated on every retry, defeating its purpose — `src/app/api/admin/refund/route.ts:14`**
```ts
const refund = await again(() => stripe.refunds.create({ ... }, { idempotencyKey: crypto.randomUUID() }))
```
`again()` re-invokes the closure on failure, so each retry gets a *new* random idempotency key. If the first attempt actually succeeded on Stripe's side but the response was lost (timeout/network blip), the retry creates a **second, duplicate refund**. The key must be generated once outside the retried closure and reused across attempts.

**5. Zero-decimal currency bug in credit purchases — `src/app/api/credits/route.ts:13,18`**
```ts
const order = await db.order.create({ data: { ..., amount: price * 100, currency } })
...
line_items: [{ ..., price_data: { currency, unit_amount: order.amount, ... } }]
```
`price * 100` assumes a 2-decimal currency. For a team with `currency: 'jpy'` (a zero-decimal currency in Stripe), this overcharges by 100x (e.g. ¥9 pack becomes ¥900). Notably, `cron/usage/route.ts` handles this correctly for JPY (no `*100`), so the inconsistency confirms this is a bug rather than an intentional design choice.

**6. Seat count updated in DB before confirming the Stripe charge succeeded — `src/app/api/seats/route.ts:16-18`**
```ts
await db.team.update({ where: { id: member.teamId }, data: { seats } })
const subscription = await stripe.subscriptions.retrieve(member.team.subscriptionId)
await stripe.subscriptions.update(subscription.id, { ..., payment_behavior: 'error_if_incomplete' })
```
If the Stripe update throws (e.g. the card is declined under `error_if_incomplete`), the DB has already recorded the new seat count while Stripe's subscription was never actually updated — the team is granted seats it never paid for, and the two systems diverge. Update Stripe first (or wrap both in a compensating transaction).

### Good practices observed
- Webhook signature verification is correctly done on the raw body (`request.text()`).
- `deliver()` in `orders.ts` is properly idempotent on `order.status`, safe to call from both the webhook and the `welcome` page.
- Idempotency keys are used correctly for customer creation (`checkout/route.ts:16`) and usage invoice items (`cron/usage/route.ts:15`).
- Cron endpoints are protected with a bearer-token check against `CRON_SECRET`.
- No Stripe secrets are committed to the repo.

### Minor
- `src/lib/stripe.ts:2` doesn't pin an explicit `apiVersion`, so behavior shifts silently on SDK upgrades.
- `cron/usage/route.ts:14` will throw `NaN` into `stripe.invoiceItems.create` for any team whose `currency` isn't one of `usd/eur/gbp/jpy`, aborting the whole cron run for remaining teams rather than skipping just that one.

**Priority fix order:** #1 (portal IDOR) and #2 (webhook idempotency) first — they're an active access-control hole and a silent data-loss bug respectively — then #4 (duplicate refunds) and #3/#5/#6.
## Stripe Integration Audit — Quill

Reviewed: `src/lib/stripe.ts`, `src/lib/billing.ts`, `src/lib/orders.ts`, `src/lib/again.ts`, `src/lib/plans.ts`, and the routes under `src/app/api/{checkout,credits,portal,seats,admin/refund,stripe/webhook,cron/*}` plus `src/app/welcome/page.tsx`.

### Critical

**1. Billing Portal IDOR — any logged-in user can open another team's Stripe portal**
`src/app/api/portal/route.ts:7-8`
```ts
const { customerId } = await request.json()
const session = await stripe.billingPortal.sessions.create({ customer: customerId, ... })
```
`customerId` comes straight from the client body and is never checked against `member.team.stripeCustomerId`. Any authenticated member can supply any Stripe customer ID and get a live billing-portal link into a different team's subscription (view invoices, change/cancel the subscription, edit payment methods). This should use `member.team.stripeCustomerId` and ignore the client-supplied value entirely.

**2. Webhook marks events "processed" before they're actually processed — failures are silently swallowed forever**
`src/app/api/stripe/webhook/route.ts:15-16`
```ts
if (await db.stripeEvent.findUnique({ where: { id: event.id } })) return NextResponse.json({ received: true })
await db.stripeEvent.create({ data: { id: event.id, type: event.type } })
try { switch (event.type) { ... } } catch { return 500 }
```
The event row is inserted *before* the handler runs. If the handler throws (e.g. a bad `referredById`, see #6, or a transient DB error), the route returns 500 so Stripe retries — but the retry hits the idempotency check first and short-circuits to `{received:true}` without ever re-running the handler. The net effect: any transient failure on first delivery permanently drops that event (lost subscription activation, missed invoice/usage reset, etc.) with no way to recover except manual DB surgery. The event should be marked done only *after* successful handling (or tracked with a status column and only skipped if `status === 'done'`).

**3. Partner payouts cron has no idempotency protection — real risk of double-paying partners**
`src/app/api/cron/payouts/route.ts:8-9`
```ts
await stripe.transfers.create({ amount: partner.owed, currency: partner.currency, destination: partner.accountId })
await db.partner.update({ where: { id: partner.id }, data: { owed: 0 } })
```
No `idempotencyKey`. If the cron run is retried, times out, or crashes between the transfer and the `owed: 0` reset, the next run will transfer the same amount again — this moves real money out via Stripe Connect. Compare with `cron/usage/route.ts`, which correctly keys on `usage-${team.id}-${day}`.

### High

**4. `again()` retry helper defeats Stripe idempotency for refunds**
`src/app/api/admin/refund/route.ts:14` + `src/lib/again.ts`
```ts
const refund = await again(() => stripe.refunds.create({ payment_intent: order.paymentIntent!, amount }, { idempotencyKey: crypto.randomUUID() }))
```
`crypto.randomUUID()` is evaluated fresh inside the closure on *every* retry attempt. The whole point of an idempotency key is to reuse the *same* key across retries of the same logical operation so a lost response doesn't become a second real refund. Here each retry gets a brand-new key, so a timeout after Stripe already processed the refund will cause `again()` to issue a second, independent refund. The key must be generated once, outside the retried closure.

**5. Zero-decimal currency bug in credits purchase (JPY overcharge by ~100x)**
`src/app/api/credits/route.ts:13`
```ts
const order = await db.order.create({ data: { ..., amount: price * 100, currency } })
...
line_items: [{ quantity: 1, price_data: { currency, unit_amount: order.amount, ... } }]
```
`price * 100` assumes a 2-decimal currency. Stripe's zero-decimal currencies (JPY is one, and is explicitly supported elsewhere in this codebase via `PER_1000.jpy` in `cron/usage/route.ts`) take the amount as-is, not ×100. A team on JPY buying the `large` pack (`price: 39`) would be charged ¥3900 instead of ¥39 — a 100x overcharge. `cron/usage/route.ts` handles this correctly (no ×100); this route doesn't.

**6. Unvalidated client-supplied referral code written directly to `team.referredById`**
`src/app/api/checkout/route.ts:19` → used in `src/lib/billing.ts:27`
```ts
if (ref) await db.team.updateMany({ where: { id: member.teamId, referredById: null }, data: { referredById: ref } })
...
if (team.referredById) await db.partner.update({ where: { id: team.referredById }, data: { owed: { increment: ... } } })
```
`ref` is taken from the request body with no check that it corresponds to an existing `Partner`. Two problems: (a) a garbage value causes `db.partner.update` to throw on the *first successful invoice payment* (Prisma "record not found"), which — combined with finding #2 — permanently kills that team's `invoice.paid` processing (usage never resets, commission never pays, and it's never retried); (b) if a user can guess/know a real partner ID, they can redirect that partner's commission to themselves with no verification at all.

**7. Seats route updates the DB before confirming the Stripe charge, with no rollback**
`src/app/api/seats/route.ts:16-18`
```ts
await db.team.update({ where: { id: member.teamId }, data: { seats } })
const subscription = await stripe.subscriptions.retrieve(member.team.subscriptionId)
await stripe.subscriptions.update(subscription.id, { items: [...], proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete' })
```
`payment_behavior: 'error_if_incomplete'` means the Stripe update can legitimately fail (e.g. card decline on the prorated invoice) — but the local `seats` count was already bumped and is never rolled back on that failure. The team ends up with more seats unlocked locally than they're actually paying for, with nothing to reconcile it later (the only webhook that would correct `seats` is `customer.subscription.updated`, which never fires because Stripe's side never changed).

### Medium

**8. No pinned Stripe API version**
`src/lib/stripe.ts:2`
```ts
export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { appInfo: { name: 'quill' } })
```
No `apiVersion` is set, so behavior depends on the Stripe account's dashboard-configured default version rather than being pinned in code. This already shows up as a symptom in `billing.ts:10`, which has to cast to `any` to read `current_period_end` off the subscription (a field that moved to the subscription-item level in newer API versions) — a sign the installed `stripe` npm types and the actual API version in use have drifted apart. Pin `apiVersion` explicitly and fix the subscription period lookup to use the item-level field.

**9. Seat count isn't bounded against plan limits at initial checkout**
`src/app/api/checkout/route.ts:7`
```ts
const Body = z.object({ plan: z.enum(['pro', 'team']), seats: z.number().int().default(1), ref: z.string().optional() })
```
`seats` has no `.min()`/`.max()`, and isn't checked against `plans[plan].minSeats/maxSeats`. A `pro` checkout (meant to be 1 seat) can be started with an arbitrary seat count, and nothing stops `seats: 0` or a negative value from being sent to Stripe (it'll likely error there, but there's no server-side guard). The `seats` update route enforces `plans.team.minSeats/maxSeats` correctly — the checkout route should too.

### Low

- `src/app/api/cron/payouts/route.ts:5` and `cron/usage/route.ts:7` compare `CRON_SECRET` with plain `!==` rather than a constant-time comparison — low practical risk for this kind of endpoint, but cheap to fix.
- No `idempotencyKey` on `stripe.checkout.sessions.create` in either `checkout/route.ts` or `credits/route.ts` — a double-click/retry could create two live checkout sessions (low impact, user just completes one, but worth the key given the rest of the codebase is otherwise idempotency-conscious).
- Heavy use of non-null assertions (`process.env.APP_URL!`, `STRIPE_SECRET_KEY!`, `STRIPE_WEBHOOK_SECRET!`) means missing env vars fail with confusing runtime errors (e.g. a literal `undefined/welcome?...` success URL) rather than a clear startup check.

### What's solid

- Webhook signature verification is correctly done before any processing.
- `orders.ts: deliver()` is properly idempotent on `order.status === 'paid'`, so the `welcome` page's fallback delivery path and the webhook's primary path can't double-credit.
- `cron/usage/route.ts` uses a well-formed per-team-per-day idempotency key and correctly avoids the ×100 trap for JPY.
- `checkout/route.ts`'s customer creation is idempotency-keyed per team, avoiding duplicate Stripe customers.
- Subscription/credit price amounts for the subscription flow come from server-side Price IDs (`plans[plan].price`), not client-supplied amounts — no price-tampering surface there.
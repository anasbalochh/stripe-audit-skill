## Stripe Integration Audit — Quill

Reviewed: `src/lib/stripe.ts`, `billing.ts`, `orders.ts`, `plans.ts`, `access.ts`, `again.ts`, and the API routes under `checkout`, `portal`, `seats`, `credits`, `admin/refund`, `cron/payouts`, `cron/usage`, `stripe/webhook`, plus `welcome/page.tsx` and the Prisma schema.

### Critical

**1. Billing-portal IDOR — `src/app/api/portal/route.ts:7-8`**
The route takes `customerId` straight from the request body and passes it to `stripe.billingPortal.sessions.create`. It never checks that this customer belongs to the caller's team (`member.team.stripeCustomerId` is right there and unused). Any logged-in member can pass an arbitrary Stripe customer ID and get a portal link into **another team's** billing — payment methods, invoices, subscription cancellation. Fix: ignore the body param and use `member.team.stripeCustomerId`.

**2. Partner payouts cron has no idempotency and a non-atomic payout/reset — `src/app/api/cron/payouts/route.ts:8-9`**
`stripe.transfers.create` is called with no `idempotencyKey`, unlike every other money-moving call in this codebase (`invoiceItems.create`, `refunds.create` both use one). If this cron is retried (timeout, platform re-invoke, overlapping schedule), partners get paid twice for the same `owed` balance. It's also read-then-reset rather than atomic/transactional — a second concurrent run can read the same `owed` amount before the first run zeroes it. This is the highest-risk item since it moves real money out via Connect transfers.

### High

**3. Webhook dedup record is written before the handler runs, so any transient failure permanently drops the event — `src/app/api/stripe/webhook/route.ts:15-34`**
The `StripeEvent` row is created (line 16) *before* the `switch` runs. If the handler throws afterward, the route returns 500 so Stripe retries — but on retry, `findUnique` now finds the row already there and the handler short-circuits with `{received: true}` without ever executing. Net effect: the retry mechanism is defeated by the dedup mechanism. One bad event (e.g. a Prisma error, see #4/#5) is silently dropped forever instead of being retried. Dedup should be written only after successful processing (or use a transaction/status column).

**4. Unvalidated referral code can crash `invoice.paid` processing — `src/app/api/checkout/route.ts:19`, `src/lib/billing.ts:23-28`**
`ref` from the checkout request body is written straight to `team.referredById` with no check that it's a real `Partner.id`. Later, `onInvoicePaid` does `db.partner.update({ where: { id: team.referredById }, ... })` — if the id doesn't exist, Prisma throws (`P2025`), the webhook returns 500, and per #3 that `invoice.paid` event is then lost forever (usage already got reset to 0 before the throw, but the event is marked "seen"). A bogus `ref` value (accidental or malicious) breaks that team's future invoice processing.

**5. `current_period_end` cast to `any` is likely broken on the installed Stripe SDK — `src/lib/billing.ts:10`**
`package.json` pins `stripe: ^18.1.0`. Recent Stripe API versions moved `current_period_end`/`current_period_start` off the top-level `Subscription` object onto each `SubscriptionItem`; the `(subscription as any).current_period_end` cast is a strong signal this was already fighting a type error. If the field is actually `undefined` here, `paidUntil` becomes `new Date(NaN)`, which Prisma will reject when writing to the `DateTime` column — throwing inside `onCheckout`, which (combined with #3) means a brand-new paying subscription may never get activated (plan/seats/subscriptionId never persisted) and the webhook won't retry successfully. Worth verifying directly against the SDK's `Subscription` type and pulling the period end from `subscription.items.data[0]` instead.

### Medium

**6. Admin refund endpoint allows double-refunding past the charge amount — `src/app/api/admin/refund/route.ts:13-14`**
The check `amount > order.amount - order.refunded` reads `order.refunded`, which is only updated by the `charge.refunded` webhook landing later. Two refund requests issued before that webhook lands can each pass the check and together exceed the order amount. The `idempotencyKey: crypto.randomUUID()` on the Stripe call makes each call *distinct*, so it doesn't protect against this — it only prevents accidental retries of the *same* request.

**7. Checkout doesn't enforce per-plan seat limits — `src/app/api/checkout/route.ts:7`**
`plans.pro` has `minSeats: 1, maxSeats: 1` and `plans.team` has `minSeats: 2, maxSeats: 50`, and `/api/seats` enforces these — but the initial `/api/checkout` body schema only validates `seats` as `z.number().int().default(1)` with no bound tied to the chosen plan. A buyer can start a `pro` subscription with `seats: 50`, creating state inconsistent with the plan's intended semantics.

### Low

**8. `onRefund` can drive team credits negative — `src/lib/billing.ts:33-37`**
`credits: { decrement: order.credits }` has no floor; if credits were already partially spent before a refund is processed, the team's balance goes negative with no handling.

**9. Cron auth uses non-constant-time comparison — `cron/payouts/route.ts:5`, `cron/usage/route.ts:7`**
`!== \`Bearer ${CRON_SECRET}\`` is a plain string compare, inconsistent with `session.ts`'s correct use of `timingSafeEqual` for the session cookie. Low severity given it's a server-to-server secret, but worth matching the existing pattern.

**10. Unknown price IDs silently default to `'pro'` — `src/lib/plans.ts:9`**
`planOfPrice` only checks `=== plans.team.price`; anything else (a manually changed price in the Stripe dashboard, a coupon line, a future price) is treated as `'pro'` rather than flagged/rejected.

### What's solid
Webhook signature verification, idempotency keys on customer creation / usage invoice items / refunds, the retry helper (`again`), constant-time session-cookie comparison, and the `welcome` page's fallback-fulfillment path (guarded by `order.status === 'paid'`) are all implemented correctly.
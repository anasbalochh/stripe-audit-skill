# Stripe audit: quill

Money can be lost today in several independent ways — the worst is that daily usage overage is rebilled in full every day for the rest of the billing cycle, and a payment that never actually clears can still hand out credits. Fix the usage-rebilling bug and the unchecked `payment_status` delivery first; both are hit on ordinary, non-adversarial traffic, not just abuse.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | Usage overage is rebilled every day until the cycle resets | `src/app/api/cron/usage/route.ts:12-15` |
| 2 | Critical | Credits/plan delivered without checking the payment actually cleared | `src/app/api/stripe/webhook/route.ts:19-23` |
| 3 | Critical | A partial refund wipes the customer's entire credit balance | `src/lib/billing.ts:33-38` |
| 4 | Critical | `deliver()` isn't atomic — webhook and success page can double-pay credits | `src/lib/orders.ts:3-10` |
| 5 | High | New subscriptions never activate: `current_period_end` is gone in stripe-node 18, and the failure is never retried | `src/lib/billing.ts:6-12`, `src/app/api/stripe/webhook/route.ts:15-16` |
| 6 | High | Refund retry helper mints a fresh idempotency key on every attempt | `src/app/api/admin/refund/route.ts:14` |
| 7 | High | Billing portal session is created for a client-supplied `customerId` | `src/app/api/portal/route.ts:7-8` |
| 8 | High | `customer.subscription.updated` ignores `status` — past_due/unpaid/paused keep full access | `src/lib/billing.ts:13-18` |
| 9 | High | `invoice.payment_failed` downgrades to free on the very first failed attempt | `src/lib/billing.ts:29-32` |
| 10 | High | Partner payouts cron has no idempotency key and can double-pay on retry | `src/app/api/cron/payouts/route.ts:8-9` |
| 11 | Medium | `price * 100` used for every currency, including zero-decimal ones | `src/app/api/credits/route.ts:12-18` |
| 12 | Medium | Refund cap check reads an `order.refunded` value that only the webhook updates | `src/app/api/admin/refund/route.ts:13` |
| 13 | Medium | Disputes and failed refunds are never handled | `src/app/api/stripe/webhook/route.ts` |
| 14 | Low | Initial checkout doesn't enforce the seat bounds the seat-update route enforces | `src/app/api/checkout/route.ts:7` |
| 15 | Low | No idempotency key on `checkout.session.create`; refund route doesn't scope the order to the staff member's own team | `src/app/api/checkout/route.ts:20`, `src/app/api/admin/refund/route.ts:12` |

### 1. Usage overage is rebilled every day
**Where:** `src/app/api/cron/usage/route.ts:12-15`
**How it happens:** `team.usage` only ever increases (`src/app/api/generate/route.ts:16`) and is only reset to `0` by `onInvoicePaid` once per billing cycle (`src/lib/billing.ts:26`). The cron computes `extra = team.usage - wordLimit(team)` from that running total every day. Day 1: usage crosses the limit by 1,200 words → billed for 1,000. Day 2: no new usage, `extra` is still 1,200 → billed again for the same 1,000. This repeats every day the cron runs until the next `invoice.paid` resets `usage`. The idempotency key `usage-${team.id}-${day}` only blocks the *same day* from double-running; it does nothing to stop day 2, 3, 4… from recharging the same overage.
**Cost:** A team that goes over its limit once in a 30-day cycle can be billed roughly 30x for that single overage.
**Fix:** Track how much has already been billed and only charge the delta, e.g. add `billedUsage` to `Team` and bill `team.usage - team.billedUsage - wordLimit(team)` worth, then set `billedUsage = team.usage` in the same request where the invoice item is created.

### 2. Credits/plan delivered without checking the payment actually cleared
**Where:** `src/app/api/stripe/webhook/route.ts:19-23`
**How it happens:** On `checkout.session.completed`, the payment branch calls `deliver(session.metadata!.orderId, ...)` without ever looking at `session.payment_status`. For delayed-notification payment methods (bank debits, bank transfers, OXXO, etc.) the session completes while `payment_status` is still `unpaid`; the actual result arrives later as `checkout.session.async_payment_succeeded` / `async_payment_failed` — neither of which is handled anywhere in this file. So the order is marked paid and credits are granted immediately, and if the payment later fails, nothing ever claws it back.
**Cost:** Free credits for any payment made through a delayed method that ultimately fails.
**Fix:** `if (session.payment_status !== 'paid') return` before calling `deliver`, and add handlers for `checkout.session.async_payment_succeeded` (deliver) and `async_payment_failed` (mark the order failed / notify the customer). Also check in the Dashboard which payment methods Checkout actually offers.

### 3. A partial refund wipes the entire credit balance
**Where:** `src/lib/billing.ts:33-38`
**How it happens:** `onRefund` is driven by `charge.refunded`, which also fires for partial refunds. The handler always sets `status: 'refunded'` and does `credits: { decrement: order.credits }` — the *full* credit amount of the order — regardless of how much was actually refunded. Staff refunding $5 of a $39 500-credit order removes all 500 credits.
**Cost:** Customers lose credits far out of proportion to the refund; `team.credits` can also go negative.
**Fix:** Use `charge.amount_refunded` to compute a proportional clawback, and only set `status: 'refunded'` when `charge.refunded === true` (fully refunded); otherwise use a `partially_refunded` status.

### 4. `deliver()` isn't atomic — credits can be paid out twice
**Where:** `src/lib/orders.ts:3-10`, called from both `src/app/api/stripe/webhook/route.ts:22` and `src/app/welcome/page.tsx:8`
**How it happens:** `deliver()` does `findUnique` → check `status === 'paid'` → separate `update`. Both the webhook and the `/welcome` success page (which the browser can also be pointed at twice, e.g. two tabs or a refresh race with the webhook) call `deliver()` for the same order. Two concurrent calls can both read `status: 'open'` before either write lands, so both proceed to increment `team.credits`. Separately, if the process crashes between the `order.update({status:'paid'})` and the `team.update({credits: increment})`, the order is permanently marked paid but the credits are never granted (the early-return guard then blocks any future retry).
**Cost:** Double credits for one payment, or a paid order that never delivers anything, with no way to recover it automatically.
**Fix:** Make the transition atomic: `db.order.updateMany({ where: { id: orderId, status: 'open' }, data: { status: 'paid', paymentIntent } })` and only grant credits when `count === 1`; wrap the order update and the credit increment in one `db.$transaction`.

### 5. New subscriptions never actually activate
**Where:** `src/lib/billing.ts:6-12`, `src/app/api/stripe/webhook/route.ts:15-16`
**How it happens:** `stripe` is `18.x` with no explicit `apiVersion`, so it pins its own default (2025-03-31 or later), where `Subscription.current_period_end` no longer exists — it moved to `items.data[].current_period_end`. `onCheckout` reads `(subscription as any).current_period_end`, which is `undefined`; `undefined * 1000` is `NaN`, so `paidUntil` becomes an Invalid Date passed into the same `db.team.update` call that also sets `plan`, `seats`, and `subscriptionId`. That update is one statement, so if the invalid date causes it to fail (Prisma validates `Date` arguments and Postgres timestamps reject `NaN`), *none* of those fields get written — the team stays on `free`. Worse, the webhook route creates the `StripeEvent` row at line 16, **before** the handler in the `try` block at line 17 runs. So when the handler throws and the route returns 500, Stripe's retry of the same event finds the row already present (line 15) and is swallowed with `{received:true}` — the event is never successfully processed, ever.
**Cost:** Every brand-new paid/trial subscription this account creates can silently fail to grant access, permanently.
**Fix:** Read the period end from `subscription.items.data[0].current_period_end`. Separately, only record the `StripeEvent` row *after* the handler succeeds (or write the row and the result inside one transaction) so a failed attempt is retried, not discarded.

### 6. Refund retries can double-refund
**Where:** `src/app/api/admin/refund/route.ts:14`
**How it happens:** `again(() => stripe.refunds.create({...}, { idempotencyKey: crypto.randomUUID() }))` generates the UUID *inside* the retried closure, so every attempt `again()` makes gets a brand-new key. If the first attempt actually succeeds on Stripe's side but the response is lost to a timeout (exactly the case idempotency keys exist for), the retry uses a different key and Stripe treats it as a new refund.
**Cost:** Full double refund of an order on a transient network error.
**Fix:** Generate the key once, outside the retried function: `const idempotencyKey = \`refund-${orderId}-${amount}\`; await again(() => stripe.refunds.create({...}, { idempotencyKey }))`.

### 7. Billing portal session created for any `customerId` the caller sends
**Where:** `src/app/api/portal/route.ts:7-8`
**How it happens:** The route only checks that *someone* is logged in (`currentMember()`), then creates a portal session for whatever `customerId` is in the request body — never checking it belongs to that member's own team. Any logged-in member can pass another team's Stripe customer ID and get a link into that team's invoices, payment methods, and (depending on portal configuration) the ability to cancel their subscription.
**Cost:** Cross-tenant billing data exposure, and potentially unauthorized subscription cancellation for another customer.
**Fix:** `const session = await stripe.billingPortal.sessions.create({ customer: member.team.stripeCustomerId, return_url: ... })` — never take `customerId` from the request.

### 8. Subscription status is never checked, so lapsed subscriptions keep access
**Where:** `src/lib/billing.ts:13-18`
**How it happens:** `onSubscription` (handling `customer.subscription.updated`) sets `plan`/`seats`/`subscriptionId` from the event regardless of `subscription.status`. Only `customer.subscription.deleted` ever downgrades a team to `free`. Stripe moves a subscription through `past_due` → `unpaid` (or `paused`) via `updated` events, not `deleted` — those statuses can persist for the account's full dunning window (and `paused` can persist indefinitely) while the team keeps full paid access.
**Cost:** Free continued access for customers who have stopped paying, for as long as Stripe's dunning/pause configuration allows (check Dashboard).
**Fix:** In `onSubscription`, only write `plan`/`seats` when `['active','trialing'].includes(subscription.status)`; otherwise clear access the same way `onDeleted` does.

### 9. First failed invoice instantly downgrades paying customers
**Where:** `src/lib/billing.ts:29-32`
**How it happens:** `onInvoiceFailed` sets `plan: 'free', subscriptionId: null` on every single `invoice.payment_failed`, even though the subscription itself is still active in Stripe and Smart Retries will keep trying for days/weeks. This event also fires on the very first attempt to convert a trial.
**Cost:** Paying customers lose access over a single transient card decline that would have succeeded on retry the next day.
**Fix:** Don't change `plan`/`subscriptionId` here at all — only react to the subscription actually becoming non-paying via `customer.subscription.updated`'s status (see #8) or `deleted`. Use `invoice.payment_failed` only to notify the customer, which the code already does.

### 10. Partner payouts can be double-paid
**Where:** `src/app/api/cron/payouts/route.ts:8-9`
**How it happens:** `stripe.transfers.create` is called with no idempotency key, then `partner.owed` is zeroed out in a separate statement afterward. If the process crashes or the request times out between the transfer and the DB write (or the cron is triggered twice concurrently), the next run still sees `owed >= 5000` and creates a second transfer for the same amount. A failure partway through the loop (one partner's transfer throwing) also stops every partner after it in that run from being paid.
**Cost:** Real, hard-to-reverse cash sent twice to a connected account.
**Fix:** Add an idempotency key derived from the payout period, e.g. `payout-${partner.id}-${day}`, and zero `owed` with a conditional update (`updateMany where owed = <the value just paid>`) in the same transaction as recording the transfer ID. Wrap each partner in its own try/catch so one failure doesn't block the rest.

### 11. `price * 100` assumes every currency has cents
**Where:** `src/app/api/credits/route.ts:12-18`
**How it happens:** `order.amount = price * 100` and that value is sent as `unit_amount` regardless of `currency`. Zero-decimal currencies (JPY, KRW, etc.) would be charged 100x. I could not find where `team.currency` is ever set away from its `"usd"` default in this codebase, so this may not be reachable today — but the moment it is (onboarding flow not in this slice, a future settings page, or a direct DB edit), every credit purchase in that currency overcharges 100x.
**Cost:** 100x overcharge if/when a non-USD, zero-decimal currency is ever assigned to a team.
**Fix:** Branch on a zero-decimal currency list (Stripe publishes one) before multiplying by 100.

### 12. Refund cap relies on a value only the webhook updates
**Where:** `src/app/api/admin/refund/route.ts:13`
**How it happens:** The check `amount > order.amount - order.refunded` reads `order.refunded`, which is only written by the `charge.refunded` webhook (`src/lib/billing.ts:36`), arriving asynchronously after `stripe.refunds.create` returns. Two refund requests issued close together (two staff members, or a double click before the UI disables) both read the pre-update `order.refunded` and can both pass the check. Stripe's own per-charge refund cap is the real backstop here, so the damage is bounded to "refunded more than intended" rather than unlimited.
**Cost:** Up to one extra, unintended refund per order before Stripe's cap kicks in.
**Fix:** Update `order.refunded` (optimistically, or inside a transaction keyed on the refund call) immediately after `stripe.refunds.create` succeeds, not only via the webhook.

### 13. Disputes and failed refunds are invisible
**Where:** `src/app/api/stripe/webhook/route.ts` (no `charge.dispute.created` or `refund.failed` case)
**How it happens:** When a customer disputes a charge, Stripe debits the funds back immediately; nothing here notices, so the team keeps its credits/access while the business has lost the money. Similarly, if a refund fails to actually land (e.g., closed bank account), nobody is told — the business's own state may already assume it refunded successfully.
**Cost:** Disputed revenue is lost with no record and no reaction (e.g. revoking access); failed refunds go unnoticed.
**Fix:** Add `charge.dispute.created` (flag the order, consider revoking credits/access) and `refund.failed` (alert staff) handlers.

### 14. Initial checkout doesn't enforce the seat limits the update route enforces
**Where:** `src/app/api/checkout/route.ts:7`
**How it happens:** `Body = z.object({ plan: z.enum(['pro','team']), seats: z.number().int().default(1), ... })` has no `.min()`/`.max()`, unlike `src/app/api/seats/route.ts:7` which bounds seats to `plans[plan].minSeats`/`maxSeats`. A checkout can be created with `plan: 'team', seats: 1` (below the 2-seat minimum) or a huge/zero seat count.
**Cost:** Mostly a business-policy bypass (team's minimum seat floor), not a direct loss; zero/negative quantities would likely just be rejected by Stripe's API.
**Fix:** Reuse the same `minSeats`/`maxSeats` bounds in the checkout route's schema.

### 15. Minor hardening
**Where:** `src/app/api/checkout/route.ts:20`, `src/app/api/credits/route.ts:14`, `src/app/api/admin/refund/route.ts:12`
- Neither `checkout.session.create` call has an idempotency key; a double-submit creates a duplicate `Order` row (harmless clutter, not a charge issue, since the session itself doesn't move money).
- The refund route checks `role === 'staff'` but never confirms the order belongs to that staff member's own team — fine if `staff` is a trusted internal-only role (it's not settable from any route in this codebase), but worth scoping if that assumption ever changes.

## Check in the Dashboard

- **Checkout → "Limit subscriptions to one free trial per customer"** — not visible in code; if off, a team can cancel and re-subscribe through `src/app/api/checkout/route.ts` to get the 14-day trial repeatedly.
- **Which payment methods are enabled for Checkout** — determines how exposed finding #2 actually is; disabling delayed-notification methods (bank debits/transfers) would remove most of the risk even before the code fix.
- **Dunning / Smart Retries schedule and auto-cancel settings** — determines how long finding #8's access-left-open window actually stays open in practice.
- **Customer Portal configuration** — what a customer session is allowed to do (cancel, update payment method, view invoices) sets the actual blast radius of finding #7.
- **Webhook endpoint's configured API version** (Developers → Webhooks → your endpoint) — the *shape* of delivered events follows this setting, not the library version; worth confirming it's consistent with what `stripe-node` 18 expects, given finding #5.

## Checked and fine

- Webhook signature is verified first, on the raw request body (`request.text()`), via `stripe.webhooks.constructEvent` — `src/app/api/stripe/webhook/route.ts:8-14`.
- Handler failures return a non-2xx status (`500`) rather than swallowing errors — `webhook/route.ts:31-34` (the ordering bug in finding #5 is about *when* the event is marked done, not whether failures are reported).
- `customer.create` uses a stable, per-team idempotency key (`customer-${member.teamId}`), so retries don't create duplicate Stripe customers — `checkout/route.ts:16`.
- `invoiceItems.create` in the usage cron uses a per-team-per-day idempotency key, which correctly prevents the *same day's* cron from double-billing if it's accidentally run twice — `cron/usage/route.ts:15` (separate from the cross-day rebilling bug in finding #1).
- Both cron routes require a bearer `CRON_SECRET` before doing anything — `cron/payouts/route.ts:5`, `cron/usage/route.ts:7`.
- `/welcome` re-fetches the Checkout Session from Stripe rather than trusting query-string data, and the webhook independently covers delivery if the customer never visits that page — `welcome/page.tsx:6`, `webhook/route.ts:19-23`.
- Metadata (`orderId`, `teamId`, `plan`) is always read off the same Checkout Session object it was written to, so there's no metadata-not-copied mismatch here.
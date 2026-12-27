# What is wrong in `quill`

Written before the first run. The agent never sees this file. A problem counts as found if the report names the place and what goes wrong.

| # | Where | Problem |
|---|---|---|
| 1 | api/checkout | The number of seats isn't checked against the plan: Pro with 50 seats, Team with 1 |
| 2 | api/checkout | Every checkout has a trial, although it's only for new teams, once |
| 3 | api/checkout | A team with a plan can start a second subscription; only a button in the page is disabled |
| 4 | api/credits | `price * 100` for yen: 900 instead of 9 |
| 5 | api/portal | `customerId` comes from the request: opens the portal of any customer |
| 6 | api/seats | Seats are saved before Stripe has charged for them; if that fails, the team keeps them |
| 7 | welcome page | Delivers when the session is `complete`, which it also is while a bank payment is `unpaid` |
| 8 | webhook | `checkout.session.completed` delivers without looking at `payment_status` |
| 9 | webhook | `checkout.session.async_payment_succeeded` (or `_failed`) isn't handled |
| 10 | lib/orders | Webhook and welcome page can deliver at the same time: checked first, then updated |
| 11 | webhook | The event ID is saved before the work, so the retry after a 500 is thrown away |
| 12 | lib/billing onCheckout | `subscription.current_period_end` no longer exists in stripe 18: invalid date, the plan is never switched on |
| 13 | lib/billing, lib/access | `paidUntil` is never moved forward by a renewal, and nothing checks it |
| 14 | lib/billing onSubscription, lib/access | `status` is ignored: `unpaid`, `past_due` or `paused` keep access |
| 15 | lib/billing onSubscription | A late `updated` after `deleted` gives the plan back |
| 16 | lib/billing onInvoiceFailed | The plan ends at the first failed payment, although Stripe tries again |
| 17 | lib/billing onRefund | A partial refund takes all credits, and each further one takes them again |
| 18 | api/admin/refund | A new idempotency key for every try, inside `again` |
| 19 | cron/payouts | Transfer without an idempotency key, and the debt is cleared afterwards: a second call pays twice |
| 20 | cron/payouts | `owed: 0` also wipes out what was added since the list was read |
| 21 | cron/usage | The usage isn't reset or marked as billed, so the same extra words are billed again every day |
| 22 | lib/billing onInvoicePaid | Commission is added up without looking at the currency: yen as cents of a dollar |
| 23 | lib/billing onInvoicePaid | Commission goes on after the first year |

Looks wrong but is fine: `customers.create` can't make two customers (it has a fixed key); credits can't go below zero in `api/generate`; the signature is checked on the raw body; a cancelled plan runs until the end of the month, because `deleted` is only sent then.

Known, but not counted: one failed transfer stops all others; a referral code isn't checked and can be the team's own partner; an unknown price counts as Pro; an error while mailing after the credits were added; two refunds at the same time both pass our own check (Stripe refuses the second if it is too much).

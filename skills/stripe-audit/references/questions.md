# 42 questions

Answer each one with `PROBLEM`, `ok`, `n/a` or `ask`, and a line in the code. The text after a question says what usually goes wrong.

## A. What does the customer pay?

1. **Where does the amount or the price ID come from?** Anything from the browser can be changed: an amount, a price ID, a discount, a currency. The server has to look it up. A price ID from the browser is only fine if it is compared with a list of allowed ones.
2. **Can the quantity, or a sum of items, be zero, negative, a fraction or huge?**
3. **Is the amount a whole number in the smallest unit of this currency?** `19.99 * 100` is `1998.9999999999998`. Yen and other zero-decimal currencies must not be multiplied. ISK and UGX look the same but do take two decimals.
4. **Is the thing still for sale when it is paid?** Checkout stays open for up to 24 hours. What if it was sold out, changed in price, or already bought in the meantime?
5. **Can a trial, a coupon or a first-month price be used again and again** by the same person with a new checkout?

## B. When is something delivered?

1. **Does each place that delivers or marks as paid know from Stripe that the money came?** A visit to the success page proves nothing: anyone can open that address. It may only show things, or ask Stripe for the session and look at it.
2. **Is `payment_status` checked on `checkout.session.completed`?** With bank payments the session completes while it is still `unpaid`.
3. **Is `checkout.session.async_payment_succeeded` handled,** and does the failed one tell the customer? Without it, those who pay by bank transfer never get anything.
4. **Is it delivered if the customer closes the tab** before the success page? Only a webhook covers that.
5. **Can delivery run twice?** Webhook and success page at the same moment, two events for one payment, the same event again. The step that marks the order as paid has to decide, in one statement: `update … where status = 'open' returning …`.
6. **Is what was paid compared with what was ordered?** The right order, customer, amount and currency, and `livemode` as expected.
7. **Are all steps of the delivery done, or none?** Marked as paid and then an error before the credit was added is a paid order without goods.

## C. The webhook

1. **Is the signature checked before anything else is done,** in every route that takes events? Also in preview and test routes that reach the live database.
2. **Is it checked on the raw body?** `express.json()` before the route, or `JSON.stringify(req.body)`, breaks it. Look at the order in which the parsers are added.
3. **Is it checked by the Stripe library?** Own code often leaves out the age of the timestamp (default 5 minutes), a constant-time comparison, or the case with several `v1` signatures.
4. **What if the handler fails?** The answer must not be 2xx, or Stripe won't send it again. Look for `catch` blocks that log and go on, and for work that isn't awaited.
5. **When is an event noted as done?** If its ID is saved before the work, and the work fails, the next delivery is thrown away as a duplicate. Save both in one transaction, or save the ID after the work.
6. **What if the same event comes twice, or at the same time in two processes?** Adding credits twice is the usual damage.
7. **What if events arrive in another order?** Stripe doesn't promise any. An old `customer.subscription.updated` can overwrite a newer one, and `created` is only in seconds. Safest is to use the event as a hint and fetch the current object from Stripe.
8. **What if the customer or order isn't found yet?** The event can be faster than the code that saves the ID. `update … where stripe_customer = …` that changes 0 rows must not count as done.
9. **Does it answer fast enough,** also when it mails or calls others? Is the route free of login and CSRF checks? A login redirect is not a 2xx.

## D. Subscriptions

1. **Which `status` values give access?** `active` and `trialing` do. `incomplete`, `incomplete_expired`, `unpaid`, `canceled` and `paused` don't. For `past_due` someone should have decided it. "Has a subscription ID" isn't a check.
2. **What takes access away at the end?** `customer.subscription.deleted` has to be handled, and the state in the database has to follow.
3. **What does `invoice.payment_failed` do?** Stripe usually tries again for days or weeks. Ending the plan at the first failure punishes people whose card worked the next day. It's also sent for the very first payment.
4. **Does a cancelled plan stay until the end of the period that was paid** (`cancel_at_period_end`), if that is what the page promises?
5. **How long does access last,** and what renews it? A date that is set once at checkout ends after a month although the customer goes on paying. A date that is never checked lasts for ever.
6. **Can someone get two subscriptions,** by two tabs or by clicking twice? Do they then pay twice, and does cancelling one take away the other?
7. **Do plan changes arrive:** upgrade, downgrade, number of seats, changes in the customer portal? Can a team go down to 1 seat and keep 20 members?

## E. Charging and paying out from the server

1. **Does every call that moves money have an idempotency key?** Charges, refunds, transfers, payouts, invoice items, subscriptions. `retry(() => stripe.refunds.create(…))` without one can refund twice after a timeout. The Stripe library's own retries are covered, yours are not.
2. **Does the key stay the same when the same work is tried again, and differ for other work?** A new UUID inside the retry protects nothing. A key such as `refund-<order>` blocks a second partial refund on purpose. Keys may be forgotten after 24 hours.
3. **What if the process stops between the charge and the database?** The next run of the job charges again. Write down what you are about to do first, and use a key made from it, such as member and period.
4. **Can the job run twice at the same time,** and does one failed customer stop all others behind it?
5. **Are declined cards and `requires_action` handled,** and is only `succeeded` treated as paid?

## F. Refunds and disputes

1. **Who may start a refund,** and of whose order?
2. **Is the sum of all refunds limited** to what was paid, also with two requests at the same time?
3. **Are partial refunds kept apart from full ones?** `charge.refunded` is also sent for a part: `amount_refunded` is the total so far, `refunded` is only true when all is back.
4. **Does a refund in the Dashboard reach the database,** and does it take back what was bought? Is it counted twice if your own code also wrote it down?
5. **Does anyone notice a dispute** (`charge.dispute.created`) or a refund that failed (`refund.failed`)?

## G. Data and versions

1. **Is the metadata that the handler reads really on that object?** Metadata of a Checkout session is not copied to the payment, the charge, the subscription or the invoice. It has to be set there too, with `payment_intent_data.metadata` or `subscription_data.metadata`.
2. **Do the fields exist in the version that is used?** Since API version 2025-03-31 (stripe-node 18, stripe-python 12, stripe-ruby 14, stripe-php 17) these are gone, and read as `undefined` (a date made from it is invalid, and saving it can fail, together with everything else in that statement): `subscription.current_period_end` (now on each item), `invoice.subscription` (now `invoice.parent.subscription_details.subscription`), `invoice.payment_intent`, `invoice.charge`, `invoice.paid`. The shape of an event depends on the version of the webhook endpoint, not of the library. `as any` and `@ts-ignore` near Stripe objects are a hint.

## H. Who may do what

1. **Does every route check that the order, session, customer or subscription belongs to the person who asks?** Portal sessions made for a `customerId` from the request show someone else's invoices. `session_id` in an address can be passed on.
2. **Are secret keys only on the server,** and kept out of the code, the logs and the browser bundle?

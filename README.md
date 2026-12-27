# stripe-audit-skill

An agent skill that finds the bugs in your Stripe integration that lose money: orders delivered without payment, customers charged twice, webhooks that drop a paid order.

For Checkout, subscriptions, webhooks, refunds and payouts. Works with Claude Code, Codex, Copilot, OpenCode and other agents that read `SKILL.md`. The scanner reads JavaScript, TypeScript, Python, Ruby and PHP.

[![test](https://github.com/anasbalochh/stripe-audit-skill/actions/workflows/test.yml/badge.svg)](https://github.com/anasbalochh/stripe-audit-skill/actions/workflows/test.yml)

## For humans

This webhook checks the signature, ignores duplicates and answers 500 when something fails:

```ts
if (await db.stripeEvent.findUnique({ where: { id: event.id } })) return ok()
await db.stripeEvent.create({ data: { id: event.id } })
try {
  if (event.type === 'checkout.session.completed') await deliver(event.data.object)
} catch {
  return tryAgain() // 500
}
```

It still loses paid orders, and gives others away:

- The event is noted as done **before** the work. If `deliver` fails, Stripe sends it again, and the second line throws it away.
- With a bank payment, `checkout.session.completed` arrives while the money hasn't. Nobody looked at `payment_status`.

Ask your agent, inside your project:

```
audit our Stripe integration
is our webhook safe if an event comes twice?
we go live with Stripe on Monday, check the billing code
```

You get a report like this:

> | # | Level | Problem | Where |
> |---|---|---|---|
> | 1 | Critical | Billing portal opens for any `customerId` sent in the request body | api/portal/route.ts:7-8 |
> | 3 | High | Refund idempotency key is a new UUID on every retry, so retries create a second refund | api/admin/refund/route.ts:14 |
> | 5 | High | `deliver()` reads, then writes the order status: webhook and success page can both credit the same order | lib/orders.ts:4-7 |
> | 8 | High | A partial refund marks the order fully `refunded` and claws back 100% of its credits | lib/billing.ts:33-38 |

From [a real report](bench/results/skill-1.md), shortened. It also has the steps that lead to each problem, and a fix. The skill only reads: it never calls Stripe and never needs your keys.

### Does it work?

A small app with 23 planted Stripe problems was audited by Claude Code with Claude Sonnet 5:

| | Problems found, of 23 | Cost per audit | Time |
|---|---|---|---|
| With the skill | **17, 15, 15** | $0.51 to $0.79 | 5 to 8 minutes |
| Without | 7, 5, 5 | $0.28 to $0.32 | 2 to 3 minutes |

All three audits without the skill praised the delivery code as safe to run twice. It wasn't.

I planted the problems myself, in one small app, so expect less of a difference in yours. Five problems were found by nobody. [All reports, the answers, and what the reports got wrong](bench/README.md).

### What it asks

[42 questions](skills/stripe-audit/references/questions.md), written from the Stripe docs. The agent has to answer each one with a line of your code:

| | |
|---|---|
| **What does the customer pay?** | Amounts from the browser, yen times 100, trials without end |
| **When is something delivered?** | Success pages that anyone can open, unpaid bank payments, delivery that runs twice |
| **The webhook** | Raw body, events that are lost after an error, events in the wrong order |
| **Subscriptions** | Access for `unpaid` and `paused`, plans that end at the first failed payment, two subscriptions |
| **Charging from the server** | Missing idempotency keys, new keys on every retry, a crash between charge and database |
| **Refunds and disputes** | Partial refunds treated as full ones, disputes that nobody sees |
| **Data and versions** | Metadata that isn't on that object, fields that Stripe removed |
| **Who may do what** | Someone else's portal, secret keys in the browser |

What it can't do: see your Dashboard settings (it lists what to check there), or promise that nothing else is wrong.

### Upgraded the Stripe library?

In 2025 Stripe removed fields that a lot of code still reads, such as `subscription.current_period_end` and `invoice.subscription`. With stripe-node 18, stripe-python 12, stripe-ruby 14 or stripe-php 17 they are just empty, without an error. The scanner finds them:

```
HIGH  removed-field: The project's version of the Stripe library no longer has this field
  src/lib/billing.ts:10  subscription.current_period_end: now on each item, items.data[].current_period_end
```

## For agents

### Install

Any agent, with the [skills](https://github.com/vercel-labs/skills) command:

```bash
npx skills add anasbalochh/stripe-audit-skill
```

Claude Code, as a plugin:

```
/plugin marketplace add anasbalochh/stripe-audit-skill
/plugin install stripe-audit@stripe-audit-skill
```

By hand: copy the folder `skills/stripe-audit` into the skills folder of your agent.

| Agent | Skills folder |
|---|---|
| Claude Code | `~/.claude/skills/` |
| Codex | `~/.codex/skills/` |
| GitHub Copilot | `~/.copilot/skills/`, or `.github/skills/` in a repository |
| OpenCode | `~/.config/opencode/skills/` |
| Antigravity | `~/.gemini/config/skills/` |

The scanner needs Node.js 22 or newer and has no dependencies.

### Files

| File | What it is |
|---|---|
| [SKILL.md](skills/stripe-audit/SKILL.md) | The steps of an audit |
| [references/questions.md](skills/stripe-audit/references/questions.md) | The 42 questions, and what usually goes wrong |
| [scripts/scan.mjs](skills/stripe-audit/scripts/scan.mjs) | Maps the Stripe code and finds what can be seen without running it |
| [bench/](bench) | The app with planted problems, the answers and the reports |

### The scanner on its own

```bash
node skills/stripe-audit/scripts/scan.mjs path/to/project
```

It lists every Stripe call, every event that is handled and the important ones that aren't, and 14 kinds of mistakes. It ends with an error if one of them is of level HIGH, so it can run in CI. It is quiet on purpose: after I fixed the false alarms that seven open source apps showed me, it reports one problem in them, and that one is real. Of the 23 planted problems it finds 5. The rest needs the questions.

To accept a finding, write why on the line above it:

```js
// audit-ignore: no-idempotency-key because staff does this by hand
await stripe.refunds.create({ charge })
```

## Contributing

A false alarm or a bug that it missed is the most useful thing to report: open an issue with the code. Run our tests with `npm test`.

This project isn't made by or connected with Stripe.

## License

[MIT](LICENSE)

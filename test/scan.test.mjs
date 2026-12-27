import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { scan, withoutComments } from '../skills/stripe-audit/scripts/scan.mjs'

function project(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), 'stripe-audit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.join(root, path.dirname(file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  return root
}
const rules = (t, files) => scan(project(t, files)).findings.map(({ rule }) => rule)
const LIB = { 'package.json': '{"dependencies":{"stripe":"^18.1.0"}}' }
const OLD = { 'package.json': '{"dependencies":{"stripe":"^17.7.0"}}' }
// Built from parts, so that nobody takes these for real keys.
const FAKE = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0'].join('_')

test('amounts from the request', (t) => {
  const make = (before, amount) => ({ 'a.js': `${before}\nawait stripe.paymentIntents.create({ amount: ${amount}, currency: 'usd' }, { idempotencyKey: key })` })
  assert.deepEqual(rules(t, make('', 'req.body.amount')), ['amount-from-request'])
  assert.deepEqual(rules(t, make('const { id, amount } = req.body', 'amount')), ['amount-from-request'])
  assert.deepEqual(rules(t, make('const { total: sum } = await request.json()', 'Math.round(sum * 100)')), ['amount-from-request'])
  assert.deepEqual(rules(t, make('const body = await req.json()', 'body.amount')), ['amount-from-request'])
  assert.deepEqual(rules(t, make('const { id } = req.body\nconst order = await find(id)', 'order.amount')), [])
  assert.deepEqual(rules(t, { 'a.py': "import stripe\nstripe.PaymentIntent.create(amount=request.json['amount'], currency='usd', idempotency_key=key)" }), ['amount-from-request'])
})

test('money that can move twice', (t) => {
  assert.deepEqual(rules(t, { 'a.js': 'await retry(() => stripe.refunds.create({ payment_intent }))' }), ['no-idempotency-key'])
  assert.deepEqual(rules(t, { 'a.js': 'await stripe.refunds.create({ payment_intent }, { idempotencyKey: `refund-${id}` })\nawait stripe.customers.create({ email })' }), [])
  assert.deepEqual(rules(t, { 'a.py': 'import stripe\nstripe.Transfer.create(amount=5, currency="usd", destination=to)' }), ['no-idempotency-key'])
  assert.deepEqual(rules(t, { 'a.py': 'import stripe\nawait run(stripe.Refund.create, charge=one, idempotency_key=key)' }), [])
  assert.deepEqual(rules(t, { 'a.rb': "Stripe::Refund.create({ charge: id })" }), ['no-idempotency-key'])
  assert.deepEqual(rules(t, { 'a.php': "<?php $stripe->refunds->create(['charge' => $id]);" }), ['no-idempotency-key'])
})

test('signatures', (t) => {
  const hook = (body) => ({ 'hook.js': `import Stripe from 'stripe'\n${body}\nswitch (event.type) { case 'invoice.payment_failed': break; case 'customer.subscription.deleted': break }` })
  assert.deepEqual(rules(t, hook('const event = req.body')), ['no-signature-check'])
  assert.deepEqual(rules(t, hook('const event = stripe.webhooks.constructEvent(await req.text(), signature, secret)')), [])
  assert.deepEqual(rules(t, hook('const event = stripe.webhooks.constructEvent(JSON.stringify(req.body), signature, secret)')), ['body-not-raw'])
  assert.deepEqual(rules(t, hook('const body = await req.json()\nconst event = stripe.webhooks.constructEvent(body, signature, secret)')), ['body-not-raw'])
  assert.deepEqual(rules(t, hook('const event = stripe.webhooks.constructEvent(raw, signature, secret, 0)')), ['no-replay-limit'])
  assert.deepEqual(rules(t, hook("const mac = createHmac('sha256', secret).update(raw).digest('hex') === req.headers['stripe-signature']")), ['own-signature-check'])
  assert.deepEqual(rules(t, { 'hook.py': "import stripe\nevent = await run(stripe.Webhook.construct_event, await request.body(), sig, secret)\nif event.type == 'customer.subscription.deleted': pass" }), [])
})

test('payments that arrive later', (t) => {
  const shop = (mode, handler) => ({ 'pay.js': `await stripe.checkout.sessions.create({ mode: '${mode}', line_items })`, 'hook.js': `const event = stripe.webhooks.constructEvent(raw, signature, secret)\n${handler}` })
  const done = "if (event.type === 'checkout.session.completed') deliver(event.data.object)"
  assert.deepEqual(rules(t, shop('payment', done)), ['late-payment-missed', 'unpaid-session'])
  assert.deepEqual(rules(t, shop('payment', "if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type) && session.payment_status !== 'unpaid') deliver()")), [])
  assert.deepEqual(rules(t, shop('subscription', done)), ['cancel-missed'])
  assert.deepEqual(rules(t, shop('subscription', `${done}\nif (event.type === 'customer.subscription.deleted') end()`)), [])
})

test('metadata that nobody sets', (t) => {
  const read = "const event = stripe.webhooks.constructEvent(raw, signature, secret)\nif (event.type === 'charge.refunded') await undo(event.data.object.metadata.orderId)"
  assert.deepEqual(rules(t, { 'hook.js': read }), ['metadata-never-set'])
  assert.deepEqual(rules(t, { 'hook.js': read, 'pay.js': 'await stripe.checkout.sessions.create({ mode, payment_intent_data: { metadata: { orderId: order.id } } })' }), [])
  assert.deepEqual(rules(t, { 'hook.js': read, 'pay.js': 'await stripe.checkout.sessions.create({ mode, metadata: { ...extra } })' }), [])
})

test('fields that Stripe removed', (t) => {
  const read = 'const subscription = await stripe.subscriptions.retrieve(id)\nsave((subscription as any).current_period_end)\nsave(subscription.current_period_start)'
  assert.deepEqual(rules(t, { ...LIB, 'a.ts': read }), ['removed-field', 'removed-field'])
  assert.deepEqual(rules(t, { ...OLD, 'a.ts': read }), [])
  assert.deepEqual(rules(t, { ...LIB, 'a.ts': 'async function paid(invoice: Stripe.Invoice) { await find(invoice.subscription) }' }), ['removed-field'])
  assert.deepEqual(rules(t, { ...LIB, 'a.ts': 'const subscription = await stripe.subscriptions.retrieve(id)\nsave(subscription.items.data[0].current_period_end)\nconst sub = await db.find(id)\nshow(sub.current_period_end)' }), [])
  assert.deepEqual(rules(t, { 'requirements.txt': 'stripe==14.0.0', 'a.py': 'stripe_subscription = stripe.Subscription.retrieve(id)\nend = stripe_subscription.get("current_period_end")' }), ['removed-field'])
  const names = "const event = stripe.webhooks.constructEvent(raw, signature, secret)\nif (event.type === 'invoice.paid') more()\nif (event.type === 'customer.subscription.deleted') end()"
  assert.deepEqual(rules(t, { ...LIB, 'a.ts': names }), [])
})

test('currencies and secrets', (t) => {
  const pay = (currency) => ({ 'a.js': `await stripe.checkout.sessions.create({ mode: 'payment', line_items: [{ price_data: { currency${currency}, unit_amount: price * 100 } }] })` })
  assert.deepEqual(rules(t, pay('')), ['times-100'])
  assert.deepEqual(rules(t, pay(": 'eur'")), [])
  assert.deepEqual(rules(t, { 'a.js': `const stripe = new Stripe('${FAKE}')` }), ['secret-in-code'])
  assert.deepEqual(rules(t, { 'a.js': 'const key = process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY' }), ['secret-in-browser'])
  assert.ok(!JSON.stringify(scan(project(t, { 'a.js': `x('${FAKE}')` }))).includes(FAKE))
})

test('the map, comments, tests and accepted findings', (t) => {
  const root = project(t, {
    'pay.js': '// stripe.charges.create({})\n// audit-ignore: no-idempotency-key because staff does this by hand\nstripe.refunds.create({ charge })\nstripe.payouts.create({ amount: 5 })',
    'pay.test.js': 'stripe.refunds.create({ charge })', 'node_modules/x/a.js': 'stripe.refunds.create({ charge })',
    'hook.js': "import 'stripe'\nif (type === 'refund.failed') warn()",
  })
  const result = scan(root)
  assert.deepEqual(result.calls.map(({ name, line }) => [name, line]), [['refund.create', 3], ['payout.create', 4]])
  assert.deepEqual(result.events, [{ name: 'refund.failed', file: 'hook.js', line: 2 }])
  assert.deepEqual(result.findings.map(({ line }) => line), [4])
  assert.equal(withoutComments("a('http://x') // b\n# c", 'js'), "a('http://x')     \n# c")
})

test('the command', (t) => {
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../skills/stripe-audit/scripts/scan.mjs', import.meta.url)), ...args], { encoding: 'utf8' })
  const bad = run(project(t, { 'a.js': 'stripe.paymentIntents.create({ amount: req.body.amount })' }))
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /HIGH {2}amount-from-request[\s\S]*a\.js:1/)
  const none = run(project(t, { 'a.js': 'hello()' }))
  assert.equal(none.status, 0)
  assert.match(none.stdout, /No Stripe calls/)
  assert.equal(run(project(t, { 'a.js': 'stripe.refunds.create({ charge })' }), '--json').status, 0)
})

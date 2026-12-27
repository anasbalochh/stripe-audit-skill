#!/usr/bin/env node
// Maps the Stripe code of a project and finds the mistakes that can be seen without running it.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const HELP = `Usage: node scan.mjs [project folder] [--json]

Prints a map of the Stripe code (calls, events, places that read the request) and what looks wrong.
Exit code 1 if something of level HIGH was found. To accept a finding, write on the line above it:
  // audit-ignore: no-idempotency-key because ...`

const SKIP_DIR = /^(node_modules|\.git|dist|build|out|vendor|coverage|\.next|\.nuxt|\.venv|venv|__pycache__|\.claude|target|public)$/
const CODE = /\.(m?[jt]sx?|c[jt]s|vue|svelte|py|rb|php)$/
const NOT_APP = /(^|\/)(tests?|__tests__|__mocks__|spec|fixtures|e2e|examples?|docs)\/|\.(test|spec|stories|d)\.|(^|\/)(test_[^/]*|[^/]*_test)\.py$/

// The first major version of each library that uses the API without the fields in REMOVED (2025-03-31.basil).
const BASIL = { js: 18, py: 12, rb: 14, php: 17 }

const RULES = {
  'secret-in-code': ['HIGH', 'A live secret key or webhook secret is in the code'],
  'secret-in-browser': ['HIGH', 'A secret key has a name that gets sent to the browser'],
  'amount-from-request': ['HIGH', 'The amount comes from the request, so the customer decides the price'],
  'no-signature-check': ['HIGH', 'Stripe events are handled, but no signature is checked'],
  'body-not-raw': ['HIGH', 'The signature is checked on a body that was parsed first'],
  'no-replay-limit': ['HIGH', 'The tolerance is 0, so the age of an event is not checked'],
  'removed-field': ['HIGH', 'The project\'s version of the Stripe library no longer has this field'],
  'own-signature-check': ['MEDIUM', 'The signature is checked by own code, not by the Stripe library'],
  'no-idempotency-key': ['MEDIUM', 'Moves money without an idempotency key: a repeated request does it twice'],
  'unpaid-session': ['MEDIUM', 'checkout.session.completed is handled without looking at payment_status'],
  'late-payment-missed': ['MEDIUM', 'checkout.session.async_payment_succeeded is not handled: bank payments are never delivered'],
  'cancel-missed': ['MEDIUM', 'customer.subscription.deleted is not handled: ended subscriptions keep access'],
  'metadata-never-set': ['MEDIUM', 'The code reads metadata that no Stripe call in the project sets'],
  'times-100': ['MEDIUM', 'Multiplies by 100 for a currency that can change: yen and some others have no cents'],
}

const lineAt = (text, index) => { let line = 1; for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++; return line }

/** Replaces comments with spaces, so that places stay the same. Strings are kept. */
export function withoutComments(text, extension) {
  const hash = extension === 'py' || extension === 'rb'
  const pattern = hash ? /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|#[^\n]*/g : /(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\/|(?<![:\\])\/\/[^\n]*/g
  return text.replace(pattern, (all, string) => string ?? all.replace(/[^\n]/g, ' '))
}

/** The text from an opening bracket to the one that closes it. */
function balanced(text, start) {
  let depth = text[start] === ',' ? 1 : 0 // a function that is handed over: run(stripe.Refund.create, …)
  let quote = ''
  for (let i = start; i < Math.min(text.length, start + 8000); i++) {
    const char = text[i]
    if (quote) { if (char === '\\') i++; else if (char === quote) quote = ''; continue }
    if (char === '"' || char === "'" || char === '`') quote = char
    else if ('([{'.includes(char)) depth++
    else if (')]}'.includes(char) && --depth === 0) return text.slice(start, i + 1)
  }
  return text.slice(start, start + 400)
}

function load(root) {
  const files = []
  let major = null
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name)
      if (entry.isDirectory()) { if (!SKIP_DIR.test(entry.name)) walk(full); continue }
      const file = path.relative(root, full).replaceAll('\\', '/')
      if (/^(package\.json|requirements[^/]*\.txt|pyproject\.toml|Gemfile(\.lock)?|composer\.json)$/.test(entry.name)) {
        const text = readFileSync(full, 'utf8')
        const [kind, found] = entry.name === 'package.json' ? ['js', text.match(/"stripe"\s*:\s*"[^\d"]*(\d+)/)] : entry.name === 'composer.json' ? ['php', text.match(/"stripe\/stripe-php"\s*:\s*"[^\d"]*(\d+)/)] : entry.name.startsWith('Gemfile') ? ['rb', text.match(/\bstripe['"]?[\s,(]*['"]?[^\d\n]{0,4}(\d+)/)] : ['py', text.match(/^\s*["']?stripe["']?\s*[=~><"^{]+[^\d\n]*(\d+)/m)]
        if (found && (!major || Number(found[1]) > major.number)) major = { kind, number: Number(found[1]), file }
        continue
      }
      if (!CODE.test(entry.name) || NOT_APP.test(file) || statSync(full).size > 1_000_000) continue
      const raw = readFileSync(full, 'utf8')
      if (/\.min\.js$/.test(file)) continue
      files.push({ file, raw, text: withoutComments(raw, path.extname(file).slice(1)) })
    }
  }
  walk(root)
  return { files, major }
}

const singular = (name) => name.replaceAll('_', '').toLowerCase().replace(/ies$/, 'y').replace(/s$/, '')
const MOVES_MONEY = new Set(['paymentintent.create', 'charge.create', 'refund.create', 'transfer.create', 'payout.create', 'invoiceitem.create', 'subscription.create', 'topup.create', 'creditnote.create'])
const RESOURCE = 'paymentIntents|payment_intents|setupIntents|setup_intents|charges|refunds|transfers|payouts|topups|invoiceItems|invoice_items|invoices|subscriptions|subscriptionItems|subscription_items|subscriptionSchedules|customers|prices|products|coupons|promotionCodes|promotion_codes|creditNotes|credit_notes|checkout\\.sessions|billingPortal\\.sessions|billing_portal\\.sessions|paymentLinks|payment_links|accounts|accountLinks|disputes|balanceTransactions'
const CLASS = 'PaymentIntent|SetupIntent|Charge|Refund|Transfer|Payout|Topup|InvoiceItem|Invoice|Subscription|SubscriptionItem|SubscriptionSchedule|Customer|Price|Product|Coupon|PromotionCode|CreditNote|checkout\\.Session|Checkout::Session|Checkout\\\\Session|billing_portal\\.Session|BillingPortal::Session|BillingPortal\\\\Session|PaymentLink|Account|AccountLink|Dispute'
const CALL = new RegExp(`(?:(?:\\.|->)(${RESOURCE.replaceAll('\\.', '(?:\\.|->)')})(?:\\.|->)(\\w+)|\\b(?:stripe\\.|Stripe::|Stripe\\\\)(${CLASS})(?:\\.|::)(\\w+))\\s*[(,]`, 'g')
const EVENT = /['"`]((?:checkout\.session|customer|invoice|payment_intent|charge|refund|setup_intent|payout|transfer|account|payment_method|entitlements|subscription_schedule|radar|price|product)(?:\.[a-z_]+)+)['"`]/g
const VERIFY = /\b(constructEvent(?:Async)?|construct_event|constructEventFrom|verifyHeader|verify_header|parseEventNotification|parse_event_notification|parseThinEvent)\s*[(,]/g

export function scan(root) {
  const { files, major } = load(root)
  const findings = []
  const report = (rule, one, index, detail) => {
    const line = lineAt(one.text, index)
    const above = one.raw.split('\n')[line - 2] ?? ''
    if (new RegExp(`audit-ignore:\\s*${rule}\\b\\s+\\S+`).test(above)) return
    if (findings.some((other) => other.rule === rule && other.file === one.file && other.line === line)) return
    findings.push({ level: RULES[rule][0], rule, file: one.file, line, detail })
  }

  for (const one of files) {
    for (const found of one.text.matchAll(/\b((?:sk|rk)_live_|whsec_)[A-Za-z0-9]{16,}/g)) report('secret-in-code', one, found.index, `${found[1]}…`)
    for (const found of one.text.matchAll(/\b(?:NEXT_PUBLIC|VITE|REACT_APP|NUXT_PUBLIC|PUBLIC|EXPO_PUBLIC|GATSBY)_\w*STRIPE\w*SECRET\w*/g)) report('secret-in-browser', one, found.index, found[0])
  }

  const mine = files.filter(({ text }) => /stripe/i.test(text))
  const calls = []
  const events = new Map()
  const handlers = []
  for (const one of mine) {
    for (const found of one.text.matchAll(CALL)) {
      const resource = singular((found[1] ?? found[3]).replace(/->|::|\\/g, '.'))
      const method = found[2] ?? found[4]
      const args = balanced(one.text, found.index + found[0].length - 1)
      calls.push({ one, index: found.index, name: `${resource}.${method}`, args, file: one.file, line: lineAt(one.text, found.index) })
    }
    VERIFY.lastIndex = 0
    const verifies = [...one.text.matchAll(VERIFY)].map((found) => ({ index: found.index, args: balanced(one.text, found.index + found[0].length - 1) }))
    const seen = [...one.text.matchAll(EVENT)]
    // Names in enabled_events or a call to the Stripe CLI are not handled there.
    const listed = [...one.text.matchAll(/enabled_events|enabledEvents/g)].map((found) => { const start = one.text.indexOf('[', found.index); return start === -1 ? [0, 0] : [start, start + balanced(one.text, start).length] })
    const handled = seen.filter(({ index }) => !listed.some(([from, to]) => index > from && index < to))
    for (const found of handled) if (!events.has(found[1])) events.set(found[1], { file: one.file, line: lineAt(one.text, found.index) })
    const own = /stripe-signature|HTTP_STRIPE_SIGNATURE|Stripe-Signature/i.test(one.text) && one.text.match(/\b(createHmac|hmac\.new|OpenSSL::HMAC|hash_hmac)\s*\(/)
    if (handled.length || verifies.length || own) handlers.push({ one, handled, verifies, own })
  }

  const used = new Set(calls.map(({ name }) => name))
  const live = calls.length > 0 || events.size > 0
  const anyVerify = handlers.some(({ verifies, own }) => verifies.length || own)

  // Amounts that the browser sends
  for (const call of calls) {
    if (/^(refund|creditnote)\./.test(call.name) || !/\.(create|update)$/.test(call.name)) continue
    const fromRequest = new Set()
    for (const found of call.one.text.slice(0, call.index).matchAll(/\{([^{}]*)\}\s*(?::\s*\w+\s*)?=\s*(?:await\s+)?\(?\s*(?:await\s+)?(?:req|request|ctx\.request|c\.req)\b(?:\.body|\.json\(\)|\.query|\.valid)/g)) for (const name of found[1].split(',')) fromRequest.add(name.split(/[:=]/).at(-1).trim())
    const whole = new Set([...call.one.text.slice(0, call.index).matchAll(/\b(\w+)\s*(?::\s*\w+\s*)?=\s*(?:await\s+)?(?:(?:req|request|c\.req)\.(?:json\(\)|body\b(?!\.)|get_json\(\)|data\b)|JSON\.parse\((?:req|request)\.body)/g)].map(([, name]) => name))
    for (const found of call.args.matchAll(/\b(unit_amount|unit_amount_decimal|unitAmount|amount)['"]?\s*(?::|=>|=)\s*([^\n]+?)(?=,\s*(?:\n|['"]?\w+['"]?\s*(?::|=>|=))|\s*\}|\n|$)/g)) {
      const value = found[2]
      const names = [...value.matchAll(/(?<![.\w$])\$?([a-zA-Z_]\w*)/g)].map(([, name]) => name)
      const direct = /\b(req|request)\.(body|query|params|json|form|data|args|GET|POST)\b|\bparams\[|\$_(POST|GET|REQUEST)\b|\$request->/.test(value)
      if (direct || names.some((name) => fromRequest.has(name) || whole.has(name))) report('amount-from-request', call.one, call.index + call.one.text.slice(call.index).indexOf(call.args) + found.index, `${found[1]}: ${value.slice(0, 80)}`)
    }
  }

  // Money that moves twice
  for (const call of calls) {
    if (!MOVES_MONEY.has(call.name) || /idempoten/i.test(call.args)) continue
    const line = call.one.text.slice(call.one.text.lastIndexOf('\n', call.index) + 1, call.index)
    report('no-idempotency-key', call.one, call.index, `${call.name}${/retry|attempt/i.test(line) ? ', inside a retry' : ''}`)
  }

  // Webhooks
  const mode = (args) => args.match(/mode['"]?\s*(?::|=>|=)\s*['"](\w+)/)?.[1]
  const sessions = calls.filter(({ name }) => name === 'checkout.session.create')
  const asksMode = handlers.some(({ one }) => /mode\W{1,6}(?:==|eq|is)[^\n]{0,6}['"]subscription/.test(one.text))
  const sells = sessions.some(({ args }) => mode(args) === 'payment') || (sessions.some(({ args }) => !mode(args)) || !sessions.length) && !asksMode
  for (const { one, handled, verifies, own } of handlers) {
    if (own && !verifies.length) report('own-signature-check', one, own.index, own[0])
    for (const { index, args } of verifies) {
      const first = args.slice(1).split(',')[0].trim()
      if (/JSON\.stringify|json\.dumps|to_json|json_encode/.test(first)) report('body-not-raw', one, index, first.slice(0, 80))
      else if (/^\w+$/.test(first) && new RegExp(`\\b${first}\\s*(?::\\s*\\w+)?\\s*=\\s*(?:await\\s+)?(?:\\w+\\.json\\(\\)|JSON\\.stringify\\(|request\\.get_json|json\\.loads)`).test(one.text)) report('body-not-raw', one, index, `${first} was parsed before`)
      if (/,\s*(?:tolerance\s*=\s*)?0\s*,?\s*\)$/.test(args)) report('no-replay-limit', one, index, 'tolerance 0')
    }
    if (own) for (const found of one.text.matchAll(/\.update\([^\n]*JSON\.stringify\([^\n]*/g)) report('body-not-raw', one, found.index, found[0].slice(0, 80))
    const reads = one.text.match(/\b(req|request)\.(body|json\(\)|get_json)|\$request->|php:\/\/input|request\.body/)
    if (!anyVerify && handled.length && reads && /\.type\b|\[['"]type['"]\]|->type/.test(one.text)) report('no-signature-check', one, handled[0].index, handled[0][1])
    const done = handled.find(([, name]) => name === 'checkout.session.completed')
    if (done && sells && !mine.some(({ text }) => /payment_status|paymentStatus/.test(text))) report('unpaid-session', one, done.index, done[1])
  }
  const at = (name) => events.get(name)
  const missing = (rule, near) => { const one = files.find(({ file }) => file === near.file); report(rule, one, one.raw.split('\n').slice(0, near.line - 1).join('\n').length + 1, '') }
  const completed = at('checkout.session.completed')
  if (completed && !at('checkout.session.async_payment_succeeded') && sells && sessions.some(({ args }) => mode(args) !== 'subscription' && !/payment_method_types['"]?\s*(?::|=>|=)\s*\[\s*['"]card['"]\s*\]/.test(args))) missing('late-payment-missed', completed)
  const subscribes = [...events.keys()].find((name) => /^customer\.subscription\.|^invoice\./.test(name)) ?? (calls.some(({ args }) => /mode['"]?\s*(?::|=>|=)\s*['"]subscription/.test(args)) && completed ? 'checkout.session.completed' : null)
  if (subscribes && !at('customer.subscription.deleted') && !mine.some(({ text }) => /customer\.subscription\.(?:\*|['"`]\s*\))|startsWith\(['"]customer\.subscription/.test(text))) missing('cancel-missed', at(subscribes))

  // Metadata that is read but never written
  const written = mine.map(({ text }) => [...text.matchAll(/metadata['"]?\s*(?::|=>|=(?!=)|\()\s*/gi)].map((found) => { const start = found.index + found[0].length; return '{[('.includes(text[start]) ? balanced(text, start) : `...${text.slice(start, start + 40)}` }).join('\n')).join('\n')
  if (!/\.\.\.|\*\*/.test(written)) {
    for (const { one, handled } of handlers) {
      if (!handled.length) continue
      for (const found of one.text.matchAll(/\bmetadata(?:\?|!)?(?:\.|(?:\?\.)?\[['"]|->|\.get\(['"])(\w+)/g)) {
        if (/^(get|keys|values|items|forEach|map)$/.test(found[1])) continue
        if (!new RegExp(`\\b${found[1]}\\b`).test(written)) report('metadata-never-set', one, found.index, found[1])
      }
    }
  }

  // Fields that Stripe removed. Many projects have a table with the same names, so the value has to come from Stripe.
  if (major && major.number >= BASIL[major.kind]) {
    for (const one of mine) {
      const fromStripe = (name) => /stripe/i.test(name) || new RegExp(`\\b${name}\\s*(?::\\s*Stripe\\.|(?::[^=\\n]+)?=\\s*(?:await\\s+)?[^\\n]*(?:\\bstripe[.\\w]*\\.(?:retrieve|create|update|modify|list|cancel|subscriptions|invoices)\\b|data\\.object|\\bas Stripe\\.))`).test(one.text)
      const fields = (name, field) => new RegExp(`(?<!['"\`.\\w[])\\(?\\$?(${name})(?:\\s+as\\s+[^()\\n]+\\))?(?:\\?|!)?(?:\\.|->|\\[['"]|\\.get\\(['"])(${field})\\b(?!\\s*\\()`, 'gi')
      for (const found of one.text.matchAll(fields('\\w*sub\\w*', 'current_period_end|current_period_start'))) if (!/item/i.test(found[1]) && fromStripe(found[1])) report('removed-field', one, found.index, `${found[1]}.${found[2]}: now on each item, items.data[].${found[2]}`)
      for (const found of one.text.matchAll(fields('\\w*invoice\\w*', 'subscription_details|subscription|payment_intent|charge|paid'))) if (!/item|line/i.test(found[1]) && fromStripe(found[1])) report('removed-field', one, found.index, `${found[1]}.${found[2]}: ${/^subscription/.test(found[2]) ? 'now in invoice.parent.subscription_details' : found[2] === 'paid' ? "use invoice.status === 'paid'" : 'now in invoice.payments'}`)
    }
  }

  // Money without cents
  for (const call of calls) {
    if (!/\.create$/.test(call.name)) continue
    const currency = call.args.match(/\bcurrency['"]?\s*(?::|=>|=)\s*([^\n,}]+)/)
    const shorthand = /[{,]\s*currency\s*[,}]/.test(call.args)
    if (!shorthand && (!currency || /^['"]\w+['"]/.test(currency[1].trim()))) continue
    const near = call.one.text.slice(Math.max(0, call.index - 1500), call.index + call.args.length + 80)
    const hundred = near.match(/\*\s*100\b/)
    if (hundred) report('times-100', call.one, Math.max(0, call.index - 1500) + hundred.index, `${call.name} with a currency that isn't fixed`)
  }

  const rank = { HIGH: 0, MEDIUM: 1 }
  findings.sort((a, b) => rank[a.level] - rank[b.level] || a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file) || a.line - b.line)
  return {
    live, major, findings,
    calls: calls.map(({ name, file, line, args }) => ({ name, file, line, key: /idempoten/i.test(args) })),
    events: [...events].map(([name, place]) => ({ name, ...place })).sort((a, b) => a.name.localeCompare(b.name)),
    files: [...new Set([...calls.map(({ file }) => file), ...handlers.map(({ one }) => one.file)])].sort(),
    used: [...used].sort(),
  }
}

const MATTER = [
  ['checkout.session.completed', 'an order can be delivered, if payment_status says so'],
  ['checkout.session.async_payment_succeeded', 'a bank payment arrived days later'],
  ['checkout.session.async_payment_failed', 'a bank payment failed after all'],
  ['customer.subscription.updated', 'plan, status or period changed; also past_due and unpaid'],
  ['customer.subscription.deleted', 'the subscription has ended: take access away'],
  ['invoice.paid', 'a renewal was paid'],
  ['invoice.payment_failed', 'a renewal failed; Stripe usually tries again'],
  ['charge.refunded', 'someone refunded, maybe in the Dashboard, maybe only a part'],
  ['refund.failed', 'the refund did not arrive'],
  ['charge.dispute.created', 'the customer went to their bank; you can lose the money'],
]

function print(result) {
  if (!result.live) { console.log('No Stripe calls or events found.'); return }
  console.log(`MAP  ${result.major ? `stripe library ${result.major.number} (${result.major.file})` : 'version of the stripe library not found'}\n\nCalls`)
  for (const { name, file, line, key } of result.calls) console.log(`  ${name.padEnd(28)} ${file}:${line}${key ? '  idempotency key' : ''}`)
  console.log('\nEvents')
  for (const { name, file, line } of result.events) console.log(`  ${name.padEnd(44)} ${file}:${line}`)
  const handled = new Set(result.events.map(({ name }) => name))
  console.log('\nNot handled (fine if this project does not need them)')
  for (const [name, why] of MATTER) if (!handled.has(name)) console.log(`  ${name.padEnd(44)} ${why}`)
  let last = ''
  for (const { level, rule, file, line, detail } of result.findings) {
    if (rule !== last) console.log(`\n${level}  ${rule}: ${RULES[rule][1]}`)
    last = rule
    console.log(`  ${file}:${line}${detail ? `  ${detail}` : ''}`)
  }
  console.log(`\n${result.findings.length} findings in ${result.files.length} files with Stripe code. Most mistakes can't be found this way: go through the questions in SKILL.md.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) console.log(HELP)
  else {
    const result = scan(path.resolve(args.find((arg) => !arg.startsWith('-')) ?? '.'))
    if (args.includes('--json')) console.log(JSON.stringify(result, null, 2))
    else print(result)
    if (result.findings.some(({ level }) => level === 'HIGH')) process.exitCode = 1
  }
}

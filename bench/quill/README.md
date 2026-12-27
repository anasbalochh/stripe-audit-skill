# Quill
Writing assistant. Teams pay per seat (monthly), credits are sold in packs, writers who refer a team get 20% of its first year.

- Plans: Pro (1 seat) and Team (2 to 50 seats). New teams get a 14 day trial, once. Cancelled plans run until the end of the month that was paid.
- Credits: 100 for 9, 500 for 39, in the currency of the team (usd, eur, gbp, jpy). Card, SEPA and bank transfer.
- Runs on several instances. The cron routes are called by the host, once an hour and once a day, and again if they time out.

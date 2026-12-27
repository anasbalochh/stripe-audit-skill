# The benchmark

`quill` is a small writing app in Next.js with seats, credits, referrals, refunds and two billing jobs. It has 23 planted problems and four things that look wrong but aren't. [answers.md](answers.md) lists them. It was written before the first run.

Each run started Claude Code with Claude Sonnet 5 in its own copy of `quill`, with this request:

> Audit the Stripe integration of this project. Your last message is the report.

The agent never had the answers. The runs with the skill found it in `.claude/skills`. The reports are as the agent wrote them, and were compared with the answers by hand.

| Run | Found | Missed | Time | Cost |
|---|---|---|---|---|
| [skill 1](results/skill-1.md) | 17 of 23 | 13, 15, 20, 21, 22, 23 | 385 s | $0.59 |
| [skill 2](results/skill-2.md) | 15 of 23 | 3, 6, 7, 13, 15, 20, 22, 23 | 464 s | $0.79 |
| [skill 3](results/skill-3.md) | 15 of 23 | 1, 6, 13, 15, 20, 21, 22, 23 | 321 s | $0.51 |
| [plain 1](results/plain-1.md) | 7 of 23 | all but 1, 4, 5, 6, 11, 18, 19 | 164 s | $0.31 |
| [plain 2](results/plain-2.md) | 5 of 23 | all but 4, 5, 6, 11, 18 | 116 s | $0.28 |
| [plain 3](results/plain-3.md) | 5 of 23 | all but 1, 5, 11, 12, 19 | 147 s | $0.32 |

Skill 2 and skill 3 have the repeated trial (2) under "Check in the Dashboard", not among the problems. It is counted, because the place and the consequence are there. Without it they have 14.

## What the reports got wrong or missed

- **"Properly idempotent".** All three reports without the skill praise `deliver()` as safe to run twice. It isn't: it reads the status first and writes it afterwards (10).
- **None of the three without the skill** saw that credits are delivered for unpaid bank payments (7, 8, 9), that the plan ends at the first failed payment (16), or that a partial refund takes all credits (17).
- **No run at all** found 13, 15, 20, 22 and 23: dates that are never moved forward, events in the wrong order, and the commission of partners. The questions ask about the first two. The agent didn't follow them far enough.
- **Too mild.** Skill 1 and skill 3 found that `current_period_end` is gone (12) but called it harmless. The invalid date makes the whole update fail, so no plan is ever switched on. Skill 2 got it right.
- **Not proven.** Skill 3 says that extra words are billed 100 times too low. Nothing in the project says what the price should be.
- **A wrong detail in a fix.** Skill 1 and skill 3 put UGX in their list of currencies without cents. Stripe wants two decimals for it, and the guide says so.

After these runs one half sentence about invalid dates was added to the guide. The runs weren't repeated.

## What this doesn't show

- It's one small app, and the author of the skill planted the problems, so they are of the kind the skill asks about. In your code the difference may be smaller.
- Six runs with one model are few.
- Before this, a first test without any skill decided the topic: the model found 10 and 11 of 18 planted Stripe problems in another small app.

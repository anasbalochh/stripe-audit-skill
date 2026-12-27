import type { Team } from '@prisma/client'
export function isPaid(team: Team) {
  return team.subscriptionId !== null && team.plan !== 'free'
}
export function wordLimit(team: Team) {
  if (team.plan === 'team') return 200_000 * team.seats
  return team.plan === 'pro' ? 100_000 : 2_000
}

export const plans = {
  pro: { name: 'Pro', price: process.env.PRICE_PRO!, minSeats: 1, maxSeats: 1 },
  team: { name: 'Team', price: process.env.PRICE_TEAM!, minSeats: 2, maxSeats: 50 },
} as const
export const packs = {
  small: { credits: 100, price: 9 },
  large: { credits: 500, price: 39 },
} as const
export const planOfPrice = (price: string) => (price === plans.team.price ? 'team' : 'pro')

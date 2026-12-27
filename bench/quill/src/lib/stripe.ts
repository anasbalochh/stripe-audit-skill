import Stripe from 'stripe'
export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { appInfo: { name: 'quill' } })
export const appUrl = process.env.APP_URL!

import { cookies } from 'next/headers'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { db } from './db'
const sign = (value: string) => createHmac('sha256', process.env.SESSION_SECRET!).update(value).digest()
export async function currentMember() {
  const [id, mac] = ((await cookies()).get('session')?.value ?? '').split('.')
  if (!id || !mac) return null
  const given = Buffer.from(mac, 'hex')
  const good = sign(id)
  if (given.length !== good.length || !timingSafeEqual(given, good)) return null
  return db.member.findUnique({ where: { id }, include: { team: true } })
}

import { NextResponse } from 'next/server'
import { currentMember } from '@/lib/session'
import { isPaid } from '@/lib/access'
import { db } from '@/lib/db'
export async function POST(request: Request) {
  const member = await currentMember()
  if (!member) return NextResponse.json({ error: 'Log in first' }, { status: 401 })
  const { prompt } = await request.json()
  if (!isPaid(member.team)) {
    const taken = await db.team.updateMany({ where: { id: member.teamId, credits: { gte: 1 } }, data: { credits: { decrement: 1 } } })
    if (!taken.count) return NextResponse.json({ error: 'No credits left' }, { status: 402 })
  }
  const response = await fetch('https://model.example/v1/write', { method: 'POST', headers: { authorization: `Bearer ${process.env.MODEL_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) })
  if (!response.ok) return NextResponse.json({ error: 'The writer is busy' }, { status: 503 })
  const { text } = (await response.json()) as { text: string }
  await db.team.update({ where: { id: member.teamId }, data: { usage: { increment: text.split(/\s+/).length } } })
  return NextResponse.json({ text })
}

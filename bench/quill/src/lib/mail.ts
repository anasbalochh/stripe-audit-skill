export async function mail(to: string, subject: string, text: string) {
  const response = await fetch('https://mail.example/v1/send', {
    method: 'POST',
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${process.env.MAIL_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to, subject, text }),
  })
  if (!response.ok) throw new Error(`mail answered ${response.status}`)
}

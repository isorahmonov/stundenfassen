import nodemailer from "nodemailer"

function validiereAntwortAn(addr?: string): string | null {
  if (!addr?.trim()) return null
  const a = addr.trim()
  if (/[\r\n]/.test(a)) return null
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a)) return null
  return a
}

export async function sendEmail({
  gmailUser,
  gmailAppPassword,
  anzeigeName,
  antwortAn,
  to,
  cc,
  betreff,
  text,
  pdfBase64,
  dateiname,
}: {
  gmailUser: string
  gmailAppPassword: string
  anzeigeName?: string
  antwortAn?: string
  to: string
  cc?: string
  betreff: string
  text: string
  pdfBase64: string
  dateiname: string
}): Promise<void> {
  const from = anzeigeName?.trim() ? `${anzeigeName.trim()} <${gmailUser}>` : gmailUser
  const replyTo = validiereAntwortAn(antwortAn)

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: gmailUser, pass: gmailAppPassword },
  })
  await transporter.sendMail({
    from,
    ...(replyTo ? { replyTo } : {}),
    to,
    ...(cc ? { cc } : {}),
    subject: betreff,
    text,
    attachments: [
      {
        filename: dateiname,
        content: Buffer.from(pdfBase64, "base64"),
        contentType: "application/pdf",
      },
    ],
  })
}

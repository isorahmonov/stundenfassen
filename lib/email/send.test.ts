import { describe, it, expect, vi, beforeEach } from "vitest"

const sendMailMock = vi.fn().mockResolvedValue(undefined)
const createTransportMock = vi.fn(() => ({ sendMail: sendMailMock }))
vi.mock("nodemailer", () => ({
  default: { createTransport: createTransportMock },
}))

const { sendEmail } = await import("./send")

const base = {
  gmailUser: "login@gmail.com",
  gmailAppPassword: "xxxx xxxx xxxx xxxx",
  to: "chef@firma.de",
  betreff: "Test",
  text: "",
  pdfBase64: Buffer.from("pdf").toString("base64"),
  dateiname: "test.pdf",
}

beforeEach(() => { sendMailMock.mockClear(); createTransportMock.mockClear() })

describe("sendEmail – From-Header", () => {
  it("ohne anzeigeName: from = gmailUser", async () => {
    await sendEmail(base)
    expect(sendMailMock.mock.calls[0][0].from).toBe("login@gmail.com")
  })

  it("mit anzeigeName: from = 'Name <gmail>'", async () => {
    await sendEmail({ ...base, anzeigeName: "Max Mustermann" })
    expect(sendMailMock.mock.calls[0][0].from).toBe("Max Mustermann <login@gmail.com>")
  })

  it("login-Zugangsdaten immer gmailUser/gmailAppPassword", async () => {
    await sendEmail({ ...base, anzeigeName: "Max" })
    expect(createTransportMock).toHaveBeenCalledWith({
      service: "gmail",
      auth: { user: "login@gmail.com", pass: "xxxx xxxx xxxx xxxx" },
    })
  })
})

describe("sendEmail – Reply-To", () => {
  it("ohne antwortAn: kein replyTo", async () => {
    await sendEmail(base)
    expect(sendMailMock.mock.calls[0][0].replyTo).toBeUndefined()
  })

  it("mit gültiger antwortAn: replyTo gesetzt", async () => {
    await sendEmail({ ...base, antwortAn: "antwort@beispiel.de" })
    expect(sendMailMock.mock.calls[0][0].replyTo).toBe("antwort@beispiel.de")
  })

  it("leere antwortAn: kein replyTo", async () => {
    await sendEmail({ ...base, antwortAn: "   " })
    expect(sendMailMock.mock.calls[0][0].replyTo).toBeUndefined()
  })

  it("antwortAn mit Zeilenumbruch: abgelehnt, kein replyTo", async () => {
    await sendEmail({ ...base, antwortAn: "gut@beispiel.de\r\nBcc: bcc@beispiel.de" })
    expect(sendMailMock.mock.calls[0][0].replyTo).toBeUndefined()
  })

  it("ungültiges E-Mail-Format: kein replyTo", async () => {
    await sendEmail({ ...base, antwortAn: "kein-at-zeichen" })
    expect(sendMailMock.mock.calls[0][0].replyTo).toBeUndefined()
  })
})

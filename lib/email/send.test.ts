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
  it("verwendet gmailUser als from wenn kein absender", async () => {
    await sendEmail(base)
    expect(sendMailMock).toHaveBeenCalledOnce()
    expect(sendMailMock.mock.calls[0][0].from).toBe("login@gmail.com")
  })

  it("setzt absender als from wenn angegeben", async () => {
    await sendEmail({ ...base, absender: "Max Mustermann <max@beispiel.de>" })
    expect(sendMailMock.mock.calls[0][0].from).toBe("Max Mustermann <max@beispiel.de>")
  })

  it("login-Zugangsdaten bleiben auf gmailUser/gmailAppPassword unabhängig vom absender", async () => {
    await sendEmail({ ...base, absender: "Max Mustermann <max@beispiel.de>" })
    expect(createTransportMock).toHaveBeenCalledWith({
      service: "gmail",
      auth: { user: "login@gmail.com", pass: "xxxx xxxx xxxx xxxx" },
    })
  })

  it("leerer absender fällt auf gmailUser zurück", async () => {
    await sendEmail({ ...base, absender: "   " })
    expect(sendMailMock.mock.calls[0][0].from).toBe("login@gmail.com")
  })
})

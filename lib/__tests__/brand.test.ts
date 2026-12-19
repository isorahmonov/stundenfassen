import { describe, it, expect } from "vitest"
import { APP_VERSION, WEBSITE_URL, KONTAKT_EMAIL, COPYRIGHT_JAHR } from "@/lib/brand"

describe("brand-Konstanten", () => {
  it("WEBSITE_URL ist eine HTTPS-URL", () => {
    expect(WEBSITE_URL).toMatch(/^https:\/\//)
  })

  it("KONTAKT_EMAIL enthält @", () => {
    expect(KONTAKT_EMAIL).toContain("@")
  })

  it("COPYRIGHT_JAHR ist eine vierstellige Jahreszahl", () => {
    expect(COPYRIGHT_JAHR).toBeGreaterThanOrEqual(2024)
    expect(String(COPYRIGHT_JAHR)).toMatch(/^\d{4}$/)
  })

  it("APP_VERSION folgt dem Semver-Muster", () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+/)
  })
})

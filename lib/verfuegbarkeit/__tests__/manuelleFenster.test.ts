import { describe, it, expect } from "vitest"
import {
  effektiveBlöckeBerechnen,
  fensterZuBlock,
  vonBisValide,
  filtereEmojis,
  ermittleUeberschneidungen,
  type Ueberschreibung,
} from "../manuelleFenster"
import type { VerfuegbarkeitsBlock } from "../verfuegbarkeit"

const datum = "2027-01-20"
const autoBlöcke: VerfuegbarkeitsBlock[] = [
  { datum, start: "08:00", ende: "11:30", dauerMin: 210 },
  { datum, start: "13:00", ende: "20:00", dauerMin: 420 },
]

describe("effektiveBlöckeBerechnen – manuell", () => {
  it("manuelles Fenster 10:00–18:00 ersetzt auto-Blöcke", () => {
    const ub: Ueberschreibung = { modus: "manuell", fenster: [{ von: "10:00", bis: "18:00" }] }
    const { blöcke, nichtVerfuegbar } = effektiveBlöckeBerechnen(datum, ub, autoBlöcke)
    expect(blöcke).toHaveLength(1)
    expect(blöcke[0]).toMatchObject({ start: "10:00", ende: "18:00", dauerMin: 480 })
    expect(nichtVerfuegbar).toBe(false)
  })
})

describe("effektiveBlöckeBerechnen – Kreuz-Mitternacht", () => {
  it("auto-Blöcke vor folgetagEnde werden unterdrückt", () => {
    const folgetagDatum = "2027-01-21"
    const folgeAutoBlöcke: VerfuegbarkeitsBlock[] = [
      { datum: folgetagDatum, start: "00:00", ende: "04:00", dauerMin: 240 },
      { datum: folgetagDatum, start: "09:00", ende: "17:00", dauerMin: 480 },
    ]
    const { blöcke } = effektiveBlöckeBerechnen(folgetagDatum, undefined, folgeAutoBlöcke, "04:00")
    expect(blöcke).toHaveLength(1)
    expect(blöcke[0].start).toBe("09:00")
  })
})

describe("vonBisValide", () => {
  it("gleiche Zeit ist ungültig", () => {
    expect(vonBisValide("10:00", "10:00")).toBe(false)
  })
  it("verschiedene Zeiten sind gültig", () => {
    expect(vonBisValide("10:00", "18:00")).toBe(true)
  })
})

describe("effektiveBlöckeBerechnen – nicht_verfuegbar", () => {
  it("modus nicht_verfuegbar → leere Blöcke + nichtVerfuegbar true", () => {
    const ub: Ueberschreibung = { modus: "nicht_verfuegbar", fenster: [] }
    const { blöcke, nichtVerfuegbar } = effektiveBlöckeBerechnen(datum, ub, autoBlöcke)
    expect(blöcke).toHaveLength(0)
    expect(nichtVerfuegbar).toBe(true)
  })
})

describe("effektiveBlöckeBerechnen – auto", () => {
  it("modus auto → autoBlöcke unverändert", () => {
    const ub: Ueberschreibung = { modus: "auto", fenster: [] }
    const { blöcke, nichtVerfuegbar } = effektiveBlöckeBerechnen(datum, ub, autoBlöcke)
    expect(blöcke).toEqual(autoBlöcke)
    expect(nichtVerfuegbar).toBe(false)
  })
})

describe("filtereEmojis", () => {
  it("entfernt Emojis, behält Umlaute", () => {
    expect(filtereEmojis("Früh bis spät 😀")).toBe("Früh bis spät")
  })
})

describe("ermittleUeberschneidungen", () => {
  // 14:00 Berlin = 2027-01-20T13:00:00Z (CET = UTC+1)
  const t14 = new Date("2027-01-20T13:00:00Z")
  const t16 = new Date("2027-01-20T15:00:00Z")
  const t20 = new Date("2027-01-20T19:00:00Z")
  const t22 = new Date("2027-01-20T21:00:00Z")
  const t03next = new Date("2027-01-21T02:00:00Z") // 03:00 Berlin next day
  const t05next = new Date("2027-01-21T04:00:00Z") // 05:00 Berlin next day

  it("Schicht 12:00–20:30 überschneidet sich mit Fenster 10:00–18:00", () => {
    const eintraege = ermittleUeberschneidungen(
      { von: "10:00", bis: "18:00" },
      [],
      [{ start: "12:00", ende: "20:30" }],
    )
    expect(eintraege).toHaveLength(1)
    expect(eintraege[0].typ).toBe("schicht")
  })

  it("Termin 14:00–16:00 überschneidet sich mit Fenster 10:00–18:00", () => {
    const eintraege = ermittleUeberschneidungen(
      { von: "10:00", bis: "18:00" },
      [{ beginn: t14, ende: t16, titel: "Vorlesung" }],
      [],
    )
    expect(eintraege).toHaveLength(1)
    expect(eintraege[0].typ).toBe("termin")
  })

  it("Termin 20:00–22:00 überschneidet sich NICHT mit Fenster 10:00–18:00", () => {
    const eintraege = ermittleUeberschneidungen(
      { von: "10:00", bis: "18:00" },
      [{ beginn: t20, ende: t22, titel: "Abend" }],
      [],
    )
    expect(eintraege).toHaveLength(0)
  })

  it("Kreuz-Mitternacht 20:00–04:00: Folgetag-Termin 03:00 Berlin wird gefunden", () => {
    const eintraege = ermittleUeberschneidungen(
      { von: "20:00", bis: "04:00" },
      [],
      [],
      [{ beginn: t03next, ende: new Date(t03next.getTime() + 3600_000), titel: "Früh" }],
      [],
    )
    expect(eintraege).toHaveLength(1)
  })

  it("Kreuz-Mitternacht 20:00–04:00: Folgetag-Termin 05:00 Berlin wird NICHT gefunden", () => {
    const eintraege = ermittleUeberschneidungen(
      { von: "20:00", bis: "04:00" },
      [],
      [],
      [{ beginn: t05next, ende: new Date(t05next.getTime() + 3600_000), titel: "Morgen" }],
      [],
    )
    expect(eintraege).toHaveLength(0)
  })
})

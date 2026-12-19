import type { VerfuegbarkeitsBlock } from "./verfuegbarkeit"

export type Zeitfenster = { von: string; bis: string }
export type Ueberschreibung = { modus: "auto" | "nicht_verfuegbar" | "manuell"; fenster: Zeitfenster[] }
export type UeberschneidungsEintrag = { typ: "schicht" | "termin"; zeit: string; name: string }

function uhrzeitZuMin(s: string): number {
  const [h, m] = s.split(":").map(Number)
  return h * 60 + m
}

export function istKreuzMitternacht(von: string, bis: string): boolean {
  return bis < von
}

export function vonBisValide(von: string, bis: string): boolean {
  return von !== bis
}

export function fensterZuBlock(datum: string, f: Zeitfenster): VerfuegbarkeitsBlock {
  const dauerMin = istKreuzMitternacht(f.von, f.bis)
    ? (24 * 60 - uhrzeitZuMin(f.von)) + uhrzeitZuMin(f.bis)
    : uhrzeitZuMin(f.bis) - uhrzeitZuMin(f.von)
  return { datum, start: f.von, ende: f.bis, dauerMin }
}

export function effektiveBlöckeBerechnen(
  datum: string,
  ub: Ueberschreibung | undefined,
  autoBlöcke: VerfuegbarkeitsBlock[],
  folgetagEnde?: string,
): { blöcke: VerfuegbarkeitsBlock[]; nichtVerfuegbar: boolean } {
  if (ub?.modus === "manuell") {
    return { blöcke: ub.fenster.map(f => fensterZuBlock(datum, f)), nichtVerfuegbar: false }
  }
  if (ub?.modus === "nicht_verfuegbar") {
    return { blöcke: [], nichtVerfuegbar: true }
  }
  const blöcke = folgetagEnde
    ? autoBlöcke.filter(b => b.start >= folgetagEnde)
    : autoBlöcke
  return { blöcke, nichtVerfuegbar: false }
}

export function filtereEmojis(text: string): string {
  return text.replace(/\p{Extended_Pictographic}/gu, "").trim()
}

export function zeitenUeberschneiden(von1: string, bis1: string, von2: string, bis2: string): boolean {
  const v1 = uhrzeitZuMin(von1), b1 = uhrzeitZuMin(bis1)
  const v2 = uhrzeitZuMin(von2), b2 = uhrzeitZuMin(bis2)
  const cross1 = bis1 < von1, cross2 = bis2 < von2
  if (!cross1 && !cross2) return v1 < b2 && v2 < b1
  if (cross1 && !cross2) return v1 < b2 || v2 < b1
  if (!cross1 && cross2) return v2 < b1 || v1 < b2
  return true
}

export function ermittleUeberschneidungen(
  fenster: Zeitfenster,
  termine: Array<{ beginn: Date; ende: Date; titel: string; ganztaegig?: boolean }>,
  schichten: Array<{ start: string; ende: string; arbeitgeber?: string }>,
  nextDayTermine?: Array<{ beginn: Date; ende: Date; titel: string; ganztaegig?: boolean }>,
  nextDaySchichten?: Array<{ start: string; ende: string; arbeitgeber?: string }>,
): UeberschneidungsEintrag[] {
  const result: UeberschneidungsEintrag[] = []
  const isKreuz = istKreuzMitternacht(fenster.von, fenster.bis)
  const berlinUhr = (d: Date) =>
    d.toLocaleTimeString("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" })

  for (const t of termine) {
    if (t.ganztaegig) {
      result.push({ typ: "termin", zeit: "", name: t.titel })
      continue
    }
    const tVon = berlinUhr(t.beginn)
    const tBis = berlinUhr(t.ende)
    if (zeitenUeberschneiden(fenster.von, fenster.bis, tVon, tBis)) {
      result.push({ typ: "termin", zeit: `${tVon}–${tBis}`, name: t.titel })
    }
  }

  for (const s of schichten) {
    if (zeitenUeberschneiden(fenster.von, fenster.bis, s.start, s.ende)) {
      result.push({ typ: "schicht", zeit: `${s.start}–${s.ende}`, name: s.arbeitgeber ?? "" })
    }
  }

  if (isKreuz) {
    for (const t of nextDayTermine ?? []) {
      if (t.ganztaegig) continue
      const tVon = berlinUhr(t.beginn)
      const tBis = berlinUhr(t.ende)
      if (tVon < fenster.bis) {
        result.push({ typ: "termin", zeit: `${tVon}–${tBis}`, name: t.titel })
      }
    }
    for (const s of nextDaySchichten ?? []) {
      if (s.start < fenster.bis) {
        result.push({ typ: "schicht", zeit: `${s.start}–${s.ende}`, name: s.arbeitgeber ?? "" })
      }
    }
  }

  return result
}

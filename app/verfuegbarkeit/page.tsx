"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { auth, db } from "@/lib/firebase/client"
import { addDoc, collection, deleteDoc, doc, getDocs, orderBy, query, serverTimestamp, setDoc } from "firebase/firestore"
import { uid } from "@/lib/storage/firestore/shared"
import {
  berechneVerfuegbarkeit,
  einstellungenVonArbeitgeber,
  NEUTRALE_EINSTELLUNGEN,
  type TerminMitStatus,
  type VerfuegbarkeitsBlock,
} from "@/lib/verfuegbarkeit/verfuegbarkeit"
import { aktuellerSonntagStr, snapZuSonntag, toISODatum, wochenDaten } from "@/lib/verfuegbarkeit/wochenDaten"
import { PDFVerfuegbarkeitButton } from "@/app/components/PDFVerfuegbarkeitButton"
import { EmailVerfuegbarkeitButton } from "@/app/components/EmailVerfuegbarkeitButton"
import type { Bundesland, Employer, GeplanteSchicht, VerfuegbarkeitsEinstellungenArbeitgeber } from "@/lib/types"
import { feiertagName, istFeiertag } from "@/lib/calc/holidays"
import {
  type TerminRoh,
  getCachedTermine,
  setCachedTermine,
  getStaleTermine,
  getStaleTimestamp,
  loadSavedSelection,
  saveSelection,
} from "@/lib/verfuegbarkeit/eventCache"
import { resolveStatus } from "@/lib/verfuegbarkeit/status"
import { employers as employersRepo, geplanteSchichten as geplanteRepo, settings as settingsRepo, shifts as shiftsRepo } from "@/lib/storage"
import { sortByFavoriten, getInitialSingleEmployerId } from "@/lib/favorites"
import type { Locale } from "@/lib/i18n"
import { EinrichtungsDialog, sollDialogOeffnen } from "../components/EinrichtungsDialog"
import { KeinArbeitgeberKarte } from "../components/KeinArbeitgeberKarte"
import { useLang, useT } from "@/app/components/LangProvider"
import { type Zeitfenster, type Ueberschreibung, type UeberschneidungsEintrag, istKreuzMitternacht, vonBisValide, fensterZuBlock, effektiveBlöckeBerechnen, ermittleUeberschneidungen } from "@/lib/verfuegbarkeit/manuelleFenster"
import { BaseDialog } from "../components/BaseDialog"

// ─── Typen ───────────────────────────────────────────────────────────────────

interface KalenderInfo { id: string; name: string; farbe: string; defaultStatus: "LOCKED" | "FLEXIBLE" }

interface ArchivEintrag {
  id: string
  erstelltAm: Date
  datumVon: string
  datumBis: string
  kalenderwochen: number[]
  gesamtMinuten: number
  employerId?: string
}

// ─── Hilfsfunktionen ─────────────────────────────────────────────────────────

const BERLIN = "Europe/Berlin"

function berlinDatumStr(date: Date): string {
  return date.toLocaleDateString("sv", { timeZone: BERLIN })
}

function berlinUhrzeit(isoStr: string): string {
  return new Date(isoStr).toLocaleTimeString("de-DE", {
    timeZone: BERLIN, hour: "2-digit", minute: "2-digit",
  })
}

function formatTagKopf(datum: string, locale = "de-DE"): string {
  return new Date(datum + "T12:00:00Z").toLocaleDateString(locale, {
    timeZone: BERLIN, weekday: "long", day: "2-digit", month: "2-digit",
  })
}

function blockKey(b: VerfuegbarkeitsBlock): string {
  return `${b.datum}|${b.start}|${b.ende}`
}

function parseDatum(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number)
  return new Date(y, m - 1, d, 12)
}

function formatDauerMin(min: number): string {
  return (min / 60).toFixed(1).replace(".", ",") + " Std"
}

function uhrzeitZuMin(s: string): number {
  const [h, m] = s.split(":").map(Number)
  return h * 60 + m
}

function naechsterTag(datum: string): string {
  const [y, m, d] = datum.split("-").map(Number)
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)
}

async function getToken(): Promise<string> {
  const t = await auth.currentUser?.getIdToken()
  if (!t) throw new Error("Nicht angemeldet")
  return t
}

async function apiGet(path: string): Promise<unknown> {
  const token = await getToken()
  const res = await fetch(path, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const b = await res.json().catch(() => ({}))
    throw new Error(`${res.status}: ${(b as Record<string, string>).fehler ?? res.statusText}`)
  }
  return res.json()
}

// ─── Termine aus Einstellungen ────────────────────────────────────────────────

function festeSperrzeitenTermine(
  einst: VerfuegbarkeitsEinstellungenArbeitgeber,
  tage: string[],
): TerminMitStatus[] {
  return tage.flatMap((datum) => {
    const wochentag = parseDatum(datum).getDay()  // 0=So…6=Sa
    return einst.festeSperrzeiten
      .filter((s) => s.wochentag === wochentag)
      .map((s) => ({
        uid: `fest-${datum}-${s.von}`,
        titel: s.bezeichnung,
        beginn: new Date(`${datum}T${s.von}:00`),
        ende:   new Date(`${datum}T${s.bis}:00`),
        ganztaegig: false,
        status: "LOCKED" as const,
      }))
  })
}

function feiertagsTermine(tage: string[], bundesland: Bundesland): TerminMitStatus[] {
  return tage.flatMap((datum) => {
    const date = new Date(datum + "T12:00:00")
    if (!istFeiertag(date, bundesland)) return []
    return [{
      uid: `feiertag-${datum}`,
      titel: feiertagName(date, bundesland)!,
      beginn: new Date(datum + "T00:00:00Z"),
      ende: new Date(new Date(datum + "T00:00:00Z").getTime() + 86_400_000),
      ganztaegig: true,
      status: "LOCKED" as const,
    }]
  })
}

function geplanteTermine(schichten: GeplanteSchicht[], alleTage: string[]): TerminMitStatus[] {
  const tageSet = new Set(alleTage)
  return schichten
    .filter((s) => tageSet.has(s.datum))
    .map((s) => ({
      uid: `geplant-${s.id}`,
      titel: "Schicht",
      beginn: new Date(`${s.datum}T${s.start}:00`),
      ende:   new Date(`${s.datum}T${s.ende}:00`),
      ganztaegig: false,
      status: "LOCKED" as const,
    }))
}

// ─── Komponente ───────────────────────────────────────────────────────────────

export default function VerfuegbarkeitPage() {
  const { locale } = useLang()
  const t = useT()

  const [startSonntagStr, setStartSonntagStr] = useState(aktuellerSonntagStr)
  const [anzahlWochen, setAnzahlWochen] = useState(2)

  const [alleAktiveArbeitgeber, setAlleAktiveArbeitgeber] = useState<Employer[]>([])
  const [arbeitgeberGeladen, setArbeitgeberGeladen] = useState(false)
  const [selectedEmployerId, setSelectedEmployerId] = useState<string>("")

  const [kalender, setKalender] = useState<KalenderInfo[]>([])
  const [termine, setTermine] = useState<TerminMitStatus[]>([])
  const [verfBlöcke, setVerfBlöcke] = useState<VerfuegbarkeitsBlock[]>([])
  const [laden, setLaden] = useState(false)
  const [fehler, setFehler] = useState("")
  const [kalenderFehler, setKalenderFehler] = useState<Record<string, string>>({})
  const [kalenderStaleStand, setKalenderStaleStand] = useState<Record<string, number>>({})

  const [ausgewaehlt, setAusgewaehlt] = useState<Set<string>>(new Set())
  const [archivListe, setArchivListe] = useState<ArchivEintrag[]>([])
  const [geplanteSchichtenListe, setGeplanteSchichtenListe] = useState<GeplanteSchicht[]>([])

  const [einrichtungsId, setEinrichtungsId] = useState<string | null>(null)
  const einrichtungsEmployer = einrichtungsId ? alleAktiveArbeitgeber.find((e) => e.id === einrichtungsId) : undefined

  const [dokSprache, setDokSprache] = useState<Locale>("de")

  const [zuletztAktualisiert, setZuletztAktualisiert] = useState<Date | null>(null)
  const letzterRefreshRef = useRef(0)
  const berechneFetchRef = useRef<(opts?: { force?: boolean }) => Promise<void>>(async () => {})

  const [notizen, setNotizen] = useState<Record<string, string>>({})
  const [notizBearbeitung, setNotizBearbeitung] = useState<string | null>(null)
  const [notizText, setNotizText] = useState("")
  const [ueberschreibungen, setUeberschreibungen] = useState<Record<string, Ueberschreibung>>({})
  const [editorDatum, setEditorDatum] = useState<string | null>(null)
  const [editorFenster, setEditorFenster] = useState<Zeitfenster[]>([])
  const [editorFehler, setEditorFehler] = useState<string | null>(null)
  const [ueberschneidungsDialog, setUeberschneidungsDialog] = useState<{
    datum: string; fenster: Zeitfenster[]; eintraege: UeberschneidungsEintrag[]
  } | null>(null)

  // Ausgewählter Arbeitgeber
  const selectedEmployer = alleAktiveArbeitgeber.find((e) => e.id === selectedEmployerId) ?? null
  const einst: VerfuegbarkeitsEinstellungenArbeitgeber = selectedEmployer?.verfuegbarkeit ?? NEUTRALE_EINSTELLUNGEN
  const bundesland = (selectedEmployer?.bundesland ?? "HH") as Bundesland

  // Beim Start: Arbeitgeber, Kalender und geplante Schichten laden
  useEffect(() => {
    employersRepo.findAktive().then((emps) => {
      const sorted = sortByFavoriten(emps)
      setAlleAktiveArbeitgeber(sorted)
      if (sorted.length > 0) {
        let lastUsed: string | null = null
        try { lastUsed = localStorage.getItem(`sf_last_employer_${uid()}`) } catch { /* ignore */ }
        const initialId = getInitialSingleEmployerId(sorted, lastUsed) ?? sorted[0].id
        setSelectedEmployerId(initialId)
        const emp = sorted.find(e => e.id === initialId) ?? sorted[0]
        if (sollDialogOeffnen(emp)) setEinrichtungsId(emp.id)
      }
      setArbeitgeberGeladen(true)
    }).catch(() => { setArbeitgeberGeladen(true) })

    apiGet("/api/ical")
      .then((d) => setKalender((d as { kalender: KalenderInfo[] }).kalender))
      .catch((e) => setFehler(String(e)))

    geplanteRepo.findAlle().then(setGeplanteSchichtenListe).catch(() => {})

    settingsRepo.get().then((s) => { if (s?.dokSprache) setDokSprache(s.dokSprache) }).catch(() => {})

    const u = uid()
    Promise.all([
      getDocs(collection(db, "users", u, "slot_notizen")),
      getDocs(collection(db, "users", u, "slot_ueberschreibungen")),
    ]).then(([notizSnap, ubSnap]) => {
      const nMap: Record<string, string> = {}
      notizSnap.docs.forEach(nd => { nMap[nd.id] = nd.data().text as string })
      setNotizen(nMap)
      const ubMap: Record<string, Ueberschreibung> = {}
      ubSnap.docs.forEach(nd => {
        const d = nd.data()
        ubMap[nd.id] = {
          modus: (d.modus ?? "auto") as "auto" | "nicht_verfuegbar" | "manuell",
          fenster: (d.fenster ?? []) as { von: string; bis: string }[],
        }
      })
      setUeberschreibungen(ubMap)
    }).catch(() => {})
  }, [])

  useEffect(() => { ladeArchiv() }, [])

  async function ladeArchiv() {
    try {
      const snap = await getDocs(
        query(collection(db, "users", uid(), "verfuegbarkeit_archiv"), orderBy("erstelltAm", "desc")),
      )
      setArchivListe(
        snap.docs.map((d) => {
          const data = d.data()
          return {
            id: d.id,
            erstelltAm: (data.erstelltAm as { toDate(): Date }).toDate(),
            datumVon: data.datumVon as string,
            datumBis: data.datumBis as string,
            kalenderwochen: data.kalenderwochen as number[],
            gesamtMinuten: data.gesamtMinuten as number,
            employerId: data.employerId as string | undefined,
          }
        }),
      )
    } catch { /* Archiv-Fehler sind nicht kritisch */ }
  }

  const berechneFetch = useCallback(async ({ force = false }: { force?: boolean } = {}) => {
    if (kalender.length === 0) return
    setFehler("")
    setKalenderFehler({})
    setKalenderStaleStand({})

    const wochen = wochenDaten(startSonntagStr, anzahlWochen)
    const von = wochen[0][0]
    const bis = wochen[wochen.length - 1][6]
    const alleTage = wochen.flat()

    // Erlaubte Tage aus Einstellungen (wochentage: 0=So…6=Sa, entspricht Index in der Woche)
    const erlaubteTage = alleTage.filter((_, i) => einst.wochentage.includes(i % 7))

    function verarbeiteRohdaten(rohdaten: { roh: TerminRoh[]; k: KalenderInfo }[]) {
      const alleTermine: TerminMitStatus[] = []
      for (const { roh, k } of rohdaten) {
        for (const termin of roh) {
          alleTermine.push({
            uid: termin.uid, titel: termin.titel,
            beginn: new Date(termin.beginn), ende: new Date(termin.ende),
            ganztaegig: termin.ganztaegig, ort: termin.ort,
            status: resolveStatus(termin.titel, k.defaultStatus),
          })
        }
      }
      const feiertage = feiertagsTermine(alleTage, bundesland)
      const festeSperrzeiten = festeSperrzeitenTermine(einst, alleTage)
      const geplant = geplanteTermine(geplanteSchichtenListe, alleTage)
      const mitAllem = [...alleTermine, ...feiertage, ...festeSperrzeiten, ...geplant]
      setTermine(mitAllem)
      setVerfBlöcke(
        berechneVerfuegbarkeit(mitAllem, erlaubteTage, einstellungenVonArbeitgeber(einst)),
      )
    }

    // Stale-while-revalidate
    if (!force) {
      const staleEintraege = kalender.map((k) => ({
        k, roh: getStaleTermine(`${k.id}_${von}_${bis}`),
      }))
      if (staleEintraege.every(({ roh }) => roh !== null)) {
        verarbeiteRohdaten(staleEintraege.map(({ k, roh }) => ({ k, roh: roh! })))
        if (kalender.every((k) => getCachedTermine(`${k.id}_${von}_${bis}`) !== null)) {
          letzterRefreshRef.current = Date.now()
          return
        }
      }
    }

    const hatStaleDaten = !force && kalender.every(
      (k) => getStaleTermine(`${k.id}_${von}_${bis}`) !== null,
    )
    if (!hatStaleDaten) setLaden(true)

    try {
      // Bestätigte Shifts anderer Arbeitgeber im Datumsbereich (Cross-Employer-Blocking)
      let confirmedTermine: TerminMitStatus[] = []
      try {
        const confirmedShifts = await shiftsRepo.findByDatumsbereich(von, bis)
        confirmedTermine = confirmedShifts.map((s) => ({
          uid: `shift-${s.id}`,
          titel: "Schicht",
          beginn: new Date(`${s.datum}T${s.start}:00`),
          ende:   new Date(`${s.datum}T${s.ende}:00`),
          ganztaegig: false,
          status: "LOCKED" as const,
        }))
      } catch {
        setFehler(t("VERF_SCHICHTEN_LADEN_FEHLER"))
      }

      const ergebnisseRaw = await Promise.allSettled(
        kalender.map(async (k) => {
          const cacheKey = `${k.id}_${von}_${bis}`
          const url = `/api/ical?id=${k.id}&von=${von}&bis=${bis}${force ? "&refresh=true" : ""}`
          const data = await apiGet(url) as { termine: TerminRoh[] }
          setCachedTermine(cacheKey, data.termine)
          return { k, roh: data.termine }
        }),
      )

      const neueKalenderFehler: Record<string, string> = {}
      const neueKalenderStaleStand: Record<string, number> = {}
      const ergebnisse = ergebnisseRaw
        .map((res, i) => {
          if (res.status === "fulfilled") return res.value
          const k = kalender[i]
          const msg = res.reason instanceof Error
            ? res.reason.message
            : "Kalender konnte nicht geladen werden."
          neueKalenderFehler[k.id] = msg
          const cacheKey = `${k.id}_${von}_${bis}`
          const stale = getStaleTermine(cacheKey)
          if (stale !== null) {
            const ts = getStaleTimestamp(cacheKey)
            if (ts !== null) neueKalenderStaleStand[k.id] = ts
            return { k, roh: stale }
          }
          return null
        })
        .filter((x): x is { k: KalenderInfo; roh: TerminRoh[] } => x !== null)
      if (Object.keys(neueKalenderFehler).length > 0) setKalenderFehler(neueKalenderFehler)
      if (Object.keys(neueKalenderStaleStand).length > 0) setKalenderStaleStand(neueKalenderStaleStand)

      const alleKalTermine: TerminMitStatus[] = []
      for (const { roh, k } of ergebnisse) {
        for (const termin of roh) {
          alleKalTermine.push({
            uid: termin.uid, titel: termin.titel,
            beginn: new Date(termin.beginn), ende: new Date(termin.ende),
            ganztaegig: termin.ganztaegig, ort: termin.ort,
            status: resolveStatus(termin.titel, k.defaultStatus),
          })
        }
      }

      const feiertage = feiertagsTermine(alleTage, bundesland)
      const festeSperrzeiten = festeSperrzeitenTermine(einst, alleTage)
      const geplant = geplanteTermine(geplanteSchichtenListe, alleTage)
      const mitAllem = [...alleKalTermine, ...feiertage, ...festeSperrzeiten, ...geplant, ...confirmedTermine]
      setTermine(mitAllem)
      setVerfBlöcke(
        berechneVerfuegbarkeit(mitAllem, erlaubteTage, einstellungenVonArbeitgeber(einst)),
      )
      letzterRefreshRef.current = Date.now()
      setZuletztAktualisiert(new Date())
    } catch (e) {
      setFehler(String(e))
    } finally {
      setLaden(false)
    }
  }, [kalender, startSonntagStr, anzahlWochen, bundesland, geplanteSchichtenListe, einst, selectedEmployerId, t])

  useEffect(() => { berechneFetchRef.current = berechneFetch })

  useEffect(() => { berechneFetch() }, [berechneFetch])

  // Tab-Fokus: automatisch neu laden (max. alle 60 Sekunden)
  useEffect(() => {
    function handleVisible() {
      if (document.visibilityState !== "visible") return
      if (Date.now() - letzterRefreshRef.current < 60_000) return
      berechneFetchRef.current()
    }
    document.addEventListener("visibilitychange", handleVisible)
    window.addEventListener("focus", handleVisible)
    return () => {
      document.removeEventListener("visibilitychange", handleVisible)
      window.removeEventListener("focus", handleVisible)
    }
  }, [])

  useEffect(() => {
    setAusgewaehlt(loadSavedSelection(startSonntagStr))
  }, [startSonntagStr])

  function toggleBlock(b: VerfuegbarkeitsBlock) {
    const key = blockKey(b)
    setAusgewaehlt((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      saveSelection(startSonntagStr, next)
      return next
    })
  }

  async function speichereNotiz(datum: string, text: string) {
    const ref = doc(db, "users", uid(), "slot_notizen", datum)
    if (text.trim() === "") {
      await deleteDoc(ref)
      setNotizen(prev => { const n = { ...prev }; delete n[datum]; return n })
    } else {
      await setDoc(ref, { text: text.trim(), geaendertAm: serverTimestamp() })
      setNotizen(prev => ({ ...prev, [datum]: text.trim() }))
    }
    setNotizBearbeitung(null)
  }

  async function speichereUeberschreibung(datum: string, ub: Ueberschreibung | null) {
    const ref = doc(db, "users", uid(), "slot_ueberschreibungen", datum)
    if (ub === null || ub.modus === "auto") {
      await deleteDoc(ref)
      setUeberschreibungen(prev => { const n = { ...prev }; delete n[datum]; return n })
    } else {
      await setDoc(ref, { modus: ub.modus, fenster: ub.fenster, geaendertAm: serverTimestamp() })
      setUeberschreibungen(prev => ({ ...prev, [datum]: ub }))
    }
  }

  async function handleSpeichern(datum: string) {
    for (const f of editorFenster) {
      if (!vonBisValide(f.von, f.bis)) {
        setEditorFehler(t("SLOT_FEHLER_GLEICH"))
        return
      }
    }
    setEditorFehler(null)
    if (editorFenster.length === 0) {
      await speichereUeberschreibung(datum, null)
      setEditorDatum(null)
      return
    }
    const kalTermine = (termineNachDatum[datum] ?? [])
      .filter(ev => ev.status !== "RELEASED" && !ev.uid.startsWith("geplant-"))
    const schichtenHeute = geplanteSchichtenListe
      .filter(s => s.datum === datum)
      .map(s => ({ start: s.start, ende: s.ende }))

    let alleEintraege: UeberschneidungsEintrag[] = []
    for (const f of editorFenster) {
      const isKreuz = istKreuzMitternacht(f.von, f.bis)
      const nd = naechsterTag(datum)
      const tNaechster = isKreuz
        ? (termineNachDatum[nd] ?? []).filter(ev => ev.status !== "RELEASED" && !ev.uid.startsWith("geplant-"))
        : undefined
      const nsNaechster = isKreuz
        ? geplanteSchichtenListe.filter(s => s.datum === nd).map(s => ({ start: s.start, ende: s.ende }))
        : undefined
      const eintraege = ermittleUeberschneidungen(
        f,
        kalTermine.map(ev => ({ beginn: ev.beginn, ende: ev.ende, titel: ev.titel, ganztaegig: ev.ganztaegig })),
        schichtenHeute,
        tNaechster?.map(ev => ({ beginn: ev.beginn, ende: ev.ende, titel: ev.titel, ganztaegig: ev.ganztaegig })),
        nsNaechster,
      )
      alleEintraege = [...alleEintraege, ...eintraege.filter(e => !alleEintraege.some(ex => ex.zeit === e.zeit && ex.name === e.name))]
    }
    if (alleEintraege.length > 0) {
      setUeberschneidungsDialog({ datum, fenster: editorFenster, eintraege: alleEintraege })
      return
    }
    await speichereUeberschreibung(datum, { modus: "manuell", fenster: editorFenster })
    setEditorDatum(null)
  }

  async function nachExport() {
    const manuelleBlöcke = Object.entries(ueberschreibungen)
      .filter(([_, ub]) => ub.modus === "manuell")
      .flatMap(([datum, ub]) => ub.fenster.map(f => fensterZuBlock(datum, f)))
    const ausgewaehlteAutoBlöcke = verfBlöcke
      .filter(b => !ueberschreibungen[b.datum] || ueberschreibungen[b.datum].modus === "auto")
      .filter(b => ausgewaehlt.has(blockKey(b)))
    const exportBlöcke = [...ausgewaehlteAutoBlöcke, ...manuelleBlöcke]
    const wochen = wochenDaten(startSonntagStr, anzahlWochen)
    let kwNummern: number[] = []
    if (einst.kwSystem === "tkmaxx" && einst.kwAnker) {
      const { tkWoche } = await import("@/lib/verfuegbarkeit/kwBerechnung")
      kwNummern = wochen.map((w) => tkWoche(w[0], einst.kwAnker!))
    }
    await addDoc(collection(db, "users", uid(), "verfuegbarkeit_archiv"), {
      erstelltAm: serverTimestamp(),
      datumVon: wochen[0][0],
      datumBis: wochen[wochen.length - 1][6],
      kalenderwochen: kwNummern,
      gesamtMinuten: exportBlöcke.reduce((s, b) => s + b.dauerMin, 0),
      bloecke: exportBlöcke.map((b) => ({ datum: b.datum, start: b.start, ende: b.ende })),
      ...(selectedEmployerId ? { employerId: selectedEmployerId } : {}),
    })
    ladeArchiv()
  }

  // Abgeleitete Werte
  const manuelleBlöcke: VerfuegbarkeitsBlock[] = Object.entries(ueberschreibungen)
    .filter(([_, ub]) => ub.modus === "manuell")
    .flatMap(([datum, ub]) => ub.fenster.map(f => fensterZuBlock(datum, f)))
  const kreuzMitternachtEnde: Record<string, string> = Object.fromEntries(
    manuelleBlöcke
      .filter(b => istKreuzMitternacht(b.start, b.ende))
      .map(b => [naechsterTag(b.datum), b.ende])
  )
  const ausgewaehlteAutoBlöcke = verfBlöcke
    .filter(b => !ueberschreibungen[b.datum] || ueberschreibungen[b.datum].modus === "auto")
    .filter(b => ausgewaehlt.has(blockKey(b)))
  const ausgewaehlteBlöcke = [...ausgewaehlteAutoBlöcke, ...manuelleBlöcke]
  const gesamtMin = ausgewaehlteBlöcke.reduce((s, b) => s + b.dauerMin, 0)
  const wochen = wochenDaten(startSonntagStr, anzahlWochen)
  const mindestStdText = `${(einst.mindestdauerMin / 60).toFixed(0).replace(".0", "")} Std`

  const verfBlöckeNachDatum = verfBlöcke.reduce<Record<string, VerfuegbarkeitsBlock[]>>(
    (acc, b) => { (acc[b.datum] ??= []).push(b); return acc },
    {},
  )
  const termineNachDatum = termine.reduce<Record<string, TerminMitStatus[]>>(
    (acc, termin) => {
      const datum = berlinDatumStr(termin.beginn)
      ;(acc[datum] ??= []).push(termin)
      return acc
    },
    {},
  )

  const BUNDESLAENDER: { value: Bundesland; label: string }[] = [
    { value: "BB", label: "Brandenburg" }, { value: "BE", label: "Berlin" },
    { value: "BW", label: "Baden-Württemberg" }, { value: "BY", label: "Bayern" },
    { value: "HB", label: "Bremen" }, { value: "HE", label: "Hessen" },
    { value: "HH", label: "Hamburg" }, { value: "MV", label: "Mecklenburg-Vorpommern" },
    { value: "NI", label: "Niedersachsen" }, { value: "NW", label: "Nordrhein-Westfalen" },
    { value: "RP", label: "Rheinland-Pfalz" }, { value: "SH", label: "Schleswig-Holstein" },
    { value: "SL", label: "Saarland" }, { value: "SN", label: "Sachsen" },
    { value: "ST", label: "Sachsen-Anhalt" }, { value: "TH", label: "Thüringen" },
  ]

  return (
    <main className="min-h-screen sf-page">
      <div className="mx-auto max-w-2xl px-4 pt-6">

        {/* Kein Arbeitgeber */}
        {arbeitgeberGeladen && alleAktiveArbeitgeber.length === 0 && (
          <div className="pt-10">
            <KeinArbeitgeberKarte />
          </div>
        )}

        {/* ── Kopfzeile ─────────────────────────────────────────────────── */}
        <header className="mb-6">
          <div className="flex items-center justify-between mb-4">
            <h1 className="text-base font-semibold sf-text">{t("VERF_TITEL")}</h1>
            <div className="flex items-center gap-2">
              {zuletztAktualisiert && (
                <span className="text-xs sf-text-3 tabular-nums">
                  {zuletztAktualisiert.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
              <button
                onClick={() => berechneFetch({ force: true })}
                disabled={laden}
                className="w-8 h-8 flex items-center justify-center rounded-full text-stone-400 hover:bg-stone-100 dark:hover:bg-neutral-800 active:scale-90 transition-all disabled:opacity-40"
                aria-label={t("VERF_KALENDER_AKTUALISIEREN")}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M2 8a6 6 0 0 1 11.3-2.8"/>
                  <path d="M14 8a6 6 0 0 1-11.3 2.8"/>
                  <polyline points="13.5 2 13.5 5.2 10.3 5.2"/>
                  <polyline points="2.5 14 2.5 10.8 5.7 10.8"/>
                </svg>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap gap-3 items-end">

            {/* Arbeitgeber-Auswahl */}
            {alleAktiveArbeitgeber.length > 1 && (
              <div>
                <label className="block text-xs sf-text-2 mb-1">{t("ARBEITGEBER_LABEL")}</label>
                <select
                  value={selectedEmployerId}
                  onChange={(e) => setSelectedEmployerId(e.target.value)}
                  className="rounded-xl border border-stone-200 dark:border-neutral-700 sf-input px-3 py-2 text-sm sf-text outline-none focus:border-stone-400 dark:focus:border-neutral-500 focus:ring-2 focus:ring-stone-200 dark:focus:ring-neutral-700 transition-shadow"
                >
                  {alleAktiveArbeitgeber.map((e) => (
                    <option key={e.id} value={e.id}>{e.name}</option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="block text-xs sf-text-2 mb-1">{t("VERF_AB_LABEL")}</label>
              <input
                type="date"
                value={startSonntagStr}
                onChange={(e) => {
                  if (!e.target.value) return
                  setStartSonntagStr(toISODatum(snapZuSonntag(new Date(e.target.value + "T12:00:00Z"))))
                }}
                className="rounded-xl border border-stone-200 dark:border-neutral-700 sf-input px-3 py-2 text-sm sf-text outline-none focus:border-stone-400 dark:focus:border-neutral-500 focus:ring-2 focus:ring-stone-200 dark:focus:ring-neutral-700 transition-shadow"
              />
            </div>

            <div>
              <label className="block text-xs sf-text-2 mb-1">{t("VERF_WOCHEN_LABEL")}</label>
              <select
                value={anzahlWochen}
                onChange={(e) => setAnzahlWochen(Number(e.target.value))}
                className="rounded-xl border border-stone-200 dark:border-neutral-700 sf-input px-3 py-2 text-sm sf-text outline-none focus:border-stone-400 dark:focus:border-neutral-500 focus:ring-2 focus:ring-stone-200 dark:focus:ring-neutral-700 transition-shadow"
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs sf-text-2 mb-1">{t("VERF_BUNDESLAND_LABEL")}</label>
              <select
                value={bundesland}
                onChange={() => {/* wird aus Arbeitgeber gelesen */}}
                disabled
                className="rounded-xl border border-stone-200 dark:border-neutral-700 sf-input px-3 py-2 text-sm sf-text outline-none opacity-60"
              >
                {BUNDESLAENDER.map((bl) => (
                  <option key={bl.value} value={bl.value}>{bl.label} ({bl.value})</option>
                ))}
              </select>
            </div>
          </div>
        </header>

        {selectedEmployer?.verfuegbarkeit?.einrichtungUebersprungen === true &&
          selectedEmployer.verfuegbarkeit.einrichtungBestaetigt !== true && (
          <div className="mb-4 flex items-center justify-between gap-4 rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-4 py-3">
            <p className="text-sm text-amber-800 dark:text-amber-300">
              {t("VERF_NICHT_EINGERICHTET").replace("{name}", selectedEmployer.name)}
            </p>
            <button
              onClick={() => setEinrichtungsId(selectedEmployer.id)}
              className="shrink-0 text-sm font-semibold text-amber-700 dark:text-amber-400 hover:underline"
            >
              {t("JETZT_EINRICHTEN")}
            </button>
          </div>
        )}

        <p className="text-xs sf-text-3 -mt-2 mb-4">
          {t("VERF_GOOGLE_HINWEIS")}
        </p>

        {fehler && (
          <div className="mb-4 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-xl px-4 py-3">
            <p className="text-xs font-mono text-red-700 dark:text-red-300 break-all">{fehler}</p>
          </div>
        )}

        {Object.keys(kalenderFehler).length > 0 && (
          <div className="mb-4 space-y-2">
            {Object.entries(kalenderFehler).map(([id, msg]) => {
              const k = kalender.find((kal) => kal.id === id)
              const ts = kalenderStaleStand[id]
              const standStr = ts
                ? new Date(ts).toLocaleString(locale, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
                : null
              const kalName = k?.name ?? id
              return (
                <div key={id} className="bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-xl px-4 py-3">
                  <p className="text-xs font-medium text-amber-800 dark:text-amber-200">
                    {standStr
                      ? t("VERF_KALENDER_FEHLER_MIT_STAND").replace("{name}", kalName).replace("{stand}", standStr)
                      : t("VERF_KALENDER_FEHLER_OHNE_STAND").replace("{name}", kalName)}
                  </p>
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">{msg}</p>
                </div>
              )
            })}
          </div>
        )}

        {kalender.length === 0 && !laden && (
          <div className="sf-card rounded-2xl p-8 text-center shadow-sm">
            <p className="text-sm sf-text-2">{t("VERF_KEINE_KALENDER")}</p>
            <p className="text-xs sf-text-3 mt-1">
              {t("VERF_KALENDER_PROFIL_VOR")}{" "}
              <a href="/profil" className="underline">{t("VERF_KALENDER_PROFIL_LINK")}</a>
              {" "}{t("VERF_KALENDER_PROFIL_NACH")}
            </p>
          </div>
        )}

        {verfBlöcke.length > 0 && (
          <div className="sf-card rounded-2xl px-4 py-3 mb-4 shadow-sm flex items-center justify-between gap-4">
            <div>
              <p className="text-xs sf-text-2">{t("VERF_AUSGEWAEHLT")}</p>
              <p className="text-lg font-semibold sf-text nums">{formatDauerMin(gesamtMin)}</p>
            </div>
            <div className="flex items-center gap-2">
              <PDFVerfuegbarkeitButton
                startSonntagStr={startSonntagStr}
                anzahlWochen={anzahlWochen}
                ausgewaehlt={ausgewaehlteBlöcke}
                bundesland={bundesland}
                employer={selectedEmployer}
                onNachExport={nachExport}
                onEinrichten={selectedEmployerId ? () => setEinrichtungsId(selectedEmployerId) : undefined}
                locale={dokSprache}
                ueberschreibungen={ueberschreibungen}
                notizen={notizen}
              />
              <EmailVerfuegbarkeitButton
                startSonntagStr={startSonntagStr}
                anzahlWochen={anzahlWochen}
                ausgewaehlt={ausgewaehlteBlöcke}
                bundesland={bundesland}
                employer={selectedEmployer}
                onNachExport={nachExport}
                onEinrichten={selectedEmployerId ? () => setEinrichtungsId(selectedEmployerId) : undefined}
                locale={dokSprache}
                ueberschreibungen={ueberschreibungen}
                notizen={notizen}
              />
            </div>
          </div>
        )}

        {laden ? (
          <WochenSkeleton anzahlWochen={anzahlWochen} />
        ) : (
          <div className="space-y-6 pb-4">
            {wochen.map((wocheDaten, wi) => (
              <section key={wocheDaten[0]}>
                <div className="flex items-center gap-3 mb-3">
                  <span className="text-xs font-semibold sf-text-2 uppercase tracking-wide">
                    {t("VERF_WOCHE")} {wi + 1}
                  </span>
                  <div className="flex-1 h-px bg-stone-200 dark:bg-neutral-800" />
                </div>

                <div className="space-y-2">
                  {wocheDaten.map((datum, tagIdx) => {
                    const wochentagNr = tagIdx % 7   // 0=So, 1=Mo…6=Sa
                    const istErlaubt = einst.wochentage.includes(wochentagNr)
                    const date = parseDatum(datum)
                    const feiertag = feiertagName(date, bundesland)
                    const blöcke = verfBlöckeNachDatum[datum] ?? []
                    const termineHeute = (termineNachDatum[datum] ?? []).filter(
                      (termin) => termin.status !== "RELEASED",
                    )
                    const ub = ueberschreibungen[datum]
                    const folgetagEnde = kreuzMitternachtEnde[datum]
                    const { blöcke: anzeigeBlöcke, nichtVerfuegbar: manuelNichtVerfuegbar } = effektiveBlöckeBerechnen(
                      datum, ub, blöcke, folgetagEnde
                    )
                    const effektivNichtVerfuegbar = manuelNichtVerfuegbar ||
                      ((!ub || ub.modus === "auto") && (!istErlaubt || !!feiertag))
                    const hatNotiz = !!notizen[datum]
                    const bearbeitetNotizHeute = notizBearbeitung === datum
                    const editorOffen = editorDatum === datum
                    const istAngepasst = ub?.modus === "manuell" || ub?.modus === "nicht_verfuegbar"

                    return (
                      <div
                        key={datum}
                        className={`sf-card rounded-2xl p-4 shadow-sm ${
                          feiertag ? "border border-red-100 dark:border-red-900/40" : ""
                        }`}
                      >
                        {/* Kopfzeile */}
                        <div className="flex items-center justify-between mb-2">
                          <h3 className={`text-sm font-medium ${feiertag ? "text-red-600 dark:text-red-400" : "sf-text"}`}>
                            {formatTagKopf(datum, locale)}
                          </h3>
                          <div className="flex items-center gap-2">
                            {feiertag && (
                              <span className="text-xs text-red-500 dark:text-red-400">{feiertag}</span>
                            )}
                            <button
                              onClick={() => { setNotizBearbeitung(bearbeitetNotizHeute ? null : datum); setNotizText(notizen[datum] ?? "") }}
                              className="relative p-0.5 text-stone-400 hover:text-stone-600 dark:hover:text-neutral-300 transition-colors"
                              aria-label={t("SLOT_NOTIZ_LABEL")}
                            >
                              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12 2H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h5l4-4V3a1 1 0 0 0-1-1z"/>
                                <line x1="5" y1="6" x2="11" y2="6"/>
                                <line x1="5" y1="9" x2="8" y2="9"/>
                              </svg>
                              {hatNotiz && <span className="absolute top-0 right-0 w-1.5 h-1.5 rounded-full bg-blue-500" />}
                            </button>
                          </div>
                        </div>

                        {/* Notizfeld */}
                        {bearbeitetNotizHeute && (
                          <div className="mb-3">
                            <textarea
                              value={notizText}
                              onChange={e => setNotizText(e.target.value.slice(0, 500))}
                              placeholder={t("SLOT_NOTIZ_PLACEHOLDER")}
                              rows={2}
                              className="w-full rounded-xl border border-stone-200 dark:border-neutral-700 sf-input px-3 py-2 text-sm sf-text resize-none outline-none focus:border-stone-400 dark:focus:border-neutral-500 focus:ring-2 focus:ring-stone-200 dark:focus:ring-neutral-700 transition-shadow"
                            />
                            <div className="flex gap-3 mt-1">
                              <button onClick={() => speichereNotiz(datum, notizText)} className="text-xs text-blue-600 dark:text-blue-400 font-medium">{t("SPEICHERN")}</button>
                              <button onClick={() => setNotizBearbeitung(null)} className="text-xs sf-text-3">{t("SCHLIESSEN")}</button>
                            </div>
                          </div>
                        )}

                        {/* Blöcke oder Nicht-verfügbar */}
                        {effektivNichtVerfuegbar ? (
                          <p className="text-xs sf-text-3">{t("VERF_NICHT_VERFUEGBAR")}</p>
                        ) : anzeigeBlöcke.length === 0 ? (
                          <>
                            <p className="text-xs sf-text-3">{t("VERF_KEINE_BLOECKE").replace("{min}", mindestStdText)}</p>
                            {termineHeute.length > 0 && <EreignisListe termine={termineHeute} />}
                          </>
                        ) : (
                          <>
                            <div className="space-y-2 mb-3">
                              {anzeigeBlöcke.map((b) => {
                                const key = blockKey(b)
                                const istNacht = istKreuzMitternacht(b.start, b.ende)
                                const zeitLabel = `${b.start}–${b.ende}${istNacht ? ` (${t("SLOT_NAECHSTER_TAG")})` : ""}`
                                if (ub?.modus === "manuell") {
                                  return (
                                    <div key={key} className="w-full flex items-center justify-between rounded-xl px-4 py-3 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800">
                                      <span className="text-sm font-medium font-mono sf-text">{zeitLabel}</span>
                                      <span className="text-xs sf-text-3">{formatDauerMin(b.dauerMin)}</span>
                                    </div>
                                  )
                                }
                                const aktiv = ausgewaehlt.has(key)
                                return (
                                  <button
                                    key={key}
                                    onClick={() => toggleBlock(b)}
                                    className={`w-full flex items-center justify-between rounded-xl px-4 py-3 text-left transition-all duration-100 active:scale-[.98] ${
                                      aktiv
                                        ? "bg-blue-600 text-white shadow-md"
                                        : "bg-stone-100 dark:bg-neutral-800 sf-text hover:bg-stone-200 dark:hover:bg-neutral-700"
                                    }`}
                                  >
                                    <span className="text-sm font-medium font-mono">{zeitLabel}</span>
                                    <span className={`text-xs ${aktiv ? "text-blue-100" : "sf-text-3"}`}>
                                      {formatDauerMin(b.dauerMin)}{aktiv ? " ✓" : ""}
                                    </span>
                                  </button>
                                )
                              })}
                            </div>
                            {termineHeute.length > 0 && <EreignisListe termine={termineHeute} />}
                          </>
                        )}

                        {/* Verfügbarkeit ändern */}
                        <div className="mt-3 pt-2 border-t border-stone-100 dark:border-white/5">
                          {!editorOffen ? (
                            <button
                              onClick={() => { setEditorDatum(datum); setEditorFenster(ub?.modus === "manuell" ? [...ub.fenster] : []); setEditorFehler(null) }}
                              className="flex items-center gap-1.5 text-xs sf-text-3 hover:sf-text transition-colors"
                            >
                              {t("SLOT_VERF_AENDERN")}
                              {istAngepasst && <span className="ml-1 text-blue-600 dark:text-blue-400">{t("SLOT_ANGEPASST")}</span>}
                            </button>
                          ) : (
                            <div className="space-y-2">
                              {editorFenster.map((f, i) => (
                                <div key={i} className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-xs sf-text-3 w-6">{t("SLOT_VON_LABEL")}</span>
                                  <input
                                    type="time"
                                    value={f.von}
                                    onChange={e => { setEditorFehler(null); setEditorFenster(prev => prev.map((x, j) => j === i ? { ...x, von: e.target.value } : x)) }}
                                    className="rounded-xl border border-stone-200 dark:border-neutral-700 sf-input px-3 py-2 text-sm sf-text outline-none focus:border-stone-400 dark:focus:border-neutral-500 focus:ring-2 focus:ring-stone-200 dark:focus:ring-neutral-700 transition-shadow"
                                  />
                                  <span className="text-xs sf-text-3 w-6">{t("SLOT_BIS_LABEL")}</span>
                                  <input
                                    type="time"
                                    value={f.bis}
                                    onChange={e => { setEditorFehler(null); setEditorFenster(prev => prev.map((x, j) => j === i ? { ...x, bis: e.target.value } : x)) }}
                                    className="rounded-xl border border-stone-200 dark:border-neutral-700 sf-input px-3 py-2 text-sm sf-text outline-none focus:border-stone-400 dark:focus:border-neutral-500 focus:ring-2 focus:ring-stone-200 dark:focus:ring-neutral-700 transition-shadow"
                                  />
                                  <button
                                    onClick={() => setEditorFenster(prev => prev.filter((_, j) => j !== i))}
                                    className="text-xs text-red-500 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300"
                                    aria-label="Fenster löschen"
                                  >✕</button>
                                </div>
                              ))}
                              {editorFehler && <p className="text-xs text-red-600 dark:text-red-400">{editorFehler}</p>}
                              <div className="flex flex-wrap gap-2 mt-1">
                                <button
                                  onClick={() => setEditorFenster(prev => [...prev, { von: "08:00", bis: "16:00" }])}
                                  className="text-xs text-blue-600 dark:text-blue-400 font-medium"
                                >{t("SLOT_ZEITFENSTER_HINZUFUEGEN")}</button>
                                <button
                                  onClick={async () => { await speichereUeberschreibung(datum, { modus: "nicht_verfuegbar", fenster: [] }); setEditorDatum(null) }}
                                  className="text-xs sf-text-3 hover:sf-text transition-colors"
                                >{t("SLOT_GANZER_TAG_NICHT_VERFUEGBAR")}</button>
                                <button
                                  onClick={async () => { await speichereUeberschreibung(datum, null); setEditorDatum(null) }}
                                  className="text-xs sf-text-3 hover:sf-text transition-colors"
                                >{t("SLOT_AUF_AUTO_ZURUECKSETZEN")}</button>
                              </div>
                              <div className="flex gap-3 mt-1">
                                <button onClick={() => handleSpeichern(datum)} className="text-xs text-blue-600 dark:text-blue-400 font-medium">{t("SPEICHERN")}</button>
                                <button onClick={() => { setEditorDatum(null); setEditorFehler(null) }} className="text-xs sf-text-3">{t("SCHLIESSEN")}</button>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            ))}
          </div>
        )}

        {archivListe.length > 0 && (
          <section className="mt-8 mb-4">
            <h2 className="text-xs font-semibold sf-text-2 uppercase tracking-wide mb-3">
              {t("VERF_ZULETZT_EXPORTIERT")}
            </h2>
            <div className="space-y-2">
              {archivListe.slice(0, 5).map((e) => (
                <div key={e.id} className="sf-card rounded-xl px-4 py-3 shadow-sm flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-xs font-medium sf-text">
                      {e.kalenderwochen.length > 0
                        ? `${t("SCHICHTEN_KW_PREFIX")} ${e.kalenderwochen.join(" + ")}`
                        : e.datumVon}
                    </p>
                    <p className="text-xs sf-text-3">
                      {e.erstelltAm.toLocaleDateString(locale)} · {formatDauerMin(e.gesamtMinuten)}
                    </p>
                  </div>
                  <span className="text-xs sf-text-3 whitespace-nowrap">
                    {e.datumVon} – {e.datumBis}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

      </div>

      {einrichtungsId && einrichtungsEmployer && (
        <EinrichtungsDialog
          employer={einrichtungsEmployer}
          onBestaetigt={() => {
            setEinrichtungsId(null)
            employersRepo.findAktive().then((emps) => setAlleAktiveArbeitgeber(emps)).catch(() => {})
          }}
          onSchliessen={() => setEinrichtungsId(null)}
          onNachSpaeter={() => {
            setEinrichtungsId(null)
            employersRepo.findAktive().then((emps) => setAlleAktiveArbeitgeber(emps)).catch(() => {})
          }}
        />
      )}

      {ueberschneidungsDialog && (
        <BaseDialog maxWidth="max-w-sm" onBackdropClick={() => setUeberschneidungsDialog(null)}>
          <div className="flex-shrink-0 px-6 pt-6 pb-2">
            <h2 className="text-base font-bold sf-text">{t("SLOT_UEBERSCHNEIDUNG_TITEL")}</h2>
          </div>
          <div className="flex-1 overflow-y-auto px-6 pb-4">
            <p className="text-sm sf-text-2 mb-3">{t("SLOT_UEBERSCHNEIDUNG_BODY")}</p>
            <ul className="space-y-1">
              {ueberschneidungsDialog.eintraege.map((e, i) => (
                <li key={i} className="text-xs sf-text-2">
                  <span className="font-medium">
                    {e.typ === "schicht" ? t("SLOT_UEBERSCHNEIDUNG_SCHICHT") : "📅"}
                  </span>{" "}
                  {e.zeit && `${e.zeit} `}{e.name}
                </li>
              ))}
            </ul>
          </div>
          <div
            className="flex-shrink-0 px-6 pt-3 flex gap-2 justify-end"
            style={{ paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))" }}
          >
            <button
              onClick={() => setUeberschneidungsDialog(null)}
              className="rounded-xl border border-stone-200 dark:border-neutral-700 px-4 py-2.5 text-sm font-medium sf-text-2 hover:bg-stone-50 dark:hover:bg-white/5 transition-colors"
            >
              {t("SCHLIESSEN")}
            </button>
            <button
              onClick={async () => {
                const { datum, fenster } = ueberschneidungsDialog
                await speichereUeberschreibung(datum, { modus: "manuell", fenster })
                setEditorDatum(null)
                setUeberschneidungsDialog(null)
              }}
              className="rounded-xl px-5 py-2.5 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 active:scale-[.98] transition-all"
            >
              {t("SLOT_UEBERSCHNEIDUNG_BESTAETIGEN")}
            </button>
          </div>
        </BaseDialog>
      )}
    </main>
  )
}

// ─── Skeleton ────────────────────────────────────────────────────────────────

function WochenSkeleton({ anzahlWochen }: { anzahlWochen: number }) {
  return (
    <div className="space-y-6">
      {Array.from({ length: anzahlWochen }, (_, wi) => (
        <section key={wi}>
          <div className="flex items-center gap-3 mb-3">
            <div className="h-3 w-14 rounded bg-stone-200 dark:bg-neutral-800 animate-pulse" />
            <div className="flex-1 h-px bg-stone-200 dark:bg-neutral-800" />
          </div>
          <div className="space-y-2">
            {Array.from({ length: 7 }, (_, di) => (
              <div key={di} className="sf-card rounded-2xl p-4 shadow-sm">
                <div className="h-4 w-36 rounded bg-stone-200 dark:bg-neutral-800 animate-pulse mb-3" />
                {di > 0 && di < 6 && (
                  <div className="h-11 rounded-xl bg-stone-100 dark:bg-neutral-800 animate-pulse" />
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

// ─── Ereignisliste ────────────────────────────────────────────────────────────

function EreignisListe({ termine }: { termine: TerminMitStatus[] }) {
  return (
    <div className="mt-1 space-y-0.5">
      {termine
        .sort((a, b) => a.beginn.getTime() - b.beginn.getTime())
        .map((t, i) => (
          <p key={i} className="text-xs sf-text-3 truncate">
            {t.ganztaegig ? (
              <span>◼ {t.titel}</span>
            ) : (
              <span>
                {berlinUhrzeit(t.beginn.toISOString())}–{berlinUhrzeit(t.ende.toISOString())}
                {" "}
                <span className={t.status === "LOCKED" ? "text-red-400" : "text-amber-400"}>●</span>
                {" "}{t.titel}
              </span>
            )}
          </p>
        ))}
    </div>
  )
}

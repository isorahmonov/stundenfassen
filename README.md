# Shiftslot

Mobile-first PWA for student workers in Germany — track shifts across multiple jobs, manage availability, and export monthly PDF timesheets per employer.

**Live:** [www.shiftslot.dev](https://www.shiftslot.dev)

## Features

- Multi-employer shift tracking with wage calculation (Werkstudent, Minijob, kurzfristige Beschäftigung)
- Availability management via iCal feed with overlap detection
- Monthly PDF timesheet export and email dispatch
- 4-language UI (DE / EN / RU / FR)
- Firebase Auth (Google, GitHub, Apple, email + password)

## Stack

Next.js · TypeScript · Firebase / Firestore · Tailwind CSS · @react-pdf/renderer

## Local setup

```bash
cp .env.example .env.local   # add Firebase + optional Resend keys
npm install
npm run dev
```

See `.env.example` for all required variables.

## Tests

```bash
npm test          # Vitest unit tests
npx tsc --noEmit  # type check
```

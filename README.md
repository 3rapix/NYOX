# NYXO

NYXO is a bilingual (Arabic and English) smart media library and streaming web application for movies, series, anime, and cartoons. It pairs a React + Vite frontend with an Express API (`server.ts` / `api/index.ts`), Firebase Authentication, and Cloud Firestore for user libraries, watch progress, and synchronized watch parties.

## Local Development

```bash
npm install
cp .env.example .env
npm run dev
```

`npm run dev` starts the Express server with Vite middleware on `http://localhost:3000` (or the port set in `PORT`).

## Build & Production

```bash
npm run build
NODE_ENV=production npm start
```

- `npm run build` compiles the Vite frontend into `dist/`.
- `npm start` executes `tsx server.ts` to serve the API and built `dist/` assets.
- `npm test` runs the Vitest suite (`firestore.rules.test.ts`, `server/authSecurity.test.ts`, `server/streamAllowlist.test.ts`).
- `npm run lint` runs TypeScript type checking (`tsc --noEmit`).
- `npm run clean` removes the `dist/` build output.

## Environment Variables

Copy `.env.example` to `.env` (or configure the same keys in your hosting provider such as Vercel). Required server variables:

- `SESSION_SECRET`: **Required.** HMAC secret for API sessions, device certificates, OTP challenges, and stream host grants. If omitted, stream grants fall back to a random per-process key and fail intermittently across serverless instances.
- `ADMIN_PIN`: Admin Gateway unlock PIN.
- `TELEGRAM_BOT_TOKEN`: Telegram bot token for delivering 6-digit OTP verification codes and security alerts.
- `TELEGRAM_CHAT_ID`: Target Telegram chat ID for OTP delivery and alerts.
- `GEMINI_API_KEY`: Google Gemini API key used server-side for media search and discovery.

See `.env.example` for optional overrides (`ADMIN_EMAIL`, `TMDB_API_KEY`, `APP_URL`, `PORT`, `NODE_ENV`, `DISABLE_HMR`).

## Firestore Rules & Firebase Configuration

- **Firestore Security Rules**: [`firestore.rules`](./firestore.rules)
- **Rules Tests**: [`firestore.rules.test.ts`](./firestore.rules.test.ts)
- **Schema Blueprint**: [`firebase-blueprint.json`](./firebase-blueprint.json)
- **Firebase App / Database Config**: [`firebase-applet-config.json`](./firebase-applet-config.json) (used by both the client SDK and server-side Firebase ID token / Firestore REST verification)

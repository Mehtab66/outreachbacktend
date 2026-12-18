# outreachbacktend

Backend for the self-hosted cold email outreach system. It sends sequences from your own inboxes (SMTP), follows up automatically, and tracks **sent, delivered, opened, clicked, replied, out-of-office, bounced (hard/soft), unsubscribed and failed** for every email.

Frontend: [outreachFrontend](https://github.com/Mehtab66/outreachFrontend)

**Stack:** Node.js 20+ · Express 5 · PostgreSQL · nodemailer · imapflow · mailparser

## Run locally

```bash
docker compose up -d db          # PostgreSQL on localhost:5432 (or use your own Postgres)
npm install
cp .env.example .env             # Windows: copy .env.example .env  (then edit the values)
npm run dev                      # http://localhost:4000
```

The database tables are created automatically when the server starts (`npm run migrate` runs them on their own).

### Run the backend and database with Docker

From this repository's folder, copy `.env.example` to `.env` if you do not already have a `.env`, then set your admin login and secrets. Start the containers with:

```bash
docker compose up --build -d
```

The backend is available at `http://localhost:4000`. Docker Compose starts PostgreSQL first and the backend connects to it using the internal hostname `db`. The database data is kept in a Docker volume when the containers are stopped.

To stop the containers without deleting the database:

```bash
docker compose down
```

The frontend is a separate repository and is not included in this Docker image. Build and host it separately, setting `VITE_API_URL` to the public backend URL before building it. Set `PUBLIC_URL` in the backend `.env` to the public URL used for tracking and unsubscribe links.

## Environment (`.env`)

| Variable | Meaning |
|---|---|
| `PUBLIC_URL` | Public base URL for open/click/unsubscribe links (an ngrok URL in development, your tracking domain in production) |
| `DATABASE_URL` | Postgres connection string |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Dashboard login |
| `JWT_SECRET`, `ENCRYPTION_KEY` | Long random strings. **Never change `ENCRYPTION_KEY` after adding mailboxes.** |
| `SCHEDULER_INTERVAL_SECONDS` | How often due emails are sent (default 30) |
| `INBOX_SYNC_INTERVAL_SECONDS` | How often inboxes are read for replies and bounces (default 120) |
| `DISABLE_WORKERS` | `true` = API only, nothing is sent or synced |

## How it works

- **Scheduler** (`src/services/scheduler.js`): sends due emails inside each campaign's sending window. It respects each mailbox's daily limit, the warm-up ramp and random gaps between emails. Follow-ups are threaded (`Re:` + `In-Reply-To`). A campaign pauses itself when its bounce rate is too high.
- **Inbox sync** (`src/services/inbox.js`): reads each mailbox over IMAP and finds:
  - replies (matched by headers, falling back to the sender address); a reply stops the follow-ups
  - out-of-office messages, which don't stop the follow-ups
  - bounce notices, classified hard (5.x.x) or soft (4.x.x)
- **Tracking** (`src/routes/tracking.js`):
  - open pixel (opens within 30 s of sending are treated as scanners and not counted)
  - signed click redirects
  - unsubscribe page plus RFC 8058 one-click unsubscribe
- **Outcomes** (`src/services/outcomes.js`): one place that applies every state change.

## API

All `/api/*` routes need `Authorization: Bearer <token>` from `POST /api/auth/login`.

| Area | Endpoints |
|---|---|
| Auth | `POST /api/auth/login`, `GET /api/auth/me` |
| Mailboxes | `GET/POST /api/mailboxes`, `PUT/DELETE /api/mailboxes/:id`, `POST /:id/test`, `POST /:id/sync`, `POST /:id/send-test` |
| Contacts | `GET/POST /api/contacts`, `POST /api/contacts/import` (CSV), `GET/PUT/DELETE /api/contacts/:id`, `POST /:id/unsubscribe`, `POST /:id/resubscribe`, `POST /api/contacts/bulk-delete`, `GET /api/contacts/tags` |
| Campaigns | `GET/POST /api/campaigns`, `GET/PUT/DELETE /api/campaigns/:id`, `POST /:id/start`, `POST /:id/pause`, `POST /:id/enroll`, `GET /:id/enrollments`, `POST /:id/enrollments/:eid/(pause\|resume\|remove\|mark-replied)`, `GET /:id/preview`, `POST /:id/test` |
| Stats | `GET /api/stats/overview`, `GET /api/activity`, `GET /api/replies`, `POST /api/replies/:id/read` |
| Public | `GET /t/o/:id.gif`, `GET /t/c/:id`, `GET/POST /u/:token`, `GET /health` |

## Production

```bash
npm install --omit=dev
npm start
```

Run it behind HTTPS on a tracking subdomain (e.g. `track.yourdomain.com`), keep it running with pm2 or systemd, and set `PUBLIC_URL` to that domain. If the frontend repo is checked out next to this one as `client/` and built, this server also serves the dashboard.

## Deliverability checklist

- Send from a **separate domain** with SPF, DKIM and DMARC set up.
- Use Google Workspace or Zoho inboxes with **app passwords**. Microsoft 365 has mostly switched off password login.
- Send 30–50 emails per inbox per day, warm new inboxes up, and verify your list so bounces stay under 3%.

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

### Run the full application with Docker

The frontend and backend are separate repositories. Check them out side by side as `client` and `server`, then run Compose from the `server` folder:

```bash
cd ~/projects
git clone https://github.com/Mehtab66/outreachFrontend.git client
git clone https://github.com/Mehtab66/outreachbacktend.git server
cd server
cp .env.example .env
```

Edit `.env` to set your admin login, strong `JWT_SECRET` and `ENCRYPTION_KEY`, and a strong `POSTGRES_PASSWORD`. Set `PUBLIC_URL` to the URL users and email recipients will reach (for example, `http://<vm-ip>` for a temporary test, or your HTTPS domain for production). Keep `DISABLE_WORKERS=true` until you are ready for scheduled email sending and inbox sync.

Start the full application:

```bash
docker compose up --build -d
```

The dashboard is available on port 80. Nginx serves the built React files and forwards `/api`, `/t/`, and `/u/` requests to the backend. PostgreSQL and the backend are not exposed publicly; the database is available to the backend through Docker's internal network. Database data is kept in the `pgdata` volume when containers are stopped.

To stop the containers without deleting the database:

```bash
docker compose down
```

Open `http://<vm-ip>/health` to check the backend through the frontend proxy. For production, put the VM behind HTTPS and set `PUBLIC_URL` to that HTTPS domain.

## Environment (`.env`)

| Variable | Meaning |
|---|---|
| `PUBLIC_URL` | Public base URL for open/click/unsubscribe links (an ngrok URL in development, your tracking domain in production) |
| `DATABASE_URL` | Postgres connection string for local development; Docker Compose sets the internal container URL |
| `POSTGRES_PASSWORD` | Password for the PostgreSQL container when using Docker Compose |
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

Run the Docker Compose stack behind HTTPS on your domain and set `PUBLIC_URL` to that same public domain. The frontend image serves the dashboard; its Nginx config proxies API and tracking requests to the backend.

## Deliverability checklist

- Send from a **separate domain** with SPF, DKIM and DMARC set up.
- Use Google Workspace or Zoho inboxes with **app passwords**. Microsoft 365 has mostly switched off password login.
- Send 30–50 emails per inbox per day, warm new inboxes up, and verify your list so bounces stay under 3%.

# outreachbacktend

Backend for the self-hosted cold email outreach system. It sends sequences from your own inboxes (SMTP), follows up automatically, and tracks **sent, delivered, opened, clicked, replied, out-of-office, bounced (hard/soft), unsubscribed and failed** for every email.

Frontend: [outreachFrontend](https://github.com/Mehtab66/outreachFrontend)

**Stack:** Node.js 26 LTS · Express 5 · PostgreSQL · nodemailer · imapflow · mailparser

## Local development

Install dependencies, create a local `.env`, and set `DATABASE_URL` to a development PostgreSQL instance reachable from the host. Then run:

```bash
npm install
npm run dev
```

The database tables are created automatically when the server starts (`npm run migrate` runs them on their own).

## Production deployment on a shared VM

The frontend and backend are separate repositories. Check them out side by side as `client` and `server`; the Compose file in `server/` builds `../client`:

```bash
cd ~/projects
git clone https://github.com/Mehtab66/outreachFrontend.git client
git clone https://github.com/Mehtab66/outreachbacktend.git server
cd server
cp .env.example .env
```

Edit `.env` and set `PUBLIC_URL` to the public HTTPS origin, `ADMIN_EMAIL`, and strong values for `ADMIN_PASSWORD`, `POSTGRES_PASSWORD`, `JWT_SECRET`, and `ENCRYPTION_KEY`. Generate each secret separately using `openssl rand -hex 32`. Keep the database password hex-only because Compose embeds it in the PostgreSQL connection URL. Compose refuses to start if a required value is blank. Keep `DISABLE_WORKERS=true` until email sending and inbox sync are intentionally enabled.

Start and inspect the stack from `~/projects/server`:

```bash
docker compose up --build -d
docker compose ps
docker compose logs --tail=100 app frontend db
curl -I http://127.0.0.1:8081/health
```

Compose uses the project name `cold-outreach`, keeps PostgreSQL data in its `pgdata` volume, and applies log rotation to every service. PostgreSQL and the backend have no host port mappings. Only the frontend is published, bound to `127.0.0.1:8081`, so it does not conflict with host Nginx or other applications on the VM.

### Connect the VM's existing Nginx

Add a dedicated virtual host for the outreach domain to the host's existing Nginx configuration. Do not change the existing PerfectCcm virtual host. In the outreach HTTPS server block, proxy requests to the frontend container:

```nginx
location / {
    client_max_body_size 20m;
    proxy_pass http://127.0.0.1:8081;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

The frontend container serves the React files and proxies `/api/`, `/t/`, `/u/`, and `/health` internally to `http://app:4000`. It preserves the host Nginx HTTPS scheme, and accepts CSV uploads up to 20 MB. After adding the separate virtual host and certificate, validate and reload host Nginx with `sudo nginx -t && sudo systemctl reload nginx`. Set `PUBLIC_URL` to the outreach HTTPS origin.

For later updates, pull both repositories and rebuild this Compose project:

```bash
cd ~/projects/client && git pull
cd ~/projects/server && git pull
docker compose up --build -d
```

Stop the stack without deleting persistent data with `docker compose down`. Do not use `docker compose down -v` unless you intend to delete its database volume.

## Environment (`.env`)

| Variable | Meaning |
|---|---|
| `PUBLIC_URL` | Public base URL for open/click/unsubscribe links (an ngrok URL in development, your tracking domain in production) |
| `DATABASE_URL` | PostgreSQL connection string for running the server directly; Compose constructs its private internal URL |
| `POSTGRES_PASSWORD` | Required hex-only password for the PostgreSQL container |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Required dashboard login values |
| `JWT_SECRET`, `ENCRYPTION_KEY` | Required random secrets. **Never change `ENCRYPTION_KEY` after adding mailboxes.** |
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

## Deliverability checklist

- Send from a **separate domain** with SPF, DKIM and DMARC set up.
- Use Google Workspace or Zoho inboxes with **app passwords**. Microsoft 365 has mostly switched off password login.
- Send 30–50 emails per inbox per day, warm new inboxes up, and verify your list so bounces stay under 3%.

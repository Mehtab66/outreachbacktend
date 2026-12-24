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
| `DISABLE_WORKERS` | `true` = nothing is sent or synced (AI jobs still run) |
| `XAI_API_KEY` | Grok API key for AI research and writing (`mock` = fake answers, empty = AI off) |
| `XAI_RESEARCH_MODEL`, `XAI_WRITING_MODEL` | Models for research (with web search) and for writing |
| `AI_CONCURRENCY` | How many AI jobs run at once (default 2) |
| `DISABLE_AI_WORKER` | `true` = this container doesn't run AI jobs |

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

## AI research (xAI Grok)

The AI features are optional. Without a key, everything else works.

1. Get an API key at https://console.x.ai and add it to `.env`:
   ```
   XAI_API_KEY=xai-...
   ```
   To try the whole flow for free first, use `XAI_API_KEY=mock` (fake AI answers).
2. Restart the server (`docker compose up -d app` in production). The log shows `[ai] Grok ready`.

AI jobs never send email, so they keep running when `DISABLE_WORKERS=true`. Use `DISABLE_AI_WORKER=true` to stop them in a container.

**What it does (nothing is ever sent without your approval):**

- **Smart import** (`POST /api/ai/import/preview` → `/commit`): reads CSV/Excel, the AI matches the columns, finds companies from email domains, and returns a summary: how many people have a company and how many don't.
- **People without a company**: `POST /api/ai/campaigns/general` creates a *draft* campaign with an AI-written first email + 3 follow-ups that use `{{first_name|there}}`-style fallbacks.
- **Company research**: `POST /api/ai/companies/research` queues jobs. First the company's **website is crawled** (`src/services/crawler.js`: sitemap.xml + internal links, important pages first, robots.txt respected, up to `CRAWL_MAX_PAGES`, internal/private addresses blocked) and the page text goes to the AI as its main source. Grok also searches the web (`web_search` tool) and returns a summary, signals, pain points, how your product helps, a fit score and a personal opening line, plus sources. Each company waits in **review** until you edit, approve or reject it.
- **Personal emails**: `POST /api/ai/drafts/generate` writes a first email + 3 follow-ups for each person at an approved company, from the research you approved. With `people: true` it also writes for people who have only a LinkedIn link. When a contact has a **LinkedIn** link, the AI first looks up their public profile (web search; it cannot log in to LinkedIn, and it must confirm it is the same person) and uses it in the emails. "Write again" reuses that lookup. Each set waits in **review** until you edit, approve or reject it.
- **Import emails you already wrote** (`POST /api/email-import/preview` → `/commit`, not AI): one row per contact with their first email and follow-ups (columns like Email, Subject, Email 1, Follow up 1…). Creates a draft "write each email myself" campaign with every email filled in exactly as written.
- **Personalized campaign**: `POST /api/ai/campaigns/personalized` creates a campaign that sends each contact their own approved emails. Only approved contacts can join it.

AI jobs run in a background queue (`src/services/aiQueue.js`): `AI_CONCURRENCY` at a time, 3 attempts with backoff, safe to run in several containers. Research uses `XAI_RESEARCH_MODEL` (default `grok-4.7`, about $0.005 per web search plus tokens); writing uses the cheaper `XAI_WRITING_MODEL`. `GET /api/ai/status` shows the queue and an estimated cost.

## API

All `/api/*` routes need `Authorization: Bearer <token>` from `POST /api/auth/login`.

| Area | Endpoints |
|---|---|
| Auth | `POST /api/auth/login`, `GET /api/auth/me` |
| Mailboxes | `GET/POST /api/mailboxes`, `PUT/DELETE /api/mailboxes/:id`, `POST /:id/test`, `POST /:id/sync`, `POST /:id/send-test` |
| Contacts | `GET/POST /api/contacts`, `POST /api/contacts/import` (CSV), `GET/PUT/DELETE /api/contacts/:id`, `POST /:id/unsubscribe`, `POST /:id/resubscribe`, `POST /api/contacts/bulk-delete`, `GET /api/contacts/tags` |
| Campaigns | `GET/POST /api/campaigns`, `GET/PUT/DELETE /api/campaigns/:id`, `POST /:id/start`, `POST /:id/pause`, `POST /:id/enroll`, `GET /:id/enrollments`, `POST /:id/enrollments/:eid/(pause\|resume\|remove\|mark-replied)`, `GET /:id/preview`, `POST /:id/test` |
| AI | `GET /api/ai/status`, `/api/ai/briefs` (CRUD), `POST /api/ai/import/preview`, `POST /api/ai/import/commit`, `GET/PUT /api/ai/companies[/:id]`, `POST /api/ai/companies/research`, `POST /api/ai/companies/(approve\|reject)`, `POST /api/ai/drafts/generate`, `GET /api/ai/drafts`, `PUT /api/ai/drafts/:id`, `POST /api/ai/drafts/:id/(approve\|reject\|regenerate\|undo)`, `POST /api/ai/general-sequence`, `POST /api/ai/campaigns/(general\|personalized)` |
| Stats | `GET /api/stats/overview`, `GET /api/activity`, `GET /api/replies`, `POST /api/replies/:id/read` |
| Public | `GET /t/o/:id.gif`, `GET /t/c/:id`, `GET/POST /u/:token`, `GET /health` |

## Deliverability checklist

- Send from a **separate domain** with SPF, DKIM and DMARC set up.
- Use Google Workspace or Zoho inboxes with **app passwords**. Microsoft 365 has mostly switched off password login.
- Send 30–50 emails per inbox per day, warm new inboxes up, and verify your list so bounces stay under 3%.

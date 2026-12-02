# Observatory

Observatory collects website traffic and shows it in a separate, authenticated dashboard. Every metric comes from stored tracking events. An empty dashboard remains empty until a connected website sends traffic.

## Architecture

1. **Tracker.** A dependency-free JavaScript file runs on each connected website. It creates a random first-party visitor ID and a tab session ID, records page views, and sends a heartbeat every 15 seconds while the page is visible. It supports full page navigation and History API navigation.
2. **Ingestion.** Express validates payloads, the exact browser origin, and the website’s tracking ID. It recognizes common bot user agents, throttles heartbeat updates, rate-limits requests per client IP, and stores each page view once using a compound unique index.
3. **Storage.** MongoDB stores accounts, websites, and page views. Each view records session and visitor IDs, normalized page and referrer, browser, OS, device type, timestamps, and optional city-level geography. A TTL index expires page-view documents. Analytics use indexed, website-scoped queries.
4. **Authentication and live updates.** bcrypt hashes passwords. Express issues an eight-hour JWT in an HTTP-only, SameSite cookie. HTTPS sets the Secure flag. Socket.IO checks the same cookie during connection and verifies ownership before joining a website room. The dashboard fetches a fresh snapshot on activity events and periodically reconciles activity expiration and reconnects.
5. **Dashboard.** React, Tailwind CSS, and Recharts power a responsive overview, live visitor table, and website management. Express serves the built dashboard on the same origin as the admin API.

| Directory | Contents |
| --- | --- |
| `frontend/` | Dashboard, Vite, Tailwind CSS and Recharts |
| `backend/` | Express, Socket.IO, authentication, ingestion, reporting |
| `tracker/` | Embeddable browser script |
| `database/` | MongoDB schemas and indexes |
| `configuration/` | Deployment, TLS proxy, optional geography and MongoDB initialization |
| `test/` | Tracker, authentication, realtime isolation and analytics integration test |

## Run locally

Use Node.js 22.13+ or 24 and MongoDB 8. Start a local test database with Docker.

```sh
docker run -d --name observatory-mongo -p 127.0.0.1:27017:27017 -v observatory-local:/data/db mongo:8.0
npm ci
cp .env.example .env
openssl rand -hex 32
openssl rand -hex 32
```

Set `JWT_SECRET` and `REGISTRATION_KEY` in `.env` to the two generated values. Keep both private.

```sh
npm run build
npm start
```

Open `http://localhost:3000`. Choose **Create an admin account** and enter the registration key. Clear `REGISTRATION_KEY` and restart after provisioning administrators to close registration. For frontend development, set `PUBLIC_URL=http://localhost:5173` in `.env`, run `npm start` for the backend and `npm run dev` for the frontend, and open the Vite URL. Use the matching public URL as the tracker script origin.

You can use a remote MongoDB deployment instead by setting `MONGODB_URI` to an authenticated connection string with access to the Observatory database and permission to create indexes. Use TLS for remote database connections.

## Connect a website

1. Open **Websites**, add a name, and enter its exact origin such as `https://www.example.com`. Protocol, hostname, and non-default port are significant. Register each distinct origin separately.
2. Copy the generated code and insert it in the published site before the closing head tag. Choose whether your implementation requires prior consent. The dashboard enables consent gating in its generated snippet by default.
3. For consent-gated tracking, call `window.VisitorTracker.setConsent(true)` from your consent manager after the tracker has loaded and the visitor has opted in. Repeat after full page loads while consent remains valid. Call `window.VisitorTracker.setConsent(false)` on withdrawal to stop collection and clear the stored identifiers.
4. Open the website in a separate browser tab. Switch to **Live visitors** and select the site. The visit should appear without a refresh. Navigate to another page to observe the updated current page. Close or hide the publisher tab to let the visitor become inactive after 60 seconds plus the reconciliation interval.
5. If your website uses a Content Security Policy, allow the analytics origin in both `script-src` and `connect-src`. Use an HTTPS analytics endpoint for HTTPS publishers.

```html
<script defer src="https://analytics.example.com/tracker.js"
  data-website-id="YOUR_WEBSITE_ID" data-consent="required"></script>
```

For sites permitted to begin tracking immediately, omit `data-consent="required"`. To limit collection on sites with personal data in route paths or titles, set `data-track-path="false"` and/or `data-track-title="false"`, or omit the tracker from those routes. Use the same settings across navigation. The tracker respects Global Privacy Control and Do Not Track and discards query strings and fragments before transmission. It sends only the referrer origin and never reads forms, credentials, or precise location. The server drops obvious email addresses from titles and redacts common identifier patterns in paths. Paths and titles remain publisher-controlled and can contain sensitive text, so use the explicit controls where relevant. The application uses the request IP for rate limits and optional local GeoIP. Storing IP addresses requires enabling capture for that website. Review any proxy or infrastructure logs separately.

Geography is optional. Provide a local MaxMind GeoLite2 City or GeoIP2 City MMDB via `GEOIP_DB`. Country, region, and city are approximate, subject to data coverage, and shown as Unknown when unavailable. Configure trusted proxy hops only when the application is directly reachable exclusively through the configured proxy chain.

### Device Intelligence and portfolio disclosure

The existing deferred tracker embed upgrades in place when the analytics backend is deployed. The portfolio at `https://nateshkannar.vercel.app/` already loads this embed. Keep its current website ID and defer attribute. Use `data-consent="required"` if your consent setup requires an affirmative choice and connect the consent callback above. Set `data-device-intelligence="false"` to skip the additional Client Hints and dimension collection while preserving the existing User-Agent analytics.

The SDK requests only the model, platform version and browser version list, once while tracking is enabled. It sends screen and viewport sizes in CSS pixels on page events. After 120 ms, a stalled hint request falls back to available information. The backend uses the standard request User-Agent where hints are unavailable and stores the derived fields. Exact Apple models, many desktop manufacturers, and versions hidden by reduced User-Agents often display **Unknown**. The commercial-name mapping is deliberately limited. Traffic source metadata identifies campaign tags, external referrals, same-origin referrals and direct or unattributed visits. Existing source reports keep their grouping.

Place the following disclosure in the portfolio’s privacy notice and make it accessible from the site. Adjust location, retention, and Telegram wording to match the actual deployment and describe any other analytics services separately.

> Website Visitor measures page visits and session activity using random browser and session identifiers. It records page paths and titles, referring sites or campaign tags, and available browser, operating system, device model and display size information. The service processes IP addresses for rate limits and, if configured, approximate location. Optional IP storage is off by default and expires after one hour when enabled. If visitor alerts are enabled, selected visit details are sent to Telegram, which retains messages under its own policies. IP addresses are excluded from alerts. Your browser’s Global Privacy Control and Do Not Track preferences stop Website Visitor collection.

### View visitor IP addresses

IP capture is off by default. In **Websites**, turn on **Capture visitor IP addresses** for a website where your visitor notice and consent setup cover this collection. The address observed by the server appears for new page views in the authenticated **Live visitors** table and the visitor details panel. Search by IP or select **Copy IP address** in the details panel.

An address represents a network connection and may be shared or changed by a VPN, proxy, or carrier. Express supplies the observed address through the configured trusted proxy chain. New addresses expire after one hour independently of page analytics. Previously recorded addresses keep their original expiration timestamps. Switching capture off hides current addresses and stops recording new ones. Turning it back on starts fresh collection. Captured addresses are visible only in the authenticated visitor view.

## Reading the metrics

- **Total visits** counts distinct tab sessions represented by page views in the selected range. A session rolls over after 30 minutes without visible activity. **Unique visitors** counts distinct random browser identifiers. Browser storage resets, different browsers, and consent changes can change that identifier.
- **New and returning** compares a visitor’s selected-range page views with earlier views still retained in MongoDB. **Average duration** spans the earliest tracked page entry in the range to the last recorded activity for those session views. Visible heartbeats approximate presence and can miss the final seconds.
- **Visitor trend** counts unique visitor IDs per UTC interval. A visitor can appear in several intervals. Custom date filters use inclusive UTC calendar dates. **Breakdowns** count page views and show the leading categories.
- **Live** counts distinct visitor IDs with activity in the past 60 seconds. The table displays up to 100 recent visitors from the past 24 hours, including inactive visitors.
- Disabling a site stops new ingestion and keeps existing reports available. Removing it stops ingestion and hides its reports. Its events age out under the retention policy.

### Explore and export a report

Use the website picker and date controls in **Overview** to choose the report. Switch the trend between unique visitors and page views, or enable **Compare** to see how the four headline metrics changed from the immediately preceding period of the same duration. The comparison uses the retained data available for that website. Expand a breakdown to view up to ten categories, and switch between related reports such as sources and campaigns.

**Export CSV** downloads the selected report with its date bounds, totals, trend, breakdowns, and any enabled comparison. The file contains aggregate data and omits visitor IDs. Under **Live visitors**, search by ID, page, location, device, or browser and filter by activity status. Select a visitor ID to inspect the captured page, source, device, session timestamps, and observed activity.

## Deploy over HTTPS

The Docker Compose configuration runs a single Node service behind Caddy and an authenticated MongoDB instance on a private network. Use a server where Docker Compose is available. Point the analytics hostname at it and open TCP ports 80 and 443 for Caddy’s HTTPS setup.

```sh
cp configuration/production.env.example configuration/.env.production
chmod 600 configuration/.env.production
```

Set `APP_DOMAIN` and independent 32-byte hex values for `JWT_SECRET`, `REGISTRATION_KEY`, `MONGO_ROOT_PASSWORD`, and `MONGO_APP_PASSWORD`. Hex passwords can be placed directly in the MongoDB URI. Start the deployment.

```sh
docker compose --env-file configuration/.env.production -f configuration/compose.yaml up -d --build
```

If your build network uses a private registry CA, build the app image with `docker build --secret id=npm_ca,src=/path/to/ca.pem .`.

To enable local GeoIP, set `GEOIP_FILE` to an absolute path readable by the container and include `-f configuration/compose.geo.yaml` after the base Compose file argument. Refresh the MMDB periodically and restart the app to load it. Visit `https://YOUR-ANALYTICS-DOMAIN/healthz` to check readiness and the root URL to register. Clear the registration key and recreate the app when registration is finished.

Keep the MongoDB data volume backed up and monitor database and application capacity. MongoDB initialization creates the app account when the volume is first initialized. Changing credentials for an existing volume also requires rotating the corresponding MongoDB user passwords. `RETENTION_DAYS` applies to newly written page views. Existing records keep their original expiration timestamp.

The supplied configuration uses one app instance. Multi-instance deployment requires a shared Socket.IO adapter and rate-limit store, and sticky routing when Socket.IO long-polling is enabled. Browser origin checks and deduplication reduce accidental and casual abuse. An automated client can forge an Origin header, so public tracking credentials should be treated as public and high-abuse deployments should add edge traffic controls.

## Telegram notifications

Observatory supports one dedicated Telegram bot and one verified private Telegram chat per admin. The bot can report on all websites owned by that admin.

1. Generate a separate encryption key with `openssl rand -hex 32`. Set `TELEGRAM_ENCRYPTION_KEY` in `.env` for a local or standalone installation, or in `configuration/.env.production` for Docker Compose. Keep the key with your server secrets. Restart the local app or rebuild and recreate the Compose app after updating the deployment.
2. Create a bot with [BotFather](https://t.me/BotFather). Use a dedicated bot without an existing webhook or Telegram polling process. If its token has been shared, revoke it in BotFather and use the replacement.
3. Sign in to the dashboard and open **Telegram**. Enter the bot token and save it. If you know your numeric private chat ID, enter it to restrict pairing to that account. Leaving the field blank binds the private account that completes pairing.
4. Select **Open Telegram** and press **Start** in the private chat. The one-time link expires after 15 minutes. Treat it as a credential and use **Generate pairing link** if it expires. The dashboard shows **Connected** after Telegram confirms the chat.
5. Enable the notification types you want. New and returning visitor alerts are on by default. Page views and session-ended alerts are opt-in. Visit an instrumented site from a consented tab to verify receipt. Send `/help` from the paired chat to verify command access.

The worker runs in the Express process and makes outbound HTTPS requests to `api.telegram.org`. Telegram connects through polling, so this feature needs no public webhook. Configure an HTTPS `PUBLIC_URL` with a hostname for clickable **Dashboard** and **Analytics** buttons. Dashboard authentication still applies when opening either link.

| Bot command | Response |
| --- | --- |
| `/start` | Show connection status in the verified private chat |
| `/stats` | Unique visitors and page views today across your websites |
| `/live` | Active visitors with activity in the last minute |
| `/websites` | Your connected websites and their tracking status |
| `/top` | The five most viewed pages today |
| `/help` | Command list |

Daily totals and notification timestamps use UTC. New or returning status is based on the retained tracking history for each website. The first page in a tab session triggers the corresponding arrival alert. With page views also enabled, the two event types share one alert. Session-ended alerts are inferred after 30 minutes without a page view or heartbeat, the same inactivity window the tracker uses for session rollover.

A successful tracking insert marks the page for delivery in MongoDB. A worker polls the queue, sends at most one alert or summary every 10 seconds per chat, and acknowledges jobs after Telegram accepts them. High-volume batches report counts and show up to three examples. Transient failures back off and Telegram rate limits honor `retry_after`. Page events older than 24 hours are skipped. Telegram can deliver a duplicate after an ambiguous network failure or a crash between sending and acknowledging the job. The dashboard shows delivery and polling errors.

Bot tokens are encrypted with AES-256-GCM and are never returned by the settings API. Keep the encryption key separate from MongoDB backups. Reconnect each bot after rotating the key. **Disconnect** stops delivery for that connection, and replacing credentials requires a fresh pairing.

Telegram receives the first eight characters of the anonymous visitor ID, approximate city, region and country when available, device class, manufacturer, model identifier and commercial name where available, browser and OS versions, screen and viewport dimensions, referrer or campaign attribution, and the measured session page views and activity duration. Session-ended alerts show both the last activity and the estimated ending time. Single-visitor alerts include a **View visitor** button that opens the visitor’s record in the dashboard after sign-in. Paths other than `/` use an opaque label unless explicitly listed under **Public page paths**. Only add exact routes that contain no personal information. Alerts omit page titles, query strings, fragments, and IP addresses. Telegram retains delivered messages under its own policies.


## Deploy on Vercel

[vercel.json](vercel.json) builds the Vite dashboard into `frontend/dist` and routes `/api/*`, `/tracker.js`, and `/healthz` to [api/index.js](api/index.js) using Node.js 22+.

1. Ensure your remote MongoDB deployment (such as MongoDB Atlas) allows Vercel's dynamic serverless IPs (`0.0.0.0/0` in Atlas Network Access) and uses TLS.
2. Configure these Vercel Project Environment Variables:
   - `MONGODB_URI`: Authenticated MongoDB connection string (for example ending in `/observatory`).
   - `JWT_SECRET`: Random 32-byte hex key (`openssl rand -hex 32`).
   - `REGISTRATION_KEY`: Random 32-byte hex key used during initial admin registration (clear and redeploy afterward to close registration).
   - `TELEGRAM_ENCRYPTION_KEY`: Independent 32-byte hex key (`openssl rand -hex 32`) to enable Telegram alerts and bot commands.
   - `PUBLIC_URL`: Optional explicit `https://` origin (defaults automatically from `VERCEL_PROJECT_PRODUCTION_URL` / `VERCEL_URL`).
   - `TRUST_PROXY_HOPS`: Defaults to `1` in [api/index.js](api/index.js).
3. **Serverless behavior differences vs. standalone Node/Docker:**
   - The **Live visitors** view refreshes via the dashboard's 15-second REST poll (`Live (15s poll)`) rather than persistent Socket.IO WebSockets.
   - Telegram uses an HTTPS webhook (`/api/telegram/webhook/:connection`) with a secret token header for pairing and commands, and flushes pending arrival alerts (`newVisitor`, `returningVisitor`, `pageView`) during `POST /api/track` instead of running a continuous `setInterval` loop (`sessionEnded` alerts flush on subsequent invocations rather than on a background timer).
   - Approximate country, region, and city headers from Vercel (`x-vercel-ip-*`) are passed to the request geography lookup without needing a local MMDB file.

## Tests

```sh
npm test
```

The command builds the dashboard, starts a disposable real MongoDB process, creates two admin accounts, loads the served tracker in a DOM runtime at a different origin, and verifies consent, page views, heartbeats, duplicate suppression, wrong-origin rejection, live room isolation, analytics, activity expiration, and website controls. It also runs the production dashboard bundle and checks that a tracker event updates the live visitor table without reloading. The Telegram test uses real tracking requests and MongoDB with a test double for the Telegram HTTP transport to check pairing, alerts, preferences, commands, batching, and retries. The first run downloads a MongoDB binary. To use your own test-only MongoDB instance, set `TEST_MONGODB_URI` to a fresh database dedicated to tests.

## REST endpoints

| Purpose | Endpoints |
| --- | --- |
| Authentication | `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` |
| Websites | `GET/POST /api/websites`, `PATCH/DELETE /api/websites/:trackingId` |
| Ingestion | `POST /api/track` with page or heartbeat event |
| Reports | `GET /api/websites/:trackingId/{analytics,live,pageviews}` |
| Live events | Socket.IO `website:subscribe` and `activity`, plus REST live snapshots |

Telegram settings use `GET/PUT/DELETE /api/telegram`, `POST /api/telegram/pairing`, and `PATCH /api/telegram/preferences`. All require an authenticated admin.

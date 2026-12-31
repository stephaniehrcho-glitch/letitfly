# AGENTS.md: working on Hit The Grid

A handoff note for AI coding agents (OpenClaw, Claude, Codex…) and developers. Read it before changing anything. `README.md` is the owner-facing guide; this file is the technical one.

## What this is

**Hit The Grid** (https://hitthegrid.app) runs satellite Long Drive golf events: hitters at several facilities, often in different time zones, hit round robin sets, get ranked into divisions, then play single-elimination match play with sealed head-to-head entries. Everyone follows along on a live Tracker.

- **Owner / director:** Stephanie (stephanie.hr.cho@gmail.com). She requests the changes and tests them, and she isn't a developer, so explain changes in plain language.
- **Repo:** `stephaniehrcho-glitch/letitfly` (the app was first called LetItFly, so the repo, the D1 database and the export format still use that name). Branch `main`.
- **Hosting:** one Cloudflare Worker named `hitthegrid` serving static files plus `/api/*`, a D1 database `letitfly`, and a Durable Object `Hub` for live updates. Emails go through Resend.

## Files

| Path | What it is |
|---|---|
| `public/index.html` | The whole front end in one file: CSS, then one `<script>` (~2,000 lines, no framework, no build step). Views: Tracker, the Enter scores pop-up, Director. |
| `public/runtime.js` | Browser data layer exposed as `window.claude.use("db")` and `window.LIF`. It mimics the claude.ai artifact API the app was first written for: `db.doc(path).set/get/onSnapshot`, `db.collection(name).onSnapshot`, an offline outbox in localStorage, the live WebSocket, and `/api` calls. |
| `src/worker.js` | API: email codes, sessions, invite links, the document store and its access rules, backup/import, and the `Hub` Durable Object. |
| `migrations/*.sql` | D1 tables (`users`, `sessions`, `login_codes`, `docs`, `invite_links`). Add a new numbered file for any change and never edit an applied one. |
| `wrangler.jsonc` | Cloudflare settings and the role email lists (below). |
| `.github/workflows/deploy.yml` | On every push to `main`: `wrangler d1 migrations apply letitfly --remote`, then `wrangler deploy` (Wrangler pinned to 4.162.0). |
| `tools/devserver.mjs` | Local test server (Node 22.5+, no Cloudflare needed). |
| `tools/smoke-test.cjs`, `tools/sample-event.json` | Playwright smoke test and fake test data. |

## Deploying

Push to `main` and GitHub Actions deploys in about a minute. Check with `gh run list -R stephaniehrcho-glitch/letitfly -L 1`. Cloudflare credentials live only in GitHub secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`), so you don't need them. To undo a bad deploy: Cloudflare → Workers & Pages → hitthegrid → Deployments → roll back, or revert the commit and push.

**Before every push:** run `node --check src/worker.js public/runtime.js`, check the syntax of the app script (extract the `<script>` block from `index.html` and `node --check` it), and run the smoke test.

## Testing locally

```
node tools/devserver.mjs                     # http://localhost:8787, in-memory data
npm i -D playwright && npx playwright install chromium
node tools/smoke-test.cjs                    # walks Director tabs + phone pop-up, fails on page errors
node tools/access-test.cjs                   # who sees which event (restart the server first)
```

- The dev server shows sign-in codes on screen, and `/api/invite` returns the links in its response instead of emailing them (the app stores them on `window.htgDevLinks`).
- Test accounts: `director@test.com` (owner), `reviewer@test.com`, `tester@test.com`. You can override them with the `OWNER_EMAILS` / `REVIEWER_EMAILS` / `TESTER_EMAILS` env vars.
- Load data: sign in as the director → Director → the first-run screen takes `tools/sample-event.json` (12 fake hitters in round robin at 4 facilities and time zones).
- Restart the server for a clean slate.
- Test phone layouts with Playwright `devices['iPhone 13']`. Many hitters use **iPhone Safari**, so watch for its quirks (see Gotchas).

## Roles and access (enforced in `src/worker.js`, mirrored in the UI)

| Who | How | Can |
|---|---|---|
| Director | email in `OWNER_EMAILS` | Everything. The Director tab. Reads `private/*` (hitter emails). |
| Reviewer | `REVIEWER_EMAILS` | Sees everything the director sees, changes nothing. The app's `enableReview()` blocks writes and the server refuses them. Can write only `feedback/<uid>_*`. Gets the "💬 Suggest a change" button. |
| Tester | `TESTER_EMAILS` | An ordinary hitter or scorekeeper who also gets the "💬 Suggest a change" button. |
| Hitter / scorekeeper | any email, by sign-in code or invite link | Writes their own `rr/<uid>`, `commits/<uid>`, `reveals/<uid>`, `vault/<uid>`, `joins/<uid>`. What they may enter for is set in `event.assign[uid]`. |
| Spectator | event code (e.g. `Dec12-2026-1`) or `/?event=CODE` | Reads `event`, `admin`, `rr`, `commits`, `reveals`, `archive` only. |

- **Who sees which event** (Stephanie, Dec 2026; `shapeFor()` / `liveState()` in `src/worker.js`, applied to `/api/sync` and every live push): everyone signed in, and spectators with the code, watch the live Tracker read-only and browse **past** events (archive with phase `final`). Entries inside `rr`/`commits`/`reveals` are trimmed to the live event and past events. Upcoming events, the director's log and undo history (`admin.log`, `admin.undo`) and other people's `joins` go to the director and reviewers only. Being on the live event (`event.assign`, the event owner, a roster hitter's library email, or a scorekeeper invite email) matters for entering scores; anyone else sees "Hitting in this event?" with a **Request to be a hitter** button, plus "Not hitting? Follow the scoring live from the Tracker tab!" in Enter scores. Each sync carries an access key (`acc`); when it changes, the phone drops its copy and reloads everything (`setAcc()` in `runtime.js`). Test with `node tools/access-test.cjs`.
- **Event types:** `event.type` is `zld` (Z Long Drive, the default for events without one), `gauntlet` or `botn`, set in Add New Event / Event Details. The matching logo (`public/img/logo-*.webp`, transparent backgrounds) shows centred above the Tracker, past events included. Past Events is a tab in the header next to Tracker / Enter Scores.
- **Request emails:** when someone not linked to the live event writes `joins/<uid>` (the request buttons), every `OWNER_EMAILS` address gets one email per person per event (`emailJoinRequest()`). Only the Request to be a hitter button triggers it: it sets `req` to the live event's id; a joins record without it (invite-link sign-ins, older records) is not a request. Sent requests are tracked in `private/notified` (director-only).
- Sessions are an HttpOnly cookie that slides for 60 days.
- **Go live** calls `/api/auth/signout-others`. That signs everyone out except directors and reviewers, and deletes all invite links.
- Linking: a signed-in user whose email matches a hitter's library email is linked to that hitter automatically (`autoLink()`). By default a linked hitter can enter for everyone at their facility. The `noself` flag limits them to their own scores.

## Data model (document store, table `docs`, path → JSON)

- `event/main`: the **live** event: name, date (`YYYY-MM-DD`), time (`HH:MM`), `tz` (IANA), venue, `season`, `phase` (`setup` → `rr` → `match` → `final`), `hitters[]`, `divisions[]`, `assign{uid:[...]}`, `code` (spectator code), `siteTZ{facility:IANA}`, `invitedAt{hid:ms}`, `eid`.
- `admin/state`: the director's log, round robin overrides, match play winners and values, and undo.
- `archive/<eid>`: every event that isn't live, both **upcoming** (phase ≠ final) and **past** (phase = final), as `{event, admin}`.
- `private/library`: `hitters{hid:{name,site,country,email}}`, `facilities{id:{name,city,tz}}`, `seasons[{id,name,start,end}]`, `scorerInvites{email:{name,facs,at}}`, `usedCodes[]`. Readable by the director and reviewers only.
- `rr/<uid>`, `commits/<uid>`, `reveals/<uid>`, `vault/<uid>`: each person's round robin entries and sealed match play entries.
- `joins/<uid>`: people who've signed in for the event.
- `feedback/<uid>_<ts>`: suggestions `{text, kind, where, device, name, at, status, event}`.

The server stamps each write's arrival time. The runtime's outbox resends writes made offline, and late or held entries are flagged in the UI.

## How events work (Director)

- **Tabs:** Seasons · Events · Log · Admin (Hitter Library, Facility Library, Feedback) · Backup & Print.
- An event's own screens (Details, Hitters, Event Flow, Seeds) open from **Events → Manage** for the live event, or **Set up** for an upcoming one. While the live event is in round robin or match play, Director opens straight on Event Flow.
- **Events tab:** Live (zero or one), Upcoming and Past cards, filtered by a Season dropdown. Actions: Add New Event (goes to Upcoming), Go live (`goLive()`: stashes the old live event to the archive, imports the new one, creates the spectator code first, signs others out and optionally emails invites), Mark complete, Take offline, Delete, Details pop-up.
- **Seasons** have start and end dates and can't overlap. Each event's `season` is set from its date automatically (`syncSeasons()`, director only). The name is copied onto the event so spectators can filter Past events by season.
- **Time zones:** each facility has one zone. Times always show in the event's own zone with its abbreviation ("9:30 AM EST"), plus the viewer's facility time if it's different. **Never use the device's own time zone** (that was a deliberate choice: a phone set to Pacific may be at an Eastern facility).
- **Invites:** `/api/invite` (director only) emails a link `GET /api/auth/invite?t=…`. It does **not** sign anyone in (a forwarded invite must not grant entry): it opens sign-in with the email filled in, and the person finishes with the 6-digit code sent to that inbox, landing on the Tracker with Enter scores open. Links last 14 days or until the next Go live. Emails include the spectator code. Free Resend plan: 100 emails a day.
- **Enter scores** is a pop-up over the current page (`S.enterOpen`), never a page of its own. It goes straight to the entry box for someone with one hitter, otherwise shows a list first.

## Conventions

- Plain DOM via the `el(tag, props, ...children)` helper. State lives in the global `S`, and `schedule()` re-renders. Director writes go through `saveEvent`, `saveAdmin`, `saveLib` and `write(path, data)`. When `S.past` is set, these write to `archive/<id>` instead of the live event.
- Automatic background saves (`autoLink`, `syncSeasons`, `ensureCode`, `syncSiteTZ`) must skip while `S.importing` is set and in reviewer mode. Skipping them during import once fixed a bug where a stale library overwrote a restore.
- UI text is plain and friendly: sentence case, no jargon, and explain *why* when something is blocked.
- Comment the non-obvious parts. Commit messages say what changed for the user.

## Gotchas (learned the hard way)

- **iPhone Safari:** text fields must be 16px or larger on touch screens, or Safari zooms in on tap. Size pop-ups with `dvh` (plain `vh` hides the top behind Safari's toolbar). Keep pop-up content scrolling inside the pop-up. Build dates with `ymd()` / `ymdIn()`; don't use `toLocaleDateString("en-CA")`. Put hover styles inside `@media (hover:hover)`.
- Use the local date (`todayStr()`), not `toISOString()`. Toronto evenings are already tomorrow in UTC.
- On small brackets, the play-in card is shifted down to line up with its slot, so the bracket adds bottom padding to fit it.
- Secrets: `RESEND_API_KEY` is a Cloudflare **secret**, so never put it in the repo. Keep `DEV_SHOW_CODES` at `"0"` in production, or anyone could sign in as anyone.
- Backups (`/api/backup`, director only) contain hitter emails. Treat them as private.

## Working with Stephanie's feedback

Suggestions from reviewers and testers collect in **Director → Admin → Feedback**. **Copy for your agent** puts every open item on the clipboard as a numbered list (type, text, screen, device, who, when, id). She'll paste that into your chat. When an item is done, she marks it **Mark done** in the app. You can also read them from a backup file (`docs["feedback/…"]`).

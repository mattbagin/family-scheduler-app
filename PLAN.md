# Family Scheduler: Design & Build Plan

## Context
The family needs one place for everything: school, sports, chores, playdates, bills, and appointments. It should also pull in external calendars (school district, team schedules, Google/Outlook) through ICS subscriptions. Ordinary calendars and to-do lists get ignored, so the core requirement is a UI that people actually look at and interact with. There will be one profile per family member plus a shared **Family** profile on a common tablet or laptop.

**Decisions so far:** web app / installable PWA · self-hosted home server · engagement through an ambient hub display, smart nudges, and a kid-friendly mode · 2 adults + young kids (under about 8, so picture-first for them). `C:\claude-code\family-scheduler` is empty, so this is a new build.

---

## 1. Architecture

```
 Phones (PWA) ─┐                      ┌─ ICS feeds (school, team, Google/Outlook secret URLs)
 Hub tablet ───┼── HTTPS (Tailscale) ─┤
 Laptop ───────┘         │            └─ Open-Meteo weather (no API key)
                  Node server on home PC
                  ├─ REST API + WebSocket (live updates to every screen)
                  ├─ SQLite database (one file, nightly backup)
                  ├─ ICS poller (every 30 min)
                  └─ Nudge scheduler → Web Push + hub banner/chime
```

- **Server:** Node 20 + Fastify, `better-sqlite3`, `ws` for live sync, `node-ical` + `rrule` for feeds and recurrence, `web-push` (VAPID) for notifications, `node-cron` for scheduled jobs.
- **Web:** React + Vite + TypeScript, Tailwind, Framer Motion for animation, `vite-plugin-pwa`, `chrono-node` for natural-language quick-add, `date-fns`.
- **Remote access and HTTPS:** Tailscale on the home PC and each phone, using `tailscale serve` to get a real HTTPS cert. Web Push and PWA install both require HTTPS, and Tailscale provides it without opening router ports. On iOS, push only works after the PWA is added to the home screen (iOS 16.4+).
- **Running it:** use pm2 or NSSM so the server runs as a Windows service and starts on boot. A nightly job copies the SQLite file to a backup folder.
- **Repo layout (npm workspaces):** `server/`, `web/`, and `shared/` (TypeScript types plus recurrence/date helpers used by both sides).

## 2. Profiles & auth
| Profile | Device | Sign-in | Can do |
|---|---|---|---|
| **Family (hub)** | Shared tablet or laptop | Device token, set up once | See everyone. Kids tap their avatar to switch to kid mode. Adults unlock editing with a PIN. |
| **Adult** | Own phone or laptop | Password, then a long-lived session | Everything: add/edit events, manage feeds, bills, chores, reminders |
| **Kid** | Hub (or a kid tablet) | Tap avatar (optional picture PIN) | Kid view: see my day, complete my chores |

Each member has a name, a **color**, an avatar (photo or emoji), a role, and notification preferences.

## 3. Data model (SQLite)
- `members`: id, name, role (adult/kid), color, avatar, pin_hash
- `calendars`: id, name, kind (local/ics), url, color, default_member_id, refresh_min, last_synced, etag
- `events`: id, calendar_id, ext_uid, title, start, end, all_day, rrule, exdates, location, category, notes, travel_min, driver_member_id
- `event_members`: event_id, member_id (who attends)
- `event_overrides`: local annotations on subscribed events, which are read-only upstream (e.g. assign kids, driver, "bring cleats"). Kept in a separate table so re-syncing a feed doesn't wipe them.
- `tasks`: id, kind (chore/todo/bill/prep), title, icon, assignee_id, rrule, due, amount, payee, autopay
- `plans`: id, event_id, title, icon, notes. An event broken into tasks (e.g. Hosting Thanksgiving). Plan tasks are `tasks` rows with `plan_id`, an assignee, and a due date.
- `task_completions`: task_id, occurrence_date, member_id, completed_at
- `reminders`: id, target (event/task), offset_min, audience, escalate_after_min
- `push_subscriptions`, `settings` (home location, quiet hours, hub photo folder)

**Categories** (school, sports, medical, playdate, chores, bills, family, work) each get an icon and accent color. **Person color** is the main visual identity; category shows as an icon. Recurrence is expanded on the fly for the requested date range, in `shared/recurrence.ts`.

## 4. UI design (the core of the app)

**Design principles:** people first, then time (every view answers "who is doing what next"). Glanceable from across the room. Big touch targets. Every action gets immediate feedback through motion. Warm and playful rather than a corporate grid.

### Screens
1. **Hub "Today" board** (Family profile, the default landing screen)
   - Header with a big clock, date, weather, and a "next family thing" countdown.
   - **Person lanes:** one column per member, with avatar and color. Each lane has a *Now/Next* card with a countdown ring ("Soccer in 45 min · Dad driving") and the rest of the day shown as small chips.
   - **Heads-up strip:** leave-by alerts, bills due within 3 days, and "Tomorrow: library books, gym shoes."
   - **Chore chart:** big picture tiles per kid. Tapping one plays a sticker/confetti animation.
   - **Countdown bubbles** for exciting events ("🎂 3 sleeps until Mia's party").
2. **Ambient mode** (the hub after about 2 minutes idle): a photo slideshow from a folder, with a translucent overlay showing the clock and each person's next event. Any touch wakes it. It dims automatically at night, and a banner plus soft chime appears when a nudge fires.
3. **Week "family grid"**: days across and people down, so conflicts and driver gaps are obvious. Drag an event to reschedule it, and tap to see details.
4. **Month view**: a colored dot per person on each day. Tap a day to open its agenda sheet.
5. **Personal phone view (adults):** my agenda, my tasks, bills, and a feed of nudges. Swipe to complete or snooze.
6. **Kid mode:** full screen with a **Now → Next → Later** picture timeline (big icon, image, time shown as a clock face), my chores as sticker tiles, and "sleeps until" countdowns. No text entry and no ability to delete anything.
7. **Quick add** (a floating + button everywhere): type naturally, e.g. "Soccer Tue 5pm Emma weekly at Riverside". It's parsed into a pre-filled card with person-avatar toggles, a category emoji picker, a driver picker, and reminder chips.
8. **Settings:** members, calendar subscriptions (paste an ICS or webcal URL, pick a color and default person, preview upcoming events before saving), notification rules, and hub options.

**Smart helpers shown in the UI:** conflict badges (two events overlap for one person, or two events need a driver at the same time). An "unassigned driver" warning. Travel time turned into a "leave by" time.

## 5. Smart nudges
- **Leave-by:** start minus travel time minus 10 min goes to the attending adults (push) and the hub (banner).
- **Evening prep digest** (7:30 pm): tomorrow's events plus their "bring" notes, pushed to adults and shown on the hub.
- **Morning briefing** (7:00 am): today's summary.
- **Bills:** alerts 3 days before, 1 day before, and on the due day, until marked paid.
- **Escalation:** if a reminder isn't acknowledged within X minutes, it repeats, then notifies the other adult.
- All of these respect per-member quiet hours. The scheduler is in `server/src/nudges/`, and delivery goes through `web-push` plus the WebSocket connection to the hub.

## 6. Calendar subscriptions
- Accept `webcal://` and `https://` ICS URLs, including Google/Outlook "secret address" links.
- Poll every 30 minutes using ETag / If-Modified-Since. Parse with `node-ical`, upsert by `UID` + `RECURRENCE-ID`, and delete events that disappeared upstream.
- Subscribed events are read-only, but local overrides (assigned kids, driver, notes) survive re-syncs.
- *Later:* two-way Google Calendar sync over OAuth. Not needed for v1.

## 7. Milestones
Status as of 2026-09-30: all milestones (0 to 5) are done (✅), with the exceptions noted. §9 has the details.

0. ✅ **Clickable UI mockup** (an HTML artifact) of the hub Today board, kid mode, and the week grid, filled with sample family data. Review and iterate on the look before writing the real app, since the UI matters most. *(Kept in `mockup/homebase-hub.html`.)*
1. ✅ **Foundation:** workspaces scaffold, Fastify + SQLite + migrations, members/auth, local event CRUD, Today board, and week/month views with live WebSocket sync. *(The month view came later, in milestone 5.)*
2. ✅ **Subscriptions:** ICS poller, recurrence expansion, overrides, and the subscription settings UI.
3. ✅ **Tasks:** chores, bills, prep items, kid mode, the chore chart with celebrations, and quick add with natural language.
4. ✅ **Nudges:** VAPID/Web Push, the nudge scheduler, the hub banner and chime, Tailscale HTTPS setup, and PWA install. *(Tailscale is documented in the README, but not yet set up on the home PC; real-phone push is untested. See §9.)*
5. ✅ **Ambient & polish:** photo slideshow, night dimming, weather, conflict/driver detection, sounds, accessibility pass, and pm2 service + backups. *(The service uses Task Scheduler instead of pm2; see §9.)*

## 8. Verification
- **Unit tests (Vitest):** recurrence expansion (DST, exdates, overrides), ICS parsing using a real public feed saved as a fixture (e.g. a public holidays calendar), nudge timing math, and natural-language parsing.
- **End-to-end (Playwright, via the `webapp-testing` skill):** add an event with quick add, confirm it appears on the Today board and week grid, complete a chore in kid mode, and check that live sync reaches a second browser tab.
- **Manual:** install the PWA on a phone over Tailscale and receive a leave-by push. Leave the hub on overnight and check that ambient mode and dimming work. Subscribe to a school calendar and edit an upstream event to confirm the change syncs.

## 9. Progress and hand-off

This section is the current state of the build. Sections 1 to 8 are the original design and are kept as written; where the build differs, it's listed here. `CLAUDE.md` has the coding conventions, and `README.md` is the user guide.

### What's built (by milestone)

| # | Commit | What's in it |
|---|---|---|
| 0 | (before git) | `mockup/homebase-hub.html` |
| 1 | `d7dd70e` | Members and PIN sign-in, hub device with a 10-minute parent unlock, events with repeats and per-occurrence changes (move, skip, other driver), plans with tasks, chores, bills, live sync; Today, Week, person pages, kid mode, ambient screen, Settings; sample family |
| 2 | `d7dd70e` | ICS subscriptions: dependency-free parser (time zones including Outlook's Windows names, EXDATE, RECURRENCE-ID, CANCELLED), extended RRULE (numbered weekdays, BYMONTHDAY, BYMONTH, BYSETPOS), ETag/Last-Modified polling every 30 min, family fields that survive re-syncs, Settings panel with a preview |
| 3 | `9adc291` | To-dos and prep items (`todos` table), "packed" ticks on events' bring notes, chore chart on Today, Get ready lists, swipeable to-do rows, kid-mode packing tiles, all-done celebration, much richer quick-add parser (dates, ranges, lengths, repeats) |
| 4 | `ba14bfd` | Nudges: leave-by with repeat and escalation to the other parent, per-event reminders, morning briefing, evening packing digest, bill alerts; per-parent quiet hours and switches; hub banners with a chime (also over ambient); hand-written Web Push (RFC 8291/8292); service worker, manifest, icons, install button; Tailscale guide in the README |
| 5 | (this commit) | Ambient photo slideshow from a folder on the home computer (recursive, shuffled, preloaded, blurred fill for portrait photos); night mode with its own hours (dim warm clock, no photos, no chimes); weather from Open-Meteo on Today, ambient and a rainy-day heads-up; month view with a day agenda; category picker in quick add; per-device mute and a hub 🔔 switch; accessibility pass (sheet focus trap and return, skip link, labelled groups, hidden decorative emoji, AA contrast fixes, reduced motion); nightly database backups with **Back up now**; Windows background service script |

Since then: repeating to-dos (`todos.rrule`; ticking one off adds the next as a new row, linked by `next_id` so unticking removes it), later folded into chores (§10). Daily statuses (`members.statuses`, a JSON list of icon, label, weekdays and hours, migration 008): a badge on the face on Today while one applies, a line per status under the name on Week, edited in Settings → Family. A status steps aside on a day off (`isDayOff` in `shared/src/status.ts`): an all-day event for that person, or for nobody, whose title matches `DAY_OFF` (“PA day”, “Vacation”, “March Break”…), or any all-day event on a calendar with `days_off` set. Settings can subscribe to a province’s statutory holidays from canada-holidays.ca in one tap. Apple’s and Google’s Canadian holiday feeds were tried and rejected: Apple’s mixes in observances (Valentine’s Day, Easter Sunday) with nothing to tell them apart, and Google’s leaves out Ontario’s Family Day and lists Easter Monday and Remembrance Day as Ontario holidays. Browser check: `scripts/check-statuses.py` (needs the internet).

Tests: 77 Vitest tests (shared logic, API, ICS, nudge timing, Web Push against the RFC example, end-to-end nudges through a fake push service, hub settings, photos, weather through a fake Open-Meteo, backups). Each milestone was also checked in a real browser with Playwright (see `CLAUDE.md`).

### Where the build departs from sections 1 to 8

- **Stack:** Node's built-in `node:sqlite` instead of better-sqlite3. Hand-written recurrence, ICS parsing, quick-add parsing and Web Push instead of `rrule`, `node-ical`, `chrono-node` and `web-push`. Plain CSS instead of Tailwind and Framer Motion. No `vite-plugin-pwa`; the service worker is `web/public/sw.js`. No `node-cron`; the server uses timers.
- **Sign-in:** parents use a 4 to 8 digit PIN rather than a password.
- **Data model (§3):**
  - Tasks are four tables, not one `tasks` table: `chores` (+ `chore_completions`), `bills` (+ `bill_payments`), `plan_tasks`, and `todos` (kind `todo` or `prep`).
  - There's no `event_overrides` table: sync only writes the feed's own columns, so family details live on the same event row.
  - `calendar_members` replaces `calendars.default_member_id` (a calendar can be for several people).
  - Reminders are `event_reminders` (minutes before start), and nudges are logged in `nudges` + `nudge_sends`.
- **Places on the ambient screen (§11 Step 4):** the hub shows an isometric town with everyone standing at their place (`whereNow`, `web/src/places.tsx`), not the plain row of next events in §4.
- **Hub ambient screen** falls back to gradient scenes when no photo folder is set. Photos are served as they are (no resizing), so very large files load slowly on an old tablet.
- **Running as a service (§1):** Windows Task Scheduler (`scripts/service.ps1`, runs as SYSTEM at startup, restarts itself) instead of pm2 or NSSM, since it needs nothing extra installed. On macOS the same `npm run service` commands use launchd (`scripts/service.sh`, a LaunchDaemon that runs as the installing user); `scripts/service.mjs` picks the script for the platform. Backups are built into the server (`VACUUM INTO`, nightly after 3 AM, keeps 14) rather than a separate job.
- **Hub settings** (photo folder, night mode, weather place and units) are one JSON value in `settings` under the key `hub`. The mute switch is per device (browser storage), not a server setting.

### Not done yet

All planned milestones are built, and §14 (tests, CI, security) is the last planned section: there is no next step, only the “Later” items in §11 and §14 Step 2. Ideas for later: leave-by times that clash as a conflict flag, resized photo thumbnails for slow tablets, a time-zone setting, two-way Google Calendar sync (§6).

**Needs a person, not code:**
- [ ] Install Tailscale on the home PC and phones and run `tailscale serve --bg 8080` (README, "Phones and HTTPS").
- [ ] On a phone, install the app, turn on notifications, **Send a test**, then wait for a real leave-by nudge. Web Push has only been tested against a fake push service. Set `HOMEBASE_VAPID_SUBJECT` to a real email first; Apple's push service is untested.
- [ ] Install the background service from an administrator PowerShell (`npm run service -- install`); it has been parse-checked but not installed on the home PC. Then reboot and check that Homebase comes back on its own. On a Mac, run `npm run service -- install` from Terminal; `scripts/service.sh` was only dry-run on Windows with stand-in `launchctl`, `sudo` and `plutil`, so check install, status, stop, restart, a reboot and uninstall on the real Mac.
- [ ] Point Settings → Family hub at a real photo folder and leave the hub on overnight to check the slideshow, night mode and dimming.
- [ ] Check that a nightly backup appears in `server/data/backups` and try a restore once.
- [ ] Subscribe to a real school or team calendar and edit an event upstream to see it sync.

**Known limitations:**
- ICS: extra dates (RDATE) are ignored with a warning. A repeating event whose start is in UTC keeps its local time across daylight-saving changes, where it should shift by an hour. BYWEEKNO and BYYEARDAY rules fall back to the first date.
- Everything uses the home server's time zone; there's no setting for it.
- Push subscriptions belong to a person; the hub itself doesn't get push (it shows banners instead).

## 10. Next: chores on the calendar

**Problem.** Chores are added only in Settings ("Daily jobs"), repeat only on chosen weekdays, have one person each, and show only for today, never on Week or Month. Repeating to-dos (`todos.rrule`) are a second, overlapping way to make things repeat.

**Decided (2026-10-17):**
- Chores stay their own table but repeat like events, with an RRULE. Weekday patterns and monthly patterns are both needed.
- A chore can have several people, and **each does their own**: "Brush teeth" for both kids makes one tile per kid, ticked separately. A chore with nobody on it is a family job: one tick from anyone marks it done.
- Repeating to-dos fold into chores, so to-dos become one-offs only. Repeating **prep** items stay as they are, because they feed Get ready lists and the evening packing digest.

**Steps** (each its own branch from main; see `CLAUDE.md` § Git):

1. ✅ **Server** (`feat/chore-repeats`). Migration `007_chores.sql`:
   - Add `chores.rrule` and `chores.start` (`Ymd`, the anchor date for monthly rules), converting `days` to `FREQ=WEEKLY;BYDAY=…` (`FREQ=DAILY` when all seven days are set).
   - Add `chore_members (chore_id, member_id)`, filled from `assignee_id`.
   - Rebuild `chore_completions` keyed by `(chore_id, member_id, date)`, with `member_id = 0` for family jobs. Existing ticks go to the old assignee.
   - Turn each undone repeating to-do (kind 'todo') into a chore and delete that to-do row. Done rows keep their history but lose their `rrule`.

   API changes:
   - `GET /api/chores?from&to` returns one row per chore, person and date (expand with `expandDates`). `?date=` keeps working.
   - POST and PATCH take `rrule`, `start` and `memberIds`.
   - `PUT /api/chores/:id/done/:date` takes `memberId`, and `requireCanComplete` checks it.
   - `POST /api/todos` rejects `rrule` for kind 'todo'.

   Tests: expansion, per-person ticks, the family-job tick, the migration of old `days` rows and repeating to-dos.
2. ✅ **Adding and editing** (`feat/chore-sheet`):
   - A chore sheet (text, icon, people, repeat preset from `REPEAT_PRESETS` plus monthly), opened from "+ Add a job" on the Today chore chart and person pages, and by tapping a job to edit it.
   - Settings keeps the list but uses the same sheet.
   - Quick add: a to-do with a repeat ("make bed every day for Sam") becomes a chore. The repeat picker leaves the to-do form (it stays for prep).
3. ✅ **Calendar** (`feat/chores-on-calendar`): Week and Month show each day's jobs as small chips (icon + face) under the all-day row. Tapping one ticks it; the Month day sheet lists them. Jobs on later days are view-only, so nobody ticks next Tuesday's garbage early.

**Step 1 as built** (differs from the plan above):
- Reads are split: `GET /api/chores` lists the chores themselves (for Settings), and `GET /api/chores/due?date=` or `?from=&to=` (up to 62 days) returns one row per chore, person and date.
- Ticking a job on a day it isn't due is refused.
- Removing a person deletes the chores that were only theirs; shared ones stay with the others.
- The web side got only what keeps it working: Settings shows each job's repeat and people and can add a family job; Today's chore chart has an **Anyone** row for family jobs; quick add saves a repeating to-do as a chore. The sample family now has a shared “Brush teeth”, a Saturday “Clean my room” and a weekly garbage family job.
- `scripts/check-chores.py` drives the chore chart, kid ticks, quick add and Settings in a browser; extend it in steps 2 and 3.

**Step 2 as built:**
- `web/src/sheets/ChoreSheet.tsx`: text, people (or Anyone), repeat, a **Starts** day, picture. Monthly is two choices made from the start day by `monthlyRules` (shared): the same date (`BYMONTHDAY=18`) or the same weekday (`BYDAY=3SU`; a 5th weekday becomes the last). A rule the sheet can't make is shown as it is and kept on save.
- Tapping a tile still ticks it (kids use the chart), so editing is from the Settings list, where each row opens the sheet; **Remove** is in the sheet. **+ Add a job** is on the Today chart, each person page (with that person picked) and Settings. Today's chart still hides when there are no jobs at all.
- Person pages always show a **Today’s jobs** panel (was “Daily jobs”), with “No jobs today.” when empty.
- Quick add: the repeat picker shows only for packing items; a to-do with a typed repeat shows the repeat read-only and the button says **Add job**.

**Step 3 as built:**
- The Week grid has no all-day row (people are rows), so jobs get their own **Jobs** row under the day headings: one chip per job and person (picture + face; family jobs have no face), green when done. `ChoreChip` lives in `views/Person.tsx` next to `ChoreTile` and uses the same tick, burst and toast.
- Month day cells stay as they were (they're one button, and too small for chips on a phone); the day sheet lists the jobs as chips with their text, tickable the same way.
- Later days' chips are disabled, and the server also refuses ticks for a date after today (`date: this job isn’t due yet…`). Past days can still be ticked.
- `useChores(from, to?)` now takes a range (`/api/chores/due?from&to`); one day by default.
- `scripts/check-chores.py` covers the Week row (per-kid chips, ticking, later days view-only) and the Month day sheet.

**Family jobs in nudges** (`feat/family-job-nudge`): the evening digest starts with “Still to do: …” for today’s family jobs nobody has ticked yet, and goes out for those alone on a day with nothing else to say (“🧹 Still to do tonight: Garbage out”). People’s own jobs stay out; they’re on the chart, and kids don’t get nudges.

## 11. Next: review fixes, status colours, places on the ambient screen, hockey

Written 2026-11-14 after a whole-codebase review (two reviewers: server and shared, web) and research into the three features. Nothing here is built yet. Each step is its own branch from main.

### Step 1. Review fixes that matter (`fix/review-high`, one commit per fix)

| # | Where | Problem | Fix |
|---|---|---|---|
| a | `server/src/nudges/nudger.ts:160` | `choresBetween(db, today, today)` is an empty range (`to` is exclusive), so the evening digest never mentions undone family jobs. Unit tests pass because they feed chores straight into `planNudges`. | `addDays(today, 1)`; add one `nudger.tick` test with a family job. |
| b | `web/src/views/Tomorrow.tsx:158` | `cap('')` throws when tomorrow's first event has nobody on it (every new feed event). No error boundary, so the hub goes blank. | Guard `cap`; add one top-level error boundary with a **Reload** button. |
| c | `web/src/views/Month.tsx:30` | `to` is exclusive, so the last cell of the grid never shows events. | `addDays(days.at(-1)!, 1)`. |
| d | `server/src/ics/sync.ts:143-147` | A feed that parses to zero events deletes every row on that calendar, and plans, packed ticks and family fields go with them. | A calendar that has events and gets an empty feed is a `FeedError`; keep the rows. Test it. |
| e | `shared/src/time.ts:24-30` | `isYmd` accepts `2026-02-31`; `isLocalDateTime` accepts `T10:75`. | Round-trip check (`ymd(parseYmd(s)) === s`), hour ≤ 23, minute ≤ 59. Test it. |
| f | `web/src/ui.tsx:87-92` | Escape closes a sheet without its `onClose`, so the unlock promise never resolves and the form that asked stays busy. | Handle Escape in `Sheet` with its own `close`. |
| g | `web/src/ui.tsx:269` | `AudioContext` created before any touch stays suspended: the hub is silent until reload. | `audio.resume()` in `chime` when suspended. |

**Done 2026-11-14** on `fix/review-high` (reviewed; tests and typecheck pass; `scripts/check-review-fixes.py` drives b, c and f in the browser). g can't be checked headless: listen for a chime on the real hub. Also fixed under b: Tomorrow's first-out copy when an event has nobody on it. Left as planned: a feed that empties for good (season over) shows a sync error until it's unsubscribed; the error screen waits for a tap on Reload. **Next: Step 2.**

### Step 2. Hockey (`feat/hockey-icon`)

Hockey titles already match, but get ⛸️. In `shared/src/icons.ts`: split line 18 into `[/hockey/, '🏒', 'sports']` and `[/skat/, '⛸️', 'sports']`; add `'🏒'` to `EVENT_ICONS`; add a `guessEventStyle('Hockey practice')` test in `shared/test/icons.test.ts`. Existing events keep the ⛸️ they were saved with (a parent can re-pick).

**Done 2026-11-15** on `feat/hockey-icon` (tests and typecheck pass). **Next: Step 3.**

### Step 3. Status colours and badges everywhere (`feat/status-colours`)

Daily statuses (§9) already hold icon, label, weekdays and hours, and Today already badges the avatar. Missing: a colour, a free choice of icon, and the badge on other screens.

- **Contract:** `DailyStatus` gains optional `color?: string` (same format and validator as `Member.color`). No migration: `members.statuses` is JSON. Same endpoints, auth and topic (`members`).
- **Server (backend-coder):** `shared/src/types.ts`, the status validator in `server/src/routes/members.ts:14-27`, a test.
- **Web (frontend-coder):**
  - `StatusEditor` (`Settings.tsx:107`): colour swatches and an emoji input; presets for "At work" and "Daycare".
  - `Avatar` (`ui.tsx:16`): while a status with a colour applies, the ring and badge take that colour.
  - A `useStatusNow()` hook in `context.tsx`, lifted from `Today.tsx:80,213`, so Ambient, Kid, Person and Week pass `status` to `Avatar` without four copies.
  - `Face` (the small who-chip, about 30 uses) stays as it is.
- **Decided by default (say if you want otherwise):** days off still hide a status; no overnight statuses; first matching status wins.
- **Checks:** extend `scripts/check-statuses.py`: set a colour in Settings, see the ring on Today, Week and the ambient screen.

**Done 2026-11-15** on `feat/status-colours` (reviewed, minor findings only; tests and typecheck pass; `scripts/check-statuses.py` checks the colour in Settings and the ring on Today, Week and the ambient screen). `useStatusNow()` returns `(member) => status`. No presets added: "At work" and "At daycare" were already there. Left as is: on Today and Person's switcher the avatar's faint background also takes the status colour (it mixes `--pc`), not only the ring and badge; Week now also loads the main range and calendars for the hook (shared cache with Today). **Next: Step 4** (draw `home` and `rink` first and show them before the other eight).

### Step 4. Places on the ambient screen (`feat/ambient-places`)

- **Logic (backend-coder, shared only):** `whereNow(member, day, min, occs, offCalendarIds) → { place, label, icon? }` in `shared/src/status.ts`, with tests. `place` is one of ten keys: `home`, `office`, `school`, `daycare`, `field`, `rink`, `pool`, `clinic`, `road`, `out`. First match wins:
  1. driving someone inside the drive window → `road`, "On the road";
  2. on a timed event now (latest start wins; all-day events are ignored) → from the event: `pool` (🏊) or `rink` (⛸️ 🏒) by its icon, else by category (school → `school`, sports → `field`, medical → `clinic`, work → `office`, anything else → `out`); the label is the event's title;
  3. `statusNow` → by the status's icon (🏢 💼 → `office`, 🏫 → `school`, 🧸 → `daycare`, 🏠 → `home`), else `out` with the status's own emoji passed as `icon`; the label is the status's label;
  4. otherwise `home`.
- **Changed 2026-11-19, after the first two cards: one isometric town, not separate cards.** The owner saw `home` and `rink` drawn as cards and chose a single pseudo-3D world: a small town seen from above at an angle, like a board game, filling the screen under the clock. All ten places are always on the map, joined by a road; each person's avatar stands at their place, and several people at one place stand together. Name and place label only under each avatar (no "next event" line). The style rules below still apply to each building. Style first again: draw the map with `home` and `rink` in full and the other eight as plain plots, and show it before drawing the rest.
- **Art (decided 2026-11-14; superseded 2026-11-19 by the town above, which kept the hand-drawn SVG, the one small animation per building and the reduced-motion rule, but not separate scenes): hand-drawn inline SVG scenes, not emoji.** They may borrow from emoji shapes but should be more playful: chunky outlines, friendly proportions, and one small moving detail each (chimney smoke, a flag, a puck sliding, a bus bobbing along the road), done in CSS and switched off by the reduced-motion rule. One React component per place in a new `web/src/places.tsx`, drawn on a shared `viewBox` with a ground line where avatars stand, coloured from CSS variables. `out` is a signpost that shows the passed emoji. No image files and no new dependency.
- **Web (frontend-coder, with the impeccable skill):** `views/Ambient.tsx` replaces the row of people pills with the scenes that have someone in them; each person's avatar stands in their scene with their name and the label under it. Styles next to `styles.css:456-497`. Night mode keeps today's plain dim clock: no places.
- **Style first (superseded 2026-11-19: the whole town was drawn and approved in one go):** draw `home` and `rink` only, show them to the owner, and draw the other eight once the style is approved.
- **Checks:** a new `scripts/check-ambient.py`: sample family, a status in hours, an event now; the hub's ambient screen shows each person in the right scene (check by a `data-place` attribute, plus two screenshots for the art).

**Done 2026-11-19** on `feat/ambient-places` (reviewed; 121 tests, typecheck clean, `scripts/check-ambient.py` 58 PASS).
- **Logic:** `whereNow` in `shared/src/status.ts`, with `PLACES` and the type `PlaceKey` (not `Place`, which is the weather location in `types.ts`). "On the road" is the driver from `start - travelMin` until the event starts, not the 10 door minutes or the drive home. An event with no members counts for nobody.
- **Town:** `web/src/places.tsx` is one inline SVG, a 3×3 grid of lots joined by a road lattice, with all ten places always drawn. Each building has one CSS animation (smoke, puck, blinking window, flag, balloon, rolling ball, shimmering water, pulsing cross, a car on the roads); all stop under reduced motion. People stand at their lot with name and label, no next-event line; people at one place stand together; when people are out at different things the signpost shows 📍. Night mode keeps the plain dim clock.
- **Hook:** `useWhereNow()` next to `useStatusNow()` in `context.tsx`; both share `useNowData()`.
- **To add or redraw a building:** write a component in `places.tsx` with `box(key)`, `<Box>` and `<Hole>`, add it to the `Lot` switch, and add any animation to the reduced-motion rule in `styles.css`. Check hooks: `.amb-place[data-place]` > `.amb-who[data-member]`, and `[data-lot]` on buildings.
- **Check script:** `scripts/check-ambient.py` needs a fresh server database (it clears the sample events and statuses) and refuses to run near midnight. It covers placement, shared places, two people out at different things, grouping nearest the right lot at tablet sizes, the clock covering nobody, night mode, and no sideways scroll at 1280×800, 800×1280 and 390×844.
- **Review fixes:** people at `out` were grouped by icon and stacked; the road stand was too close to school; labels were too small; two test gaps closed (U+FE0F, road priority).
- **Left as is:** with three people at one lot the cluster can spill onto the lane; people cover a sliver of their building's front; on a phone the town only has to fit (the Ambient tab is hidden at ≤520px); the idle hub reaches the town after 2 minutes on `/`.

§11 is now complete. **Next:** the “Later, from the review” list below, which needs the owner to choose.

### Later, from the review (not scheduled)

- **Security:** `/api/login` lockout is in memory and flat (a 4-digit PIN falls in about 33 hours); still open, left as is by the owner. The kid sign-in, bootstrap statuses, session length and "sign out everywhere" items were fixed in §14 Step 2.
- **Hub that stays on for weeks:** never reloads after a deploy (add a build id to the websocket `hello`); no ping to spot a dead socket; only goes idle on `/` (`App.tsx:90`); night clock never shifts (burn-in).
- **Nudges:** briefing times after 11:00 or 23:00 never send (`plan.ts:116,134`); a send is recorded even when no push got through (`nudger.ts:110`); a bad push key fails the whole tick (`webpush.ts:96`); reminders over 3 days ahead fire early; leave-by nudges are matched to rides by title (`web/src/nudges.tsx:79`); hub acks use an expired unlock's name.
- **Smaller:** renaming a plan renames a feed event (`routes/plans.ts:65`); a new plan's sheet flashes "This plan was removed." (`PlanSheet.tsx:111`); fonts load from Google's CDN (`web/index.html:15`); one timer per `useNow` caller; double refetch after each action; focus lost after `ConfirmButton`; a few emoji without `aria-hidden`; duplicate `id="set-family"`.
- **Tests and CI:** no web tests (cheapest first: `web/src/lib.ts`); CI runs only Node 24 in UTC (add 22.18, `TZ=America/Toronto`, a boot check).

## 12. Next: nudge bugs, then a hub that stays on for weeks

Chosen 2026-11-20 from the list above. Researched and confirmed in the code the same day. Two branches, each from main; the second is cut after the first is merged.

### Step 1. Nudge bugs (`fix/nudges`, one commit per line below)

| # | Where | Problem | Fix |
|---|---|---|---|
| a | `server/src/nudges/plan.ts:116,134` | The morning window ends at a fixed 11:00 and the evening one at 23:00, so a briefing set at 11:30 or 23:00 or later never sends. | Morning: `until` = `morningAt` + 4 h, capped at 23:59. Evening: until 23:59. Test: morning at 12:00 sends at 12:05. |
| b | `server/src/nudges/webpush.ts:96` | `encryptPayload` runs outside the `try`, so one subscription with a bad key throws out of `tick()`; every later nudge in that tick is skipped, every 30 s. | Move it inside the `try` and return `gone: true` (the key can never work, so the row is deleted). Test: a bad-key phone for one parent, a good one for the other; the tick doesn't throw and the good phone gets its nudge. |
| c | `server/src/nudges/nudger.ts:110` | A send is recorded even when no push got through, so the person is never retried and escalation starts from a send that didn't happen. | Record the send only if at least one push was delivered or the person has no subscriptions; otherwise leave it pending for the next tick (bounded by the nudge's `until`). Test: the fake push service gets a `failPaths` set (500); no `nudge_sends` row, then it arrives once the failure is cleared. |
| d | `server/src/routes/events.ts:33` | Reminders accept up to 7 days, but the nudger looks only 3 days ahead (`nudger.ts:156`), so a long reminder fires late. The UI offers at most 1 day. | Cap reminders at 1440 minutes, matching the UI; the error says so. Test: `reminders: [10080]` → 400. |
| e | `server/src/auth.ts:73` | `elevatedBy` is returned after the 10-minute unlock has expired, so a kid's tap on the hub today is acked as “Robin’s got it” from yesterday's unlock. | Return `elevatedBy` only while `elevated_until` is in the future. Test: expire the unlock in the db; the ack has `ackedBy: null`. |
| f | `web/src/nudges.tsx:79` | Leave-by banners are matched to rides by title, so two same-titled events on one day show the wrong leave time. | Add `key: string` to `Nudge` (`shared/src/types.ts`) and `toNudge` (`nudger.ts:26`); match `n.key === \`leave:${o.id}:${o.originalDate}\``. Test: assert the key in the first `nudges.test.ts` test. |

**Owners:** backend-coder does a to f's server and shared parts (plan.ts, webpush.ts, nudger.ts, events.ts, auth.ts, types.ts, server/test); then frontend-coder does f's one web line in `web/src/nudges.tsx`. No migration, no new topic.

**Checks:** `npm test`, `npm run typecheck`. No browser check: f is one comparison, covered by typecheck and the key test.

**Done 2026-11-20** on `fix/nudges` (126 tests, typecheck clean). As planned, plus: when every push to someone fails, nothing escalates either until one gets through; a leave-by banner now matches only its own ride's key (the old today/driver filter went with the title match). **Next: Step 2**, on a fresh branch from main once this is merged.

### Step 2. A hub that stays on for weeks (`fix/hub-uptime`, after Step 1 is merged)

**Contract:** the websocket `hello` becomes `{ type: 'hello', build: string }`; the server also sends `{ type: 'ping' }` every 20 s. The build id is the mtime of `<webDist>/index.html`, read once at startup, or `'dev'` when there is no `webDist` (so `npm run dev` never reloads).

| # | Problem | Fix | Files |
|---|---|---|---|
| a | A hub never reloads after a deploy. | The client keeps the first `hello`'s build; a later `hello` with another build marks the page stale. A stale page calls `location.reload()` when it goes ambient (or is in night mode) with no sheet open, or, on a phone, when the tab is hidden. | server: `live.ts`, `app.ts`; web: `queries.ts`, `App.tsx` |
| b | A half-open socket (Wi-Fi drop, router reboot) never closes, so the hub stops updating with no “Reconnecting” banner. | Server ping every 20 s (interval cleared on close). Client: any message sets `lastSeen`; after 50 s of silence, drop the socket and reconnect. Also reconnect on `online`. | server: `live.ts`; web: `queries.ts` |
| c | Idle goes ambient only on `/` (`App.tsx:90`). | Drop the path check; keep the input and open-sheet guards. Kid mode goes ambient too. | web: `App.tsx` |
| d | The night clock never moves (burn-in). | A slow CSS drift of `.ambient.night .amb-content` (a few vw/vh over about 10 minutes); stepped, not smooth, under reduced motion, but still moving. | web: `styles.css` |

**Owners:** backend-coder (live.ts, app.ts, a test for `hello.build` and the ping) and frontend-coder (queries.ts, App.tsx, styles.css) in parallel, since the contract is fixed and the files don't overlap.

**Checks:** `npm test`, `npm run typecheck`; browser-checker: idle on `/week` goes ambient after 2 minutes; restarting the server after a rebuild reloads an ambient hub; night content's position changes over time.

**Done 2026-11-20** on `fix/hub-uptime` (128 tests, typecheck clean; `scripts/check-hub-uptime.py` passes: idle on `/week` and `/kid`, not with a sheet open, hello build and ping, reload after a rebuild and restart, night drift, no console errors). As planned; `buildApp` takes `pingMs` for tests, and the `online` event also forces a reconnect. Not checked in a browser: the phone reload when its tab is hidden, and the 50 s silence reconnect (needs a real network drop; try unplugging the router once with the hub on). §12 is complete.

## 13. Next: smaller review fixes (`chore/review-polish`, one commit per line below)

Chosen 2026-11-21 from the **Smaller** list in §11 “Later, from the review”; each item confirmed in the current code the same day. No API change, no migration, no new topic.

| # | Where | Problem | Fix | Owner |
|---|---|---|---|---|
| a | `server/src/routes/plans.ts:65` | Renaming a plan also writes the title of its event, even a feed (ICS) event, whose title belongs to the feed. | Skip the event title update when `feedOf(db, event)` (repo.ts) is set. Normal events still get renamed with their plan. Test: plan on a feed event, rename it, the event title is unchanged. | backend-coder |
| b | `web/src/sheets/PlanSheet.tsx:117` | A new plan's sheet opens before `['plans']` has refetched, so it flashes “This plan was removed.” | Show the loading state while `usePlans()` is fetching and the plan isn't found yet. | frontend-coder |
| c | `web/index.html:15-17` | Fredoka and Figtree load from Google's CDN, so they're missing when the internet is down. | **Decided: font files in the repo, no package.** Latin variable woff2 for both fonts in `web/public/fonts/`, `@font-face` blocks at the top of `styles.css` (weight ranges covering 400–900 as used), `font-display: swap`; remove the three `<link>` tags. Note the font licence (OFL) in a `web/public/fonts/README` or similar one-liner. | frontend-coder |
| d | `web/src/context.tsx:45-54` | Each of ~25 `useNow` callers runs its own 20 s interval. | One module-level clock: a listener set and one interval started by the first subscriber, read with `useSyncExternalStore`. Same return shape. | frontend-coder |
| e | `web/src/ui.tsx:156-170` | `ConfirmButton` swaps elements, so focus drops to `body` on “Remove” and on “Keep it”. | Focus the confirm button when asking starts; focus the trigger again after “Keep it”. | frontend-coder |
| f | `web/src/sheets/PlanSheet.tsx:52`, `web/src/views/Person.tsx:191` | Decorative emoji next to text without `aria-hidden`. | Wrap in `<span aria-hidden="true">`. | frontend-coder |
| g | `web/src/views/Settings.tsx:70` | `id="set-family"` is on the section (jump-nav target, `:67`) and again on the family-name input. | Remove the input's id (its `<label>` wraps it). | frontend-coder |

**Not doing (decided 2026-11-21):** the double refetch after each action. It's wasted work only, and removing the local invalidate risks screens that stop updating.

**Checks:** `npm test`, `npm run typecheck`; browser-checker: a new plan's sheet never shows “removed”; the page makes no request to fonts.googleapis.com / fonts.gstatic.com and `document.fonts` reports Fredoka and Figtree loaded; Tab focus lands on the confirm button after “Remove” and back on “Remove” after “Keep it”; clocks still tick (Today's time advances); only one `id="set-family"` in Settings.

**Done 2026-11-21** on `chore/review-polish` (reviewed, minor findings only; 129 tests, typecheck clean; `scripts/check-review-polish.py` passes at phone and desktop: new plan from an event and from quick add never shows “removed”, a removed plan closes the sheet, Today and ambient clocks advance and agree, no console errors, no Google font requests). As planned. Fonts: `web/public/fonts/fredoka.woff2` (30 KB, weights 300–700, the same range Google served before) and `figtree.woff2` (20 KB, 300–900), latin subset. Not checked: a plan removed from another screen while its sheet is open. The rest of §11's “Later” list (security, tests and CI) is still open and needs the owner to choose.

## 14. Next: tests and CI, then security

Chosen 2026-11-22 from the rest of §11 “Later, from the review”. Two branches, each from main; the second is cut after the first is merged. Not doing: the login lockout (in memory, flat), left as it is by the owner.

### Step 1. Tests and CI (`chore/tests-ci`)

| # | What | Fix | Owner |
|---|---|---|---|
| a | No web tests. | `web/test/lib.test.ts` for the pure helpers in `web/src/lib.ts` (`personItems`, `dueLabel`, `relDay`, `shortWeekday`, `money`, `sleepsWord`, `ago`). Node environment, no jsdom, no new package. `vitest.config.ts`: add `web/test/**/*.test.ts` to `include` and the `@shared` alias (same as `web/vite.config.ts`). `web/tsconfig.json`: include `test` so the tests are typechecked. | test-writer |
| b | CI runs only Node 24 in UTC. | `.github/workflows/ci.yml`: a matrix of two jobs, `{ node: '22.18', tz: UTC }` and `{ node: 24, tz: America/Toronto }`, with `TZ` set for every step. | backend-coder |
| c | Nothing checks that the built app starts. | `scripts/boot-check.mjs` (no dependencies): starts `server/src/index.ts` on a new temporary database and a free port, polls `GET /api/bootstrap` for up to 20 s, checks it returns 200 with `needsSetup: true`, checks `GET /` returns the built `index.html`, then stops the server and exits 0 (or prints why and exits 1). CI runs it after `npm run build`. Works on Windows too. | backend-coder |

**Checks:** `npm test` and `npm run typecheck`; `npm test` with `TZ=America/Toronto`; `node scripts/boot-check.mjs` after a build. A failing test under Toronto time is a real bug: report it, don't paper over it.

**Done 2026-11-22** on `chore/tests-ci` (152 tests, typecheck clean, `node scripts/boot-check.mjs` passes after a build and fails clearly without one). 25 web tests in `web/test/lib.test.ts`, no bugs found in `lib.ts`. Under `TZ=America/Toronto` on Windows one test fails (`server/test/chores.test.ts:109`, migration 007's `start`): SQLite's `date('now', 'localtime')` uses the C runtime, which doesn't understand an IANA `TZ` on Windows and falls back to UTC, so after 7 PM it's already tomorrow. Not an app bug (the server never sets `TZ`), and on Linux SQLite and Node agree. Only CI checks Node 22.18 and Linux. Changed 2026-12-06: CI is one job (Node 22.18, Toronto time), not a matrix, so its check keeps the name `check` that branch protection requires. **Next: Step 2**, on a fresh branch from main once this is merged.

### Step 2. Security (`fix/security`, after Step 1 is merged)

Decided 2026-11-22 by the owner.

| # | Problem | Fix | Owner |
|---|---|---|---|
| a | A kid with no PIN can be signed in from any device on the Wi-Fi by tapping their name. | `POST /api/login` for a kid with no PIN needs `parentId` + `pin` (a parent's PIN, checked with `verifyPin` on the parent's row); the session is still the kid's. Without them: 400 `parent_pin`, “A parent needs to confirm with their PIN”. Kids with a PIN sign in with their own as now. Web (`views/SignIn.tsx`): tapping a kid with no PIN shows the parent picker (like **Family hub**) and then the parent's PinPad, with a line saying a parent confirms once and the device stays signed in. | backend-coder, frontend-coder |
| b | `/api/bootstrap` sends daily statuses to signed-out devices. | When `req.auth` is null, members go out with `statuses: []` (names, faces and colours are still needed for the sign-in screen). | backend-coder |
| c | Sessions last 400 days. | Migration `009_session_seen.sql`: `sessions.last_seen_at INTEGER` (ms), filled with the time the migration runs (changed 2026-12-06 by the owner from `created_at`, so the deploy signs nobody out). A session not used for 90 days is gone: `loadAuth` deletes it and returns null. Using it moves `last_seen_at` forward, written at most once an hour, and then the cookie is set again with `maxAge` 90 days (so the cookie slides too). Startup deletes expired rows. One constant `SESSION_DAYS = 90` in `auth.ts`. | backend-coder |
| d | No “sign out everywhere”. | `POST /api/logout-others { keepEndpoint?: string }` (`requireAuth`, member sessions only; the hub gets 400 `hub`): deletes the caller's other `member` sessions and their push subscriptions except `keepEndpoint` (this device's, so a lost phone stops getting nudges). Returns `{ sessions: number, pushes: number }`. Web: a **Sign out my other devices** button next to **Sign out** in Settings (`Settings.tsx:770`), shown for member sessions, sending this device's push endpoint if it has one, then a toast (“Signed out 2 other devices.”). The hub and other people's devices stay signed in. | backend-coder, frontend-coder |

**Contract:** `LoginBody` gains `parentId?: number`; the new route above. No new live topic. Tests: pinless kid without and with a parent PIN, wrong parent PIN counts toward that parent's lockout; signed-out bootstrap has no statuses; a session idle 91 days is refused and its row gone, a used one slides; logout-others keeps the caller's session, the hub's and the other parent's, and keeps `keepEndpoint`.

**Checks:** `npm test`, `npm run typecheck`; browser-checker: pinless kid sign-in asks for a parent PIN and then shows kid's screens; **Sign out my other devices** signs out a second browser context but not the first.

**Done 2026-12-06** on `fix/security` (158 tests, 6 of them new in `server/test/security.test.ts`; typecheck clean; `scripts/check-kid-signin.py` all ok at 390 and 1280 px. It starts its own server on :8091 on a fresh temporary database, so run it after `npm run build`). Decided along the way: migration 009 fills `last_seen_at` with the migration time, so the deploy signs nobody out; the toast reads “No other devices were signed in.”, “Signed out 1 other device.” or “Signed out N other devices.”; no confirm prompt before signing out others; a `parentId` must belong to an adult, or the login gets 400. **Later:** a device signed out by logout, logout-others or expiry keeps its open websocket and still gets broadcast nudge titles until it reconnects (not new). Fix: tie sockets to the session token and close them on sign-out. **Next:** §15 (that websocket fix). Other candidates: the login lockout (in memory, flat), and the other items in §11 “Later, from the review” and §9 “Not done yet”.

## 15. Next: close live sockets on sign-out (`fix/live-signout`)

Chosen 2026-12-06 by the owner from §14 Step 2's **Later**. A device signed out by logout, logout-others, a removed person or 90 days idle keeps its open `/api/live` websocket, so it still gets `changed` topics and nudge titles until it reconnects.

**Fix, in one place:** `LiveHub` (`server/src/live.ts`) remembers each socket's session token (`add(socket, token)`, from `req.auth.token` in `app.ts`) and is given an `isLive(token) => boolean` check by `app.ts`: the session row exists and `last_seen_at` is within `SESSION_DAYS` (same rule as `loadAuth`, but read-only: it must not slide the session). Before every send (broadcast, announce, ping) a socket whose session is gone is closed with `4401` (“Signed out”) and skipped. Since pings go out every 20 s, a dead socket closes within 20 s even when nothing changes. No route changes: logout, logout-others, member deletion (sessions cascade) and expiry are all covered by the one check.

**Web:** in `useLiveSync` (`web/src/queries.ts`), a close with code 4401 invalidates `['bootstrap']`, so the screen shows sign-in instead of “Reconnecting” forever.

**Contract:** no API change, no migration, no new topic. Close code 4401 means “this socket's session is gone” (the same code `/api/live` already uses for a signed-out connect).

**Owners:** backend-coder (`live.ts`, `app.ts`, a test); the one web line in the main session.

**Checks:** `npm test`, `npm run typecheck`. Test: two signed-in sockets, one session logs out (and one logout-others victim); the next broadcast reaches only the live one and the other socket is closed with 4401; a nudge announce likewise. No browser check: the web side is one line, covered by typecheck.

**Done 2026-12-06** on `fix/live-signout` (159 tests, typecheck clean). As planned: `sessionLive(db, token)` in `auth.ts` is the read-only check; `server/test/live.test.ts` covers logout and logout-others (the laptop keeps its pings, the phone and the other parent's socket close with 4401). A removed person is covered by the sessions cascade (`PRAGMA foreign_keys = ON`), not tested. Not checked in a browser: the web side's sign-in after a 4401. **Next:** nothing planned. Candidates: the login lockout (in memory, flat), the other items in §11 “Later, from the review” and §9 “Not done yet”.

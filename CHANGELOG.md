# Changelog

All notable changes are recorded here. Versions follow [Semantic Versioning](https://semver.org/); while the major version is 0, minor releases may include breaking changes.

## 2.6.0 - 2026-12-23

### Before you upgrade: the Hub limit goes from 20 to 60

Earlier versions allowed 20 calls a minute to Sportarr Hub, which was too few and caused the "Pedirr has reached its catalog request limit" message. The new limit is 60, but **an `.env` that still says 20 keeps the old one**. Do one of these:

- **Recommended:** set `HUB_REQUESTS_PER_MINUTE=60` in your `.env`. It works with any `compose.yaml`.
- Or delete that line from your `.env`, but only if you also replace `compose.yaml` with this version's: older copies fall back to 20 when the line is missing.

Then recreate the containers with `docker compose up -d`; a restart alone does not read the new value.

### Changes

- Search finds much more at once. Pedirr now copies every team (over 22,000) and every league's events from a month ago to three months ahead, instead of three weeks of schedule. Words match in any order and without accents ("atletico real"), typing mistakes still find what was meant ("real madird"), initials find a league's events ("f1 bahrain", "epl", "ucl"), exact names come first, major teams and leagues go before others that match as well ("united" starts with Manchester United), and events still to come go before past ones. The days copied can be changed with `CATALOG_PAST_DAYS` and `CATALOG_FUTURE_DAYS`. After upgrading, the first copy takes a little over an hour in the background; Pedirr works meanwhile.
- Pages of copied events and teams open without waiting for Hub, and requesting such an event no longer depends on Hub answering at that moment.
- Search as you type. Results appear moments after each pause, the previous ones stay until the next arrive, and every kind found shows how many there are. Leagues and teams take one row, with a button to show them all, so events stay close on phones. Pedirr's own copy answers, so searching no longer waits for Hub.
- Events outside the copy are added from Hub once you stop typing. The browser asks Hub directly, so many people searching at once no longer share the server's limit; if it cannot, the server asks instead, and if that fails too the page offers to try again while keeping its results. Catalog pages use the same way out when the server is slow. **Hub (sportarr.net) therefore sees the IP address of whoever searches, and what they search.** A reverse proxy that sets its own `Content-Security-Policy` must allow `connect-src https://sportarr.net`.
- A slow or failing Hub is now barely noticed. Pedirr keeps Hub's answers for three days and shows the last known one when Hub takes more than a second, fails or may not be called; the call goes on, so the next visit is up to date. With nothing to show, the page says so after five seconds instead of up to twenty, and no longer retries silently for a minute. After three failures in a row Pedirr leaves Hub alone for 30 seconds.
- Fixed: searches by users on a plan were never served from the cache, so each one cost two calls to Hub even when repeated.
- `HUB_REQUESTS_PER_MINUTE` defaults to 60 instead of 20 (see above), with a ceiling of 1,500 calls an hour. Background work uses at most half, so it can no longer leave people without calls.
- Requests for events more than a day away, or over for two days, ask Hub every six hours instead of every five minutes. Sportarr is still asked every five minutes, so statuses change as fast as before.
- Requests that are already available no longer ask Hub about their event every five minutes; Sportarr is still asked whether the files are there.
- The league list and this week's schedule come from Pedirr's own copy for everyone, administrators included, even when the copy is a few days old.
- The server logs how long each catalog search took, without what was searched.
- Platform administrators can create a reseller's clients: choose the environment when creating a user, or use "Create client" on the reseller's page. The reseller's rules apply: plans of its package and its number of clients.
- Requesting an event while Sportarr Hub does not answer no longer fails: the request is saved, shown as "Waiting" on top of the person's requests, and sent by the worker within about a minute of Hub coming back. The weekly limit and the plan are checked when it is sent; if it cannot be requested, or Hub is not back in seven days, the person is told why. Administrators see it, and are notified, once it is sent.
- BullMQ 6 runs the background jobs. It takes over the existing queue as it is: scheduled, delayed and retrying jobs go on.

## 2.5.0 - 2026-12-19

- Notifications are now the platform administrator's alone. Resellers no longer have a Notifications tab or their own email, Discord and Telegram settings; what they had saved is deleted, along with its encrypted secrets and linked Telegram chat. Their clients still get every email they got before, now sent through the platform's SMTP, with links to their reseller's address. The platform's Discord channel and Telegram chat hear about every environment, and its delivery log shows every delivery. The `/api/v1/reseller/notifications` routes are removed.
- Choose what Discord and Telegram get. Notifications list every kind of notice (new request, approved, rejected, downloading, available; new issue, new comment, in progress, resolved, closed, reopened) with a switch per channel. Issue comments and status changes can now reach the channels; existing settings keep what they posted before, requests and new issues. Reopened issues are now worded as such.
- Write the message each kind of notice posts to Discord and Telegram. Every kind has a default in English that can be changed from its row, with placeholders inserted by a click (`{title}`, `{status}`, `{user}`, `{environment}`, `{link}`, and `{category}` and `{comment}` for issues) and a preview with example data. Messages are plain text with their line breaks; a line left empty by its placeholders is dropped. Changed messages are marked and can go back to the default. Email keeps its own wording.
- Link the Telegram group or channel by entering its ID (such as `-1001234567890`) or a public channel's @username, as an alternative to posting a code; Pedirr checks with Telegram that the bot is there.
- "Send a test message" for Discord and Telegram posts a message with the saved settings, even while the channel is off, and says whether it worked. Telegram and Discord errors now explain what to fix.
- The weekly limit's "i" stays open when it is clicked after hovering it, instead of closing at once.
- Dependencies patched for new advisories in cross-spawn, minimatch, semver and vite (vite 8.4).

## 2.4.0 - 2026-11-28

- A light theme. A sun and moon menu beside the language one chooses Dark (the default), Light or Same as the system; the choice is saved in the browser, so it applies before the page paints, and in the profile (PATCH `/me` with `theme`), so it follows each person to every device. Every colour is now a theme token; gold stays the brand, with a darker gold for text and focus rings on light backgrounds.
- Content without artwork shows a placeholder drawn in the theme's colours.
- Request cards say who asked first and when: the platform administrator sees the person, their environment and how many more follow; a reseller's administrator sees its own first client and the date they asked, never other environments; users only see the date.
- The platform administrator can narrow the request list to one environment.
- The user and client lists can be searched by email, filtered by status and plan (and by environment and role for the platform's users), and sorted by email, creation or expiration, from the toolbar or by clicking the Email and Expires headers. The address keeps the view, and a count shows how many accounts match.
- Resellers, plans and packages can be searched and sorted (resellers also filtered by status and package), and requests searched by title and shown oldest first.
- Issues waiting for your answer are marked "Waiting for you" and counted in the menu (a reseller's administrator, who only reads its clients' issues, still sees how many are active). The issue list can show only those, be searched by title (and by reporter for administrators), filtered by environment and sorted by latest activity or by opening, and shows the reporter's environment to the platform administrator.
- A request's detail groups its followers by environment for the platform administrator; users see when they asked instead of how many people follow, and their follower counts only include themselves.

## 2.3.0 - 2026-11-27

- Administration lists (users, a reseller's clients, resellers, plans and packages) are tables with column headers; the whole row still opens the record, and on phones each row stacks its values under their column names.
- The user and client lists show when each account expires, or "Never", highlighted once it has expired.

## 2.2.0 - 2026-11-27

- Administrators and resellers see each account's weekly requests in their user and client lists: "1 of 3 this week", highlighted once all are used, or "No limit".
- An "i" beside every weekly limit explains that it counts the last 7 days, not the calendar week, and that rejected and followed requests don't count.

## 2.1.1 - 2026-11-27

- The page has a favicon: the brand mark, also as an Apple touch icon.
- New README screenshots with example accounts and real Sportarr Hub catalog data, including notifications and a reseller's panel.
- Passwords need at least 8 characters instead of 12, everywhere: the first administrator, sign-up, password changes, new users, resellers and clients. Existing passwords keep working.

## 2.1.0 - 2026-11-27

- The full schedule copy now completes. Hub cannot answer date ranges of ten days or more, so the 22-day copy never got past its first page. It is now read as consecutive ranges of at most seven days within one run, which cleans up and counts as complete only after its last page. A failure in any range no longer blocks retries for two hours: the retry resumes the run. The "This week" fallback also asks Hub a week at a time.
- Failed background copies retry after 2, 4, 8 and 16 minutes instead of every 30 seconds, and the worker log says why Hub failed (`timeout`, `network`, `upstream` with the HTTP status, `upstream_limit`, `local_limit` or `in_flight`).

## 2.0.1 - 2026-11-27

- `HUB_TIMEOUT_SECONDS` sets how long a Hub call may take before Pedirr gives up (default 20 instead of the previous fixed 10; 1-120), so a slow Hub is waited for longer. The lock shared by identical reads and the wait of the reads behind it follow it, so overlapping reads still call Hub once.

## 2.0.0 - 2026-11-27

Upgrading from 1.x keeps accounts and their sessions, requests, issues and settings, and needs no new environment variables; back up the database first. Administrators become the platform administrators and users become platform users with no plan or limits. Whole seasons are now requested by administrators only, and users no longer set a time zone. See [upgrading from 1.x](https://github.com/alvmgdev/pedirr/blob/main/docs/dockerhub.md#from-1x-to-20).

- The local league index and schedule recover within the hour after a Hub outage. A copy that failed on its first page no longer blocks retries for two hours, and the daily copies are checked every hour, running when their last complete copy is a day old or missing.
- A calmer, denser interface, set in Manrope (the wordmark keeps Barlow Condensed). One bar holds the sections, a language menu with flags and an account menu (account page, time zone, sign out); on phones the sections move to a bar at the bottom. Page titles are compact and detail pages show breadcrumbs. Discover puts the search beside the title and groups the week by day. Event pages show the date, a request panel and the details at a glance. Administration has a grouped side menu, and notifications show email, Discord and Telegram as tabs with their state.
- Dates and times follow the browser's time zone automatically. My account no longer asks for a time zone and shows the one in use.
- Telegram notifications. The platform administrator creates one bot with @BotFather and saves its token in Notifications; it is checked with Telegram and stored encrypted, and every environment posts with it. The platform and each reseller link their own group or channel from their Notifications panel: add the bot there as an administrator and post the one-time `/link CODE` the panel shows. A linked chat hears what that environment's Discord channel would. Pedirr reads the bot only while a code is waiting to be used, and needs no public address.
- Search results end with a hint for older events: open the league and choose the season, with links to the leagues the search found.
- Notifications per environment. Each reseller has its own email and Discord settings in its panel (Notifications tab), with its own SMTP server and webhook, stored encrypted and bound to the reseller. Its administrator and clients are notified only through them, with links to the reseller's address (`/<code>/requests/...`); a reseller without settings notifies nobody. The platform's settings stay as they were: they notify the platform's users and the platform administrators (new requests to approve and new issues from every reseller), and the platform's Discord channel hears about every request and new issue, while a reseller's channel hears about its own people's. Each environment's delivery log shows only what its settings sent.
- Each environment only sees its own people's requests and issues. Lists of requests, their pages, follower counts and "who requested it", and popular leagues only include requests someone of the viewer's environment follows (the platform's users, or a reseller's administrator and clients); a request of another reseller does not open. Content another environment already requested still shows its state and can be followed, which shares the download and makes it visible. A reseller's administrator reads its clients' issues, with their emails, but cannot answer or change them, and never sees the platform administrators' emails. The platform administrator still sees everything.
- Reseller panel. A reseller's administrator signs in at the reseller's address and finds, under Administration, the address to give clients, its package and its clients. It creates clients with a plan of its package, an optional weekly limit and expiration date, within its client limit; it can deactivate them (signing them out) and give them a new password, but never change roles or approval. A reseller's client without a plan cannot request anything, and the reseller administrator can request what its package's plans include. Each reseller only ever sees its own clients.
- The Sportarr settings showed "Saved selection" for the library folder and quality profile until "Test connection" was pressed, because only their IDs were saved. The page now asks Sportarr for its folders and profiles as soon as it opens (with the saved address and key) and selects the saved ones by name, and the names are also saved, so they still show, marked as saved, when Sportarr cannot be reached.
- Resellers and packages in Administration. The platform administrator creates packages (named sets of plans, which several resellers can share) and resellers: a name, an address code (generated when left empty, fixed afterwards), a package, an optional client limit and the reseller administrator's account. The reseller page shows the address to hand out with a copy button, lets you rename, disable (which signs its users out) or change its package and limit, and sets a new password for its administrator. Packages and plans that resellers rely on cannot be deleted. The Users tab lists every account with its environment (the platform or a reseller) and can be filtered by environment; a reseller's accounts keep their role, and its clients can only be given plans of the reseller's package.
- Resellers have their own address: `https://your-domain/<code>/`. The sign-in page there shows the reseller's name and signs in to that reseller's accounts only, so the same email can belong to several resellers with different passwords. Each reseller keeps its own session cookie under its path, so a browser can be signed in to the platform and to resellers at once without mixing them. An unknown address says it does not exist, and a disabled reseller says it is not available and signs everyone out. The platform stays at the root, unchanged. Accounts at a reseller are created by its administrator; self-registration remains a platform option.
- Groundwork for resellers. Every account now belongs to an environment: the platform, reached at the root of the domain, or a reseller (coming next). Existing accounts move to the platform, so current administrators become platform administrators and nothing changes for them. Emails are unique per environment, so the same person can later have an account with several resellers. A reseller administrator role and plan packages (sets of plans the platform gives a reseller) are added for the next steps.
- Optional weekly request limit per user. Administrators switch it on in the user form and set how many new requests the user may start in any seven days; switched off, the user has no limit. Only starting a request counts: following a request someone else made is free, and a rejected request is given back. Users see how many requests they have left on the request button and in their account, and when the next one frees up. Administrators are never limited. Requests started before this version count from the moment a limit is set.
- Optional expiration date per user, switched on the same way. When that day ends the user is signed out and cannot sign in again (they are told the account expired); their requests keep going, and extending or removing the date brings the account back. The user list shows expired accounts, and users see the date in their account. Administrators never expire.
- Only administrators request whole seasons. A season keeps growing into new events until it ends and can mean hundreds of downloads, which no per-user limit handles fairly, so users request the events they want one by one. The "Can request whole seasons" permission is removed from the user form and the API (`canRequestSeasons`); the role field explains it instead. Season pages stay available to browse. Season requests users made before keep being fulfilled until they finish.
- Plans: content packages. Administrators create plans in Administration → Plans with every sport and league, or a chosen set of sports (each with all its leagues, including future ones) and single leagues found in the catalog, and assign one to each user. A user on a plan can only request, and follow, content of the plan's leagues; elsewhere the request button is replaced by "Your plan does not include this league." Weekly limits stay on each user. Users without a plan can still request everything, and administrators are never restricted. A plan with users cannot be deleted. Users see their plan in their account.
- The catalog follows the user's plan. Users on a plan see only its leagues in search and in the league list, team pages and the upcoming schedule show only events of those leagues, and opening a league, season or event outside the plan says "Your plan does not include this league." Hub's search does not say which sport a league belongs to, so Pedirr keeps a daily index of Hub's leagues. Administrators and users without a plan see the whole catalog as before.
- Local copy of the schedule. The worker copies Hub's events from 7 days ago to 14 days ahead once a day, and today's and tomorrow's every hour, in the background (at most a third of the Hub budget, one call every 10 seconds by default). "Upcoming" is served from it for everyone, so it pages properly and no longer calls Hub on every visit; for users on a plan every page is full of the plan's events. Users on a plan search the whole catalog, at any date: Pedirr uses Hub's TheSportsDB-compatible search, which says which league each event and team belongs to, and keeps what their plan includes. Until the first complete copy exists, or if it is more than two days old, Hub answers as before.

## 1.1.0 - 2026-11-13

- Wrong downloads for team sports and newly announced events. Pedirr created requested events in Sportarr by hand, without team names or the local air date, and Sportarr then accepted releases of other games (an NBA request downloaded another game of the night before) or searched with the wrong date. Sportarr now imports the events from its catalog itself and Pedirr only monitors them; while an event is being imported the request says so and nothing is searched. Events created by earlier versions that still have no file should be deleted in Sportarr once, so they are imported again complete.
- An event nobody monitored yet gets exactly the requested parts when Pedirr starts monitoring it, also when Sportarr had imported it beforehand.

## 1.0.1 - 2026-11-13

- Parts are offered only when Sportarr knows them: for events it already holds, with their real parts (a Fight Night has no Early Prelims, weekly wrestling has none), and for seasons of leagues it holds. Before, an event Sportarr did not hold yet offered generic fight-card parts, even for wrestling. Such events are now requested whole.
- A request page offers "Follow this request" (or "Request parts" for a request with parts) to people who do not follow it yet; before, they had to find the event in the catalog.
- "Report a problem" and "Follow this request" sit at the top right of a request page, with the request's other actions; reporting opens a dialog, and your issues about the request are listed below it.
- Request pages say "1 subscriber" instead of "1 subscribers".
- The catalog says "You follow this request." instead of offering to follow a request the user already follows.
- The README opens with screenshots, a features list and a quick start.

## 1.0.0 - 2026-11-13

First stable release.

**Upgrading from 0.x:** back up PostgreSQL first (`docker compose exec -T postgres pg_dump -U pedirr pedirr > pedirr-backup.sql`) and keep `SETTINGS_ENCRYPTION_KEY`. Two database migrations (event parts and issues) run automatically before the API and worker start. Existing requests keep working as whole-event requests. Non-administrator users can no longer request whole seasons until an administrator allows it in their account. Nothing needs to change in `.env` or `compose.yaml`.

- Season access per user. Users request single events by default and an administrator can allow whole seasons when creating or editing the account; administrators can always request seasons. **Existing users lose season access until an administrator grants it.** The server rejects season requests without the permission (`SEASON_REQUESTS_NOT_ALLOWED`), and the season page explains the limitation instead of offering the request.
- Event parts. Requesting a fight card (or a season of them) opens a dialog to choose its parts, such as Early Prelims, Prelims and Main Card. The parts Sportarr monitors for the league come pre-selected, optional parts such as the Post Show do not, and each part shows whether it is already requested, downloading or in the library, without revealing who asked for it. Each user sees their own status for the parts they asked for, so another user's extra parts never move it backwards. New parts from a user without automatic approval wait for review, for that user only; a rejected part asked for again returns to review. Pedirr only adds the approved parts to Sportarr's monitoring, searches each of them separately, and never changes a "Full Event" event. Requests created earlier keep working as whole-event requests. Includes a database migration.
- The Pedirr mark on the sign-in screen and in the navigation sits on the wordmark's baseline at its ascender height instead of about 4 px too high, and scales with the wordmark on phones.
- Issues. Users report problems about content they follow (wrong content, missing content or part, quality, language, playback or other), optionally naming the affected event and part. Each issue is private to its reporter and the administrators, has a conversation with comments and status changes, and moves through open, in progress, resolved and closed; resolving requires an explanation, and reporters can close or reopen their own issues. A new Issues section lists them with a count of those awaiting attention, and administrators are notified of new issues. Includes a database migration.
- On phones the navigation shows "Admin" instead of "Administration" so five sections fit.
- A requested Post Show no longer keeps an event from becoming available: like Sportarr, Pedirr treats it as optional when other parts were requested. It is still monitored and searched, but only for seven days after the event; requested on its own, it is what that user waits for, without holding back anyone else.
- Administrators see who requested each request, with each person's parts and own status, under "Requested by" on the request details. Users still never see other subscribers.
- Requests for the whole event, including those made before parts existed, offer "Follow request" again instead of a parts dialog whose choice changed nothing, since they already cover every part.
- Node.js 24 LTS. The image, CI and development now use Node 24 (`engines` and `.nvmrc` pin it); Node 22 reaches end of life in April 2027. Nothing changes for Docker installations.
- `npm run dev:api` and `npm run dev:worker` start again on current Node releases, whose built-in TypeScript type stripping had broken them.

## 0.2.0 - 2026-11-10

- Events split into parts (Early Prelims, Prelims, Main Card…) are now completed automatically: once an event holds some part files, every monitored missing part gets its own automatic search in the same run, instead of an event-level search that kept choosing the part already held. Parts already downloading, the optional Post Show and unmonitored parts are skipped; a whole-event file still covers every part.
- Configurable search retry interval, `SEARCH_RETRY_MINUTES`. **The default changes from 6 hours to 60 minutes**; set `SEARCH_RETRY_MINUTES=360` to keep the previous behaviour. Each event and each part has its own interval.

## 0.1.1 - 2026-11-10

- `TRUST_PROXY` setting for deployments behind a reverse proxy. Rate limits for login, registration and writes now apply per client address taken from the trusted proxy's `X-Forwarded-For`, instead of to the proxy's single address. Disabled by default; trusting every peer is refused and invalid values stop startup.

## 0.1.0 - 2026-11-10

First public release, licensed under GPL-3.0-or-later.

- Email and password accounts with revocable sessions, CSRF and Origin protection, an initial administrator command, administrator user management, and self-registration that is closed by default.
- Sportarr Hub catalog: search, leagues, seasons, teams, events and a seven-day upcoming schedule.
- Season and event requests with deduplication, shared subscriptions, availability checks against Sportarr, and manual or automatic approval by role and by user.
- Background fulfillment against Sportarr 4.1.11 and later 4.1 releases that monitors requested events without changing existing league settings, triggers searches and tracks availability.
- Email (SMTP) and Discord notifications with localized messages, delivery history and retries.
- English and Spanish interface.
- Docker Compose deployment from a multi-architecture image (linux/amd64, linux/arm64).

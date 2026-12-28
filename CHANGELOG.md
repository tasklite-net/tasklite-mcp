# Changelog

All notable changes to `@tasklite/mcp`. Versions that were never published
are folded into the next published one, so the numbers on npm may skip.

## 0.28.0 (unreleased)
### Added (endpoints closed to visitors)
- `create_app_endpoint`, `update_app_endpoint` and `build_backend`: `rowLevelSecurity.mode` takes `"server"` (only the app key is answered) and `"lookup"` with `lookupColumn` (without the key, only a read by the row's secret; a column name in `build_backend`). The descriptions now say that an endpoint without `rowLevelSecurity` is public. Needs tasklite-net/tasklite#898 deployed: do not publish before.

## 0.27.0 (2026-12-23)
### Added (WhatsApp answers bot)
- `get_whatsapp_bot` and `configure_whatsapp_bot`: the AI that answers a business's customers on its own WhatsApp number, from the owner's texts and boards of public facts. State and what is missing, texts, boards, spending caps, on and off. Connecting the number stays in the browser. An organization the bot is not open for gets `{ available: false }`.

## 0.26.1 (2026-12-02)
### Added (booking line wording)
- `set_telephony_ivr_booking` takes `texts`: the owner's own wording for any sentence the booking line says, by text id (`swapQuestion`, `bye`, `callReminder`...), with placeholders such as `{time}` and `{newTime}`. Ids left out say the default. Needs tasklite-net/tasklite#748 deployed: do not publish before.

## 0.26.0 (2026-12-02)
### Added (booking lines assigned by the office)
- `set_telephony_ivr_booking` takes `studentColumnId`, `confirmedColumnId`, `announcedColumnId`, `carryColumnIds`, `selfBooking` and `changesUntil`, for a school that assigns parents to slots and lets them confirm or change by phone. `announce_telephony_ivr_booking` calls every parent with their meeting (destructive, open-world: real calls on the owner's units). Needs tasklite-net/tasklite#734 deployed.
### Added (phone booking lines, Yemot HaMashiach)
- `get_telephony_ivr_booking`, `set_telephony_ivr_booking` and `clear_telephony_ivr_booking`: the extension of a `yemot` connection can run a booking line instead of the sign-up form. Callers type a resource code (a teacher), hear the free times, type one and hear it back; a caller with a booking can book another, change the time or cancel; with `swaps` a caller can ask the parent at another time to swap (that parent is called, presses 1 or 2, and the requester is told); with `reminderMinutes` every booked parent gets a reminder call. A 404 is reported as "not enabled yet". Needs the backend with tasklite-net/tasklite#730 (deployed 2.12).
### Changed (descriptions only)
- `create_automation`: documents `send_email` `fromAddress` (sent from that address only with a verified sender identity on the same domain), the `{{trigger.at}}` / `{{trigger.userId}}` / `{{trigger.userName}}` / `{{trigger.userEmail}}` / `{{trigger.userPhone}}` placeholders, and target column names in `create_cross_board_item` `columnValues`; `create_column` / `update_column` document the `count_rows` rollup. Backend: tasklite-net/tasklite#728, #729, #732 (deployed 2.12).

## 0.25.2 (2026-12-01)
### Added
- `server_info` (read-only, hosted and local): returns the server version, whether it runs hosted or locally, and the number of tools. The version used to reach clients only in `serverInfo` at initialize, which the claude.ai connector does not show the model, so users asking "which version is this?" got no answer. The server instructions point to it.

## 0.25.1 (2026-11-30)
### Security
- Tool annotations: `configure_external_access`, `update_app_endpoint`, `configure_app_settings` and `set_policy_identity` change who can read or sign up to an app, so they are now marked destructive (clients such as Codex ask before running them). `publish_app` is marked open-world. A test checks these annotations. Reported by an independent researcher (tasklite-net/tasklite-mcp#39).

## 0.25.0 (2026-11-26)
### Added (outbound rings, calls and texts, Yemot HaMashiach)
- `send_telephony_outbound`: with provider `yemot`, rings once (tzintuk), calls and reads a text aloud (voice) or sends an SMS (Israeli mobiles) to 1 to 200 phones the app owner supplied, through the owner's own Yemot account (units are charged to them). Returns counts only (requested, valid, sent, rejected, masked invalid, outcome). Marked destructive and open-world; the description limits it to the owner's explicit request with their own list. A 404 is reported as "not enabled yet". Needs a backend with the outbound endpoint and the server switches TELEPHONY_YEMOT and TELEPHONY_YEMOT_OUTBOUND: do not publish before that is deployed.

### Added (phone sign-up forms, Yemot HaMashiach)
- `get_telephony_ivr_form`, `set_telephony_ivr_form`, `clear_telephony_ivr_form` and `get_telephony_ivr_instructions`: provider `yemot` (an Israeli phone IVR) lets an extension in the customer's phone menu ask a caller questions (digits, a number, a phone, one key out of choices, or a voice recording) and write each finished call as a row on a board of the app. `set_telephony_ivr_form` replaces the whole form (1 to 12 steps); `get_telephony_ivr_instructions` returns the two settings lines the customer pastes into the extension in the Yemot site (the link is a secret). Yemot has no call log, so `configure_telephony_mapping` and `run_telephony_sync` do not apply to it. A 404 from these four tools is reported as "not enabled yet". Needs the backend with tasklite-net/tasklite#655 and the server switch TELEPHONY_YEMOT: do not publish before that is deployed.

### Added (digest mails)
- `create_automation` / `update_automation` describe `send_email` `relatedRows` and `skipIfAllEmpty` (a scheduled mail per row listing rows of another board of the same project, tasklite-net/tasklite#640 and #641). The config was already passed through as is; only the description is new.


### Added (sign-in with a code by email)
- `add_app_user` takes `email` (alone, or with `phone`): a person whose phone gets no SMS (a kosher phone) is let in by mailbox and signs in with a code by email. `list_app_users` shows `email` on users and on pending entries. `docs/app-access.md` says how a login screen offers it (only while `GET /auth/otp/options?appId=` answers `email: true`). Needs the backend with tasklite-net/tasklite (OTP_APP_EMAIL_LOGIN): do not publish before that is deployed.

## 0.24.0 (2026-11-17)

### Added (scheduled automations: cron and perBoard)
- `create_automation` / `update_automation`: the descriptions said the scheduled trigger "has no cron expression" and takes only `{ intervalHours, runAtHour }` in UTC. That has not been true of the backend for a while: `{ cron, timezone }` (five fields, an IANA zone, default Asia/Jerusalem; `{ cron: "0 22 * * *" }` is 22:00 Israel time all year) is read, and the older form still works. The tools, `instructions.ts`, `skill/SKILL.md` and `GEMINI.md` now say so. `triggerConfig` was already passed to the backend unchanged, so no code change was needed for `cron` and `timezone`.
- `triggerConfig.perBoard: true` on a scheduled automation runs the actions once per occurrence with no row, instead of once per row (a daily report needs one run). Only `send_email` with fixed addresses, `http_request` without `responseMapping` and `send_webhook` are allowed, with no conditions; row placeholders are empty and `{{run.date}}`, `{{run.occurrence}}`, `{{run.timezone}}`, `{{run.automationId}}`, `{{run.boardId}}` are filled; `send_webhook` adds `perBoard`, `automationId`, `occurrence` and `timezone` to its JSON. Needs the backend with tasklite-net/tasklite#533: do not publish this before that is deployed.
- `create_automation` no longer demands a `responseMapping` on an `http_request` when `triggerConfig.perBoard` is true (a perBoard run has no row to write into).

### Added (docs for tool descriptions)
- `create_automation`: `{{...}}` placeholders in the body of `http_request` (object or JSON string, a bare placeholder for a number) and in the value of `set_column_value`, lookup / rollup / formula columns included (needs tasklite-net/tasklite#494).

## 0.23.0, 2026-11-10

Folds 0.22.1 and 0.22.2, which were never published.

### Added (docs for tool descriptions)
- `create_app_endpoint` / `update_app_endpoint` / `build_backend`: `rowLevelSecurity.phoneColumns` (mode "phone", up to 5 phone columns in all with `phoneColumn`; names in build_backend; needs tasklite-net/tasklite#473). Endpoint tools also mention `warnings` on save (tasklite-net/tasklite#478).
- `create_column` / `update_column`: formula columns (`settings.formula`, syntax, functions, App API visibility rules; tasklite-net/tasklite#478).
- `deploy_frontend`: `_og-routes.json` for per-route link previews (tasklite-net/tasklite#470).

### Added (permissions)
- `get_permission_history`: what changed in roles, grants, the identity board and board policies of an app, with who and when and the value before and after (needs the backend with tasklite-net/tasklite#429).
- `set_board_policy`: `via` may list two relation columns, a scope two hops away (tenant -> apartment -> framework -> staff; needs tasklite-net/tasklite#431).

### Security
- Hosted server: a malformed or oversized JSON body no longer takes the process down. The body is
  capped at 16 MB (413 above it), bad JSON gets a 400 JSON-RPC parse error (-32700), every request
  runs under a catch-all that answers 500 without internals, and `unhandledRejection` and
  `uncaughtException` are logged instead of fatal. `requestTimeout` and `headersTimeout` are set.
- Hosted server: listens on `127.0.0.1` by default instead of every interface. `HOST` overrides it.
- Hosted server: `deploy_frontend` no longer offers `dir`, which read the server's own filesystem.
  A call with `dir` is refused and names no path. The local stdio install keeps `dir`.
- `deploy_frontend` `zipUrl`: https only; the host is resolved and refused if any address is
  private, loopback, link-local, CGNAT, multicast or unspecified (IPv4, IPv6 and IPv4-mapped);
  redirects are followed by hand (at most 3) and re-checked at every hop; the connection is pinned to
  the checked address; the body is streamed and cut off at the bundle limit. Zip entries with
  absolute paths or `..` segments are refused and a zip that unpacks over 300 MB is refused.
- Ids supplied by the model (organization, app, project, board, item, document, calendar and the like) are
  checked against `^[A-Za-z0-9_-]{1,128}$` before they go into a URL path.

### Added
- Google Calendar end to end, ten tools: `google_calendar_status`, `google_calendar_connect`
  (a 24-hour link the person opens; with `appId` and `returnPath` the browser comes back to that
  app's site on its current domain), `google_calendar_set_return_path`,
  `google_calendar_ensure_calendar`, `google_calendar_list_events`, `google_calendar_create_event`,
  `google_calendar_update_event`, `google_calendar_delete_event`, `google_calendar_busy`,
  `google_calendar_disconnect`. The connection is the signed-in user's, held by TaskLite; writes
  go to calendars TaskLite creates in that Google account. Needs the backend change
  (tasklite-net/tasklite#426): status, single-event routes, `connectUrl`
  and `appId`/`returnPath` on initiate.

### Changed
- `create_column`, `update_column` and the server instructions describe sealed columns
  (`settings.sealed: { normalize: "il_id" | "digits" | "text" }`): an ID number is stored only as
  a keyed server-side fingerprint, found by filtering with the plain value, and kept unique with
  `settings.validation.unique`. Needs the backend change (tasklite-net/tasklite, sealed columns).

## 0.22.1, 2026-11-08

### Fixed
- Hosted server (`mcp.tasklite.net`): a request whose `MCP-Protocol-Version` header is newer than
  the SDK knows is answered as the latest supported version instead of being refused with 400
  "Unsupported protocol version". The Codex connector (`openai-mcp/1.0.0`) sent such tool calls on
  8.11.26 and a quarter of one customer's calls failed. Each unknown version is logged once.

### Changed
- `configure_app_settings` and the server instructions describe `settings.ai.actions.<name>.files`
  and the `files`, `instruction` and `schema` fields of `_ai/v1/run`: extracting data from an
  uploaded PDF or image. Needs the backend change (tasklite-net/tasklite#346) and its switch
  `APP_AI_FILES`.

## 0.22.0, 2026-11-05

### Added
- Phone systems (PBX) per app (backend `organizations/:orgId/apps/:appId/telephony`,
  provider-agnostic, PayCall / HoduSoft MasterPBX first). Tools:
  `list_telephony_providers` and `get_telephony_connection` (read-only),
  `start_telephony_connection` (returns a one-time link the customer opens to
  type the API token themselves, so it never passes through the chat),
  `test_telephony_connection`, `configure_telephony_mapping` (the board that
  receives a row per call, a column per call field, optional links to customers
  by phone and to employees by extension), `preview_telephony_sync` (read-only,
  writes nothing), `run_telephony_sync` and `disconnect_telephony`. Needs the
  backend release that adds the telephony module.

### Changed
- `create_signature_request`: the description no longer claims the code goes
  out by WhatsApp when it does not. New per signer `channel` (email default,
  sms, whatsapp; falls back to email and the audit trail says so), and
  `declinedColumnId` / `declinedValue` to record a signer declining on the item,
  like `signedFileColumnId` does for the signed file. Needs the backend change
  that adds them.

## 0.21.2, 2026-11-04

### Changed
- `deploy_frontend` takes a bundle of up to 95MB zipped (was 50MB), matching the
  hosting, which now takes 95MB packed and 600MB unpacked: a WordPress site copied by
  the bot is a thousand pages plus its scripts. Under the 100MB a request through
  Cloudflare may carry.

## 0.21.0, 2026-10-29

### Added
- AI actions in apps (backend `/apps/<slug>/api/_ai/v1`). `configure_app_settings`
  documents `settings.ai` (named actions: instructions, inputs, text or JSON
  with a schema), how a page runs one with the signed-in user's token, and
  that runs are charged to the owner's usage allowance. `create_app_api_key`
  accepts the `"ai"` scope for running actions from an app's server; `"write"`
  does not include it. The server instructions say to never put a model key
  in an app.

## 0.19.0, 2026-10-19

### Added
- Roles and board policies (backend: `organizations/:orgId/apps/:appId/permissions`,
  permissions plan stage 1). Tools: `list_app_roles`, `define_app_role`
  (creates, or updates the label), `delete_app_role`, `grant_app_role`,
  `revoke_app_role`, `list_app_role_grants`, `get_policy_identity`,
  `set_policy_identity`, `get_board_policy`, `set_board_policy` (full replace,
  the document as an object; the description carries a compact example),
  `delete_board_policy`, `explain_access`, `simulate_request`.
- `get_item_history`: the change history of one item (field, from, to, time,
  actor, channel, event, reason) with `limit` and `before` paging, through the
  internal route `organizations/:orgId/items/:itemId/history`.
- `set_board_policy` documents scope `where`, conditions (all/any/not, eq, neq, in,
  empty, notEmpty, isMe, olderThan, changed), `rules` and `actions` with
  approvals (backend stage 3). `simulate_request` takes `action` + `itemId`.
  Actions are App API only, so there is no tool that runs one.
- `rowLevelSecurity.mode: "policy"` on `create_app_endpoint`,
  `update_app_endpoint` and `build_backend` boards. It takes no other field.
- Docs: "Roles and board policies" in `docs/app-access.md`, a section in the
  skill and in the server instructions.

### Fixed
- README tool list and count (78 tools, `get_email_usage` was missing).

## 0.18.0, 2026-10-17

### Added
- `set_cells_if_unchanged`: compare-and-set on cells of one item, all or none,
  through the backend's conditional route (tasklite-net/tastlite-be#315). Each
  cell carries the value read (`expected`, null = empty) and the value to
  write. A cell that changed since writes nothing, and the error carries the
  server's body whole: `code` (CELL_CONFLICT or CELL_BUSY) and `conflicts`
  [{columnId, current}], so the caller reads again and decides instead of
  resending. Needs a backend with #315.

- `get_cells`: the cells of one item read from the database, not the item
  cache, one current value per column (the value `set_cells_if_unchanged`
  compares; tastlite-be#324 keeps one row per cell); an asked column that is not
  stored comes back as `null`. The read a state door decides on.
- `scripts/smoke-conditional.mjs`: the post-deploy check of the conditional
  write through this server over stdio, against any API URL and a row
  reserved for it. It restores only over its own writes.
- CI: every PR and push to main runs the offline tests on Node 20, 22, 24.

### Changed
- API errors are `TaskLiteApiError` (status and body kept). The message is
  unchanged.

## 0.17.1, 2026-10-14

A board's status can no longer be set up or filtered in a way that silently
does nothing.

The server resolves the `status` / `excludeStatus` filters against a column of
type `status` only. A status built as a dropdown called "סטטוס" was filtered on
a hidden task field instead, so `excludeStatus` returned every row.

### Changed
- `create_column`, `update_column` and `build_backend`: a `dropdown` whose name
  says it is the status (status, סטטוס, מצב) is rejected with
  `suggestedType: "status"`, like the existing text-typed case; `force: true`
  overrides it. `build_backend` creates such a column as `status` and says so
  in its notes.
- `query_items`: with `status`, `excludeStatus` or a status sort, the board's
  columns are checked. A board with no status column returns an error that
  lists its dropdown columns instead of unfiltered rows. A board whose status
  is a dropdown named like a status is filtered by the tool on that dropdown's
  cell (by option value or label, case-insensitive), so it is right even
  against a server that does not see the column; with an explicit `limit` the
  answer carries a `note` that the page was filtered after fetching.
- `create_item` / `update_item`: `status` on a data board is refused, with the
  board's status column named. It only ever wrote a hidden task field there.
  Set the column with `cells` or `set_cell`.

## 0.17.0, 2026-10-13

Giving a person access to an app is one call: a phone number and a role.

Until now nobody could be let into an app before they had signed in once and
been refused: every way onto the access list needed a user id, and a phone
has none before its first code. Builders worked around it in the page, or an
operator ran a script after the first sign-in.

### Added
- `add_app_user`: phone and role. A phone that already signed in gets access
  at once (`status: "active"`); any other gets it on its first sign-in with a
  code (`status: "pending"`), with nothing else to do. Needs a server that has
  `POST /organizations/:org/apps/:app/users`.
- `set_app_user_role`: change the role of an existing user, switch them off
  or back on, or put on the access list someone who signed in and is refused.
  Wraps a route the server has had since 0.16.
- `remove_app_user`: switch a user off, or cancel access a phone is still
  waiting for.

### Changed
- `list_app_users` answers `{ users, pending }` instead of a bare array. Each
  user carries `hasAccessRow` and `phone`; `pending` lists the phones still
  waiting. A user with `hasAccessRow: false` was shown as an active editor and
  was nonetheless refused by every `shared` endpoint.
- The instructions carry the recipe for an admin screen: `shared` endpoints,
  the API called directly with the user's token, and `add_app_user` for the
  people who run it.

### Fixed
- The description of mode `shared` left out that an editor of the
  organization gets in too.
- `configure_external_access` said the registration policy governs every way
  in. Sign-in by phone code obeys only `"invite"`.

## 0.16.1, 2026-10-08

### Added
- `rowLevelSecurity.singleLink` and `rowLevelSecurity.editOwnOnly` on
  `create_app_endpoint`, `update_app_endpoint` and the boards of
  `build_backend`, for mode `relation`. `singleLink` gives each row to one
  linked user: an invite code for a row that already has someone is refused
  with `INVITE_ROW_TAKEN`. `editOwnOnly` lets everyone the relation reaches
  read a row while only its creator changes or deletes it (`ROW_NOT_YOURS`).
  The names are the server's own.

## 0.16.0, 2026-10-04

An app with two kinds of users can be built through the connector.

A coaching app has coaches and their trainees in one organization: a coach
must see only his trainees, a trainee only her own rows. The server has had
row-level security by relation, invite codes and user-to-row links for a
while, all over REST. The connector knew none of it, so a developer building
through it had to leave it and call the API by hand, and a `rowLevelSecurity`
set that way was at risk the next time `update_app_endpoint` touched it.

### Added
- `rowLevelSecurity.mode: "relation"` on `create_app_endpoint` and
  `update_app_endpoint`, with `relationColumn`, `viaColumn`,
  `identityPhoneColumn`, `identityEmailColumn` and `allowInvites`; and
  `emailColumn` next to `phoneColumn` in mode `phone`. The names are the
  server's own.
- `build_backend`: a board may carry its own `rowLevelSecurity` (any mode),
  with columns given by name as in the spec; the ids are resolved once the
  columns exist, and a name that matches nothing is refused before anything
  is created. `api.rowLevelSecurity: true` still means mode `owner` for every
  other board.
- `create_app_invite`, `list_app_invites`, `revoke_app_invite`,
  `check_invite_code`: invite codes that link a new user to a row, grant an
  app role, or both.
- `list_app_users`, `link_app_user`, `list_app_user_links`, `unlink_app_user`:
  who uses the app, and which rows each of them stands for.
- `configure_external_access` takes `registrationPolicy: "invite"`: new people
  get in only with an invite code.
- `configure_app_settings`: reads an app's settings, or merges keys into them.
  The server replaces `settings` whole, so the tool reads, merges and writes
  the full object back.
- `delete_app_endpoint`.
- `npm test`: offline tests of the built server against a recording fake API.

### Changed
- `rowLevelSecurity` is strict: a key the schema does not know is refused by
  name instead of being dropped. Dropping is what stored every "shared"
  endpoint as "owner" before 0.15. `filterColumn` and `filterByUserId`, which
  the server refuses anyway, are now refused here.
- `update_app_endpoint` says that `rowLevelSecurity` replaces the stored
  object whole.

### Fixed
- `create_automation` described the scheduled trigger with `{ cron }`. The
  engine reads no cron expression: it checks hourly and takes
  `{ intervalHours, runAtHour }`, with `runAtHour` in UTC. The description now
  says so, and that a daily run at a fixed hour wants `intervalHours: 23`.
- `send_push` was missing from the list of actions. It is listed with its
  config (`title`, `body`, `data`, `userIds`, `recipientsFromRelation`,
  `includeRowOwner`, `sound`, `badge`, `dataOnly`), and with the rule that the
  last segment of `recipientsFromRelation` must be a people column.
- The action `type` field of `create_automation` was described as a column
  type.

Needs a backend with relation row-level security, `/apps/:appId/invites` and
`/apps/:appId/users/:userId/links`.

## 0.15.0, 2026-09-23

`rowLevelSecurity` keeps its `mode` (`owner`, `shared`, `phone`) and
`phoneColumn`, and `update_app_endpoint` can set it. Before, the schema had no
`mode` and the unknown key was dropped, so every endpoint asked to be "shared"
was stored as "owner".

## 0.14.5, 2026-09-16

A hosted site can be read back and reused, not only rolled back.

Every deployed version is a full copy of the site, and for a site written by
hand that copy is the source. A new conversation asked to keep going on it
could see the version numbers and none of the files, so it started over.

### Added
- `get_deployment_files`: every file of a version with its size and URL, and
  the text of the text files. The live version unless one is named; `paths`
  narrows it; `includeContent: false` lists without text. Text is capped at
  512KB per file and 4MB per call, and a file left out says why.
- `deploy_frontend` takes `fromAppId` (and optionally `fromVersion`): the
  server copies a version that is already hosted in the same organization
  into a new version of this app. From another app, a site forks into a new
  one; from the same app, an old version comes back as a fresh version.
  Nothing passes through the conversation, so size does not matter.

Needs the backend with `GET deployments/files` and `POST deployments/copy`.

## 0.14.4, 2026-09-16

Files can now reach TaskLite from the person who has them.

A model cannot read a folder on someone's laptop, and a hosted connector
runs on our server, not theirs. So anything that started life outside the
chat, the customer's photos, a signed contract, a logo, a build zip, had
nowhere to go: the advice was to publish it somewhere public first, which
nobody does. The server has had token-based upload links for a while, used
for asking a client for material from a row. They were never exposed as
tools.

### Added
- `request_file_upload`: mints an upload link for an item,
  `https://app.tasklite.net/upload/<token>`, that works with no account, no
  login and no key. With `clientEmail` TaskLite sends it; without one the
  link comes back to hand over. `maxFiles` and `expiryDays` bound it.
- `list_uploaded_files`: the files on an item, each with a short-lived
  download URL, plus the open links and how many files each has taken, so a
  model can tell whether the person delivered.
- `revoke_upload_link`: closes a link early. The files already uploaded stay.

### Changed
- `deploy_frontend` says what to do when the build is on the person's
  machine and the server cannot see it: upload the zip on the app's Versions
  screen, which deploys through the same route and keeps the same history.
  The `dir` error now names that screen with the app's own URL.

## 0.14.3, 2026-09-13

get_app_spec can return a real OpenAPI document.

"Give me the OpenAPI spec of the Bike Repair API" got TaskLite's own compact
spec shape (appName, baseUrl, authMethod, endpoints), which is what the
frontend prompts are built from and not what a developer or another tool
expects under that name. The server has had an OpenAPI 3.1 route for a
while; the tool just never reached it.

### Added
- `format` on get_app_spec: "tasklite" (default, unchanged) or "openapi",
  the OpenAPI 3.1 document with every endpoint, typed fields, the filter
  grammar, auth and errors. The description tells the model to pass
  "openapi" when the user asks for the OpenAPI spec or wants to hand the
  API to a developer.

## 0.14.2, 2026-09-11

Filtering by status now works on data boards, and "everything that is not
done" is one call.

A board that build_backend creates is a data board: its status lives in an
ordinary status-type column with whatever options the builder chose
("Received", "Completed"), not in the task field every row carries with the
default "todo". query_items sent `status` to that task field, so on a data
board it matched every row or none. The server now resolves `status` against
the board's status column, whichever one that is, and accepts option labels
as well as values, case-insensitively.

### Added
- `excludeStatus` on query_items: rows whose status is not one of the given
  values. Rows with no status at all are kept.

### Changed
- `status` on query_items matches the board's status column on data boards
  too, by option value or label. `sort: "status"` sorts by that column on a
  data board.
- Every tool now declares `idempotentHint` as well, so all four MCP hints
  are explicit booleans on all 48 tools. Reads, deletes, updates that set a
  value and publish are idempotent; creates, key minting, test pushes,
  deploy_frontend and sign_up are not.
- One bin, `tasklite-mcp`. A second bin made `npx -y @tasklite/mcp` refuse
  to run the package at all.

## 0.14.0, 2026-09-07

Every tool now declares all three annotation hints explicitly.

A missing hint is not the same as a false one. Until now 48 tools said
nothing at all about `openWorldHint`, and every read-only tool said nothing
about `destructiveHint`, so a client, or a directory reviewer, could not
tell "this tool does not reach the open internet" from "nobody said". The
OpenAI Apps scan flags exactly that on every tool.

### Changed
- All 48 tools carry `readOnlyHint`, `destructiveHint` and `openWorldHint`.
  `openWorldHint` is true only where the effect leaves the user's own
  workspace: signing up, connecting, signing in, publishing or rolling back
  a page the public can load, an automation that may call a URL the user
  names, and a push delivered through Google. Everything else touches only
  data inside their own organization.

## 0.13.0, 2026-09-07

Push notifications reached the API, so the tools can see and test them.

A live connection reaches a phone only while the app is on screen; the
operating system closes it the moment the app goes to the background. What
actually reaches someone whose app is closed is a push, and it now exists
as a `send_push` automation action.

### Added
- `push_status`. Whether an app can notify phones, whose Firebase project it
  sends through, and how many devices have registered. When nothing is set
  up it says how to set it up, and says plainly that the service account is
  a private key which must not be pasted into a chat.
- `send_test_push`. One real notification to named app users, so the chain
  can be proven before an automation depends on it. The answer separates
  "delivered", "this user has no device yet" and "the service says this
  device is gone", because those are three different problems.

## 0.12.0, 2026-09-07

`query_items` could only page. Anyone who wanted a subset had to pull the
whole board and filter on their side, which is slow, expensive, and reads
like the product cannot query its own data. The REST endpoints could always
do more; the tool simply never exposed it.

### Added
- `query_items` takes `search`, `status`, `priority`, `sort` and `archived`.
  `search` matches the row title and its text cells; `status` and `priority`
  take a comma-separated list; `sort` takes `title`, `createdAt`, `updatedAt`
  or `status`, with a leading `-` for descending; `archived` chooses `active`
  (the default), `archived` or `all`. They combine with `limit` and `page`,
  and they apply to the paging loop as well, so an unpaged call also comes
  back narrowed instead of pulling every row first.

### Changed
- `query_items` says in its description that a published app's own REST
  endpoints take a fuller grammar, nine filter operators per column,
  relation filters, per-field search, and points at `get_app_spec` for it.
  The tool is the admin view of a board, not the app's query language.

## 0.11.0, 2026-09-07

From a reviewer's API-quality report.

### Added
- `delete_project`. Boards, columns and rows could be deleted and projects
  could not, so anything built for a test stayed forever. The project goes
  to the organization recycle bin and can be restored from the admin.

### Changed
- `query_items` on a data board returns records, not tasks: `status`,
  `priority`, `dueDate`, `subtaskProgress` and the rest of the task fields
  are left out, matching what the App API already does for those boards.
- `build_backend` says when a row has no title and no text value, so
  nothing can reference it, instead of reporting the missing title as a
  problem in the board that pointed at it. The description now matches what
  the code does.

## 0.10.1, 2026-09-07

### Fixed
- `build_backend` no longer leaves a half-built project behind. When the
  plan does not allow another published app it says so before creating
  anything, and if any later step fails it removes the project and the app
  it made instead of naming them in an error.

## 0.10.0, 2026-09-06

### Added
- `deploy_frontend` takes the site in one of three ways instead of only a
  local folder: `files` (the files inline, path + content, base64 for
  binaries; up to 500 files / 8MB) so ChatGPT and every hosted client can
  write a page and put it live in the same turn; `zipUrl` (a public https
  zip such as a Lovable/Bolt export or a GitHub release asset, up to 50MB;
  a single top-level folder is re-rooted); and `dir` as before. Exactly one
  of the three is required. Private hosts, plain http and non-zip answers
  are refused before anything is uploaded.

## 0.9.0, 2026-09-06

Requires a TaskLite server from 2026-09-06 for the new behaviour; older
servers ignore `kind` and keep creating task boards.

### Added
- Data boards. `create_board` takes `kind`: `"tasks"` (default) also gives
  the board the built-in task columns, status, priority, assignee, due
  date, tags; `"data"` creates a plain table with only the columns you add.
  `build_backend` boards default to `"data"`: a backend's tables are
  customers, orders and payments, not to-dos. Rows of a data board come
  back from the App API without `status` and `priority`, and its OpenAPI
  document does not list them.
- Relation values from the App API now always carry
  `relatedItems: [{ id, title }]` next to `relatedItemIds`, whoever wrote
  the row, so a frontend shows "Sam Miller" without a second request.

## 0.8.3, 2026-09-06

### Changed
- `build_backend` no longer cares about the order of boards in the spec.
  Sample rows are created in dependency order, a board's rows after the
  rows of every board it links to, so an order that names a customer
  works whether Customers is listed first or last.
- A sample row that links to a title not present in the related board's
  rows is refused before anything is created, with the board and the
  missing title named. Previously the project was built and the gap was
  only mentioned in a note.

## 0.8.2, 2026-09-06

### Changed
- `build_backend` relation columns take `relatedBoard` and `relationType`
  as fields of their own, and `relationType` is an enum
  (`many_to_one`, `one_to_many`, `many_to_many`, `one_to_one`) with a
  description that says what each means for a business model. A model
  reading the schema now sees the valid values instead of guessing; the
  previous `settings.relatedBoardName` form still works. The summary echoes
  the relation type of every relation column. Using either field on a
  non-relation column is refused before anything is built.

## 0.8.1, 2026-09-06

### Added
- `build_backend` links boards: a `relation` column with
  `settings.relatedBoardName` naming another board in the same spec is
  wired to it (relation type defaults to many_to_many). Sample rows can
  fill a relation cell with the title(s) of rows in the related board, so
  "Customer": "Sam Miller" on an order links to that customer. Boards are
  created before any column, so order in the spec only matters for rows.
- The API summary echoes `scopes`, and says the key is shown once.

### Changed
- A relation to a board not in the spec is refused before anything is
  created, with the list of boards that are.

## 0.8.0, 2026-09-06

### Added
- `build_backend`, one call builds a project, its boards, typed columns,
  optional sample rows, and optionally a published REST API with an endpoint
  per board and a server-side key. The model designs the schema; the tool
  executes it and returns one compact summary. API field names are derived
  from column names and never collide with reserved item fields, so nothing
  needs a retry. A spec problem is reported before anything is created.
- `create_app_api_key` accepts `scopes` (`["read"]` or `["read","write"]`).
  With a server from 2026-09-06 the default follows the app: write once any
  endpoint accepts POST, PATCH or DELETE. Earlier keys said `read` while
  writing, which was a label, not a restriction.

### Changed
- Organization defaulting for OAuth users (ChatGPT, Claude web): the single
  organization the user can write to is chosen automatically; with several,
  the error names them with ids so the model can choose in the same turn.
  Previously every OAuth call without `organizationId` failed and asked for
  `list_organizations` first.
- `create_app_endpoint` / `update_app_endpoint` spell out the reserved alias
  names (`status`, `title`, …) so a model never trips on them.
- Tool count 44 → 45; hosted 39 → 40.

## 0.7.1, 2026-09-06

### Changed
- Every tool parameter now carries a description (155 parameters across 44 tools), so clients and directories show what each argument means.

### Fixed
- Hosted server: `resources/list` and `prompts/list` join the discovery methods that work without a credential (directory scanners logged them as failures).

## 0.7.0, 2026-09-04

Requires TaskLite API from 2026-09-04 (branch `feat/app-api-hardening`) for
the new behaviour; older servers ignore the new fields.

### Added
- `search` and `fetch`, the two tools ChatGPT connectors and deep research
  require. `search` covers projects, boards and items; `fetch` returns one of
  them by the id `search` gave (or an app URL path).
- Schema editing: `update_column` (rename, retype, options, required, hidden),
  `delete_column`, `reorder_columns`, `update_board`, `delete_board`.
  A type change converts stored values and reports `{ converted, cleared }`.
- `export_project`, the whole project as JSON (boards, columns, items,
  cells), capped per board for the model; the REST endpoint returns everything.
- Column validation rules through `settings.validation` on `create_column` /
  `update_column`: `unique`, `min`, `max`, `minLength`, `maxLength`,
  `pattern`, `patternMessage`. Enforced on every write path.
- `create_automation`: the `delay` action (`{ minutes | hours | days }`) and
  `config.retry` on network actions; `send_webhook` takes `config.secret`.
- `get_frontend_prompt` accepts `claude-code` (it was documented but rejected).
- Hosted server: `initialize`, `ping` and `tools/list` work without a
  credential, so directories and client "test connection" buttons can see
  the tools before sign-in. Every `tools/call` still requires auth.

### Fixed
- `create_automation` and `list_automations` failed with
  "typedHandler is not a function": an empty annotations object was parsed
  by the SDK as the callback. Tools without annotations now register with the
  four-argument form.
- `create_item` description no longer tells agents to create title-only and
  then `set_cell`; cells are saved atomically with the row.

### Changed
- Tool count 31 → 44. Hosted server exposes 39 (no onboarding tools).

## 0.5.7, 2026-08

Last version published before this changelog existed.

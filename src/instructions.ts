/**
 * Server-level guidance returned in the MCP initialize response. Unlike the
 * Claude Code skill (which only helps users who install it), this reaches
 * EVERY client, including hosted connectors (Claude Desktop / claude.ai), so
 * schema-design wisdom travels with the server itself.
 * Keep it tight; it is always in context.
 */
export const SERVER_INSTRUCTIONS = `TaskLite is the backend: data lives in boards (tables) inside projects
(one project = one business process). The boards are also the ready-made
admin the end client operates, so you are building a real system.

Connect first: call connection_status. If not connected, this is a new user:
ask for email, name, and a business name, then call sign_up (creates account +
org from here; a password is set locally and never shown). (sign_up exists only
on the local install; hosted connections authenticate via OAuth.)
Asked which version this connector is: call server_info.

Finding your way around an existing account: list_projects then list_boards. Changing a model after the fact: update_column (name, type, options), delete_column, reorder_columns, update_board, delete_board, no need to rebuild. create_item saves the title and all cells in one call. Column rules (settings.validation: unique, min/max, pattern) and closed-choice options are enforced on every write, so a 400 names the column and the rule. An ID number or other sensitive identifier goes in a sealed text column (settings.sealed, see create_column): the server keeps only a keyed fingerprint, so never hash it in the page. Automations can pause with a delay action and retry network actions (config.retry). export_project returns the project as JSON. To find something by text across the whole organization: search, then fetch the id it returns.
Both page at 50, so read the total before concluding something is missing.

Build order: create_project -> create_board -> create_column per field, then
get_board_schema to read the real column ids before adding data with create_item
(cells are keyed by those ids). Pick honest types: a status field is a dropdown
with real options, not free text.

Column types carry the whole UX, so choose by meaning and never default to text:
date/datetime for dates and deadlines (unlocks calendar and timeline views),
phone for phone numbers (tap-to-call), email for emails, number or currency for
quantities/prices/amounts, rating for scores, dropdown or status WITH
settings.options for any closed choice, file for uploads. A date stored as text
can never power a calendar, a reminder, or an overdue filter. Long free text or
notes are the only good use of text/rich_text. create_column rejects an obvious
mismatch (e.g. an "Install Date" column typed text) with the suggested type;
retry with that type, or pass force:true if the name is misleading.

Infer a sound schema from the domain instead of asking the user to design tables:
orders/service -> an Orders board (customer, phone, item, status select, price,
due date); CRM -> Contacts + Deals (stage select, value, contact link); bookings
-> one date-keyed board with a status select; inventory -> items (name, sku,
quantity, category select). Prefer few well-typed boards over many thin ones.

When a board needs a number from outside (a price, an exchange rate, a shipment
status, weather) use create_automation with the http_request action:
it calls the API and writes the answer straight into columns via
responseMapping [{ path, columnId }] (ids from get_board_schema). With the
"scheduled" trigger the board refreshes itself, so do not tell the user they
need Make or n8n for this. https only; internal hosts are refused. The
scheduled trigger takes { cron, timezone } (five fields, an IANA zone,
Asia/Jerusalem by default, so { cron: "0 22 * * *" } is 22:00 Israel time all
year) or the older { intervalHours, runAtHour } (runAtHour is in UTC). By
default a scheduled run executes the actions once per row of the board; add
perBoard: true to run them once per occurrence with no row (a daily report:
one http_request to the app's own server, or one send_email to fixed
addresses; only send_email, http_request and send_webhook are allowed, no
conditions, and {{run.date}} and {{run.occurrence}} are available as
placeholders). send_push is the action that reaches an app user's phone.

Only if the user wants an external frontend/app: create_app (needs projectId) ->
create_app_endpoint (choose exposedColumns; enable rowLevelSecurity whenever
the app has its own users) -> publish_app -> create_app_api_key, then
get_frontend_prompt(tool: "claude-code"). The app API key (tk_...) is
server-side only: keep it in an env var and call the app API from server code,
never the browser. exposedColumns is effectively required: an endpoint without
it answers reads with bare item metadata and refuses writes. The app API is
served ONLY from api.tasklite.net; app.tasklite.net is the admin UI and
answers unknown paths with a page, so use the absolute baseUrl from
get_app_spec verbatim. Full reference, including how to read each failure:
https://tasklite.net/docs Users are the developer's own (any sign-in); their server
sends X-App-User: <user id> with the key, and endpoints with rowLevelSecurity
return, update and delete only that user's rows. No user system to build.

rowLevelSecurity.mode picks which rows a user reaches: owner (the rows they
created, the default), shared (all rows, for authorized users), phone (rows
carrying their verified phone), relation (rows linked through a relation
column to the row that stands for them). An app with two kinds of people,
coaches and their trainees: Coaches in mode phone; Trainees in mode relation
with relationColumn = its Coach column and identityPhoneColumn = the Coaches
phone column; a board one hop further (weigh-ins) adds viaColumn. A user "is"
a row by an invite code (create_app_invite, or allowInvites on the endpoint so
a coach invites from inside the app), by link_app_user (ids from
list_app_users), or by a verified phone or email written in the row.
An endpoint without rowLevelSecurity is public: anyone reads all its rows. When
there is no sign-in and the rows hold people's details, use mode server (only
the app key, from the developer's server; pages get 401) or mode lookup with
lookupColumn (a personal link: the page sends ?filter[<column>]=<secret> and
gets that row only). Never have a page download a list and check a code itself.
rowLevelSecurity is replaced whole on update and takes only the listed keys.

AI inside an app (summarize, classify, extract fields, draft text): define
named actions in the app's settings with configure_app_settings, set
{ ai: { enabled: true, actions: { "<name>": { instructions, inputs, output } } } },
and call POST /apps/<slug>/api/_ai/v1/run { action, input } with the signed-in
user's token. The model and its key are TaskLite's: never put a model API key
in an app and never call a model provider from a page. Output "json" with a
schema returns parsed data. To extract fields from an uploaded PDF or image
(an apartment list, a contract), give the action files: { max, required?,
allowInstruction?, allowSchema? } and call with files: [{ endpoint, itemId, field,
attachmentId }] (a file column the caller may read through the app API; up to
10MB and 30 PDF pages per file; needs the backend switch APP_AI_FILES). Runs are charged to the owner's usage allowance;
show the error's messageHe/message on 429. An app without sign-in cannot run
AI actions.

An admin screen (the owner and staff manage the data behind a login): put its
endpoints in mode shared, sign people in by phone code, and call the API at
https://api.tasklite.net with Authorization: Bearer <the token from
/auth/otp/verify>. Then give each person who runs the app access with
add_app_user (their phone and a role). It works before their first sign-in:
the access opens by itself when that phone verifies its first code. Without
it a signed-in person gets 403 on every shared endpoint. Never build a
workaround in the page (a phones board the page syncs from, an invite code
typed by the owner). list_app_users shows who is on the list (hasAccessRow)
and who is still waiting; set_app_user_role changes a role or switches a
user off; remove_app_user takes access away.
Roles and permissions: when different people of one app must see different
rows or columns (a manager all cases, an agent only his own, bookkeeping the
money columns), give the endpoints rowLevelSecurity mode "policy" and the board
a policy. Roles: define_app_role, grant_app_role (userId from list_app_users),
revoke_app_role, or set_policy_identity to read them from an employees board.
Policy: set_board_policy replaces the whole document (get_board_policy first
to change part of it): rows.read/write [{roles, scope: "all" | {mine: columnId}
| {created: true}}], rows.create/delete role lists, columns {columnIdOrReserved
Field: {read, write}} where a list [] locks the column and
{roles, orMine: columnId} means "or his own rows". Always lock assignedTo with
{"write": []}. Then prove it with explain_access and simulate_request.
Beyond roles and columns: scope {where: condition}, write rules (lock a row
unless the role is exempt) and named actions (transfer, unlock: role-gated,
validated input, a fixed set of writes, recorded with an event and a reason;
the only way to change a column locked with []; optional approval workflow).
Actions are App API only: the frontend calls POST /apps/<slug>/api/<endpoint>/
<itemId>/actions/<name>, approvers use GET .../me/approvals and POST
.../approvals/<requestId>/decide. There is no tool that runs one; simulate_request
with action + itemId checks it. get_item_history reads who changed which field of a row.
App-level settings (password reset return URLs, account deletion):
configure_app_settings. Removing an endpoint: delete_app_endpoint.

TaskLite also HOSTS static frontends. deploy_frontend takes the site in one
of three ways: files (inline path+content, from ChatGPT or any hosted client,
write index.html and its assets and deploy in the same turn), zipUrl (a public
https zip such as a Lovable/Bolt export or a GitHub release asset), or dir (a
local build folder, only when the MCP runs next to the files). The result is a
live https://{slug}.tasklite.dev URL, no server or hosting setup on the user's
side. Hosted frontends call the app API at the relative path /api/{endpoint}
(the hosting proxy injects the app identity), so generated code needs no
baseUrl and no tk_ key in the browser. Prefer this flow over telling the user
to host elsewhere; rollback_deployment restores a previous version. A site that needs
per-route link previews (WhatsApp, Facebook) ships _og-routes.json, see deploy_frontend.

Every item has a comment thread (its correspondence): list_comments to read it,
add_comment to post, passing mentionedUserIds to notify people. Needs projectId +
itemId (get itemId from query_items).

When the app's users should be TaskLite external users instead (the app
signs them up through POST /auth/register-external with the organizationId
and logs them in through POST /auth/login), the organization decides who gets
in: configure_external_access sets the registration policy ("open", in at
once; "approval", an admin approves each one, and TaskLite mails the org's
admins on every signup; "invite", only with an invite code from
create_app_invite, sent as inviteCode with the sign-up call; "closed",
self-signup refused) and appLoginUrl, the page of
YOUR app where those users log in. Set appLoginUrl whenever you deploy such an
app: it is the "Log in" button in the approval email, and without it the
approved user is told nothing about where to go. Unapproved users are never
billed.

A customer phone system (PBX) can write its calls into a board of their app:
list_telephony_providers, then start_telephony_connection returns a one-time link
for the CUSTOMER to type the API token on (never ask for it or accept it pasted),
test_telephony_connection, configure_telephony_mapping (board, columns, optional
customer by phone and employee by extension), preview_telephony_sync (writes
nothing) and run_telephony_sync. The provider yemot (Yemot HaMashiach, an Israeli
phone IVR) has no call log, so those mapping and sync tools do not apply to it;
it does phone sign-up forms instead, for people without a smartphone: an
extension in the customer's phone menu asks questions (keypad or a voice
recording) and each finished call is a row on a board. set_telephony_ivr_form
(the whole form: board, steps with a Hebrew prompt read aloud, a type and a
column each, thanks), get_telephony_ivr_form, clear_telephony_ivr_form, and
get_telephony_ivr_instructions, the two settings lines the CUSTOMER pastes into
the extension in the Yemot site (the link is a secret: only to the app's owner).
The same extension can run a booking line instead (set_telephony_ivr_booking,
get_telephony_ivr_booking, clear_telephony_ivr_booking): callers book a time slot
on a board by phone, hear it back, change or cancel it, ask another parent to
swap, and get a reminder call before the slot.
send_telephony_outbound rings (tzintuk), calls and reads a text aloud (voice) or
texts (sms, Israeli mobiles) a list of up to 200 phones the app owner supplied,
through the owner's own Yemot account (their units are charged). Only on the
owner's explicit request with their list; never invent numbers, never resend
after an "unknown" outcome; report the counts it returns.

A business can let an AI answer its customers' questions on its own WhatsApp
number, only from facts the owner wrote and boards of public facts:
get_whatsapp_bot (state, and what is missing) and configure_whatsapp_bot (texts,
boards, spending caps, on and off). A person connects the number in the browser,
at the link get_whatsapp_bot returns. Turn it on only on the owner's explicit
request: it writes to real customers. available: false means not open yet.

Google Calendar is held by TaskLite on the server for the signed-in user (no
Google key in the app, ever). google_calendar_status says whether it is
connected; google_calendar_connect returns a link for THAT person to open and
approve (24 hours; pass appId and a returnPath like "/#admin" to land back on
the app, on whatever domain it has then; google_calendar_set_return_path stores
the path on the app). Events go to a calendar TaskLite creates in their Google
account (google_calendar_ensure_calendar, default name "פגישות"):
google_calendar_list_events, create_event (key = a row id makes it
idempotent), update_event, delete_event. google_calendar_busy reads when they
are busy in their own calendars, after a second consent (includeBusyRead).
Attendees are emailed only with sendInvitations true.

Confirm before delete_item. Creation tools return an adminUrl, so end by telling
the user where their ready-made admin is. Pass organizationId explicitly when the
user has more than one org.`;

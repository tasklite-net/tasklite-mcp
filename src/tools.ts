/**
 * All TaskLite MCP tools, bound to a credential-scoped TaskLiteApi via getApi().
 * Used by both entries: stdio (index.ts, single user) and HTTP (http.ts,
 * one api instance per authenticated request). Deterministic by design -
 * zero LLM calls (docs/specs/MCP_SERVER_SPEC.md).
 */
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { resolve as resolvePath, join as joinPath } from "node:path";
import AdmZip from "adm-zip";
import { packParts } from "./bundle-parts.js";
import { downloadPublicZip } from "./safe-fetch.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  TaskLiteApi,
  TaskLiteApiError,
  envApiUrl,
  envAppUrl,
  envApiKeyOverrides,
  credentialsPath,
} from "./api.js";
import { VERSION } from "./version.js";

export type GetApi = () => TaskLiteApi;

export interface OnboardingHooks {
  /** Persist a freshly created key; returns where it was saved. */
  save: (apiKey: string) => string;
  /** Swap the active api instance after sign_up/connect; null disconnects. */
  activate: (api: TaskLiteApi | null) => void;
  isConnected: () => boolean;
  /** Forget the stored credential. Returns false if there was none. */
  clear: () => boolean;
}

// Every tool response funnels through here, which makes this the one place that
// can guarantee no internal user row leaves the server, see sanitizeUsersDeep.
/** A signature document as tools show it: no token hashes, no storage keys. */
function signatureView(doc: Record<string, any>) {
  return {
    id: doc?.id,
    title: doc?.title,
    status: doc?.status,
    itemId: doc?.relatedEntityId ?? null,
    createdAt: doc?.createdAt,
    sentAt: doc?.sentAt ?? null,
    completedAt: doc?.completedAt ?? null,
    expiresAt: doc?.expiresAt,
    signers: (Array.isArray(doc?.signers) ? doc.signers : []).map((s: any) => ({
      id: s.id,
      name: s.name,
      email: s.email,
      order: s.signingOrder,
      status: s.status,
      viewedAt: s.viewedAt ?? null,
      signedAt: s.signedAt ?? null,
      declinedAt: s.declinedAt ?? null,
    })),
  };
}

const ID_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * An id the caller supplied, checked before it goes into a URL path. Ids from
 * the model must never carry a slash, a dot segment or a query string.
 */
export function idSeg(value: unknown): string {
  if (typeof value !== "string" || !ID_SEGMENT.test(value)) {
    throw new Error(
      "Invalid id: use the id exactly as a list tool returned it (letters, digits, - and _ only, up to 128 characters).",
    );
  }
  return value;
}

function ok(data: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [
      { type: "text", text: JSON.stringify(sanitizeUsersDeep(data), null, 2) },
    ],
  };
}

// Several endpoints embed a user relation as the full internal record (email,
// googleId, phone, telegram id, reset-password token, MFA state, …), comments
// as the author, projects as the owner, and any other `relations: ['user']`
// read. The backend narrows comments only, so until it narrows the rest, strip
// any user-shaped object here, on every response. Detection keys on
// internal-only columns so ordinary entities with id+name are left untouched.
const USER_PUBLIC_FIELDS = [
  "id",
  "name",
  "avatar",
  "userType",
  "companyName",
] as const;
const USER_INTERNAL_MARKERS = [
  "resetPasswordToken",
  "googleId",
  "aiTokensLimit",
  "mfaEnabled",
];

export function sanitizeUsersDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeUsersDeep);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if ("email" in obj && USER_INTERNAL_MARKERS.some((k) => k in obj)) {
      return Object.fromEntries(
        USER_PUBLIC_FIELDS.filter((k) => k in obj).map((k) => [k, obj[k]]),
      );
    }
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, sanitizeUsersDeep(v)]),
    );
  }
  return value;
}

// Directory requirement: every tool carries a title and a safety hint -
// readOnlyHint for reads, destructiveHint for irreversible writes.
/**
 * Semantic type guard for create_column, the MCP-side twin of the
 * architect's "mandatory semantic mapping" table.
 *
 * Matchers are deliberately narrow (word-ish boundaries, notes exempt) so a
 * "Notes on payment" column stays text while "Install Date" typed text is
 * caught. Hebrew is included because half the customer base names columns in
 * it. Returns null when the pairing is fine.
 */
const NOTES_RE = /(note|notes|comment|remark|memo|הערה|הערות|תיאור)/i;
/** Column names that announce "this is the board's status". Shared by the type hints and the status-dropdown objection. */
const STATUS_NAME_RE = /(^|[\s_/(-])(status|סטטוס|מצב)($|[\s_/)-])/i;
const TYPE_HINTS: Array<{ re: RegExp; suggest: string }> = [
  {
    re: /(^|[\s_/(-])(date|deadline|due|תאריך|מועד)($|[\s_/)-])/i,
    suggest: "date",
  },
  {
    re: /(^|[\s_/(-])(phone|mobile|cell|tel|טלפון|נייד)($|[\s_/)-])/i,
    suggest: "phone",
  },
  { re: /(e-?mail|אימייל|מייל|דוא"ל)/i, suggest: "email" },
  {
    re: /(^|[\s_/(-])(price|cost|amount|total|מחיר|עלות|סכום)($|[\s_/)-])/i,
    suggest: "currency",
  },
  {
    re: /(^|[\s_/(-])(quantity|qty|count|כמות)($|[\s_/)-])/i,
    suggest: "number",
  },
  { re: /(percent|אחוז|%)/i, suggest: "number" },
  {
    re: /(^|[\s_/(-])(rating|score|דירוג|ציון)($|[\s_/)-])/i,
    suggest: "rating",
  },
  { re: STATUS_NAME_RE, suggest: "status" },
  { re: /(^|[\s_/(-])(url|link|קישור)($|[\s_/)-])/i, suggest: "link" },
];

function columnTypeObjection(
  name: string,
  type: string,
  settings?: Record<string, unknown>,
): { rejected: string; suggestedType: string; retry: string } | null {
  if (type === "text" || type === "rich_text") {
    if (NOTES_RE.test(name)) return null;
    const hint = TYPE_HINTS.find((h) => h.re.test(name));
    if (hint) {
      return {
        rejected: `column "${name}" typed ${type}, but the name suggests ${hint.suggest}. A ${hint.suggest} column powers calendars/filters/tap-actions; text there is dead data.`,
        suggestedType: hint.suggest,
        retry: `Call create_column again with type:"${hint.suggest}" (add settings.options if it is a closed choice), or force:true if "${name}" really is free text.`,
      };
    }
  }
  if (type === "dropdown" && STATUS_NAME_RE.test(name)) {
    return {
      rejected: `column "${name}" typed dropdown, but the name says it is the board's status. A status column must be type "status": it powers the status filters (status / excludeStatus), sorting and the board's status features, and a dropdown with this name is not seen as the board's status.`,
      suggestedType: "status",
      retry: `Call create_column again with type:"status" and the same settings.options, or force:true if this dropdown is not the board's status.`,
    };
  }
  if (
    (type === "dropdown" || type === "status") &&
    !(settings as any)?.options?.length
  ) {
    return {
      rejected: `${type} column "${name}" has no settings.options, it would render as an empty select.`,
      suggestedType: type,
      retry: `Call create_column again with settings.options as an array of the real choice labels.`,
    };
  }
  return null;
}

/** The column list out of a GET .../columns answer, whatever envelope it came in. */
function columnsOf(res: any): any[] {
  if (Array.isArray(res)) return res;
  return res?.items ?? res?.data ?? res?.columns ?? [];
}

/**
 * Where "status" lives on a board, from its columns. The backend resolves the
 * status / excludeStatus filters against a column of type "status" only.
 * "dropdown" is a dropdown named like a status (the common mistake: a status
 * built as a dropdown called "סטטוס"), which the backend filter does not see.
 */
function statusColumnKind(
  columns: any[],
): { kind: "status" } | { kind: "dropdown"; column: any } | { kind: "none" } {
  if (columns.some((c) => c?.type === "status")) return { kind: "status" };
  const column = columns.find(
    (c) => c?.type === "dropdown" && STATUS_NAME_RE.test(String(c?.name ?? "")),
  );
  return column ? { kind: "dropdown", column } : { kind: "none" };
}

/** A cell's stored value as a plain string: { value } or { label } wrappers, or a bare scalar. */
function cellText(raw: unknown): string {
  const v =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? ((raw as any).value ?? (raw as any).label)
      : raw;
  return v === null || v === undefined || typeof v === "object"
    ? ""
    : String(v).trim();
}

/** The cell of an item for one column, from the admin shape (cells: [{columnId, value}]) or a map keyed by column id. */
function itemCellValue(item: any, columnId: string): unknown {
  const cells = item?.cells;
  if (Array.isArray(cells)) {
    return cells.find((c: any) => (c?.columnId ?? c?.column?.id) === columnId)
      ?.value;
  }
  return cells && typeof cells === "object" ? cells[columnId] : undefined;
}

/**
 * The same matching the backend does for a status column: each comma separated
 * token is resolved against the column's options by value or label,
 * case-insensitive. A token that matches no option is kept as written. Both
 * the option's value and its label are accepted, because a cell may hold
 * either.
 */
function statusWanted(raw: string, column: any): Set<string> {
  const options: Array<{ value?: unknown; label?: unknown } | string> =
    column?.settings?.options ?? [];
  const wanted = new Set<string>();
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    wanted.add(token);
    for (const o of options) {
      const value = String(
        typeof o === "string" ? o : (o?.value ?? ""),
      ).toLowerCase();
      const label = String(
        typeof o === "string" ? o : (o?.label ?? ""),
      ).toLowerCase();
      if (value === token || label === token) {
        if (value) wanted.add(value);
        if (label) wanted.add(label);
      }
    }
  }
  return wanted;
}

/**
 * create_item / update_item `status` writes the task status of the row. A data
 * board has no task fields: its rows hide that field and nothing reads it, so
 * the call would succeed and change nothing anyone can see. Refuse it, and
 * point at the board's status column when it has one. Only called when
 * `status` is given, so other calls cost no extra request. A board that
 * cannot be read is not a reason to refuse.
 */
async function refuseStatusOnDataBoard(
  api: TaskLiteApi,
  projectId: string,
  boardId: string,
): Promise<void> {
  let board: any;
  try {
    board = await api.request<any>(
      "GET",
      `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}`,
    );
  } catch {
    return;
  }
  if (board?.metadata?.kind !== "data") return;
  let where = "";
  try {
    const cols = columnsOf(
      await api.request("GET", `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/columns`),
    );
    const kind = statusColumnKind(cols);
    const column =
      kind.kind === "status"
        ? cols.find((c) => c?.type === "status")
        : kind.kind === "dropdown"
          ? kind.column
          : null;
    if (column)
      where = ` This board's status column is "${column.name}" (id ${column.id}); set it with cells: { "${column.id}": "<option>" } or set_cell.`;
  } catch {
    // Without the columns the message still says what to do.
  }
  throw new Error(
    `This is a data board: it has no task status, so the status field would be saved on a hidden task field that nothing shows or filters on. Set the status through the board's status column with cells (create_item) or set_cell (update_item).${where} Nothing was changed.`,
  );
}

/**
 * Every tool declares all three hints explicitly.
 *
 * A missing hint is not the same as a false one: a client, and a directory
 * reviewer, cannot tell "this tool does not reach the open internet" from
 * "nobody said". The three are:
 *
 * - readOnlyHint: the call changes nothing.
 * - destructiveHint: it removes or overwrites something the user would miss.
 *   A write that can loosen or replace an access control counts, even when
 *   it can be undone: who may sign up (configure_external_access), an
 *   endpoint's row-level security (update_app_endpoint), app settings,
 *   roles derived from a board. Some clients skip their confirmation for
 *   destructiveHint false with openWorldHint false, and such a call could
 *   open data to strangers without asking.
 * - idempotentHint: calling it again with the same arguments adds nothing to
 *   what the first call did. Not the same as safe, and not the same as
 *   read-only. A delete is idempotent, because deleting what is already gone
 *   leaves the state the first call left; a create is not, because two calls
 *   make two rows; and anything that mints or sends is not, because a second
 *   key is a second key and a second test push is a second notification on
 *   somebody's phone.
 * - openWorldHint: its effect leaves the user's own workspace. True only for
 *   signing in or up, publishing a page or an app the public can load or call, an automation
 *   that may call a URL the user names, and a push delivered through Google.
 *   Everything else touches only data inside their own organization.
 */
const ANNOTATIONS: Record<string, Record<string, unknown>> = {
  server_info: {
    title: "TaskLite MCP version",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  connection_status: {
    title: "Check TaskLite connection",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  sign_up: {
    title: "Create TaskLite account",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  connect: {
    title: "Connect or switch TaskLite account",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  login: {
    title: "Sign in to TaskLite with email and password",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  disconnect: {
    title: "Disconnect TaskLite account",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_organizations: {
    title: "List organizations",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_email_usage: {
    title: "Get email usage",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_whatsapp_bot: {
    title: "Get the WhatsApp answers bot",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  configure_whatsapp_bot: {
    title: "Configure the WhatsApp answers bot",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  configure_external_access: {
    title: "Configure external user access",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_projects: {
    title: "List projects",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  create_project: {
    title: "Create project",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  create_board: {
    title: "Create board",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  create_column: {
    title: "Add column",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  get_board_schema: {
    title: "Read board schema",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  update_board: {
    title: "Update board",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  delete_board: {
    title: "Delete board",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  delete_project: {
    title: "Delete project",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  push_status: {
    title: "Push status",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  send_test_push: {
    title: "Send a test push",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  update_column: {
    title: "Update column",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  delete_column: {
    title: "Delete column",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  reorder_columns: {
    title: "Reorder columns",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  query_items: {
    title: "List items",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  create_item: {
    title: "Create item",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  update_item: {
    title: "Update item",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  set_cell: {
    title: "Set cell value",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_cells: {
    title: "Get cells",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  set_cells_if_unchanged: {
    title: "Set cells if unchanged",
    readOnlyHint: false,
    destructiveHint: false,
    // The same call after it succeeded is refused: `expected` no longer holds.
    idempotentHint: false,
    openWorldHint: false,
  },
  delete_item: {
    title: "Delete item",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_comments: {
    title: "List item comments",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  add_comment: {
    title: "Add a comment to an item",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  update_comment: {
    title: "Edit a comment",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  delete_comment: {
    title: "Delete a comment",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  request_file_upload: {
    title: "Create a file upload link",
    readOnlyHint: false,
    destructiveHint: false,
    // Each call mints another link, and with an email each call sends another.
    idempotentHint: false,
    // The link works without a TaskLite account, and the invitation leaves as
    // an email, so the effect reaches outside the workspace.
    openWorldHint: true,
  },
  create_signature_request: {
    title: "Send a PDF for signature",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    // Invitations and signed copies leave as email to people outside the workspace.
    openWorldHint: true,
  },
  list_signature_requests: {
    title: "List documents sent for signature",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_signature_request: {
    title: "Read a signature request",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  signature_link: {
    title: "Fresh signing link",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  void_signature_request: {
    title: "Cancel a signature request",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_telephony_providers: {
    title: "List phone system providers",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_telephony_connection: {
    title: "Read an app's phone system connection",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  start_telephony_connection: {
    title: "Start a phone system connection",
    readOnlyHint: false,
    destructiveHint: false,
    // Each call mints another link and retires the unused one.
    idempotentHint: false,
    openWorldHint: false,
  },
  test_telephony_connection: {
    title: "Test a phone system connection",
    // It records the result on the connection.
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    // It reads from the customer's phone system.
    openWorldHint: true,
  },
  configure_telephony_mapping: {
    title: "Map calls to a board",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  preview_telephony_sync: {
    title: "Preview a call log sync",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  run_telephony_sync: {
    title: "Sync calls to the board now",
    readOnlyHint: false,
    destructiveHint: false,
    // A call already written is never written twice.
    idempotentHint: true,
    openWorldHint: true,
  },
  disconnect_telephony: {
    title: "Remove a phone system connection",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_telephony_ivr_form: {
    title: "Read a phone sign-up form",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  set_telephony_ivr_form: {
    title: "Set a phone sign-up form",
    readOnlyHint: false,
    destructiveHint: false,
    // Replaces the whole form: the same call twice leaves the same form.
    idempotentHint: true,
    openWorldHint: false,
  },
  clear_telephony_ivr_form: {
    title: "Remove a phone sign-up form",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_telephony_ivr_booking: {
    title: "Read a phone booking line",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  set_telephony_ivr_booking: {
    title: "Set a phone booking line",
    readOnlyHint: false,
    destructiveHint: false,
    // Replaces the whole line: the same call twice leaves the same settings.
    idempotentHint: true,
    openWorldHint: false,
  },
  announce_telephony_ivr_booking: {
    title: "Call every parent with their meeting",
    readOnlyHint: false,
    // Places real calls and spends the customer's Yemot units.
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  clear_telephony_ivr_booking: {
    title: "Remove a phone booking line",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_telephony_ivr_instructions: {
    title: "Get the phone menu settings to paste",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  send_telephony_outbound: {
    title: "Ring, call or text a list of phones",
    readOnlyHint: false,
    // Places real calls and texts and spends the customer's Yemot units.
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  list_uploaded_files: {
    title: "List files on an item",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_deployment_files: {
    title: "Read a deployed version's files",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  revoke_upload_link: {
    title: "Revoke a file upload link",
    readOnlyHint: false,
    // Ends access through that link; the files already uploaded stay.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  create_app: {
    title: "Create app",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  publish_app: {
    title: "Publish app",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  create_app_endpoint: {
    title: "Create app endpoint",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  create_app_api_key: {
    title: "Create app API key",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  build_backend: {
    title: "Build a backend in one call",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  list_boards: {
    title: "List boards",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_apps: {
    title: "List apps",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_app_endpoints: {
    title: "List app endpoints",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  update_app_endpoint: {
    title: "Update app endpoint",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_app_spec: {
    title: "Get app spec",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_frontend_prompt: {
    title: "Get frontend prompt",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  search: {
    title: "Search projects, boards and items",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  export_project: {
    title: "Export project as JSON",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  fetch: {
    title: "Fetch one record by id",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  deploy_frontend: {
    title: "Deploy frontend to TaskLite hosting",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  list_deployments: {
    title: "List frontend deployments",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  rollback_deployment: {
    title: "Roll back a frontend deployment",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  create_automation: {
    title: "Create automation",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  update_automation: {
    title: "Update automation",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_automations: {
    title: "List automations",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  delete_app_endpoint: {
    title: "Delete app endpoint",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  google_calendar_status: {
    title: "Google Calendar connection status",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  google_calendar_connect: {
    title: "Get a Google Calendar connection link",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  google_calendar_set_return_path: {
    title: "Set where the Google connection returns to",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  google_calendar_disconnect: {
    title: "Disconnect Google Calendar",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  google_calendar_ensure_calendar: {
    title: "Find or create the app's calendar",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  google_calendar_list_events: {
    title: "List calendar events",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  google_calendar_create_event: {
    title: "Add a calendar event",
    readOnlyHint: false,
    destructiveHint: false,
    // With key the same call twice keeps one event.
    idempotentHint: false,
    openWorldHint: true,
  },
  google_calendar_update_event: {
    title: "Change a calendar event",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  google_calendar_delete_event: {
    title: "Delete a calendar event",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  google_calendar_busy: {
    title: "Busy times in Google Calendar",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  configure_app_settings: {
    title: "Read or change app settings",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_app_users: {
    title: "List app users",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  add_app_user: {
    title: "Give a phone or an email access to an app",
    readOnlyHint: false,
    destructiveHint: false,
    // Asking again for the same phone only sets its role again.
    idempotentHint: true,
    openWorldHint: false,
  },
  set_app_user_role: {
    title: "Change an app user's role or switch them off",
    readOnlyHint: false,
    // isActive false is the same switch-off remove_app_user sends.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  remove_app_user: {
    title: "Take a person's app access away",
    readOnlyHint: false,
    // Switches a user off, or cancels access a phone was still waiting for.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  create_app_invite: {
    title: "Create invite code",
    readOnlyHint: false,
    destructiveHint: false,
    // Each call mints another code.
    idempotentHint: false,
    openWorldHint: false,
  },
  list_app_invites: {
    title: "List invite codes",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  revoke_app_invite: {
    title: "Revoke invite code",
    readOnlyHint: false,
    // Ends the code; the people who already signed up with it stay linked.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  check_invite_code: {
    title: "Check an invite code",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  link_app_user: {
    title: "Link a user to a row",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_app_user_links: {
    title: "List a user's row links",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  unlink_app_user: {
    title: "Remove a user's row link",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_app_roles: {
    title: "List an app's roles",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  define_app_role: {
    title: "Create or rename an app role",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  delete_app_role: {
    title: "Delete an app role",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  grant_app_role: {
    title: "Give a user an app role",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  revoke_app_role: {
    title: "Take an app role away from a user",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  list_app_role_grants: {
    title: "List who holds which app role",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_policy_identity: {
    title: "Read where roles come from in the data",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  set_policy_identity: {
    title: "Derive roles from an employees board",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_board_policy: {
    title: "Read a board's access policy",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_permission_history: {
    title: "Read the history of permission changes",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  set_board_policy: {
    title: "Set a board's access policy",
    readOnlyHint: false,
    // Replaces the whole stored policy.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  delete_board_policy: {
    title: "Remove a board's access policy",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  explain_access: {
    title: "Explain what a user or roles may do on a board",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  simulate_request: {
    title: "Dry-run an app request for a user",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  get_item_history: {
    title: "Read the change history of an item",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

// Row-level security of an app endpoint. Up to 0.15 the schema had no `mode`,
// and zod drops keys it does not know: every endpoint a model asked to be
// "shared" was stored as "owner" (the owner of a business then saw none of its
// orders), and update_app_endpoint dropped rowLevelSecurity altogether, which
// once left an admin endpoint readable by anyone (23.9).
//
// 0.16 closes that for good: the object is strict. A key this schema does not
// know is refused with its name instead of being stripped, so a field the
// backend adds later fails loudly here (and gets added) rather than being
// stored as something weaker than what was asked. The field names are the
// backend's own (AppEndpointRowLevelSecurity in app-endpoint.entity.ts);
// which field goes with which mode is checked by the server, whose message
// names the field.
const RLS_MODE_DESCRIPTION =
  '"owner" (default): each user sees and edits only the rows they created. "shared": every user authorized on the app (on its access list, or an owner, admin or editor of the organization) sees and edits every row; the mode for an admin screen or a team system. Anyone else who signs in is refused with 403, so put the people who run the app on the list with add_app_user (their phone and a role; it works before their first sign-in). "phone": a user signed in with a code sent to their phone sees and edits only the rows whose phoneColumn holds that phone, e.g. a directory where each person keeps their own card, or the Coaches board itself in a coaching app (each coach reads and edits his own row; a POST writes his verified phone into the row whatever the body says). "relation": each user reaches the rows whose relationColumn points at the row that stands for them, e.g. a Trainees board whose "Coach" relation column points at the Coaches board: a coach sees only his trainees. A relation endpoint never returns the row that IS the user, only rows pointing at it, so expose the identity board itself through a second endpoint in mode "phone". In relation mode a new row is linked to the caller by the server, the link cannot be moved with PATCH, and a user who stands for no row gets an empty list on GET and 403 on POST. "policy": the endpoint follows the access policy of its board (set_board_policy): business roles (define_app_role and grant_app_role, or set_policy_identity), row scope per role, per-column read and write rules. It takes no other rowLevelSecurity field; the board needs a policy and the users need roles, so test with explain_access and simulate_request. The last two modes need no signed-in user. "server": closed to every page; only a request with the app key (tk_), sent from the developer\'s own server, is answered, X-App-User optional, all rows. A visitor gets 401 and a signed-in user without the key 403, on every method. Use it for people\'s details that only a server reads. "lookup": for a personal link that carries a secret (a signature key, an access code). A page without the key can only GET the list with one equality filter on lookupColumn, ?filter[<column>]=<secret>, and gets the rows holding that secret, without `total`; no listing, search, sort, other filter, other route or write, and lookups that find nothing are rate limited. The app key works as in "server". The page must send the secret as the filter, never download the list and compare in the browser; a form that also writes needs a second endpoint';

const RLS_FIELDS = {
  phoneColumn:
    'mode "phone" only, required there: the column that holds each row\'s phone number',
  phoneColumns:
    'mode "phone" only, optional, next to phoneColumn: more phone columns of the same board, up to 5 in all together with phoneColumn. A row is reachable by a caller whose verified phone is in ANY of them; use it for a second manager phone per row. A POST or PATCH body may not write any phone column (400); only the owner of the app sets them in TaskLite',
  emailColumn:
    'mode "phone" only, optional, next to phoneColumn: a column that holds each row\'s email. A user whose email was proved by a login code also reaches the rows that carry that address; for people whose number takes no SMS (outside Israel the code goes by email, which proves the email, not the phone)',
  relationColumn:
    'mode "relation" only, required there: a RELATION column on this endpoint\'s board. A row belongs to the caller when this column points at an item that stands for the caller (or, with viaColumn, at an item that points at one). Example: on the Trainees board, the "Coach" column',
  viaColumn:
    'mode "relation" only, optional: one more hop. A RELATION column on the board that relationColumn points to, leading to the board of the caller\'s own items. Example: a Weigh-ins endpoint with relationColumn = Weigh-ins."Trainee" and viaColumn = Trainees."Coach" lets a coach reach the weigh-ins of all his trainees. For the trainee herself, make a second endpoint on the same board with relationColumn = "Trainee" and no viaColumn',
  identityPhoneColumn:
    'mode "relation" only, optional: a phone column on the board where the caller\'s own items live (the board relationColumn points to, or with viaColumn the board viaColumn points to). A user whose VERIFIED phone (sign-in by a code sent to that phone) is written in a row there stands for that row, with no invite and no link. Example: Coaches."Phone", so a coach who signed in by phone is his own Coaches row at once. Whoever may write that column decides who the row is, so expose it readOnly wherever it must not move',
  identityEmailColumn:
    'mode "relation" only, optional: like identityPhoneColumn, for an email column and a user whose email was verified by a login code',
  lookupColumn:
    'mode "lookup" only, required there: the TEXT column of this endpoint\'s board that holds each row\'s secret. It does not have to be in exposedColumns. The secret must be long and random (16 characters or more); a short code can be guessed',
  allowInvites:
    'mode "relation" only, default false: true lets a user of the app mint an invite code for a row they reach through this endpoint (POST /apps/{appSlug}/api/{endpointSlug}/{itemId}/invites with body { maxUses?, expiresInDays?, label? }; the endpoint must also allow POST). A coach invites a trainee to the trainee\'s own row; whoever signs up with the code is linked to that row. Such an invite never grants an access role. Without it only an owner or admin creates invites (create_app_invite)',
  singleLink:
    'mode "relation" only, default false: true gives each row of this endpoint\'s board to ONE linked user. Once someone is linked to a row, another person redeeming an invite code for the same row is refused (the sign-up answers inviteRedeemed: false with inviteError "INVITE_ROW_TAKEN"), so a coach cannot become a trainee\'s row from a second account. Whoever is already linked is not affected, and the app owner can still link by hand (link_app_user). Set it on the endpoint of the board whose rows are invited to, e.g. Trainees',
  editOwnOnly:
    'mode "relation" only, default false: true lets everyone the relation reaches READ a row, while only the user who created it may PATCH or DELETE it, or change its files (others get 403 with code ROW_NOT_YOURS). For rows two people both see but only one of them owns, e.g. a trainee\'s own log that her coach reads',
} as const;

export const RLS_SCHEMA = z
  .object({
    enabled: z
      .boolean()
      .describe(
        "true: every request must carry a signed-in user (the token from sign-in, or the app key with X-App-User), except in modes server and lookup, which are about the app key and must be sent with true",
      ),
    mode: z
      .enum(["owner", "shared", "phone", "relation", "policy", "server", "lookup"])
      .optional()
      .describe(RLS_MODE_DESCRIPTION),
    phoneColumn: z
      .string()
      .optional()
      .describe(`${RLS_FIELDS.phoneColumn}. A column id (get_board_schema)`),
    phoneColumns: z
      .array(z.string())
      .max(5)
      .optional()
      .describe(`${RLS_FIELDS.phoneColumns}. Column ids (get_board_schema)`),
    emailColumn: z
      .string()
      .optional()
      .describe(`${RLS_FIELDS.emailColumn}. A column id (get_board_schema)`),
    relationColumn: z
      .string()
      .optional()
      .describe(`${RLS_FIELDS.relationColumn}. A column id (get_board_schema)`),
    viaColumn: z
      .string()
      .optional()
      .describe(
        `${RLS_FIELDS.viaColumn}. A column id (get_board_schema of that other board)`,
      ),
    identityPhoneColumn: z
      .string()
      .optional()
      .describe(
        `${RLS_FIELDS.identityPhoneColumn}. A column id (get_board_schema of that board)`,
      ),
    identityEmailColumn: z
      .string()
      .optional()
      .describe(
        `${RLS_FIELDS.identityEmailColumn}. A column id (get_board_schema of that board)`,
      ),
    lookupColumn: z
      .string()
      .optional()
      .describe(`${RLS_FIELDS.lookupColumn}. A column id (get_board_schema)`),
    allowInvites: z.boolean().optional().describe(RLS_FIELDS.allowInvites),
    singleLink: z.boolean().optional().describe(RLS_FIELDS.singleLink),
    editOwnOnly: z.boolean().optional().describe(RLS_FIELDS.editOwnOnly),
  })
  .strict();

// The same thing inside build_backend, where no column has an id yet: every
// column is named as the spec names it, and the tool resolves the ids once the
// columns exist. Strict for the same reason as RLS_SCHEMA.
export const BUILD_RLS_SCHEMA = z
  .object({
    enabled: z
      .boolean()
      .optional()
      .describe("Defaults to true; false leaves this endpoint without row-level security"),
    mode: z
      .enum(["owner", "shared", "phone", "relation", "policy", "server", "lookup"])
      .optional()
      .describe(RLS_MODE_DESCRIPTION),
    phoneColumn: z
      .string()
      .optional()
      .describe(`${RLS_FIELDS.phoneColumn}. The NAME of a column of this board in the spec`),
    phoneColumns: z
      .array(z.string())
      .max(5)
      .optional()
      .describe(`${RLS_FIELDS.phoneColumns}. The NAMES of columns of this board in the spec`),
    emailColumn: z
      .string()
      .optional()
      .describe(`${RLS_FIELDS.emailColumn}. The NAME of a column of this board in the spec`),
    relationColumn: z
      .string()
      .optional()
      .describe(
        `${RLS_FIELDS.relationColumn}. The NAME of a relation column of this board in the spec`,
      ),
    viaColumn: z
      .string()
      .optional()
      .describe(
        `${RLS_FIELDS.viaColumn}. The NAME of a relation column of the board relationColumn points to`,
      ),
    identityPhoneColumn: z
      .string()
      .optional()
      .describe(
        `${RLS_FIELDS.identityPhoneColumn}. The NAME of a column of that board in the spec`,
      ),
    identityEmailColumn: z
      .string()
      .optional()
      .describe(
        `${RLS_FIELDS.identityEmailColumn}. The NAME of a column of that board in the spec`,
      ),
    lookupColumn: z
      .string()
      .optional()
      .describe(`${RLS_FIELDS.lookupColumn}. The NAME of a text column of this board in the spec`),
    allowInvites: z.boolean().optional().describe(RLS_FIELDS.allowInvites),
    singleLink: z.boolean().optional().describe(RLS_FIELDS.singleLink),
    editOwnOnly: z.boolean().optional().describe(RLS_FIELDS.editOwnOnly),
  })
  .strict();

type BuildRls = z.infer<typeof BUILD_RLS_SCHEMA>;
type BuildRlsBoard = {
  name: string;
  columns: Array<{
    name: string;
    type: string;
    relatedBoard?: string;
    settings?: Record<string, unknown>;
  }>;
};

/**
 * Checks one board's rowLevelSecurity in a build_backend spec against the
 * spec itself, before anything is created, and says which board and column
 * each name resolved to. Mirrors the server's assertRowLevelSecurity and
 * relationPath (tastlite-be app-builder), so a spec the server would refuse
 * is refused here, where nothing has been built yet.
 */
type BuildRlsRefs = Partial<
  Record<
    | "phoneColumn"
    | "emailColumn"
    | "relationColumn"
    | "viaColumn"
    | "identityPhoneColumn"
    | "identityEmailColumn"
    | "lookupColumn",
    { board: string; column: string }
  >
> & { phoneColumns?: Array<{ board: string; column: string }> };

export function planBuildRls(
  board: BuildRlsBoard,
  rls: BuildRls,
  boards: BuildRlsBoard[],
): { problems: string[]; refs: BuildRlsRefs } {
  const problems: string[] = [];
  const refs: BuildRlsRefs = {};
  const where = `${board.name}.rowLevelSecurity`;
  const mode = rls.mode ?? "owner";
  const findBoard = (name: string) =>
    boards.find((b) => b.name.toLowerCase() === name.toLowerCase());
  const findColumn = (b: BuildRlsBoard, name: string) =>
    b.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
  const targetOf = (c: BuildRlsBoard["columns"][number]) =>
    String(c.relatedBoard ?? (c.settings as any)?.relatedBoardName ?? "");

  const relationOnly = [
    "relationColumn",
    "viaColumn",
    "identityPhoneColumn",
    "identityEmailColumn",
    "allowInvites",
    "singleLink",
    "editOwnOnly",
  ] as const;
  if (mode !== "relation") {
    const stray = relationOnly.filter((k) => rls[k] !== undefined);
    if (stray.length) {
      problems.push(
        `${where}: ${stray.join(", ")} only apply to mode "relation" (got "${mode}")`,
      );
    }
  }
  if (mode !== "phone") {
    const stray = (["phoneColumn", "phoneColumns", "emailColumn"] as const).filter(
      (k) => rls[k] !== undefined,
    );
    if (stray.length) {
      problems.push(
        `${where}: ${stray.join(", ")} only apply to mode "phone" (got "${mode}")`,
      );
    }
  }

  if (mode !== "lookup" && rls.lookupColumn !== undefined) {
    problems.push(
      `${where}: lookupColumn only applies to mode "lookup" (got "${mode}")`,
    );
  }
  if ((mode === "server" || mode === "lookup") && rls.enabled === false) {
    // Stored like this it would read as closed and be open to everyone.
    problems.push(
      `${where}: mode "${mode}" closes the endpoint only with enabled: true`,
    );
  }

  if (mode === "lookup") {
    const col = rls.lookupColumn
      ? findColumn(board, rls.lookupColumn)
      : undefined;
    if (!rls.lookupColumn) {
      problems.push(
        `${where}: mode "lookup" needs lookupColumn, the name of the text column of ${board.name} that holds each row's secret`,
      );
    } else if (!col || col.type !== "text") {
      problems.push(
        `${where}.lookupColumn: "${rls.lookupColumn}" is not a text column of ${board.name}`,
      );
    } else {
      refs.lookupColumn = { board: board.name, column: col.name };
    }
  }

  if (mode === "phone") {
    if (!rls.phoneColumn) {
      problems.push(
        `${where}: mode "phone" needs phoneColumn, the name of the phone column of ${board.name}`,
      );
    }
    if (rls.phoneColumns !== undefined) {
      const all = [rls.phoneColumn, ...rls.phoneColumns].filter(
        (n): n is string => !!n,
      );
      const distinct = new Set(all.map((n) => n.toLowerCase()));
      if (distinct.size > 5) {
        problems.push(
          `${where}.phoneColumns: at most 5 phone columns in all together with phoneColumn (got ${distinct.size})`,
        );
      }
      const found: Array<{ board: string; column: string }> = [];
      for (const name of rls.phoneColumns) {
        const col = findColumn(board, name);
        if (!col) {
          problems.push(
            `${where}.phoneColumns: "${name}" is not a column of ${board.name} (have: ${board.columns.map((c) => c.name).join(", ")})`,
          );
        } else {
          found.push({ board: board.name, column: col.name });
        }
      }
      refs.phoneColumns = found;
    }
    for (const k of ["phoneColumn", "emailColumn"] as const) {
      const name = rls[k];
      if (!name) continue;
      const col = findColumn(board, name);
      if (!col) {
        problems.push(
          `${where}.${k}: "${name}" is not a column of ${board.name} (have: ${board.columns.map((c) => c.name).join(", ")})`,
        );
      } else {
        refs[k] = { board: board.name, column: col.name };
      }
    }
  }

  if (mode === "relation") {
    if (!rls.relationColumn) {
      problems.push(
        `${where}: mode "relation" needs relationColumn, the name of the relation column of ${board.name} that points at the row standing for each user`,
      );
      return { problems, refs };
    }
    const rel = findColumn(board, rls.relationColumn);
    if (!rel || rel.type !== "relation") {
      problems.push(
        `${where}.relationColumn: "${rls.relationColumn}" is not a relation column of ${board.name}`,
      );
      return { problems, refs };
    }
    refs.relationColumn = { board: board.name, column: rel.name };
    const first = findBoard(targetOf(rel));
    // A relation column naming no board of the spec is reported by the
    // column checks; nothing more can be resolved from here.
    if (!first) return { problems, refs };
    let identity = first;
    if (rls.viaColumn) {
      const via = findColumn(first, rls.viaColumn);
      if (!via || via.type !== "relation") {
        problems.push(
          `${where}.viaColumn: "${rls.viaColumn}" is not a relation column of ${first.name}, the board relationColumn points to`,
        );
        return { problems, refs };
      }
      refs.viaColumn = { board: first.name, column: via.name };
      const next = findBoard(targetOf(via));
      if (!next) return { problems, refs };
      identity = next;
    }
    for (const k of ["identityPhoneColumn", "identityEmailColumn"] as const) {
      const name = rls[k];
      if (!name) continue;
      const col = findColumn(identity, name);
      if (!col) {
        problems.push(
          `${where}.${k}: "${name}" is not a column of ${identity.name}, the board whose rows stand for the users (have: ${identity.columns.map((c) => c.name).join(", ")})`,
        );
      } else {
        refs[k] = { board: identity.name, column: col.name };
      }
    }
  }
  return { problems, refs };
}

/**
 * Merges a patch into an app's settings the way configure_app_settings
 * promises: plain objects merge key by key at every depth, arrays and scalars
 * replace, and null removes the key. The backend stores whatever `settings`
 * object it is sent, whole, so the merge has to happen on this side.
 */
export function mergeSettings(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const isPlain = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key];
    } else if (isPlain(value)) {
      out[key] = mergeSettings(isPlain(out[key]) ? out[key] : {}, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

// An automation filter: every condition must hold for the actions to run.
const CONDITIONS_SCHEMA = z
  .array(
    z.object({
      field: z
        .string()
        .describe(
          "A column id on this board (from get_board_schema), or status, priority, title",
        ),
      operator: z
        .string()
        .describe(
          "equals, not_equals, contains, not_contains, is_empty, is_not_empty, greater_than, less_than",
        ),
      value: z.any().optional().describe("The value to compare with"),
    }),
  )
  .optional()
  .describe(
    'Run only for rows that match, e.g. [{ field: "<column id>", operator: "equals", value: "New seller" }]',
  );

/**
 * create_cross_board_item reads config.columnValues and nothing else. On 23.9
 * a model wrote { mapping: { source: target } } twice; both automations ran,
 * "succeeded" and copied the title only. Refuse that shape with the right one.
 */
function checkCrossBoardActions(
  actions: Array<{ type: string; config: Record<string, unknown> }>,
): string | null {
  for (const a of actions) {
    if (a.type !== "create_cross_board_item") continue;
    const cfg = a.config || {};
    if (!cfg.targetBoardId) {
      return "create_cross_board_item needs config.targetBoardId (the board to copy into).";
    }
    if ("mapping" in cfg || "fieldMapping" in cfg || "columnMapping" in cfg) {
      return 'create_cross_board_item has no mapping field; it would copy the title only. Use config.columnValues: { "<column id or name on the TARGET board>": "{{<column name on this board>}}" }, one entry per column to copy. get_board_schema of both boards gives the ids and names.';
    }
    const values = cfg.columnValues;
    if (values !== undefined && (typeof values !== "object" || values === null || Array.isArray(values))) {
      return "create_cross_board_item config.columnValues must be an object: { <target column id or name>: <value or {{source column name}}> }.";
    }
  }
  return null;
}

// Shared by the three deploy_frontend inputs: the zip must serve index.html
// at its root. A zip whose only top-level entry is a folder (how most
// exporters and GitHub pack a build) is re-rooted rather than rejected.
// The sum of the declared uncompressed sizes of a zip's entries (a zip bomb guard).
export const MAX_UNCOMPRESSED = 300 * 1024 * 1024;
export const normalizeBundle = (zip: AdmZip): AdmZip => {
  const all = zip.getEntries();
  let uncompressed = 0;
  for (const e of all) {
    const name = e.entryName.replace(/\\/g, "/");
    if (
      name.startsWith("/") ||
      /^[A-Za-z]:/.test(name) ||
      name.split("/").some((seg) => seg === "..")
    ) {
      throw new Error(
        "The zip has an entry with an absolute path or a .. segment, which is not allowed.",
      );
    }
    uncompressed += e.header.size;
  }
  if (uncompressed > MAX_UNCOMPRESSED) {
    throw new Error(
      `The zip unpacks to ${Math.round(uncompressed / 1024 / 1024)}MB, over the ${MAX_UNCOMPRESSED / 1024 / 1024}MB limit.`,
    );
  }
  const entries = all.filter(
    (e) => !e.isDirectory && !e.entryName.startsWith("__MACOSX/"),
  );
  if (entries.some((e) => e.entryName === "index.html")) return zip;
  const tops = new Set(entries.map((e) => e.entryName.split("/")[0]));
  if (tops.size === 1) {
    const [top] = [...tops];
    if (entries.some((e) => e.entryName === `${top}/index.html`)) {
      const out = new AdmZip();
      for (const e of entries)
        out.addFile(e.entryName.slice(top.length + 1), e.getData());
      return out;
    }
  }
  throw new Error(
    "The bundle has no index.html at its root. Pass the build OUTPUT (dist/, build/, out/), not the project source.",
  );
};

export interface RegisterOptions {
  /**
   * True for the hosted HTTP server. Tools that would read the server's own
   * filesystem (deploy_frontend `dir`) are not offered there. Defaults to
   * false: the stdio entry runs on the user's own machine.
   */
  hosted?: boolean;
}

export function registerTools(
  server: McpServer,
  getApi: GetApi,
  onboarding?: OnboardingHooks,
  options: RegisterOptions = {},
): void {
  const hosted = options.hosted === true;
  // Wrap server.tool to inject the per-tool annotations (5-arg overload).
  const tool = (
    name: string,
    description: string,
    schema: Record<string, unknown>,
    cb: (...args: any[]) => any,
  ) => {
    // An empty annotations object is indistinguishable from an empty zod shape
    // to the SDK's overload parser, which then treats it as the callback and the
    // tool dies with "typedHandler is not a function". Only pass real annotations.
    const annotations = ANNOTATIONS[name];
    toolNames.push(name);
    return annotations
      ? server.tool(name, description, schema as any, annotations, cb)
      : server.tool(name, description, schema as any, cb);
  };
  const toolNames: string[] = [];

  // The version travels in serverInfo at initialize, which hosted clients
  // (the claude.ai connector) never show the model, so a user asking "which
  // version is this?" got no answer. This tool is the model's way to see it.
  // Read at call time, so the count covers every tool registered below.
  tool(
    "server_info",
    "Read-only. The version of this TaskLite MCP server, whether it runs hosted (the claude.ai / ChatGPT connector) or locally (npm), and how many tools it offers. Call it when the user asks which version or what this connector is.",
    {},
    async () =>
      ok({
        server: "@tasklite/mcp",
        version: VERSION,
        mode: hosted ? "hosted" : "local",
        tools: toolNames.length,
        changelog: "https://github.com/tasklite-net/tasklite-mcp/blob/main/CHANGELOG.md",
      }),
  );

  const resolveOrg = async (organizationId?: string): Promise<string> => {
    if (organizationId) return organizationId;
    const fallback = await getApi().defaultOrganizationId();
    if (fallback) return fallback;
    // No usable default. Name the candidates here so the model can choose in
    // this same turn instead of spending a round trip on list_organizations.
    const orgs = await getApi().writableOrganizations();
    if (orgs.length === 0) {
      throw new Error(
        `This account has no organization it can write to. Create one at ${getApi().appUrl("/")} or ask an organization admin for access.`,
      );
    }
    const named = orgs.map((o) => `"${o.name}" = ${o.id}`).join("; ");
    throw new Error(
      `This account belongs to ${orgs.length} organizations, so pass organizationId. Candidates: ${named}. If the user did not say which, ask, or pick the one whose name matches the request.`,
    );
  };

  // ── Onboarding (stdio mode only, hosted mode authenticates via OAuth) ────

  if (onboarding) {
    tool(
      "connection_status",
      "Check whether this machine is connected to a TaskLite account. Call this first if any tool fails with an auth error.",
      {},
      async () => {
        if (!onboarding.isConnected()) {
          return ok({
            connected: false,
            next: "New user: call sign_up. Existing user: create a key at TaskLite → Integrations → Connect Claude Code, then pass it to the connect tool.",
          });
        }
        try {
          const orgs = await getApi().request<any[]>("GET", "/organizations");
          return ok({
            connected: true,
            organizations: (orgs || []).map((o: any) => ({
              id: o.id,
              name: o.name,
            })),
            switchAccount:
              "To use a different account, call connect with that account’s tl_ key.",
          });
        } catch (e) {
          return ok({ connected: false, error: (e as Error).message });
        }
      },
    );

    tool(
      "sign_up",
      'Create a brand-new TaskLite account + organization and connect this machine, no website visit needed. A strong random password is generated locally and never shown or stored; for web access the user later uses "forgot password" with this email. Ask the user for email, their name, and a business name before calling.',
      {
        email: z.string().email().describe("Email address"),
        name: z.string().describe("The user's full name"),
        organizationName: z.string().describe("Business/organization name"),
      },
      async ({ email, name, organizationName }) => {
        if (onboarding.isConnected()) {
          throw new Error(
            "Already connected. Call connection_status to see the current account.",
          );
        }
        const password = `Tl1!${randomBytes(24).toString("base64url")}`;
        const apiUrl = envApiUrl();
        const res = await fetch(`${apiUrl}/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email,
            name,
            password,
            organizationName,
            acceptTerms: true,
          }),
        });
        const data: any = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(
            `Sign-up failed (${res.status}): ${JSON.stringify(data?.message ?? data).slice(0, 300)}`,
          );
        }
        const orgId = data.user?.currentOrganizationId;
        const keyRes = await fetch(`${apiUrl}/api-keys`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${data.token}`,
          },
          body: JSON.stringify({ name: "claude-code", organizationId: orgId }),
        });
        const keyData: any = await keyRes.json().catch(() => null);
        if (!keyRes.ok || !keyData?.key) {
          throw new Error(
            `Account created but key creation failed (${keyRes.status}). Create a key at TaskLite → Integrations → Connect Claude Code.`,
          );
        }
        const savedTo = onboarding.save(keyData.key);
        onboarding.activate(new TaskLiteApi(keyData.key));
        return ok({
          connected: true,
          organizationId: orgId,
          credentialsSavedTo: savedTo,
          adminUrl: `${envAppUrl()}/`,
          webAccessNote: `To log into the website later, use "forgot password" with ${email}.`,
        });
      },
    );

    tool(
      "connect",
      'Connect this machine to an existing TaskLite account, or switch to a different one. Takes a personal API key (tl_...) created at TaskLite → Integrations → "Connect Claude Code". Replaces the current connection if there is one, use this to switch user or organization. The switch takes effect immediately; no restart.',
      {
        apiKey: z
          .string()
          .describe("Personal TaskLite API key, starts with tl_"),
      },
      async ({ apiKey }) => {
        const key = apiKey.trim();
        if (!key.startsWith("tl_")) {
          throw new Error(
            'Not a personal API key. Expected a key starting with "tl_" from TaskLite → Integrations → Connect Claude Code. (App keys starting with "tk_" are for calling app endpoints, not for connecting.)',
          );
        }

        // Verify before persisting, so a bad key can never replace a good one.
        const candidate = new TaskLiteApi(key);
        let orgs: any[];
        try {
          orgs =
            (await candidate.request<any[]>("GET", "/organizations")) || [];
        } catch (e) {
          throw new Error(
            `That key was rejected, nothing changed: ${(e as Error).message}`,
          );
        }

        const savedTo = onboarding.save(key);
        onboarding.activate(candidate);

        return ok({
          connected: true,
          organizations: orgs.map((o: any) => ({ id: o.id, name: o.name })),
          defaultOrganizationId: await candidate.defaultOrganizationId(),
          credentialsSavedTo: savedTo,
          ...(envApiKeyOverrides()
            ? {
                warning:
                  "TASKLITE_API_KEY is set in this environment and takes precedence over the saved file. This switch applies to the running server, but the next start will use the env var again, remove it from your MCP server config to make this permanent.",
              }
            : {}),
        });
      },
    );

    tool(
      "login",
      'Connect this machine to an existing TaskLite account with email + password, or switch to a different account. Creates a personal API key named "claude-code" on that account and stores it, so the password is used once and never saved. Replaces the current connection if there is one. Prefer connect when the user already has a tl_ key.',
      {
        email: z.string().email().describe("Email address"),
        password: z
          .string()
          .describe("Used once to mint an API key; never stored"),
      },
      async ({ email, password }) => {
        const apiUrl = envApiUrl();
        const res = await fetch(`${apiUrl}/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        const data: any = await res.json().catch(() => null);

        if (!res.ok) {
          const detail = JSON.stringify(data?.message ?? data).slice(0, 200);
          throw new Error(
            res.status === 429
              ? "Too many login attempts (limit is 5 per minute). Wait a minute and try again."
              : `Login failed (${res.status}): ${detail}. Nothing changed.`,
          );
        }

        if (data?.mfaRequired) {
          throw new Error(
            'This account has two-factor authentication enabled, which this tool cannot complete. Nothing changed. Sign in on the website instead and create a key at TaskLite → Integrations → "Connect Claude Code", then pass it to the connect tool.',
          );
        }

        const orgId = data?.user?.currentOrganizationId;
        const keyRes = await fetch(`${apiUrl}/api-keys`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${data.token}`,
          },
          body: JSON.stringify({ name: "claude-code", organizationId: orgId }),
        });
        const keyData: any = await keyRes.json().catch(() => null);
        if (!keyRes.ok || !keyData?.key) {
          throw new Error(
            `Signed in but key creation failed (${keyRes.status}). Nothing changed. Create a key at TaskLite → Integrations → "Connect Claude Code" and pass it to the connect tool.`,
          );
        }

        const api = new TaskLiteApi(keyData.key);
        const orgs = (
          (await api.request<any[]>("GET", "/organizations")) || []
        ).map((o: any) => ({
          id: o.id,
          name: o.name,
        }));
        const savedTo = onboarding.save(keyData.key);
        onboarding.activate(api);

        return ok({
          connected: true,
          account: {
            id: data.user?.id,
            email: data.user?.email,
            name: data.user?.name,
          },
          organizations: orgs,
          defaultOrganizationId: orgId ?? null,
          credentialsSavedTo: savedTo,
          note: 'A personal API key named "claude-code" was created on this account. Revoke it at TaskLite → Integrations to cut this machine off.',
          ...(envApiKeyOverrides()
            ? {
                warning:
                  "TASKLITE_API_KEY is set in this environment and takes precedence over the saved file. This login applies to the running server, but the next start will use the env var again, remove it from your MCP server config to make this permanent.",
              }
            : {}),
        });
      },
    );

    tool(
      "disconnect",
      "Disconnect this machine from TaskLite by forgetting the stored credential. Use before connecting a different account, or to revoke local access. Does not delete anything in TaskLite itself and does not revoke the key server-side.",
      {},
      async () => {
        const had = onboarding.clear();
        onboarding.activate(null);
        return ok({
          connected: false,
          removedStoredCredential: had,
          credentialsPath,
          next: "Call connect with another tl_ key to sign in as a different user.",
          ...(envApiKeyOverrides()
            ? {
                warning:
                  "TASKLITE_API_KEY is still set in this environment. The running server is disconnected, but the next start will reconnect from that env var, remove it from your MCP server config for a real disconnect.",
              }
            : {}),
        });
      },
    );
  }

  // ── Group A: schema & structure ────────────────────────────────────────────

  tool(
    "list_organizations",
    "List the organizations the authenticated user belongs to. Use the returned id as organizationId in other tools.",
    {},
    async () => ok(await getApi().request("GET", "/organizations")),
  );

  tool(
    "get_email_usage",
    "How much of the monthly email quota an organization has used: emails sent this month, emails waiting in the queue, the plan limit (Free 300, Plus 3000, Pro 20000; null means unlimited), whether the plan allows marketing email, and whether sending is paused for the organization (too many bounces or complaints). Covers email sent by automations, the communications endpoints and app servers (POST /apps/<slug>/api/_email/send).",
    {
      organizationId: z
        .string()
        .optional()
        .describe("Defaults to the credential organization"),
    },
    async ({ organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("GET", `/organizations/${idSeg(orgId)}/email/usage`),
      );
    },
  );

  const WA_BOT_NOT_ENABLED =
    "The WhatsApp answers bot is not available on this server yet.";

  async function waBotCall(run: () => Promise<unknown>) {
    try {
      return ok(await run());
    } catch (e) {
      if (e instanceof TaskLiteApiError && e.status === 404) {
        return { isError: true, content: [{ type: "text" as const, text: WA_BOT_NOT_ENABLED }] };
      }
      throw e;
    }
  }

  tool(
    "get_whatsapp_bot",
    'Read-only. The WhatsApp answers bot of an organization: an AI that answers the business\'s customers on the business\'s OWN WhatsApp number, only from what the owner wrote (about, faq, instructions) and from the rows of the boards chosen for it. It takes no orders or payments, writes nothing to boards, never writes first, and stays quiet for hours after the owner answers from the phone. { available: false } means it is not open for this organization yet: say so, and do not try to build around it. Otherwise: on, ready (on and nothing missing), missing (what is left to do: number, facts, maxMonthlyCostUsd, maxCostPerChatUsd, answers), number, numbers, timezone, the texts, boards, both spending caps, spentThisMonthUsd, and answersLeft (null while answers are not sold here; when it is 0 the owner buys a pack at connectUrl). When missing has "number", a PERSON connects it: give them connectUrl and tell them to choose "I have WhatsApp Business on my phone" and scan the QR from the phone. No tool can do that, and never ask for a WhatsApp or Meta token. Owner or admin of the organization.',
    {
      organizationId: z
        .string()
        .optional()
        .describe("Defaults to the credential organization"),
    },
    async ({ organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return waBotCall(() =>
        getApi().request("GET", `/organizations/${idSeg(orgId)}/whatsapp-bot`),
      );
    },
  );

  tool(
    "configure_whatsapp_bot",
    'Set up, turn on or turn off the WhatsApp answers bot (see get_whatsapp_bot, and call it first). Only the fields you pass change; returns the new state. on: true makes an AI answer REAL customers on the business\'s real number from that moment: only on the owner\'s explicit request, after they approved the texts and the boards. It is refused, with the list of what is missing, until there is a connected number, something to answer from and both spending caps; everything else can be set before the number is connected. While it is on, incoming messages on that number go only to this bot: they stop reaching app boards, the lead agent and lead intake, so if the business uses any of those on the number, tell the owner first. boardIds is the WHOLE list of boards the bot reads, and any customer who asks may be told anything in their visible columns: choose boards such as a menu, prices, opening hours or questions and answers, never one with customers, orders, phones or anything private; when in doubt make a separate board of public facts. A row whose Active checkbox is off is not used. Texts are the owner\'s facts: write what they told you and never invent a price, an hour or a policy. These settings belong to this bot alone; the settings of the lead agent are not touched. Owner or admin of the organization.',
    {
      on: z.boolean().optional().describe("true: answer customers from now on. false: stop, on every number unless connectionId is given; the settings stay"),
      about: z.string().max(4000).optional().describe("What the business is, address, hours, delivery"),
      faq: z.string().max(12000).optional().describe("Questions and the owner's answers, as plain text"),
      instructions: z.string().max(4000).optional().describe("How to answer: tone, what to hand to a person, what not to discuss"),
      boardIds: z
        .array(z.string())
        .max(10)
        .optional()
        .describe("The whole list of boards to answer from; [] for none. Public facts only"),
      timezone: z.string().max(64).optional().describe("IANA zone of the business, e.g. Europe/Budapest. Default Asia/Jerusalem"),
      maxMonthlyCostUsd: z.number().min(1).max(100).optional().describe("The most the bot's AI may cost in a month, USD. At the cap it goes quiet"),
      maxCostPerChatUsd: z.number().min(0.5).max(5).optional().describe("The most one customer's chat may cost, USD. 0.5 is a good start"),
      connectionId: z.string().optional().describe("Which number, only when get_whatsapp_bot lists several"),
      organizationId: z
        .string()
        .optional()
        .describe("Defaults to the credential organization"),
    },
    async ({
      organizationId,
      ...change
    }: {
      organizationId?: string;
      [key: string]: unknown;
    }) => {
      const body = Object.fromEntries(
        Object.entries(change).filter(([, v]) => v !== undefined),
      );
      if (!Object.keys(body).some((k) => k !== "connectionId")) {
        throw new Error("Nothing to change: pass at least one setting, or read the state with get_whatsapp_bot.");
      }
      const orgId = await resolveOrg(organizationId);
      return waBotCall(() =>
        getApi().request("PATCH", `/organizations/${idSeg(orgId)}/whatsapp-bot`, body),
      );
    },
  );

  tool(
    "configure_external_access",
    'Read or change how EXTERNAL users (people who sign up to your app through TaskLite auth) get into an organization. This policy governs sign-up by email and password and by Google. Sign-in by a phone code (POST /auth/otp/send, then /auth/otp/verify) obeys only "invite": under "closed", "approval" and "open" any phone that verifies a code becomes an external member of the organization, who reaches nothing until an endpoint\'s row-level security or the app\'s access list (add_app_user) gives them something; under "invite" a new phone needs an invite code or an add_app_user grant. The two ways in that obey the whole policy: email and password (POST /auth/register-external with this organizationId, then POST /auth/login), or Google (POST /auth/google-external with a Google ID token and this organizationId). Either way the answer carries a token the app sends as Authorization: Bearer on every App API call. registrationPolicy: "open", in at once; "approval", an organization admin approves each signup (TaskLite mails the admins on every signup, and the person once approved; unapproved users are never billed); "invite", a new person gets in only with an invite code (create_app_invite, or a code a user of the app minted on a relation endpoint with allowInvites): the app sends it as inviteCode with POST /auth/otp/verify, /auth/register-external or /auth/google-external, a sign-up without one is refused with 403 INVITE_REQUIRED and a bad code with 403 INVITE_INVALID, while people who are already members keep signing in as before; "closed" (the default), self-signup refused, external users are created by an admin. Under every policy a valid invite code admits its holder as if the organization were open, so "invite" is the policy for an app where people join only through someone who invited them (a coach inviting trainees). appLoginUrl: the page of YOUR app where these users log in, it becomes the "Log in" button in the approval email, so set it whenever you deploy an app that uses this flow; pass "" to clear. Call with no changes to just read the current settings. Requires organization admin.',
    {
      organizationId: z
        .string()
        .optional()
        .describe("Defaults to the credential organization"),
      registrationPolicy: z
        .enum(["closed", "approval", "open", "invite"])
        .optional()
        .describe(
          "How external sign-ups are admitted: open, approval, invite (only with an invite code) or closed",
        ),
      appLoginUrl: z
        .string()
        .optional()
        .describe(
          'https URL of your app\'s login page for external users; "" clears it',
        ),
    },
    async ({ organizationId, registrationPolicy, appLoginUrl }) => {
      const orgId = await resolveOrg(organizationId);
      const settings: Record<string, unknown> = {};
      if (registrationPolicy !== undefined)
        settings.externalRegistrationPolicy = registrationPolicy;
      if (appLoginUrl !== undefined) {
        const value = appLoginUrl.trim();
        if (value && !/^https?:\/\/\S+$/i.test(value)) {
          throw new Error(
            "appLoginUrl must be an absolute http(s) URL, e.g. https://app.example.com/login",
          );
        }
        settings.externalAppUrl = value;
      }
      const org =
        Object.keys(settings).length > 0
          ? await getApi().request<any>("PATCH", `/organizations/${idSeg(orgId)}`, {
              settings,
            })
          : await getApi().request<any>("GET", `/organizations/${idSeg(orgId)}`);
      const current = (org && org.settings) || {};
      return ok({
        organizationId: orgId,
        registrationPolicy: current.externalRegistrationPolicy || "closed",
        appLoginUrl: current.externalAppUrl || null,
        approvalsUrl: `${envAppUrl()}/organization/settings`,
        signupEndpoint: `${envApiUrl()}/auth/register-external`,
        loginEndpoint: `${envApiUrl()}/auth/login`,
        note:
          (current.externalRegistrationPolicy || "closed") === "approval"
            ? "Each signup waits for an admin; admins are emailed with a link to approvalsUrl, and the user is emailed (with appLoginUrl as the button) once approved."
            : (current.externalRegistrationPolicy || "closed") === "open"
              ? "Signups are active immediately."
              : (current.externalRegistrationPolicy || "closed") === "invite"
                ? "A new person gets in only with an invite code, sent as inviteCode with the sign-up call (403 INVITE_REQUIRED without one). Mint codes with create_app_invite."
                : "Self-signup is refused; external users are created by an admin. A valid invite code still admits its holder.",
      });
    },
  );

  tool(
    "list_projects",
    "List projects in an organization. The API returns 50 per page, an organization with more than that needs page 2 and beyond, so check the returned total before assuming a project does not exist.",
    {
      organizationId: z
        .string()
        .optional()
        .describe("Defaults to the credential organization"),
      page: z.number().optional().describe("1-based; defaults to 1"),
      limit: z.number().optional().describe("Defaults to 50"),
    },
    async ({ organizationId, page, limit }) => {
      const orgId = await resolveOrg(organizationId);
      const qs = new URLSearchParams();
      if (page) qs.set("page", String(page));
      if (limit) qs.set("limit", String(limit));
      const suffix = qs.toString() ? `?${qs}` : "";
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/projects${suffix}`,
        ),
      );
    },
  );

  tool(
    "list_boards",
    "List the boards inside a project, id, name, description. Every other board tool needs a boardId, and this is the only way to discover one without being handed a URL.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      page: z.number().optional().describe("1-based; defaults to 1"),
      limit: z.number().optional().describe("Defaults to 50"),
    },
    async ({ projectId, page, limit }) => {
      const qs = new URLSearchParams();
      if (page) qs.set("page", String(page));
      if (limit) qs.set("limit", String(limit));
      const suffix = qs.toString() ? `?${qs}` : "";
      return ok(
        await getApi().request("GET", `/projects/${idSeg(projectId)}/boards${suffix}`),
      );
    },
  );

  tool(
    "create_project",
    "Create a project (a business process container). Boards with data live inside projects.",
    {
      name: z.string().describe("Human-readable name"),
      description: z.string().optional().describe("Free-text description"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ name, description, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      const project = await getApi().request<any>(
        "POST",
        `/organizations/${idSeg(orgId)}/projects`,
        {
          name,
          organizationId: orgId,
          ...(description ? { description } : {}),
        },
      );
      return ok({
        project,
        adminUrl: getApi().appUrl(`/projects/${project.id}`),
      });
    },
  );

  tool(
    "create_board",
    'Create a board (a data table) inside a project. Add typed columns with create_column afterwards. kind: "tasks" (default) also gives the board the built-in task columns, status, priority, assignee, due date, tags, for work people track; "data" creates a plain table with only the columns you add, for records such as customers, products or orders (requires a TaskLite server from 2026-09-06; older servers ignore kind).',
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      name: z.string().describe("Human-readable name"),
      description: z.string().optional().describe("Free-text description"),
      kind: z
        .enum(["tasks", "data"])
        .optional()
        .describe(
          '"tasks": with the built-in task columns (status, priority, assignee, due date, tags). "data": only the columns you add. Default tasks.',
        ),
    },
    async ({ projectId, name, description, kind }) => {
      const board = await getApi().request<any>(
        "POST",
        `/projects/${idSeg(projectId)}/boards`,
        {
          name,
          projectId,
          ...(description ? { description } : {}),
          ...(kind ? { kind } : {}),
        },
      );
      return ok({
        board,
        adminUrl: getApi().appUrl(`/projects/${idSeg(projectId)}/boards/${board.id}`),
      });
    },
  );

  tool(
    "create_column",
    "Add a typed column to a board. Valid types: text, rich_text, number, status, date, datetime, duration, people, checkbox, dropdown, label, priority, link, email, phone, relation, lookup, rollup, formula, rating, currency, file. Choose by meaning, date for dates, phone for phones, number/currency for amounts, dropdown/status (with settings.options as an array of labels) for closed choices; text is for free text only. An obvious name/type mismatch is rejected with the suggested type; pass force:true to override. Rules go in settings.validation: { unique, min, max, minLength, maxLength, pattern, patternMessage }, enforced on every write (UI, MCP, App API). Closed choices (dropdown/status) reject values outside settings.options unless settings.allowCustom is true. Sensitive identifiers (an Israeli ID number, a passport or account number) go in a sealed text column: settings.sealed: { normalize: \"il_id\" | \"digits\" | \"text\" }, usually with settings.validation.unique. The App API then stores only a keyed server-side fingerprint (hmac:v1:<hex>, under a secret key of the organization that never reaches the browser) and returns that on read; the page sends the plain value and must not hash it itself. A GET with filter[field]=<plain value> (eq, ne, in, empty) finds the row, a duplicate POST is refused with VALUE_NOT_UNIQUE, an invalid ID with INVALID_IL_ID. Every other write path (set_cell, create_item, the UI) refuses a plain value there (SEALED_COLUMN), and a column that already holds plain values cannot be sealed: create a new one. Formula column: settings.formula, e.g. { formula: \"{Unit price} * {Qty}\" }. Columns of the same row are written {Column Name} or {column-id} (a } inside a name is \}; with two columns of one name use the id). Operators: + - * / %, brackets, comparison = != <> < <= >= , logic AND OR NOT; numbers, text in \"double\" or 'single' quotes, TRUE and FALSE (a true/false result is 1 / 0). Functions (not case sensitive): IF(cond, a, b), MIN, MAX, SUM, ROUND(x, digits), CEIL(x, step), FLOOR(x, step), ABS, COALESCE or IFBLANK, CONCAT, AND, OR, NOT. A blank cell counts as 0 in arithmetic; lookup and rollup columns can be read, and a lookup with several values must go through SUM, MIN, MAX or COALESCE. A formula that does not parse, names an unknown column or reads itself is refused with 400. Nothing is stored: the value is computed on the server each time the row is read ({ value, computed: true }, or error text in `error` when it cannot be computed). Through the App API a formula's value is returned only if every column it reads is exposed on the same endpoint (readOnly is fine) and visible to the caller, otherwise it is null. Writes to formula, lookup and rollup columns are ignored. Rollup column: settings { relationColumnId, aggregation: \"count_rows\" } counts the linked rows that are not deleted or archived; the server computes it, no rollupColumnId is needed, it is read-only through the App API (writes ignored), and automation conditions read the live value (e.g. greater_than 0). The relation column can be on the child board pointing at the parent, or on the parent itself.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      name: z.string().describe("Human-readable name"),
      type: z
        .string()
        .describe(
          "Action type: http_request, send_notification, send_email, send_whatsapp, change_status, set_column_value, create_cross_board_item, send_webhook or delay",
        ),
      settings: z
        .record(z.any())
        .optional()
        .describe(
          'Type-specific settings. For dropdown/status/priority: options, either as labels ["A","B"] or as full objects [{value,label,color}], labels are expanded server-side, and colors are assigned if you do not supply them. For a sealed text column (ID numbers): { sealed: { normalize: "il_id" }, validation: { unique: true } }.',
        ),
      isRequired: z
        .boolean()
        .optional()
        .describe("Require a non-blank value on every App API create"),
      force: z
        .boolean()
        .optional()
        .describe(
          "Create the column even when the name suggests a different type",
        ),
    },
    async ({ projectId, boardId, name, type, settings, isRequired, force }) => {
      // The corrective loop: a model asking for text where the name announces
      // a date/phone/price gets the mismatch back as a tool result and fixes
      // itself on the very next call, instructions alone are advisory, this
      // is enforcement. (A real user built 110 rows with "Install Date" as
      // text; every calendar view and reminder was dead on arrival.)
      if (!force) {
        const objection = columnTypeObjection(name, type, settings);
        if (objection) return ok({ created: false, ...objection });
      }
      const column = await getApi().request<any>(
        "POST",
        `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/columns`,
        {
          name,
          type,
          ...(settings ? { settings } : {}),
          ...(isRequired !== undefined ? { isRequired } : {}),
        },
      );
      return ok(column);
    },
  );

  tool(
    "get_board_schema",
    "Get a board with its full column schema (ids, names, types, settings). Call this before creating items with cells.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
    },
    async ({ projectId, boardId }) => {
      const [board, columns] = await Promise.all([
        getApi().request("GET", `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}`),
        getApi().request(
          "GET",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/columns`,
        ),
      ]);
      return ok({ board, columns });
    },
  );

  // ── Group B: data ──────────────────────────────────────────────────────────

  tool(
    "update_board",
    "Rename a board or change its description. Structure (columns) is changed with update_column / delete_column / reorder_columns.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      name: z.string().optional().describe("Human-readable name"),
      description: z.string().optional().describe("Free-text description"),
    },
    async ({ projectId, boardId, ...rest }) => {
      const body = Object.fromEntries(
        Object.entries(rest).filter(([, v]) => v !== undefined),
      );
      return ok(
        await getApi().request(
          "PATCH",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}`,
          body,
        ),
      );
    },
  );

  tool(
    "delete_board",
    "Delete a board with every item on it. Destructive and not undoable, confirm with the user first, and prefer delete_column when only part of the model is wrong.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
    },
    async ({ projectId, boardId }) => {
      await getApi().request(
        "DELETE",
        `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}`,
      );
      return ok({ deleted: true, boardId });
    },
  );

  tool(
    "delete_project",
    "Delete a project with every board, column and row inside it. Destructive: confirm with the user first, and name the project in the confirmation. The project goes to the organization recycle bin, so it can be restored from the admin until it is emptied.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      projectId,
      organizationId,
    }: {
      projectId: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      await getApi().request(
        "DELETE",
        `/organizations/${idSeg(orgId)}/projects/${idSeg(projectId)}`,
      );
      return ok({
        deleted: true,
        projectId,
        note: "In the recycle bin. An organization admin can restore it, or empty the bin to remove it for good.",
      });
    },
  );

  tool(
    "update_column",
    "Change a column after the fact: rename it, change its type (e.g. number -> currency), replace settings (dropdown options), or set isRequired / isHidden. A type change converts existing values (number↔currency, text→number/date/checkbox, anything→text) and clears the ones that cannot convert; the response carries conversion: { converted, cleared }. settings.validation rules apply here too. A rollup column can use settings { relationColumnId, aggregation: \"count_rows\" } (see create_column).",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      columnId: z.string().describe("Column id (from get_board_schema)"),
      name: z.string().optional().describe("Human-readable name"),
      type: z
        .string()
        .optional()
        .describe("New column type (same list as create_column)"),
      settings: z
        .record(z.unknown())
        .optional()
        .describe(
          "Replaces the column settings, e.g. { options: [...] } for dropdown/status. A sealed column stays sealed unless the new settings say sealed: false; normalize cannot change once it holds values. A formula column takes settings.formula (syntax and rules in create_column), e.g. { formula: \"{Unit price} * {Qty}\" }; renaming or deleting a column a formula reads is allowed and the answer lists the affected formulas in formulaWarnings.",
        ),
      isRequired: z
        .boolean()
        .optional()
        .describe("Require a non-blank value on every App API create"),
      isHidden: z
        .boolean()
        .optional()
        .describe("Hide the column in the TaskLite UI"),
      description: z.string().optional().describe("Free-text description"),
      force: z.boolean().optional().describe("Skip the name/type sanity check"),
    },
    async ({ projectId, boardId, columnId, force, ...rest }) => {
      const body = Object.fromEntries(
        Object.entries(rest).filter(([, v]) => v !== undefined),
      );
      if (!force && (body.type || body.name)) {
        // Sanity-check the resulting name/type pair the same way create_column does.
        const cols = await getApi().request<any>(
          "GET",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/columns`,
        );
        const list: any[] = Array.isArray(cols)
          ? cols
          : (cols?.items ?? cols?.data ?? []);
        const current = list.find((c) => c.id === columnId);
        const name = (body.name as string | undefined) ?? current?.name;
        const type = (body.type as string | undefined) ?? current?.type;
        if (name && type) {
          const hint = columnTypeObjection(
            name,
            type,
            body.settings ?? current?.settings,
          );
          if (hint) return ok(hint);
        }
      }
      return ok(
        await getApi().request(
          "PATCH",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/columns/${idSeg(columnId)}`,
          body,
        ),
      );
    },
  );

  tool(
    "delete_column",
    "Delete a column and every value stored in it. Destructive, confirm with the user first. Use update_column when the column is right but its name, type or options are wrong.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      columnId: z.string().describe("Column id (from get_board_schema)"),
    },
    async ({ projectId, boardId, columnId }) => {
      await getApi().request(
        "DELETE",
        `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/columns/${idSeg(columnId)}`,
      );
      return ok({ deleted: true, columnId });
    },
  );

  tool(
    "reorder_columns",
    "Set the display order of a board's columns. Pass every column id in the wanted order (get_board_schema lists them).",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      columnIds: z
        .array(z.string())
        .min(1)
        .describe("Column ids in the new order (every column of the board)"),
    },
    async ({ projectId, boardId, columnIds }) => {
      return ok(
        await getApi().request(
          "PUT",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/columns/reorder`,
          { columnIds },
        ),
      );
    },
  );

  tool(
    "export_project",
    "The whole project as JSON, boards, columns with settings, items with their cells keyed by column id. For migrations, backups and reading a system back. Items are capped per board for the model's sake; the REST endpoint GET /organizations/{orgId}/projects/{projectId}/export.json returns everything.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      organizationId: z
        .string()
        .optional()
        .describe("Defaults to the credential organization"),
      maxItemsPerBoard: z
        .number()
        .int()
        .positive()
        .max(2000)
        .optional()
        .describe("Default 200"),
    },
    async ({ projectId, organizationId, maxItemsPerBoard }) => {
      const orgId = await resolveOrg(organizationId);
      const data = await getApi().request<any>(
        "GET",
        `/organizations/${idSeg(orgId)}/projects/${idSeg(projectId)}/export.json`,
      );
      const cap = maxItemsPerBoard ?? 200;
      let truncated = false;
      for (const b of data?.boards ?? []) {
        if (Array.isArray(b.items) && b.items.length > cap) {
          b.items = b.items.slice(0, cap);
          b.truncated = true;
          truncated = true;
        }
      }
      return ok({
        ...data,
        ...(truncated
          ? {
              note: `Some boards were cut to ${cap} items; the REST endpoint returns them all.`,
            }
          : {}),
      });
    },
  );

  tool(
    "query_items",
    "List items (rows) of a board, including their cell values. Returns all items unless limit/page are given (the API defaults to 50 per page when unpaged, so the tool pages through and concatenates). Narrow the result with search, status, priority and sort instead of fetching everything. This is the admin view; the REST endpoints of a published app take a fuller grammar, filter[column][gte], relation filters, per-field search, see get_app_spec.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      search: z
        .string()
        .optional()
        .describe("Free text; matches the row title and its text cells"),
      status: z
        .string()
        .optional()
        .describe(
          'Only rows whose status is one of these, comma separated. Matched against the board\'s status column by option value or label, case-insensitive: "todo,in_progress" on a task board, "Received,In Repair" on a data board whose status column lists those (get_board_schema shows the options). Needs a status column. A board with none (no column of type status) gets an error that lists its dropdown columns, instead of unfiltered rows. A board whose status is a dropdown named status/סטטוס/מצב is filtered here on that dropdown, after fetching, so an explicit limit can give a page with fewer rows (the answer says so)',
        ),
      excludeStatus: z
        .string()
        .optional()
        .describe(
          'Only rows whose status is NOT one of these, comma separated, resolved like status. The way to ask for everything that is not done: excludeStatus "done" (task board) or "Completed" (a data board with that option). Rows with no status at all are kept. A board without a status column is handled as for status: an error, or a filter here on a dropdown named status/סטטוס/מצב',
        ),
      priority: z
        .string()
        .optional()
        .describe(
          "Only rows with one of these priorities, comma separated (task boards only)",
        ),
      sort: z
        .string()
        .optional()
        .describe(
          'Sort by title, createdAt, updatedAt or status; prefix with "-" for descending, e.g. "-createdAt" for newest first. Anything else keeps the board order',
        ),
      archived: z
        .enum(["active", "archived", "all"])
        .optional()
        .describe("Which rows to include. Default active"),
      limit: z
        .number()
        .int()
        .positive()
        .max(500)
        .optional()
        .describe("Page size; omit to fetch all items"),
      page: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("1-based page, only with limit"),
    },
    async ({
      projectId,
      boardId,
      search,
      status,
      excludeStatus,
      priority,
      sort,
      archived,
      limit,
      page,
    }: {
      projectId: string;
      boardId: string;
      search?: string;
      status?: string;
      excludeStatus?: string;
      priority?: string;
      sort?: string;
      archived?: string;
      limit?: number;
      page?: number;
    }) => {
      const base = `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/items`;
      const filters = new URLSearchParams();
      // A row of a data board is a record, not a task: the App API already
      // omits the built-in task fields for those boards, and this tool now
      // matches it instead of returning status, priority and the rest of the
      // task machinery on a customer or an invoice.
      let plain = false;
      let board: any = null;
      try {
        board = await getApi().request<any>(
          "GET",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}`,
        );
        plain = board?.metadata?.kind === "data";
      } catch {
        // Cannot read the board: return the rows unchanged rather than fail.
      }
      // "status" means the board's status column, and the backend finds that
      // among the columns of type status only. On a board without one the
      // filter would quietly hit a hidden task field and return every row (or
      // none), so look at the columns first, but only when a status filter or
      // a status sort is asked for: from the board answer when it carries
      // them, else with one extra request.
      const sortsByStatus = sort ? sort.replace(/^-/, "") === "status" : false;
      let boardColumns: any[] | null = null;
      if (status || excludeStatus || sortsByStatus) {
        if (Array.isArray(board?.columns) && board.columns.length) {
          boardColumns = board.columns;
        } else {
          try {
            boardColumns = columnsOf(
              await getApi().request(
                "GET",
                `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/columns`,
              ),
            );
          } catch {
            // Cannot read the columns: leave the filter to the server as before.
          }
        }
      }
      const statusKind = boardColumns ? statusColumnKind(boardColumns) : null;
      if (statusKind?.kind === "none") {
        const dropdowns = boardColumns!
          .filter((c) => c?.type === "dropdown")
          .map((c) => `"${c.name}" (id ${c.id})`);
        throw new Error(
          `This board has no status column, so the ${
            status || excludeStatus ? "status filter" : "status sort"
          } would not act on anything real. A status column is a column of type "status" (create_column with type:"status" and settings.options). ` +
            (dropdowns.length
              ? `Dropdown columns on this board: ${dropdowns.join(", ")}. Query without status and filter the rows yourself, or use search.`
              : "This board has no dropdown columns either.") +
            " Nothing was fetched.",
        );
      }
      // A dropdown standing in for the status: the backend filters real status
      // columns only (today it reads a hidden task field), so the rows are
      // filtered here on that dropdown's cell. excludeStatus still goes to the
      // server, where it is harmless; status does not, because a server that
      // cannot see the column answers it with no rows at all.
      const dropdownStatus =
        statusKind?.kind === "dropdown" && (status || excludeStatus)
          ? statusKind.column
          : null;
      const keepStatus = (row: unknown): boolean => {
        if (!dropdownStatus) return true;
        const have = cellText(
          itemCellValue(row, dropdownStatus.id),
        ).toLowerCase();
        if (status && !statusWanted(status, dropdownStatus).has(have))
          return false;
        if (
          excludeStatus &&
          have &&
          statusWanted(excludeStatus, dropdownStatus).has(have)
        )
          return false;
        return true;
      };
      if (search) filters.set("search", search);
      if (status && !dropdownStatus) filters.set("status", status);
      if (excludeStatus) filters.set("excludeStatus", excludeStatus);
      if (priority) filters.set("priority", priority);
      if (archived) filters.set("archiveFilter", archived);
      if (sort) {
        const desc = sort.startsWith("-");
        filters.set("sortField", desc ? sort.slice(1) : sort);
        filters.set("sortDirection", desc ? "DESC" : "ASC");
      }
      const extra = filters.toString();
      const TASK_FIELDS = [
        "status",
        "priority",
        "dueDate",
        "startDate",
        "assignedTo",
        "tags",
        "isCompleted",
        "completedAt",
        "subtaskProgress",
        "isTimerActive",
        "timerStartedAt",
        "totalTimeSpent",
        "isRecurring",
        "recurrencePattern",
        "recurrenceEndDate",
        "parentId",
        "aiGenerated",
        "livingTaskStatus",
        "estimatedHours",
        "actualHours",
      ] as const;
      const strip = (row: unknown): unknown => {
        if (!plain || !row || typeof row !== "object") return row;
        const out = { ...(row as Record<string, unknown>) };
        for (const f of TASK_FIELDS) delete out[f];
        return out;
      };
      const stripAll = (res: unknown): unknown => {
        if (!plain) return res;
        if (Array.isArray(res)) return res.map(strip);
        const o = res as { items?: unknown[]; data?: unknown[] } | null;
        if (o && Array.isArray(o.items))
          return { ...o, items: o.items.map(strip) };
        if (o && Array.isArray(o.data))
          return { ...o, data: o.data.map(strip) };
        return res;
      };
      if (limit) {
        const qs = new URLSearchParams({ limit: String(limit) });
        if (page) qs.set("page", String(page));
        const url = `${base}?${qs.toString()}${extra ? `&${extra}` : ""}`;
        const res = await getApi().request("GET", url);
        if (!dropdownStatus) return ok(stripAll(res));
        const note = `The status filter was applied here, on the "${dropdownStatus.name}" dropdown, after the page was fetched (this board has no column of type status). This page can hold fewer than ${limit} rows, and meta counts the unfiltered query. Keep paging until a page comes back empty.`;
        const holder: Record<string, unknown> = Array.isArray(res)
          ? { items: res }
          : { ...(res as Record<string, unknown>) };
        const key = !Array.isArray(holder.items) && Array.isArray(holder.data)
          ? "data"
          : "items";
        holder[key] = ((holder[key] as unknown[]) ?? []).filter(keepStatus);
        return ok(stripAll({ ...holder, note }));
      }
      // No explicit paging: fetch everything in 200-item pages and concatenate.
      const all: unknown[] = [];
      for (let p = 1; p <= 50; p++) {
        const res = await getApi().request(
          "GET",
          `${base}?limit=200&page=${p}${extra ? `&${extra}` : ""}`,
        );
        const batch = Array.isArray(res)
          ? res
          : ((res as { items?: unknown[]; data?: unknown[] })?.items ??
            (res as { data?: unknown[] })?.data ??
            []);
        all.push(...batch.filter(keepStatus));
        if (batch.length < 200) break;
      }
      return ok(plain ? all.map(strip) : all);
    },
  );

  tool(
    "create_item",
    "Create an item (row) with all of its data in one call. cells maps columnId -> value (use get_board_schema for column ids); every cell is saved with the row. Use set_cell only for later edits.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      title: z.string().describe("Item title, shown as the row name"),
      description: z.string().optional().describe("Free-text description"),
      status: z
        .string()
        .optional()
        .describe(
          "Task status of the row on a task board: todo, in_progress, review or done. Refused on a data board, where it would only write a hidden task field: set that board's status column with cells (create_item) or set_cell (update_item) instead",
        ),
      priority: z
        .string()
        .optional()
        .describe("Priority: low, medium, high or urgent"),
      dueDate: z.string().optional().describe("ISO date"),
      tags: z
        .array(z.string())
        .optional()
        .describe("Tags as an array of strings"),
      cells: z
        .record(z.any())
        .optional()
        .describe(
          'Cell values keyed by column id: { "<columnId>": value }. Scalars, { amount, currency } for currency, { relatedItemIds: [...] } for relations',
        ),
    },
    async ({ projectId, boardId, ...body }) => {
      if (body.status)
        await refuseStatusOnDataBoard(getApi(), projectId, boardId);
      return ok(
        await getApi().request(
          "POST",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/items`,
          body,
        ),
      );
    },
  );

  tool(
    "update_item",
    "Update item fields (title, description, status, priority, dueDate, tags). On a data board the task fields (status, priority, dueDate, tags) are hidden: its columns, status included, are set with set_cell.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      itemId: z.string().describe("Item (row) id"),
      title: z
        .string()
        .optional()
        .describe("Item title, shown as the row name"),
      description: z.string().optional().describe("Free-text description"),
      status: z
        .string()
        .optional()
        .describe(
          "Task status of the row on a task board: todo, in_progress, review or done. Refused on a data board, where it would only write a hidden task field: set that board's status column with cells (create_item) or set_cell (update_item) instead",
        ),
      priority: z
        .string()
        .optional()
        .describe("Priority: low, medium, high or urgent"),
      dueDate: z
        .string()
        .optional()
        .describe("Due date, ISO 8601 (YYYY-MM-DD or full timestamp)"),
      tags: z
        .array(z.string())
        .optional()
        .describe("Tags as an array of strings"),
    },
    async ({ projectId, boardId, itemId, ...body }) => {
      if (body.status)
        await refuseStatusOnDataBoard(getApi(), projectId, boardId);
      return ok(
        await getApi().request(
          "PATCH",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/items/${idSeg(itemId)}`,
          body,
        ),
      );
    },
  );

  tool(
    "set_cell",
    "Set a single cell value on an item by columnId.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      itemId: z.string().describe("Item (row) id"),
      columnId: z.string().describe("Column id (from get_board_schema)"),
      value: z
        .union([
          z.string(),
          z.number(),
          z.boolean(),
          z.null(),
          z.array(z.unknown()),
          z.record(z.unknown()),
        ])
        .describe("The new cell value; shape depends on the column type"),
    },
    async ({ projectId, boardId, itemId, columnId, value }) =>
      ok(
        await getApi().request(
          "PUT",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/items/${idSeg(itemId)}/cells/by-column/${idSeg(columnId)}`,
          { value },
        ),
      ),
  );

  tool(
    "get_cells",
    "Read cells of one item from the database (not a cache): one current value per column, the value set_cells_if_unchanged compares. Use it to decide a conditional write, and pass each value back as `expected` exactly as it came.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      itemId: z.string().describe("Item (row) id"),
      columnIds: z
        .array(z.string())
        .optional()
        .describe("Only these columns (default: every cell of the item)"),
    },
    async ({ projectId, boardId, itemId, columnIds }) => {
      const rows = await getApi().request<
        Array<{ columnId?: string | null; value?: unknown }>
      >("GET", `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/items/${idSeg(itemId)}/cells`);
      const want = columnIds?.length
        ? new Set(columnIds.map((c: string) => c.toLowerCase()))
        : null;
      const cells = (Array.isArray(rows) ? rows : [])
        .filter((r) => r.columnId && (!want || want.has(r.columnId.toLowerCase())))
        .map((r) => ({ columnId: r.columnId, value: r.value ?? null }));
      // A column asked for and not stored is empty, the way the conditional
      // write reads it (expected null).
      if (want) {
        const have = new Set(cells.map((c) => String(c.columnId).toLowerCase()));
        for (const c of columnIds!)
          if (!have.has(c.toLowerCase())) cells.push({ columnId: c.toLowerCase(), value: null });
      }
      return ok({ cells });
    },
  );

  const cellValue = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.unknown()),
    z.record(z.unknown()),
  ]);
  tool(
    "set_cells_if_unchanged",
    "Compare-and-set on cells of one item, all or none. Each cell carries the value you read (`expected`, null = empty) and the value to write. If any cell no longer holds its `expected`, nothing is written and the answer is an error with code CELL_CONFLICT and `conflicts` [{columnId, current}]: read again (use `current`), decide again, and never resend the same call. CELL_BUSY (the row is being written) also writes nothing: read again, then retry. Plain columns only (not relation, file, lookup, rollup, formula, button or system columns). Use set_cell for a write that needs no precondition.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      itemId: z.string().describe("Item (row) id"),
      cells: z
        .array(
          z.object({
            columnId: z.string().describe("Column id (from get_board_schema)"),
            value: cellValue.describe("The value to write; null clears the cell"),
            expected: cellValue.describe(
              "The value you read, exactly as it came back (null = empty or missing)",
            ),
          }),
        )
        .min(1)
        .max(50)
        .describe("1 to 50 cells of this item, each column once"),
    },
    async ({ projectId, boardId, itemId, cells }) => {
      try {
        return ok(
          await getApi().request(
            "PUT",
            `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/items/${idSeg(itemId)}/cells/conditional`,
            { cells },
          ),
        );
      } catch (e) {
        // The refusal goes back whole (code, conflicts): the caller decides
        // from it. A plain Error would keep only the message.
        if (
          e instanceof TaskLiteApiError &&
          (e.status === 409 || e.status === 503) &&
          e.body &&
          typeof e.body === "object"
        ) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  sanitizeUsersDeep({ status: e.status, ...(e.body as object) }),
                  null,
                  2,
                ),
              },
            ],
          };
        }
        throw e;
      }
    },
  );

  tool(
    "delete_item",
    "Delete an item. Destructive, confirm with the user before calling.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      itemId: z.string().describe("Item id (from query_items / create_item)"),
    },
    async ({ projectId, boardId, itemId }) =>
      ok(
        await getApi().request(
          "DELETE",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/items/${idSeg(itemId)}`,
        ),
      ),
  );

  // ── Group B2: comments (the item's correspondence thread) ──────────────────

  tool(
    "list_comments",
    "List the comments (the correspondence thread) on an item, oldest first. Each comment includes its author and any @mentions. Needs projectId and itemId (get itemId from query_items).",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      itemId: z.string().describe("Item (row) id"),
      page: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("1-based page, default 1"),
      limit: z
        .number()
        .int()
        .positive()
        .max(100)
        .optional()
        .describe("Page size, default 20"),
    },
    async ({ projectId, itemId, page, limit }) => {
      const qs = new URLSearchParams();
      if (page) qs.set("page", String(page));
      if (limit) qs.set("limit", String(limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return ok(
        await getApi().request(
          "GET",
          `/projects/${idSeg(projectId)}/items/${idSeg(itemId)}/comments${suffix}`,
        ),
      );
    },
  );

  tool(
    "add_comment",
    "Post a comment on an item's thread. To notify people, pass their user ids in mentionedUserIds (each also appears as an @mention). attachmentIds references already-uploaded files. Needs projectId and itemId.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      itemId: z.string().describe("Item (row) id"),
      content: z.string().describe("The comment text"),
      mentionedUserIds: z
        .array(z.string())
        .optional()
        .describe("User ids to @mention and notify"),
      attachmentIds: z
        .array(z.string())
        .optional()
        .describe("Ids of already-uploaded attachments to link"),
    },
    async ({ projectId, itemId, content, mentionedUserIds, attachmentIds }) =>
      ok(
        await getApi().request(
          "POST",
          `/projects/${idSeg(projectId)}/items/${idSeg(itemId)}/comments`,
          {
            content,
            ...(mentionedUserIds ? { mentionedUserIds } : {}),
            ...(attachmentIds ? { attachmentIds } : {}),
          },
        ),
      ),
  );

  tool(
    "update_comment",
    "Edit the text of an existing comment. Only the author can edit their comment. Needs projectId, itemId and the commentId.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      itemId: z.string().describe("Item (row) id"),
      commentId: z.string().describe("Comment id (from list_comments)"),
      content: z.string().describe("The new comment text"),
    },
    async ({ projectId, itemId, commentId, content }) =>
      ok(
        await getApi().request(
          "PATCH",
          `/projects/${idSeg(projectId)}/items/${idSeg(itemId)}/comments/${idSeg(commentId)}`,
          { content },
        ),
      ),
  );

  tool(
    "delete_comment",
    "Delete a comment from an item thread. Destructive, confirm with the user before calling. Needs projectId, itemId and the commentId.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      itemId: z.string().describe("Item id (from query_items / create_item)"),
      commentId: z
        .string()
        .describe("Comment id (from list_comments / add_comment)"),
    },
    async ({ projectId, itemId, commentId }) =>
      ok(
        await getApi().request(
          "DELETE",
          `/projects/${idSeg(projectId)}/items/${idSeg(itemId)}/comments/${idSeg(commentId)}`,
        ),
      ),
  );

  tool(
    "request_file_upload",
    'Create a link that puts files onto an item from outside TaskLite: the customer\'s photos, a signed contract, a logo, a build zip. Returns an address like https://app.tasklite.net/upload/<token> that anyone you hand it to can use with no account, no login and no API key; pass clientEmail and TaskLite emails the link for you. What arrives lands as attachments on that item, and list_uploaded_files reads them back with a download URL. This is the answer when the person has the file and the model does not: a hosted client cannot read a folder on someone\'s machine. The link is public for as long as it lasts, so keep expiryDays short and maxFiles tight, and revoke_upload_link when the material is in.',
    {
      itemId: z
        .string()
        .describe(
          "Item (row) the files belong to, from query_items / create_item. Make the row first if the material has no home yet",
        ),
      clientName: z
        .string()
        .optional()
        .describe("Who is being asked, shown on the upload page"),
      clientEmail: z
        .string()
        .email()
        .optional()
        .describe(
          "Send the link to this address. Omit to get the link back and pass it on yourself",
        ),
      clientPhone: z.string().optional().describe("Recorded with the request"),
      message: z
        .string()
        .optional()
        .describe(
          'What to upload, in the words the recipient will read: "the four room photos and the price list"',
        ),
      maxFiles: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("How many files the link accepts before it stops. Default 10"),
      expiryDays: z
        .number()
        .int()
        .min(1)
        .max(90)
        .optional()
        .describe("How long the link lives. Default 7 days"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      itemId,
      clientName,
      clientEmail,
      clientPhone,
      message,
      maxFiles,
      expiryDays,
      organizationId,
    }: {
      itemId: string;
      clientName?: string;
      clientEmail?: string;
      clientPhone?: string;
      message?: string;
      maxFiles?: number;
      expiryDays?: number;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      const body = {
        itemId,
        ...(clientName ? { clientName } : {}),
        ...(clientEmail ? { clientEmail } : {}),
        ...(clientPhone ? { clientPhone } : {}),
        ...(message ? { message } : {}),
        ...(maxFiles ? { maxFiles } : {}),
        ...(expiryDays ? { expiryDays } : {}),
      };
      // With an address the server sends the invitation itself; without one it
      // only mints the link and handing it over is the caller's business.
      const path = clientEmail
        ? `/api/client-uploads/request-material?organizationId=${idSeg(orgId)}`
        : `/api/client-uploads/tokens?organizationId=${idSeg(orgId)}`;
      const created = await getApi().request<{
        id: string;
        token: string;
        expiresAt: string;
        maxFiles: number;
      }>("POST", path, body);
      return ok({
        uploadUrl: getApi().appUrl(`/upload/${created.token}`),
        tokenId: created.id,
        expiresAt: created.expiresAt,
        maxFiles: created.maxFiles,
        emailed: clientEmail ?? null,
        note: clientEmail
          ? "The link was emailed. Anyone holding it can upload until it expires; revoke_upload_link ends it early."
          : "Hand this link to the person with the files. Anyone holding it can upload until it expires; revoke_upload_link ends it early.",
      });
    },
  );

  tool(
    "list_uploaded_files",
    "The files attached to an item, including everything that came in through a request_file_upload link, each with a download URL that is signed and short lived (mint a fresh one by calling again). Also lists the upload links on the item and how many files each has taken, which is how to tell whether the person you asked has delivered.",
    {
      itemId: z.string().describe("Item (row) id"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      itemId,
      organizationId,
    }: {
      itemId: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      const files = await getApi().request<
        Array<{
          id: string;
          fileName: string;
          fileSize: number;
          mimeType: string;
          createdAt: string;
          metadata?: Record<string, unknown>;
        }>
      >(
        "GET",
        `/api/attachments?entityType=item&entityId=${idSeg(itemId)}&organizationId=${idSeg(orgId)}`,
      );
      const links = await getApi()
        .request<unknown>(
          "GET",
          `/api/client-uploads/tokens/item/${idSeg(itemId)}?organizationId=${idSeg(orgId)}`,
        )
        .catch(() => null);
      // One signing call per file, capped: a board's worth of URLs that nobody
      // opens is wasted work, and they expire before a long list is read.
      const SIGN_AT_MOST = 20;
      const list = Array.isArray(files) ? files : [];
      const withUrls = await Promise.all(
        list.slice(0, SIGN_AT_MOST).map(async (f) => {
          const signed = await getApi()
            .request<{ url: string }>(
              "GET",
              `/api/attachments/${f.id}/download-url?organizationId=${idSeg(orgId)}`,
            )
            .catch(() => null);
          return { ...f, downloadUrl: signed?.url ?? null };
        }),
      );
      return ok({
        files: [...withUrls, ...list.slice(SIGN_AT_MOST)],
        uploadLinks: links,
        ...(list.length > SIGN_AT_MOST
          ? {
              note: `Download URLs were minted for the first ${SIGN_AT_MOST} files; call again for the rest.`,
            }
          : {}),
      });
    },
  );

  tool(
    "create_signature_request",
    "Send a PDF for electronic signature and get the signing links back. One call: the PDF (an attachment already on an item, see list_uploaded_files / request_file_upload, or the bytes as base64), the signers, and optionally the row it belongs to. Each signer opens a personal link with an expiry, confirms a one-time code, reads the document and signs; the platform then seals the PDF with an evidence page and emails every signer the signed copy. With no fields, a signature page (name, signature, date per signer) is added at the end, so \"read, then sign at the end\" needs no coordinates. With itemId and signedFileColumnId (a file column on that item's board), the signed PDF is added to that cell when everyone has signed: build what happens next as an automation on \"column value changed\" of that column (set a status, notify, webhook). Delivery: by default the invitation and the code go to each signer's email. Per signer, channel=\"sms\" or \"whatsapp\" (with a phone) sends them there instead; the invitation by WhatsApp only reaches a person who wrote to our number in the last day, and SMS reaches Israeli mobile numbers only. When the channel cannot be used, or the daily limit for SMS and WhatsApp is spent (per organization and per number, set by the platform), the platform falls back to email and records that in the audit trail. The one-time code never goes to the same channel as the link: with the link on SMS the code is tried on WhatsApp, with the link on WhatsApp on SMS, otherwise email. declinedValue must be an existing label for a status, dropdown or label column. If a signer declines, the document is stopped, the sender is emailed with the reason, and with declinedColumnId (a status, dropdown, label or text column on the item's board) the item gets declinedValue there (default text: declined), like the signed file does. sendEmail=false skips the invitation messages and the links are yours to hand over (open on the agent's phone). For a customer app the same thing is in its own API: /api/_esign (script /api/_esign/sign, TaskLiteSign).",
    {
      title: z.string().min(1).max(255).describe("Document title, shown to signers"),
      message: z
        .string()
        .max(2000)
        .optional()
        .describe("A note shown in the invitation and on the signing page"),
      pdfAttachmentId: z
        .string()
        .optional()
        .describe("Attachment id of a PDF already uploaded (list_uploaded_files)"),
      pdfBase64: z.string().optional().describe("Or the PDF itself, base64 (up to 10MB)"),
      fileName: z.string().optional().describe("File name for pdfBase64"),
      signers: z
        .array(
          z.object({
            name: z.string().min(1),
            email: z
              .string()
              .email()
              .describe("Required: the invitation and code go here by default, and the signed copy always"),
            phone: z.string().optional().describe("Needed for channel sms or whatsapp"),
            channel: z
              .enum(["email", "sms", "whatsapp"])
              .optional()
              .describe(
                "How the invitation and the one-time code reach this signer. Default email. Falls back to email when sms or whatsapp cannot be used (no phone, not an Israeli mobile for sms, outside the WhatsApp 24 hour window, not configured, daily limit reached)",
              ),
            order: z
              .number()
              .int()
              .min(1)
              .optional()
              .describe(
                "Signing order; equal orders sign in parallel, later orders are invited when earlier ones finish",
              ),
          }),
        )
        .min(1)
        .max(20),
      fields: z
        .array(
          z.object({
            signer: z.number().int().min(0).describe("Index into signers"),
            type: z.enum(["signature", "initials", "date_signed", "full_name", "text", "checkbox"]),
            pageIndex: z.number().int().min(0),
            x: z.number().min(0).max(1).describe("Fraction of page width from the left"),
            y: z.number().min(0).max(1).describe("Fraction of page height from the top"),
            width: z.number().min(0.001).max(1),
            height: z.number().min(0.001).max(1),
            required: z.boolean().optional(),
          }),
        )
        .optional()
        .describe("Where each signer signs. Omit to append a signature page"),
      itemId: z.string().optional().describe("The row this document belongs to"),
      signedFileColumnId: z
        .string()
        .optional()
        .describe("File column on the item's board that receives the signed PDF"),
      declinedColumnId: z
        .string()
        .optional()
        .describe("Status, dropdown, label or text column on the item's board that records a decline"),
      declinedValue: z
        .string()
        .max(200)
        .optional()
        .describe("What to write in declinedColumnId when a signer declines (must be a valid label for a status column). Default: a text saying the signer declined"),
      expiryDays: z
        .number()
        .int()
        .min(1)
        .max(90)
        .optional()
        .describe("How long the links work. Default 14"),
      sendEmail: z
        .boolean()
        .optional()
        .describe("Email invitations. Default true; links are returned either way"),
      sendSignedCopy: z
        .boolean()
        .optional()
        .describe("Email every signer the signed copy at the end. Default true"),
      cc: z
        .array(z.string().email())
        .max(10)
        .optional()
        .describe("People who get the signed copy by email without signing (the office, a manager)"),
      organizationId: z
        .string()
        .optional()
        .describe("Organization id; defaults to the credential organization when omitted"),
    },
    async (a: {
      title: string;
      message?: string;
      pdfAttachmentId?: string;
      pdfBase64?: string;
      fileName?: string;
      signers: Array<{
        name: string;
        email: string;
        phone?: string;
        order?: number;
        channel?: "email" | "sms" | "whatsapp";
      }>;
      fields?: unknown[];
      itemId?: string;
      signedFileColumnId?: string;
      declinedColumnId?: string;
      declinedValue?: string;
      expiryDays?: number;
      sendEmail?: boolean;
      sendSignedCopy?: boolean;
      cc?: string[];
      organizationId?: string;
    }) => {
      if (!a.pdfAttachmentId && !a.pdfBase64) {
        throw new Error("Give pdfAttachmentId (a PDF already uploaded) or pdfBase64.");
      }
      const orgId = await resolveOrg(a.organizationId);
      const created = await getApi().request<Record<string, unknown>>(
        "POST",
        `/api/e-signature/requests?organizationId=${idSeg(orgId)}`,
        {
          title: a.title,
          message: a.message,
          pdf: a.pdfAttachmentId
            ? { attachmentId: a.pdfAttachmentId }
            : { base64: a.pdfBase64, fileName: a.fileName },
          signers: a.signers,
          fields: a.fields,
          itemId: a.itemId,
          signedFileColumnId: a.signedFileColumnId,
          declinedColumnId: a.declinedColumnId,
          declinedValue: a.declinedValue,
          expiryDays: a.expiryDays,
          sendEmail: a.sendEmail,
          sendSignedCopy: a.sendSignedCopy,
          cc: a.cc,
        },
      );
      return ok({
        ...created,
        note: "A signUrl is personal: whoever opens it signs as that signer after the code. A signer with signUrl null waits for an earlier group and is emailed when it is their turn; signature_link mints a fresh link once it is.",
      });
    },
  );

  tool(
    "list_signature_requests",
    "Documents sent for signature, newest first, with each signer's state (sent, viewed, signed, declined). Filter by the row they belong to or by status (out_for_signature, completed, declined, voided, expired, failed).",
    {
      itemId: z.string().optional().describe("Only documents tied to this row"),
      status: z.string().optional(),
      organizationId: z
        .string()
        .optional()
        .describe("Organization id; defaults to the credential organization when omitted"),
    },
    async ({
      itemId,
      status,
      organizationId,
    }: {
      itemId?: string;
      status?: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      const q = new URLSearchParams({ organizationId: orgId });
      if (itemId) q.set("relatedEntityId", itemId);
      if (status) q.set("status", status);
      const docs = await getApi().request<Array<Record<string, any>>>(
        "GET",
        `/api/e-signature/documents?${q.toString()}`,
      );
      return ok((Array.isArray(docs) ? docs : []).map(signatureView));
    },
  );

  tool(
    "get_signature_request",
    "One document sent for signature: status, signers and their state, and when complete a short-lived download URL of the signed PDF (with its evidence page).",
    {
      documentId: z.string(),
      organizationId: z
        .string()
        .optional()
        .describe("Organization id; defaults to the credential organization when omitted"),
    },
    async ({ documentId, organizationId }: { documentId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      const doc = await getApi().request<Record<string, any>>(
        "GET",
        `/api/e-signature/documents/${idSeg(documentId)}?organizationId=${idSeg(orgId)}`,
      );
      const view = signatureView(doc);
      if (doc?.finalS3Key) {
        const signed = await getApi()
          .request<{ url: string }>(
            "GET",
            `/api/e-signature/documents/${idSeg(documentId)}/final?organizationId=${idSeg(orgId)}`,
          )
          .catch(() => null);
        return ok({ ...view, signedFileUrl: signed?.url ?? null });
      }
      return ok(view);
    },
  );

  tool(
    "signature_link",
    "A fresh signing link for one signer whose turn it is, to open on the spot (the agent's phone) or to send yourself. Their previous link stops working.",
    {
      documentId: z.string(),
      signerId: z.string().describe("From create_signature_request / get_signature_request"),
      organizationId: z
        .string()
        .optional()
        .describe("Organization id; defaults to the credential organization when omitted"),
    },
    async ({
      documentId,
      signerId,
      organizationId,
    }: {
      documentId: string;
      signerId: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "POST",
          `/api/e-signature/requests/${idSeg(documentId)}/link?organizationId=${idSeg(orgId)}`,
          { signerId },
        ),
      );
    },
  );

  tool(
    "void_signature_request",
    "Cancel a document that is out for signature: every link stops working. A completed document cannot be voided.",
    {
      documentId: z.string(),
      reason: z.string().min(1).max(500),
      organizationId: z
        .string()
        .optional()
        .describe("Organization id; defaults to the credential organization when omitted"),
    },
    async ({
      documentId,
      reason,
      organizationId,
    }: {
      documentId: string;
      reason: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      const doc = await getApi().request<Record<string, any>>(
        "POST",
        `/api/e-signature/documents/${idSeg(documentId)}/void?organizationId=${idSeg(orgId)}`,
        { reason },
      );
      return ok(signatureView(doc));
    },
  );

  // ── Telephony: a customer phone system (PBX) whose call log is written to a
  // board of their app. Provider-agnostic; PayCall (MasterPBX) is the first.
  // Backend: organizations/:orgId/apps/:appId/telephony (owner/admin to change).

  const TELEPHONY_APP_ID = z
    .string()
    .describe("App id or slug (from list_apps / create_app)");
  const TELEPHONY_ORG_ID = z
    .string()
    .optional()
    .describe("Organization id; defaults to the credential organization when omitted");

  tool(
    "list_telephony_providers",
    "Read-only. List the phone systems (PBX providers) an app can be connected to, what each can do (call log, live calls, recordings, click-to-call), and which fields it needs: public settings such as the server address go to start_telephony_connection, secret fields (the API token) are typed by the customer on a one-time page and never pass through you.",
    {},
    async () => ok(await getApi().request("GET", "/telephony-providers")),
  );

  tool(
    "get_telephony_connection",
    "Read-only. The phone system connection of an app: provider, status (pending = link made and no token typed yet, connected, error), the public settings, whether a token is stored (never the token), the board mapping, the last sync result and the last error. connection is null when nothing was started.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(await getApi().request("GET", `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/telephony`));
    },
  );

  tool(
    "start_telephony_connection",
    "Start connecting an app to a phone system (PBX) and get the one-time link the CUSTOMER opens to type the API token themselves. The token never passes through the chat, you or the logs: do not ask for it, do not accept it pasted. Send the link to the customer as is. It works once, for 24 hours, and is spent only after the token passes a check against the PBX (a typo can be fixed on the same page). Calling again makes a new link and replaces the unused one; the stored token is kept until a new one is typed. Pick the provider from list_telephony_providers. For paycall pass publicConfig.baseUrl, the server address of that customer's tenant, e.g. https://master.ippbx.co.il/ippbx_api/v1.4/api/info (https only, must end with /api/info). Owner or admin of the app. Afterwards: get_telephony_connection shows connected, test_telephony_connection proves it, configure_telephony_mapping says where calls go.",
    {
      appId: TELEPHONY_APP_ID,
      provider: z.string().describe("Provider id from list_telephony_providers, e.g. paycall"),
      publicConfig: z
        .record(z.string())
        .optional()
        .describe("Non-secret settings only, per the provider's fields, e.g. { baseUrl }"),
      organizationId: TELEPHONY_ORG_ID,
    },
    async ({
      appId,
      provider,
      publicConfig,
      organizationId,
    }: {
      appId: string;
      provider: string;
      publicConfig?: Record<string, string>;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "POST",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/telephony/connect-link`,
          { provider, publicConfig },
        ),
      );
    },
  );

  tool(
    "test_telephony_connection",
    "Check the stored token against the customer's phone system: a one-day call log read. Answers { ok, message } with a Hebrew message that can be shown to the customer as is, and records the result on the connection. It only reads from the PBX. Owner or admin of the app.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("POST", `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/telephony/test`),
      );
    },
  );

  tool(
    "configure_telephony_mapping",
    "Say where the calls go: the board that receives one row per call, which column gets which call field, and, optionally, how a call is linked to a customer (by the other party's phone number, Israeli numbers compared in one normal form: 05x, +9725x, 9725x) and to an employee (by the extension number). Replaces the whole mapping. Column ids from get_board_schema; the boards must be in the app's project. Call fields: externalId (the PBX call id, map it to keep rows traceable), direction, from, to, extension, agentName, startedAt, answeredAt, endedAt (ISO UTC times, use date/datetime columns), durationSec, talkSec (numbers), status, hangupBy. direction and status are written as Hebrew words (נכנסת/יוצאת, נענתה/לא נענתה/תפוס/נכשלה); for a dropdown or status column whose options differ, set labels. customer: { boardId (the customers board), matchColumnId (its phone column), linkColumnId (a relation column on the calls board) }. employee: the same with the extension column of the employees board. A phone or extension that two rows share is not linked (never guessed). startDate (YYYY-MM-DD) is where the first sync starts, default 7 days back. Syncing happens in the background once the server runs the telephony worker; run_telephony_sync does it now. Owner or admin of the app.",
    {
      appId: TELEPHONY_APP_ID,
      boardId: z.string().describe("The board that receives a row per call"),
      columns: z
        .object({
          externalId: z.string().optional(),
          direction: z.string().optional(),
          from: z.string().optional(),
          to: z.string().optional(),
          extension: z.string().optional(),
          agentName: z.string().optional(),
          startedAt: z.string().optional(),
          answeredAt: z.string().optional(),
          endedAt: z.string().optional(),
          durationSec: z.string().optional(),
          talkSec: z.string().optional(),
          status: z.string().optional(),
          hangupBy: z.string().optional(),
        })
        .strict()
        .describe("Call field -> column id on the board. At least one"),
      labels: z
        .object({
          direction: z
            .object({ inbound: z.string().optional(), outbound: z.string().optional() })
            .strict()
            .optional(),
          status: z
            .object({
              answered: z.string().optional(),
              missed: z.string().optional(),
              busy: z.string().optional(),
              failed: z.string().optional(),
            })
            .strict()
            .optional(),
        })
        .strict()
        .optional()
        .describe("Text written for direction and status, to match a closed-choice column's options"),
      customer: z
        .object({ boardId: z.string(), matchColumnId: z.string(), linkColumnId: z.string() })
        .strict()
        .optional()
        .describe("Link calls to customers by phone"),
      employee: z
        .object({ boardId: z.string(), matchColumnId: z.string(), linkColumnId: z.string() })
        .strict()
        .optional()
        .describe("Link calls to employees by extension"),
      startDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("First day to sync, YYYY-MM-DD"),
      organizationId: TELEPHONY_ORG_ID,
    },
    async ({
      appId,
      organizationId,
      ...mapping
    }: {
      appId: string;
      organizationId?: string;
      [key: string]: unknown;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "PUT",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/telephony/mapping`,
          mapping,
        ),
      );
    },
  );

  tool(
    "preview_telephony_sync",
    "Read-only for TaskLite: reads the call log from the customer's PBX for a range and shows what a sync would write, without writing anything or moving the sync position. Returns counts (fetched, already on the board) and the last 20 calls as board rows (title, cells by column id, the customer and employee matched). Works before a mapping exists (then rows come back unmapped), so use it to look at the real calls first. from and to are local days (YYYY-MM-DD), up to 31 days back; omit both for the same window a scheduled sync would read. Owner or admin of the app.",
    {
      appId: TELEPHONY_APP_ID,
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("First local day, YYYY-MM-DD"),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Last local day, YYYY-MM-DD"),
      organizationId: TELEPHONY_ORG_ID,
    },
    async ({
      appId,
      from,
      to,
      organizationId,
    }: {
      appId: string;
      from?: string;
      to?: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("POST", `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/telephony/sync`, {
          from,
          to,
          dryRun: true,
        }),
      );
    },
  );

  tool(
    "run_telephony_sync",
    "Sync now: read the call log from the PBX and write each new call as a row on the mapped board, as the signed-in user, through the board's normal path (so the board's automations run for every new row). Safe to repeat: a call already written is never written twice (deduped by the PBX call id), and a call the board refused is retried on the next run. With no range it reads from the saved position, otherwise from and to (local days, up to 31 days back) as a catch-up that leaves the position alone. At most 500 rows per run; run again for the rest. Look with preview_telephony_sync first. Needs a connected, mapped connection. Owner or admin of the app.",
    {
      appId: TELEPHONY_APP_ID,
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("First local day, YYYY-MM-DD"),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Last local day, YYYY-MM-DD"),
      organizationId: TELEPHONY_ORG_ID,
    },
    async ({
      appId,
      from,
      to,
      organizationId,
    }: {
      appId: string;
      from?: string;
      to?: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("POST", `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/telephony/sync`, {
          from,
          to,
          dryRun: false,
        }),
      );
    },
  );

  tool(
    "disconnect_telephony",
    "Remove the phone system connection of an app: the stored token, the mapping and the record of which calls were written are deleted, and syncing stops. Rows already written to the board stay. Reconnecting later starts from start_telephony_connection and may write the recent calls again. Owner or admin of the app.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      await getApi().request("DELETE", `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/telephony/connection`);
      return ok({ disconnected: true });
    },
  );

  // Phone sign-up forms (provider yemot): an extension in the customer's phone
  // menu asks questions and each finished call becomes one row. Behind a server
  // flag: while it is off the routes answer 404.
  const IVR_BASE = (orgId: string, appId: string) =>
    `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/telephony`;
  const IVR_NOT_ENABLED =
    "404: phone sign-up forms are not enabled on this server yet (the Yemot provider is behind a server switch), or the app was not found. Check the app id with list_apps; if it is right, the feature is not on yet. Tell the customer it is coming and do not retry.";
  async function ivrCall(run: () => Promise<unknown>) {
    try {
      return ok(await run());
    } catch (e) {
      if (e instanceof TaskLiteApiError && e.status === 404) {
        return { isError: true, content: [{ type: "text" as const, text: IVR_NOT_ENABLED }] };
      }
      throw e;
    }
  }

  tool(
    "get_telephony_ivr_form",
    "Read-only. The phone sign-up form of an app (provider yemot, Yemot HaMashiach): { ivrForm } with the board, greeting, steps, thanks and the optional caller phone and call id columns, or { ivrForm: null } when none is set. See set_telephony_ivr_form for what a form is. Needs the server to have phone forms on: a 404 means it is not enabled yet.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(() => getApi().request("GET", `${IVR_BASE(orgId, appId)}/ivr-form`));
    },
  );

  tool(
    "set_telephony_ivr_form",
    'Set the phone sign-up form of an app: an extension in the customer\'s Yemot HaMashiach phone menu (an Israeli phone IVR provider, "yemot") asks the caller questions, by keypad or a voice recording, and every finished call becomes one row on a board of the app. Use it for people without a smartphone who call a number to register for an event, pledge a donation, place an order or report attendance. Replaces the whole form. This provider has no call log, so configure_telephony_mapping and run_telephony_sync do not apply to it. Steps (1 to 12, asked in order): key (letters and digits only, up to 20, unique in the form, must not start with "api" and must not be "hangup"), prompt (Hebrew, up to 300 characters, read aloud to the caller by text to speech), type, columnId (the board column that gets the answer, one column per step, never two steps on one column). Types: digits = any digits such as an ID number, min and max are the fewest and most digits (1 to 30); number = an amount or quantity, written to the column as a number, min and max again count digits; phone = a phone number; choice = one key out of choices, { "1": "text", "2": "text" } (digits 0 to 9, 1 to 10 choices, each text different and up to 60 characters), and the column gets the chosen text, so for a dropdown or status column write the labels exactly as the column\'s options; record = a voice recording, the column (text) gets a reference to the file in the customer\'s Yemot system, not the audio. Column types that fit: digits text, phone or number; number number or text; phone phone or text; choice text, dropdown or status; record text. Because the prompts are read aloud, write short plain Hebrew sentences, no symbols or punctuation tricks, and say what to press, e.g. "הקישו את מספר המשתתפים ולסיום סולמית". greeting is said once before the first question (optional); thanks is said after the row is saved (required). callerPhoneColumnId (phone or text) receives the caller\'s number and callIdColumnId (text) Yemot\'s call id, both optional and not shared with a step column. savePartialOnHangup: true saves the answers given so far when the caller hangs up halfway. Column ids come from get_board_schema; the board and its columns must be in the app\'s project. After saving, give the customer the settings from get_telephony_ivr_instructions to paste into the extension. Needs the server to have phone forms on: a 404 means it is not enabled yet. Admin of the app.',
    {
      appId: TELEPHONY_APP_ID,
      boardId: z.string().describe("The board that receives a row per finished call"),
      greeting: z.string().max(300).optional().describe("Hebrew text said once before the first question"),
      steps: z
        .array(
          z
            .object({
              key: z
                .string()
                .regex(/^[A-Za-z0-9]{1,20}$/)
                .describe('Letters and digits only, unique in the form; not starting with "api", not "hangup"'),
              prompt: z
                .string()
                .max(300)
                .describe("Hebrew, read aloud by text to speech: a short plain sentence that says what to press"),
              type: z.enum(["digits", "number", "phone", "choice", "record"]),
              min: z.number().int().min(1).max(30).optional().describe("digits and number only: fewest digits"),
              max: z.number().int().min(1).max(30).optional().describe("digits and number only: most digits"),
              choices: z
                .record(z.string().max(60))
                .optional()
                .describe('choice only: { "1": "text written to the column", ... }, keys are single digits'),
              columnId: z.string().describe("Column id of the board that gets this answer (from get_board_schema)"),
            })
            .strict(),
        )
        .min(1)
        .max(12)
        .describe("The questions, in the order they are asked"),
      callerPhoneColumnId: z.string().optional().describe("Column that gets the caller's number"),
      callIdColumnId: z.string().optional().describe("Text column that gets Yemot's call id"),
      thanks: z.string().max(300).describe("Hebrew text said to the caller after the row is saved"),
      savePartialOnHangup: z.boolean().optional().describe("Save the answers so far if the caller hangs up halfway"),
      organizationId: TELEPHONY_ORG_ID,
    },
    async ({
      appId,
      organizationId,
      ...form
    }: {
      appId: string;
      organizationId?: string;
      [key: string]: unknown;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(() => getApi().request("PUT", `${IVR_BASE(orgId, appId)}/ivr-form`, form));
    },
  );

  tool(
    "clear_telephony_ivr_form",
    "Remove the phone sign-up form of an app. Callers who reach the extension afterwards are no longer asked the questions. Rows already written to the board stay. Needs the server to have phone forms on: a 404 means it is not enabled yet. Admin of the app.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(async () => {
        await getApi().request("DELETE", `${IVR_BASE(orgId, appId)}/ivr-form`);
        return { cleared: true };
      });
    },
  );

  tool(
    "get_telephony_ivr_booking",
    "Read-only. The phone booking line of an app (provider yemot): { ivrBooking } with the slots board, its columns, reminder minutes, swaps and texts, or { ivrBooking: null } when none is set. See set_telephony_ivr_booking. Needs a server with booking lines: a 404 means it is not enabled yet.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(() => getApi().request("GET", `${IVR_BASE(orgId, appId)}/ivr-booking`));
    },
  );

  tool(
    "set_telephony_ivr_booking",
    'Set the phone booking line of an app (provider yemot, Yemot HaMashiach): callers book a time slot by phone, e.g. parents booking a meeting with a teacher at a parent-teacher evening, or patients booking a turn. It answers the same extension as the phone sign-up form (get_telephony_ivr_instructions gives the settings) and, when set, replaces the form there. The slots board has one row per bookable time; a slot is free while its phone column is empty. A caller types the resource code (a teacher\'s number, resourceCodeColumnId; leave it out when there is one resource), hears the free times of the next day that has slots, types a time in four digits (1840) and hears it back. The booking is atomic: two callers never get one slot. A caller who already holds a slot hears it and can book another, change the time or cancel. With swaps: true, typing a time someone else holds offers to ask that parent: the system calls them (straight into this line when bridgePath is set, otherwise a voice message asking them to call linePhone back), they press 1 or 2, and the slots swap; the requester gets a voice call with the answer. With reminderMinutes (5 to 1440) every booked parent gets a voice call that many minutes before the slot; reminderSentColumnId (checkbox or text) is then required and is cleared on every new booking. Columns (all on boardId): timeColumnId datetime (a value without an offset is Israel time, e.g. 2026-12-03T18:40), resourceColumnId text or dropdown (the name read aloud, e.g. the teacher), resourceCodeColumnId number or text, phoneColumnId phone or text, reminderSentColumnId. resourceTitle is a short Hebrew word said before the name, e.g. המורה or הרב. meetingName names the meeting in the swap messages, e.g. אסיפת ההורים. greeting is said once. texts replaces any sentence the line says with the wording of the owner, by text id, e.g. { "swapQuestion": "...", "bye": "..." }: an id left out says the default, so to change one sentence read the line with get_telephony_ivr_booking and send it back whole with that id changed (this tool replaces the whole line). Ids include swapQuestion (asked of the parent whose time another parent wants), swapDone, swapRefusedThanks, summary, menuBook, menuChange, menuCancel, menuConfirm, confirmed, bye, noBooking, closed, changeCurrent, changeSwapHint, swapOffer, swapSent, cancelAsk, meeting (how one meeting is said), and in calls the line makes callAnnounce, callReminder, callSwapAsk, callSwapAccepted, callSwapRefused, callSwapNotFound, callSwapExpired; an unknown id is refused. A text may hold the placeholders its id takes, filled when said: {time} (the time of the parent), {newTime} (the other time), {teacher}, {student}, {meeting}, {meetingName}, {list}, {meetings}, {times}, {minutes}, {line}; a part in square brackets is said only when its placeholders have a value, e.g. "{teacher} at {time}[ about {student}]". Short plain Hebrew, up to 300 characters, no em dash; the keys to press do not change, so a question still names them. extraSteps (0 to 4) are keypad questions asked after the time is chosen and written to the slot row, same shape as the steps of set_telephony_ivr_form (no record). The reminders, swap calls and messages go out through the owner\'s own Yemot account and spend its units, and need the outbound switch on the server. Paid plan only (402 otherwise). Admin of the app.',
    {
      appId: TELEPHONY_APP_ID,
      boardId: z.string().describe("The slots board: one row per bookable time"),
      timeColumnId: z.string().describe("datetime column: when the slot starts"),
      resourceColumnId: z.string().describe("text or dropdown column: who the slot is with, read aloud"),
      resourceCodeColumnId: z.string().optional().describe("number or text column: the code a caller types to choose the resource"),
      phoneColumnId: z.string().describe("phone or text column: who booked; empty = free"),
      reminderSentColumnId: z.string().optional().describe("checkbox or text column, set when the reminder went out; required with reminderMinutes"),
      reminderMinutes: z.number().int().min(5).max(1440).optional().describe("Minutes before the slot to call each booked parent"),
      swaps: z.boolean().optional().describe("Let a caller ask the holder of another time to swap"),
      extraSteps: z
        .array(
          z
            .object({
              key: z.string().regex(/^[A-Za-z0-9]{1,20}$/),
              prompt: z.string().max(300),
              type: z.enum(["digits", "number", "phone", "choice"]),
              min: z.number().int().min(1).max(30).optional(),
              max: z.number().int().min(1).max(30).optional(),
              choices: z.record(z.string().max(60)).optional(),
              columnId: z.string(),
            })
            .strict(),
        )
        .max(4)
        .optional()
        .describe("Keypad questions after the time is chosen, written to the slot row"),
      greeting: z.string().max(300).optional().describe("Hebrew text said once at the start of a call"),
      resourceTitle: z.string().max(30).optional().describe("Said before the name, e.g. the Hebrew word for teacher"),
      meetingName: z.string().max(30).optional().describe("What the meeting is called when spoken, in Hebrew, e.g. אסיפת ההורים: the line then says הפגישה שלכם לאסיפת ההורים. Leave it out for a neutral הפגישה שלכם"),
      linePhone: z.string().optional().describe("The line's own number, said when a parent is asked to call back"),
      bridgePath: z
        .string()
        .optional()
        .describe("The path of this extension in the Yemot system, e.g. ivr2:/1: swap requests then dial the other parent straight into the line"),
      studentColumnId: z.string().optional().describe("text column: whose meeting it is (the student), said with the slot; moves with the booking"),
      confirmedColumnId: z.string().optional().describe("checkbox or text column: the parent confirmed by phone (menu option 4); moves with the booking"),
      announcedColumnId: z.string().optional().describe("checkbox or text column: the announcement call went out; needed for announce_telephony_ivr_booking"),
      carryColumnIds: z.array(z.string()).max(6).optional().describe("More columns that move with a booking when it changes time or is swapped"),
      selfBooking: z.boolean().optional().describe("false: callers cannot book a new slot by phone, only hear, confirm, change or cancel the one the office assigned (default true)"),
      changesUntil: z.string().optional().describe("ISO date-time: from then on callers only hear and confirm"),
      texts: z
        .record(z.string().max(300))
        .optional()
        .describe("The owner's own wording by text id (e.g. swapQuestion, bye); ids left out say the default"),
      organizationId: TELEPHONY_ORG_ID,
    },
    async ({
      appId,
      organizationId,
      ...line
    }: {
      appId: string;
      organizationId?: string;
      [key: string]: unknown;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(() => getApi().request("PUT", `${IVR_BASE(orgId, appId)}/ivr-booking`, line));
    },
  );

  tool(
    "announce_telephony_ivr_booking",
    "Call every parent who holds a future slot on the booking line and was not called yet, to tell them their meeting (one voice call per phone, listing all its meetings, with how to confirm or change). For a school that assigned parents to slots itself. The calls go out over the next minutes through the owner's own Yemot account and spend its units: only on the owner's explicit request. Needs announcedColumnId on the line. Returns { requestedAt, phones }. Admin of the app.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(() => getApi().request("POST", `${IVR_BASE(orgId, appId)}/ivr-booking/announce`));
    },
  );

  tool(
    "clear_telephony_ivr_booking",
    "Remove the phone booking line of an app. The extension falls back to the phone sign-up form if one is set. Booked slots on the board stay. Needs a server with booking lines: a 404 means it is not enabled yet. Admin of the app.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(async () => {
        await getApi().request("DELETE", `${IVR_BASE(orgId, appId)}/ivr-booking`);
        return { cleared: true };
      });
    },
  );

  tool(
    "get_telephony_ivr_instructions",
    "Read-only. What the CUSTOMER pastes into the settings of the extension in the Yemot HaMashiach management site, so that a call to that extension runs the app's phone sign-up form: { url, settings, text }, where settings is two lines (type=api and api_link=<url>) and text is the same in words for the customer. The link holds a secret key: hand it only to the app's owner, never post it publicly or put it in a page, a repository or a ticket. Set the form first with set_telephony_ivr_form. Needs the server to have phone forms on: a 404 means it is not enabled yet. Admin of the app.",
    { appId: TELEPHONY_APP_ID, organizationId: TELEPHONY_ORG_ID },
    async ({ appId, organizationId }: { appId: string; organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(() => getApi().request("GET", `${IVR_BASE(orgId, appId)}/ivr-instructions`));
    },
  );

  tool(
    "send_telephony_outbound",
    "Places REAL calls or texts through the app owner's own Yemot HaMashiach account (provider yemot) and the units are charged to THEIR Yemot account. Use it ONLY when the app owner explicitly asks for it in this conversation, and ONLY with the list of phone numbers they gave you: never invent, guess, scrape or pull numbers from a board on your own initiative, never send as a test to numbers nobody supplied, and never repeat a call that already returned a result or outcome \"unknown\" (calls may have gone out). action: tzintuk = ring once and hang up from the system's default caller id; voice = call and read message aloud by text to speech (up to 500 characters); sms = text message to Israeli mobiles only (05x, up to 670 characters, landlines are refused). phones: 1 to 200 numbers per request after removing duplicates; any Israeli spelling is accepted. A daily cap per connection applies (1000 recipients a day by default). The answer has counts only: { requested, valid, sent, rejected, invalid (masks of the last 4 digits), outcome }, outcome is sent, partial, rejected or unknown (unknown: no answer in time, may have been sent, do not resend). Say plainly to the owner how many were sent. Shabbat and holidays are not handled by TaskLite: Yemot may refuse. Needs the server to have outbound on: a 404 means it is not enabled yet. Admin of the app.",
    {
      appId: TELEPHONY_APP_ID,
      action: z.enum(["tzintuk", "voice", "sms"]).describe("tzintuk = ring once, voice = read message aloud, sms = text message"),
      phones: z.array(z.string().max(30)).min(1).max(200).describe("Phone numbers the app owner supplied, 1 to 200"),
      message: z.string().max(670).optional().describe("Required for voice (max 500) and sms (max 670); ignored for tzintuk"),
      organizationId: TELEPHONY_ORG_ID,
    },
    async ({
      appId,
      organizationId,
      ...body
    }: {
      appId: string;
      organizationId?: string;
      [key: string]: unknown;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ivrCall(() => getApi().request("POST", `${IVR_BASE(orgId, appId)}/outbound`, body));
    },
  );

  tool(
    "revoke_upload_link",
    "Close an upload link before it expires, so the address stops accepting files. The files already uploaded stay on the item. Use it as soon as the material is in, because until then anyone holding the link can add more.",
    {
      tokenId: z
        .string()
        .describe("Link id (the tokenId from request_file_upload)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      tokenId,
      organizationId,
    }: {
      tokenId: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      await getApi().request(
        "DELETE",
        `/api/client-uploads/tokens/${idSeg(tokenId)}?organizationId=${idSeg(orgId)}`,
      );
      return ok({ revoked: true, tokenId });
    },
  );

  // ── Group C: app layer (the backend of an external frontend) ───────────────

  tool(
    "create_app",
    "Create an app, a named API surface over the boards of a project, for an external frontend. Then add endpoints and an API key.",
    {
      name: z.string().describe("Human-readable name"),
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ name, projectId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      const app = await getApi().request<any>(
        "POST",
        `/organizations/${idSeg(orgId)}/apps`,
        {
          name,
          projectId,
        },
      );
      return ok({ app, adminUrl: getApi().appUrl(`/apps/${app.id}`) });
    },
  );

  tool(
    "push_status",
    "Whether an app can send push notifications to phones, and how many devices are registered. Push goes out through the customer's OWN Firebase project, so it has to be configured once per app before send_push automations do anything. This tool never returns the key.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      appId,
      organizationId,
    }: {
      appId: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      const status = await getApi().request<any>(
        "GET",
        `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/push`,
      );
      return ok({
        ...status,
        ...(status?.configured
          ? {}
          : {
              howToConfigure:
                "Push is not set up for this app. It needs the customer's own Firebase service account, which is a private key: it must NOT be pasted into a chat. Tell them to download it from Firebase console -> Project settings -> Service accounts -> Generate new private key, and POST the file to /organizations/" +
                orgId +
                "/apps/" +
                appId +
                '/push/credentials as { "serviceAccount": <the JSON> }.',
            }),
        ...(status?.configured && !status?.devices
          ? {
              note: "Configured, but no device has registered yet. The app must POST its FCM token to /apps/<slug>/api/devices after the user signs in.",
            }
          : {}),
      });
    },
  );

  tool(
    "send_test_push",
    "Send one real push notification to the given app users, to prove the chain works before an automation depends on it. Confirm with the user first: this reaches actual phones.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      userIds: z
        .array(z.string())
        .describe(
          "App user ids to notify (the same ids row-level security uses)",
        ),
      title: z
        .string()
        .optional()
        .describe('Notification title; defaults to "TaskLite"'),
      body: z.string().optional().describe("Notification body"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      appId,
      userIds,
      title,
      body,
      organizationId,
    }: {
      appId: string;
      userIds: string[];
      title?: string;
      body?: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      const res = await getApi().request<any>(
        "POST",
        `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/push/test`,
        {
          userIds,
          title,
          body,
        },
      );
      return ok({
        ...res,
        reading:
          "sent = notifications handed to Google. unreachable = users with no registered device, which means the app has not sent its token yet. removedTokens = devices the service says no longer exist; those are deleted.",
      });
    },
  );

  tool(
    "publish_app",
    "Publish an app, required before its API endpoints accept external calls.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "POST",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/publish`,
          {},
        ),
      );
    },
  );

  tool(
    "create_app_endpoint",
    "Expose a board as a REST endpoint of an app: /apps/{appSlug}/api/{slug}. exposedColumns limits which columns are readable/writable. rowLevelSecurity.enabled makes the endpoint per-user: the developer's server sends `X-App-User: <their user id>` next to the API key, and the endpoint returns, updates and deletes ONLY that user's rows (401 without the header). Use it whenever the app has its own users. rowLevelSecurity.mode chooses which rows a user reaches: owner (the rows they created), shared (all rows, for authorized users), phone (the rows that carry their verified phone) or relation (the rows linked through a relation column to the row that stands for them). Without rowLevelSecurity the endpoint is PUBLIC: anyone with the app's address reads every row and uses every allowed method, no key needed. So people's details never go on an endpoint without it: mode server answers only the app key, sent from the developer's server, and mode lookup (lookupColumn) lets a personal link read only the row whose secret it carries. An app with two kinds of people in one organization, coaches and their trainees, is built from these: the Coaches board in mode phone (phoneColumn = its phone column), so each coach reads and edits his own row; Trainees in mode relation with relationColumn = its Coach column and identityPhoneColumn = the Coaches phone column, so a coach who signed in by phone sees only his trainees; boards one hop further (weigh-ins of a trainee) in mode relation with relationColumn = the Trainee column and viaColumn = Trainees.Coach for the coach, plus a second endpoint on the same board without viaColumn for the trainee herself. A trainee becomes her row through an invite code (create_app_invite, or allowInvites so the coach mints it in the app) or link_app_user. In mode phone, rowLevelSecurity.phoneColumns adds more phone columns (up to 5 with phoneColumn): the row is reachable by a caller whose verified phone is in any of them, e.g. a second manager phone per row. Bodies of POST and PATCH may not write a phone column; only the owner sets them. The answer may carry `warnings`, e.g. an exposed formula column whose input columns are not exposed (add them, readOnly is fine, or its value comes back null).",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      slug: z
        .string()
        .describe("URL slug: lowercase letters, digits and dashes"),
      name: z.string().describe("Human-readable name"),
      allowedMethods: z
        .array(z.enum(["GET", "POST", "PATCH", "DELETE"]))
        .optional()
        .describe(
          "HTTP methods the endpoint accepts: GET, POST, PATCH, DELETE",
        ),
      exposedColumns: z
        .array(
          z.object({
            columnId: z.string().describe("Column id (from get_board_schema)"),
            alias: z
              .string()
              .optional()
              .describe(
                "JSON key exposed for this column: letters, digits, underscore. Never one of the reserved item fields id, title, description, status, priority, dueDate, assignedTo, createdAt, updatedAt, order, appUserId, a business status column becomes repairStatus or orderStatus, not status.",
              ),
            readOnly: z
              .boolean()
              .optional()
              .describe(
                "Expose the column for reading only; writes to it are refused with 400",
              ),
          }),
        )
        .optional()
        .describe(
          "Columns the endpoint reads and writes, with the JSON key each one gets; without it the endpoint returns bare metadata",
        ),
      rowLevelSecurity: RLS_SCHEMA.optional().describe(
        "Row-level security. Off: the endpoint is public, anyone reads everything. On: mode decides who gets in and which rows they reach; every mode but server and lookup needs a signed-in user. Only the keys listed here exist; an unknown key is refused, not ignored",
      ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, organizationId, ...body }) => {
      // Without exposedColumns the endpoint answers reads with bare item
      // metadata and drops every field on write. It looks like it works, so
      // say so here rather than let it be discovered weeks later.
      if (!body.exposedColumns?.length) {
        return ok({
          error:
            "exposedColumns is required in practice: an endpoint without it returns only id/title/status on GET and stores nothing on POST/PATCH. Call get_board_schema for the board and pass its column ids.",
        });
      }
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "POST",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/endpoints`,
          body,
        ),
      );
    },
  );

  tool(
    "list_app_endpoints",
    "List an app's REST endpoints, slug, board, allowed methods, and how many columns each exposes. An endpoint exposing 0 columns is broken: it returns only item metadata and silently discards writes.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/endpoints`,
        ),
      );
    },
  );

  tool(
    "update_app_endpoint",
    "Change an existing endpoint, most often to set exposedColumns on one that was created without them. Get the endpoint id from list_app_endpoints and the column ids from get_board_schema. In rowLevelSecurity mode phone, phoneColumns adds more phone columns next to phoneColumn (up to 5 in all; a caller whose verified phone is in any of them reaches the row); send it again with every other field, since the object replaces the stored one. The answer may carry `warnings`, e.g. an exposed formula column whose input columns are not exposed (add them, readOnly is fine, or its value comes back null).",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      endpointId: z.string().describe("Endpoint id (from list_app_endpoints)"),
      slug: z
        .string()
        .optional()
        .describe("URL slug: lowercase letters, digits and dashes"),
      name: z.string().optional().describe("Human-readable name"),
      allowedMethods: z
        .array(z.enum(["GET", "POST", "PATCH", "DELETE"]))
        .optional()
        .describe(
          "HTTP methods the endpoint accepts: GET, POST, PATCH, DELETE",
        ),
      exposedColumns: z
        .array(
          z.object({
            columnId: z.string().describe("Column id (from get_board_schema)"),
            alias: z
              .string()
              .optional()
              .describe(
                "JSON key exposed for this column: letters, digits, underscore. Never one of the reserved item fields id, title, description, status, priority, dueDate, assignedTo, createdAt, updatedAt, order, appUserId, a business status column becomes repairStatus or orderStatus, not status.",
              ),
            readOnly: z
              .boolean()
              .optional()
              .describe(
                "Expose the column for reading only; writes to it are refused with 400",
              ),
          }),
        )
        .optional()
        .describe(
          "Replacement list of exposed columns (same shape as create_app_endpoint)",
        ),
      rowLevelSecurity: RLS_SCHEMA.nullable()
        .optional()
        .describe(
          "Replacement row-level security (same shape as create_app_endpoint); null turns it off and makes the endpoint public. The object replaces the stored one whole, it is not merged: to change one field, read the current value with list_app_endpoints and send every field again (enabled, mode and the columns of that mode), or the ones left out are lost",
        ),
      isActive: z.boolean().optional().describe("Whether it is active"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, endpointId, organizationId, ...body }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "PATCH",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/endpoints/${idSeg(endpointId)}`,
          body,
        ),
      );
    },
  );

  tool(
    "delete_app_endpoint",
    "Delete an endpoint of an app for good: /apps/{appSlug}/api/{slug} stops answering at once and the endpoint cannot be brought back (create it again with create_app_endpoint). The board and its rows are not touched. Confirm with the user first: a frontend that calls this endpoint breaks. To take an endpoint offline and keep its definition, use update_app_endpoint with isActive false instead (list_app_endpoints shows active endpoints only, so keep the id). Get the endpoint id from list_app_endpoints.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      endpointId: z.string().describe("Endpoint id (from list_app_endpoints)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, endpointId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      await getApi().request(
        "DELETE",
        `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/endpoints/${idSeg(endpointId)}`,
      );
      return ok({ deleted: true, endpointId });
    },
  );

  // ── Google Calendar ────────────────────────────────────────────────────────
  // The connection is the CALLER's own (the TaskLite user of this credential),
  // held by TaskLite on the server: no Google key or token ever reaches here or
  // the app. Write access is to calendars TaskLite creates in that Google
  // account (Google's calendar.app.created); reading busy time in the person's
  // other calendars is a second, optional consent (includeBusyRead).

  const GCAL = "/integrations/google-calendar";
  const GCAL_ORG = z
    .string()
    .optional()
    .describe("Organization id; defaults to the credential organization when omitted");
  const GCAL_TZ = z
    .string()
    .optional()
    .describe('IANA timezone the dates and times are in, default "Asia/Jerusalem"');
  const GCAL_CAL = {
    calendarId: z
      .string()
      .optional()
      .describe("The calendar's id (from google_calendar_ensure_calendar). Omit to use the calendar named calendarName"),
    calendarName: z
      .string()
      .optional()
      .describe('The calendar TaskLite keeps in the Google account, found or created by this name. Default "פגישות"'),
  };
  const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
  const TIME = z.string().regex(/^\d{1,2}:\d{2}$/, "HH:MM");
  const q = (params: Record<string, string | undefined>) =>
    Object.entries(params)
      .filter((e): e is [string, string] => e[1] !== undefined && e[1] !== "")
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join("&");
  const gcalHint = (e: unknown): never => {
    const msg = e instanceof Error ? e.message : String(e);
    if (/is not connected|Integration not found/i.test(msg)) {
      throw new Error(
        `${msg}. Google Calendar is not connected for this user: call google_calendar_connect and send the link to the person to open.`,
      );
    }
    if (/GOOGLE_REAUTH_REQUIRED|must be reconnected/i.test(msg)) {
      throw new Error(
        `${msg}. Google no longer accepts this connection (revoked or expired): call google_calendar_connect for a new link.`,
      );
    }
    if (/GOOGLE_CALENDAR_READ_SCOPE_REQUIRED/.test(msg)) {
      throw new Error(
        `${msg}. Reading busy time needs a second consent: call google_calendar_connect with includeBusyRead true and send that link.`,
      );
    }
    throw e;
  };
  const calendarIdFor = async (
    orgId: string,
    o: { calendarId?: string; calendarName?: string; timeZone?: string },
  ): Promise<string> => {
    if (o.calendarId) return o.calendarId;
    const r = await getApi()
      .request<any>("POST", `${GCAL}/calendar?${q({ organizationId: orgId })}`, {
        summary: o.calendarName || "פגישות",
        timeZone: o.timeZone || "Asia/Jerusalem",
        organizationId: orgId,
      })
      .catch(gcalHint);
    if (!r?.calendarId) throw new Error("The calendar could not be found or created");
    return String(r.calendarId);
  };

  tool(
    "google_calendar_status",
    "Whether the signed-in user has connected Google Calendar to TaskLite, which Google account, and what the connection may do: canWriteOwnCalendars (add, change and delete events in the calendars TaskLite creates in that account), canReadBusy (read when the person is already busy in their other calendars, a second consent), needsReconnect (Google stopped accepting it: a new google_calendar_connect link is needed). The connection belongs to the user, not to an app: every app of the user writes through it. Never returns a token.",
    { organizationId: GCAL_ORG },
    async ({ organizationId }: { organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("GET", `${GCAL}/status?${q({ organizationId: orgId })}`),
      );
    },
  );

  tool(
    "google_calendar_connect",
    "Get the link that connects the signed-in user's Google Calendar to TaskLite. Send connectUrl to the person as is: they open it, approve on Google's own page, and come back. It lasts 24 hours and can be opened again in that time; calling again makes a new one. Only that person can approve: the link connects whichever Google account approves it to THIS TaskLite user, so send it only to them. With appId the browser comes back to that app's site, on the domain the app has at that moment (its custom domain, else <slug>.tasklite.dev), at returnPath (a path such as \"/#admin\"), or at the path saved with google_calendar_set_return_path, else \"/\". Without appId it ends on a TaskLite page that says the calendar is connected. includeBusyRead true also asks to read busy time (the person's existing meetings) so bookings can avoid them; Google calls that a sensitive permission and shows a stronger consent screen, so ask for it only when the person wants it. Asking again later keeps the write access already given. Afterwards google_calendar_status shows connected.",
    {
      appId: z.string().optional().describe("App id or slug whose site the browser returns to"),
      returnPath: z
        .string()
        .optional()
        .describe('A path on the app\'s site starting with "/", e.g. "/#admin" or "/admin/calendar". Not an address: the domain is the app\'s'),
      includeBusyRead: z
        .boolean()
        .optional()
        .describe("Also ask to read busy time in the person's other calendars. Default false"),
      organizationId: GCAL_ORG,
    },
    async ({
      appId,
      returnPath,
      includeBusyRead,
      organizationId,
    }: {
      appId?: string;
      returnPath?: string;
      includeBusyRead?: boolean;
      organizationId?: string;
    }) => {
      if (returnPath !== undefined && !appId) {
        throw new Error("returnPath needs appId: it is a path on that app's site.");
      }
      const orgId = await resolveOrg(organizationId);
      const r = await getApi().request<any>(
        "POST",
        `/integrations/oauth/google_calendar/initiate?${q({ orgId })}`,
        {
          orgId,
          includeOptionalScopes: includeBusyRead === true,
          ...(appId ? { appId } : {}),
          ...(returnPath !== undefined ? { returnPath } : {}),
        },
      );
      return ok({
        connectUrl: r?.connectUrl,
        expiresAt: r?.expiresAt,
        includesBusyRead: includeBusyRead === true,
        next: "Send connectUrl to the person. After they approve, google_calendar_status shows connected.",
      });
    },
  );

  tool(
    "google_calendar_set_return_path",
    'Save on an app the page the browser returns to after a Google Calendar connection started for that app (google_calendar_connect with appId, or the site\'s own "connect" button through POST /integrations/oauth/google_calendar/initiate with appId). Only a path, e.g. "/#admin": the domain is always the app\'s own at the moment of connecting, so a later domain change needs nothing here. Stored as settings.googleCalendar.returnPath. null removes it (back to "/").',
    {
      appId: z.string().describe("App id or slug"),
      returnPath: z
        .string()
        .nullable()
        .describe('A path starting with "/", e.g. "/#admin". null removes it'),
      organizationId: GCAL_ORG,
    },
    async ({
      appId,
      returnPath,
      organizationId,
    }: {
      appId: string;
      returnPath: string | null;
      organizationId?: string;
    }) => {
      if (returnPath !== null) {
        const path = returnPath.trim();
        if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || /\s/.test(path)) {
          throw new Error('returnPath must be a path on the app starting with "/" (e.g. "/#admin"), with no domain and no spaces.');
        }
        returnPath = path;
      }
      const orgId = await resolveOrg(organizationId);
      const app = await getApi().request<any>("GET", `/organizations/${orgId}/apps/${appId}`);
      const current: Record<string, unknown> =
        app && typeof app.settings === "object" && app.settings !== null ? app.settings : {};
      const merged = mergeSettings(current, { googleCalendar: { returnPath } });
      const updated = await getApi().request<any>(
        "PATCH",
        `/organizations/${orgId}/apps/${appId}`,
        { settings: merged },
      );
      return ok({
        appId: updated?.id ?? app?.id ?? appId,
        returnPath: (updated?.settings ?? merged)?.googleCalendar?.returnPath ?? null,
      });
    },
  );

  tool(
    "google_calendar_disconnect",
    "Disconnect the signed-in user's Google Calendar from TaskLite: the access is revoked at Google and forgotten here. Events already in the calendar stay where they are. Every app of this user stops writing to the calendar until it is connected again. Only when the person asked for it.",
    { organizationId: GCAL_ORG },
    async ({ organizationId }: { organizationId?: string }) => {
      const orgId = await resolveOrg(organizationId);
      await getApi()
        .request("DELETE", `/integrations/google_calendar?${q({ orgId })}`)
        .catch(gcalHint);
      return ok({ disconnected: true });
    },
  );

  tool(
    "google_calendar_ensure_calendar",
    'Find, or create the first time, the calendar TaskLite keeps in the user\'s Google account under a name (default "פגישות"). It appears in their Google Calendar beside their own calendars, with its own colour, on every device. Returns { calendarId, created }. The event tools find it by name themselves; call this to know the id or to create it ahead.',
    {
      name: z.string().optional().describe('The calendar\'s name, default "פגישות"'),
      description: z.string().optional().describe("Shown in Google Calendar under the name"),
      timeZone: GCAL_TZ,
      organizationId: GCAL_ORG,
    },
    async ({
      name,
      description,
      timeZone,
      organizationId,
    }: {
      name?: string;
      description?: string;
      timeZone?: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi()
          .request("POST", `${GCAL}/calendar?${q({ organizationId: orgId })}`, {
            summary: name || "פגישות",
            ...(description ? { description } : {}),
            timeZone: timeZone || "Asia/Jerusalem",
            organizationId: orgId,
          })
          .catch(gcalHint),
      );
    },
  );

  tool(
    "google_calendar_list_events",
    "The events of a TaskLite calendar in the user's Google account that touch the days from..to (inclusive), in order, with times as the wall clock in timeZone. Each: id (for update and delete), summary, description, location, date, endDate, from, to (null for an all-day event), allDay, attendees, htmlLink.",
    {
      ...GCAL_CAL,
      from: DATE.describe("First day, YYYY-MM-DD"),
      to: DATE.describe("Last day, YYYY-MM-DD"),
      timeZone: GCAL_TZ,
      organizationId: GCAL_ORG,
    },
    async (a: {
      calendarId?: string;
      calendarName?: string;
      from: string;
      to: string;
      timeZone?: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(a.organizationId);
      const calendarId = await calendarIdFor(orgId, a);
      const events = await getApi()
        .request(
          "GET",
          `${GCAL}/events?${q({ organizationId: orgId, calendarId, from: a.from, to: a.to, timeZone: a.timeZone || "Asia/Jerusalem" })}`,
        )
        .catch(gcalHint);
      return ok({ calendarId, events });
    },
  );

  const EVENT_FIELDS = {
    description: z.string().optional().describe("Details shown in the event"),
    location: z.string().optional().describe("Where, as text"),
    from: TIME.optional().describe("Start time HH:MM. Leave from and to out for an all-day event"),
    to: TIME.optional().describe("End time HH:MM"),
    endDate: DATE.optional().describe("Last day YYYY-MM-DD, for an event over several days"),
    attendees: z
      .array(z.string().email())
      .optional()
      .describe("Guests' email addresses. Invited (Google emails them, and again on every change) only with sendInvitations true"),
    sendInvitations: z
      .boolean()
      .optional()
      .describe("Email the attendees. Default false: only with the person's clear wish"),
  };

  tool(
    "google_calendar_create_event",
    "Add an event to a TaskLite calendar in the user's Google account. Times are wall clock in timeZone; from and to both left out make an all-day event. key (e.g. the row id of the booking) makes it safe to call again: the same key updates the one event instead of adding a second, and brings it back if it was deleted. Returns the event with its id.",
    {
      ...GCAL_CAL,
      summary: z.string().min(1).describe("The title"),
      date: DATE.describe("The day, YYYY-MM-DD"),
      ...EVENT_FIELDS,
      key: z.string().optional().describe("A stable id of your own for this event, e.g. the row id"),
      timeZone: GCAL_TZ,
      organizationId: GCAL_ORG,
    },
    async (a: any) => {
      const orgId = await resolveOrg(a.organizationId);
      const calendarId = await calendarIdFor(orgId, a);
      const { calendarName, organizationId, timeZone, ...event } = a;
      void calendarName;
      void organizationId;
      return ok(
        await getApi()
          .request("POST", `${GCAL}/event?${q({ organizationId: orgId })}`, {
            ...event,
            calendarId,
            timeZone: timeZone || "Asia/Jerusalem",
            organizationId: orgId,
          })
          .catch(gcalHint),
      );
    },
  );

  tool(
    "google_calendar_update_event",
    "Change some fields of an event (id from google_calendar_list_events or create). What is not given stays: moving only from/to keeps the day, moving only date keeps the hours (and the length of a multi-day event). attendees replaces the list; they are emailed only with sendInvitations true.",
    {
      ...GCAL_CAL,
      eventId: z.string().describe("The event's id"),
      summary: z.string().min(1).optional().describe("New title"),
      date: DATE.optional().describe("New day, YYYY-MM-DD"),
      ...EVENT_FIELDS,
      timeZone: GCAL_TZ,
      organizationId: GCAL_ORG,
    },
    async (a: any) => {
      const orgId = await resolveOrg(a.organizationId);
      const calendarId = await calendarIdFor(orgId, a);
      const { calendarName, organizationId, timeZone, eventId, ...changes } = a;
      void calendarName;
      void organizationId;
      return ok(
        await getApi()
          .request(
            "PATCH",
            `${GCAL}/event/${encodeURIComponent(eventId)}?${q({ organizationId: orgId })}`,
            { ...changes, calendarId, timeZone: timeZone || "Asia/Jerusalem", organizationId: orgId },
          )
          .catch(gcalHint),
      );
    },
  );

  tool(
    "google_calendar_delete_event",
    "Delete one event from a TaskLite calendar in the user's Google account. Deleting one already gone is not an error (alreadyGone true). notifyAttendees true emails its guests that it was cancelled.",
    {
      ...GCAL_CAL,
      eventId: z.string().describe("The event's id"),
      notifyAttendees: z.boolean().optional().describe("Email the guests a cancellation. Default false"),
      organizationId: GCAL_ORG,
    },
    async (a: {
      calendarId?: string;
      calendarName?: string;
      eventId: string;
      notifyAttendees?: boolean;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(a.organizationId);
      const calendarId = await calendarIdFor(orgId, a);
      return ok(
        await getApi()
          .request(
            "DELETE",
            `${GCAL}/event/${encodeURIComponent(a.eventId)}?${q({ organizationId: orgId, calendarId, notifyAttendees: a.notifyAttendees ? "true" : undefined })}`,
          )
          .catch(gcalHint),
      );
    },
  );

  tool(
    "google_calendar_busy",
    "When the user is already busy, across their own Google calendars (not the details, only the times), between two days: [{ date, from, to }] as wall clock in timeZone, so a booking page can offer only free slots. Declined invitations, events marked free and holiday calendars do not count. Needs the busy-read consent: when it is missing the answer says so, and google_calendar_connect with includeBusyRead true makes the link for it.",
    {
      from: DATE.describe("First day, YYYY-MM-DD"),
      to: DATE.describe("Last day, YYYY-MM-DD"),
      timeZone: GCAL_TZ,
      excludeCalendarId: z
        .string()
        .optional()
        .describe("A calendar to leave out, usually the TaskLite one whose bookings the app already knows"),
      organizationId: GCAL_ORG,
    },
    async (a: {
      from: string;
      to: string;
      timeZone?: string;
      excludeCalendarId?: string;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(a.organizationId);
      return ok(
        await getApi()
          .request(
            "GET",
            `${GCAL}/busy?${q({ organizationId: orgId, from: a.from, to: a.to, timeZone: a.timeZone || "Asia/Jerusalem", excludeCalendarId: a.excludeCalendarId })}`,
          )
          .catch(gcalHint),
      );
    },
  );

  // ── App settings ───────────────────────────────────────────────────────────

  tool(
    "configure_app_settings",
    'Read or change the settings object of an app. Call with only appId to read. To change, pass set: the keys in it are MERGED into the current settings (objects merge key by key at every depth, arrays and plain values replace, null removes a key). The server itself does not merge: PATCH replaces the whole settings object with what it is sent, so this tool reads the app, merges, and writes the full object back; two writers at the same moment can still overwrite each other, so do not run it in parallel on one app. Settings the server reads: ai (AI actions the app may run: { enabled: true, userDaily?, appDaily?, actions: { "<name>": { instructions, output?: "text"|"json", schema? (a JSON Schema, required for json), inputs?: { "<input>": { maxChars?, required? } }, tier?: "fast"|"smart", maxOutputTokens?, temperature?, audience?: "users"|"server", files?: { max? (1 to 5), required?, allowInstruction?, allowSchema? } } } }. The instructions stay on the server: a page runs an action by name with POST /apps/<slug>/api/_ai/v1/run { action, input } and the signed-in user\'s own token (the app\'s server may use a key with the "ai" scope). Every run is charged to the owner\'s usage allowance; 429 AI_QUOTA_EXCEEDED, AI_USER_DAILY_LIMIT or AI_RATE_LIMIT carry messageHe/message to show. An app without sign-in cannot run AI actions. With files set on an action (and the backend switch APP_AI_FILES on) the call may add files: [{ endpoint, itemId, field, attachmentId }] of a file column the caller can read through the app API, up to 10MB and 30 PDF pages each, and the model reads the PDF or image itself; allowInstruction lets the caller add an instruction string, allowSchema lets it send a JSON Schema for the answer; errors come back in Hebrew), passwordReset.returnUrls (array of up to 50 URLs the "reset password" email may send a user back to, matched by scheme, host, port and path prefix; needed only for a custom app scheme such as myapp://reset or a domain other than the app\'s own {slug}.tasklite.dev and its connected custom domains, which are always allowed; http is never accepted), language (the language of the password reset email: a value starting with "he" gives Hebrew, any other value English; left out, the user\'s own language decides), endUserDeletion.rows ("delete": when an end user deletes their account, the rows they wrote in this app are deleted with it and erased for good 30 days later; left out, the rows stay with the author shown as a deleted account). Other keys are stored as given and returned, and the server does not act on them.',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      set: z
        .record(z.any())
        .optional()
        .describe(
          'Keys to merge into the settings, e.g. { passwordReset: { returnUrls: ["myapp://reset"] } } or { endUserDeletion: { rows: "delete" } }. null removes a key: { language: null }. Omit to read without changing anything',
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      appId,
      set,
      organizationId,
    }: {
      appId: string;
      set?: Record<string, unknown>;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      const app = await getApi().request<any>(
        "GET",
        `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}`,
      );
      const current: Record<string, unknown> =
        app && typeof app.settings === "object" && app.settings !== null
          ? app.settings
          : {};
      if (!set || Object.keys(set).length === 0) {
        return ok({ appId: app?.id ?? appId, settings: current, changed: false });
      }
      const merged = mergeSettings(current, set);
      const updated = await getApi().request<any>(
        "PATCH",
        `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}`,
        { settings: merged },
      );
      return ok({
        appId: updated?.id ?? app?.id ?? appId,
        settings: updated?.settings ?? merged,
        changed: true,
        previous: current,
      });
    },
  );

  // ── App users, invite codes and user-to-row links ─────────────────────────
  // What row-level security mode "relation" reads: a user "is" a row either
  // by a link (made by an invite code or by link_app_user) or by a verified
  // phone or email written in the row (identityPhoneColumn/identityEmailColumn).

  tool(
    "list_app_users",
    'List the people of an app, as { users, pending }. users: everyone who ever called it with X-App-User or signed in to it with a code. Each has userId (the id set_app_user_role, remove_app_user, link_app_user, list_app_user_links and send_test_push take), externalId (the developer\'s own id for them, or null for a user who signed in by code), name, phone (the phone they proved with a code, or null), email (the mailbox they proved with an email code, or null), source (api or otp), role (viewer, editor or submitter), isActive, hasAccessRow, lastSeenAt and itemCount (rows they own on the app\'s boards). hasAccessRow says whether they are on the app\'s access list: when it is false, role and isActive are only defaults, and an endpoint in row-level security mode "shared" refuses them with 403 until add_app_user or set_app_user_role puts them on the list. pending: the phones and mailboxes add_app_user is still holding access for, each with id, phone (null for a mailbox), email (null for a phone), role, createdAt, expiresAt and status (pending, or expired); they get in on their first sign-in with a code. Use it to see who can use the app and to find the userId of a person.',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      const base = `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/users`;
      const [users, pending] = await Promise.all([
        getApi().request("GET", base),
        getApi().request("GET", `${base}/pending`),
      ]);
      return ok({ users, pending });
    },
  );

  tool(
    "add_app_user",
    'Give a person access to an app by their phone number: the phone and a role, nothing else. This is how the people who run an app (the business owner, a manager, staff) get into its admin screen, whose endpoints are in row-level security mode "shared". The person needs no invite code and does not have to sign in first. If the phone already signed in to this organization with a code, access is on at once and the answer has status "active" and their userId. Otherwise the answer has status "pending" and a pendingId: nothing is created for the number yet, and the access opens by itself the first time that phone signs in to the app with an SMS code (POST /auth/otp/send, then /auth/otp/verify). The phone is matched whatever its spelling: 054-1234567, +972 54 123 4567 and 972541234567 are one number; a number outside Israel needs its country code. Calling again for the same phone sets its role again, and switches back on a user who was switched off. Roles: editor (reads and writes), viewer (reads), submitter (creates). The app must still sign people in by phone code; a person who signs in another way (email and password, Google) is a different account, give them access with set_app_user_role after their first sign-in. A person whose phone gets no SMS (a kosher phone) can be let in by email instead: pass email (alone, or with phone to let in both); the access opens the first time that mailbox signs in with a code sent by email (POST /auth/otp/send with { email, organizationId, appId, channel: "email" } and no phone, then /auth/otp/verify). That sign-in is offered only while GET /auth/otp/options?appId=<app id> answers email: true; show its button only then. Pass at least one of phone and email. Requires organization owner or admin (an editor gets 403).',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      phone: z
        .string()
        .optional()
        .describe(
          'The phone number, e.g. "0541234567" or "+972541234567"; any spelling of an Israeli mobile, or any other number with its country code. Pass this or email, or both',
        ),
      email: z
        .string()
        .optional()
        .describe(
          "The email address of a person who signs in with a code by email (their phone gets no SMS). Pass this or phone, or both",
        ),
      role: z
        .enum(["viewer", "editor", "submitter"])
        .optional()
        .describe(
          "App-level access role: editor (reads and writes; the default), viewer (reads), submitter (creates)",
        ),
      expiresInDays: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe(
          "For a phone that has not signed in yet: days the waiting access stays valid (1-365). Omit and it waits with no time limit, which is the normal choice",
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, phone, email, role, expiresInDays, organizationId }) => {
      if (!phone && !email) {
        throw new Error("Pass phone or email (or both).");
      }
      const orgId = await resolveOrg(organizationId);
      const body: Record<string, unknown> = {};
      if (phone !== undefined) body.phone = phone;
      if (email !== undefined) body.email = email;
      if (role !== undefined) body.role = role;
      if (expiresInDays !== undefined) body.expiresInDays = expiresInDays;
      return ok(
        await getApi().request(
          "POST",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/users`,
          body,
        ),
      );
    },
  );

  tool(
    "set_app_user_role",
    'Change what an existing user of an app may do, or switch them off or back on. Takes the userId from list_app_users and at least one of role and isActive. It also puts on the app\'s access list a user who is not on it yet (hasAccessRow false in list_app_users), which is what an endpoint in row-level security mode "shared" checks: use it for someone who already signed in and is refused with 403. isActive false switches the user off in every mode: their calls are refused until it is set back to true; nothing of theirs is deleted. For a person who has not signed in yet there is no userId: use add_app_user with their phone. Requires organization owner or admin (an editor gets 403).',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      userId: z
        .string()
        .describe("The user's id (userId from list_app_users), a UUID; not their externalId"),
      role: z
        .enum(["viewer", "editor", "submitter"])
        .optional()
        .describe(
          "App-level access role: editor (reads and writes), viewer (reads), submitter (creates). Omit to keep the current one",
        ),
      isActive: z
        .boolean()
        .optional()
        .describe(
          "false switches the user off, true switches them back on. Omit to keep the current state",
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, userId, role, isActive, organizationId }) => {
      if (role === undefined && isActive === undefined) {
        return ok({ error: "Pass role, isActive, or both: there is nothing to change otherwise." });
      }
      const orgId = await resolveOrg(organizationId);
      const body: Record<string, unknown> = {};
      if (role !== undefined) body.role = role;
      if (isActive !== undefined) body.isActive = isActive;
      return ok(
        await getApi().request(
          "PATCH",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/users/${idSeg(userId)}`,
          body,
        ),
      );
    },
  );

  tool(
    "remove_app_user",
    "Take a person's access to an app away. Pass exactly one of two ids from list_app_users: userId, for someone who already signed in, switches them off (the same as set_app_user_role with isActive false: their calls are refused in every mode, nothing of theirs is deleted, and set_app_user_role or add_app_user switches them back on); pendingId, for a phone that add_app_user is still holding access for, cancels it, so that phone's first sign-in opens nothing. Requires organization owner or admin (an editor gets 403).",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      userId: z
        .string()
        .optional()
        .describe("The user's id (userId from list_app_users), a UUID. Pass this or pendingId"),
      pendingId: z
        .string()
        .optional()
        .describe(
          "Id of a waiting phone (id in the pending list of list_app_users, or pendingId from add_app_user), a UUID. Pass this or userId",
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, userId, pendingId, organizationId }) => {
      if ((userId === undefined) === (pendingId === undefined)) {
        return ok({ error: "Pass exactly one of userId and pendingId." });
      }
      const orgId = await resolveOrg(organizationId);
      const base = `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/users`;
      if (pendingId !== undefined) {
        return ok(await getApi().request("DELETE", `${base}/pending/${pendingId}`));
      }
      return ok(
        await getApi().request("PATCH", `${base}/${userId}`, { isActive: false }),
      );
    },
  );

  tool(
    "create_app_invite",
    'Create an invite code for an app (8 characters shown as XXXX-XXXX, typed without regard to case or the dash). The person signs up or signs in through the app with the code: the app sends it as inviteCode with POST /auth/otp/verify, /auth/register-external or /auth/google-external, after it may check it with POST /auth/invites/check. An invite does one or both of two things, and must do at least one: itemId links the new user to that row, so they "are" the row for every endpoint in row-level security mode "relation" (invite a trainee to her own Trainees row, or a coach to his Coaches row); role puts them on the app\'s access list (viewer, editor or submitter), which is what mode "shared" endpoints check. A valid code also admits a new person into an organization whose registration policy is "invite" or "closed" (configure_external_access). An existing access row is never changed by an invite: it does not re-enable a user who was switched off and does not raise a role. Requires organization owner or admin (an editor gets 403). To let the app\'s own users invite (a coach invites his trainees from inside the app), set allowInvites on the relation endpoint instead; the app then calls POST /apps/{appSlug}/api/{endpointSlug}/{itemId}/invites.',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      itemId: z
        .string()
        .optional()
        .describe(
          "Id of the row the new user becomes (from query_items); any live row in the app's organization. Required unless role is given",
        ),
      role: z
        .enum(["viewer", "editor", "submitter"])
        .optional()
        .describe(
          "App-level access role granted on sign-up: viewer (reads), submitter (creates), editor (reads and writes). Omit to grant no access row. Required unless itemId is given",
        ),
      maxUses: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe(
          "How many people may use the code, 1 to 1000; defaults to 1 (one person)",
        ),
      expiresInDays: z
        .number()
        .min(1)
        .max(365)
        .optional()
        .describe("Days until the code stops working, 1 to 365; defaults to 30"),
      label: z
        .string()
        .max(120)
        .optional()
        .describe(
          'Shown to whoever checks the code before signing up, e.g. "Dana, trainee of coach Avi"; up to 120 characters. Do not put anything private in it: the check is public',
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      appId,
      itemId,
      role,
      maxUses,
      expiresInDays,
      label,
      organizationId,
    }: {
      appId: string;
      itemId?: string;
      role?: string;
      maxUses?: number;
      expiresInDays?: number;
      label?: string;
      organizationId?: string;
    }) => {
      if (!itemId && !role) {
        return ok({
          error:
            "An invite has to do something: pass itemId (the row the new user becomes), role (viewer, editor or submitter), or both.",
        });
      }
      const orgId = await resolveOrg(organizationId);
      const body: Record<string, unknown> = {};
      if (itemId !== undefined) body.itemId = itemId;
      if (role !== undefined) body.role = role;
      if (maxUses !== undefined) body.maxUses = maxUses;
      if (expiresInDays !== undefined) body.expiresInDays = expiresInDays;
      if (label !== undefined) body.label = label;
      const invite = await getApi().request<any>(
        "POST",
        `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/invites`,
        body,
      );
      return ok({
        invite,
        howToUse:
          'Give the code to the person. The app sends it as "inviteCode" in the body of POST /auth/otp/verify, /auth/register-external or /auth/google-external. POST /auth/invites/check { "code" } tells the app, without a token, whether it still works.',
      });
    },
  );

  tool(
    "list_app_invites",
    "List the invite codes of an app, newest first (the latest 200): the ones created with create_app_invite and the ones the app's own users minted through a relation endpoint with allowInvites (createdVia admin or app). Each carries id, code, itemId, role, label, maxUses, useCount, expiresAt, revokedAt and status: active, used (no uses left), expired or revoked.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/invites`,
        ),
      );
    },
  );

  tool(
    "revoke_app_invite",
    "Revoke an invite code so nobody else can sign up with it. People who already used it stay linked to their row and keep their access; to cut one of them off use unlink_app_user. Cannot be undone, create a new invite instead. Requires organization owner or admin. Get the invite id (not the code) from list_app_invites.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      inviteId: z
        .string()
        .describe("Invite id, the id field from list_app_invites (a UUID, not the code)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, inviteId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "DELETE",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/invites/${idSeg(inviteId)}`,
        ),
      );
    },
  );

  tool(
    "check_invite_code",
    'Check whether an invite code works right now, the way an app does before sign-up (POST /auth/invites/check, the same public route, limited to 10 calls a minute per address). A working code answers { valid: true, organizationId, app: { name, slug }, label, expiresAt }; anything else (unknown, revoked, expired, used up, its row deleted, its app switched off or deleted) answers only { valid: false }, with no reason, by design. It does not use the code up. For the reason a code stopped working, read its status in list_app_invites.',
    {
      code: z
        .string()
        .describe('The invite code, e.g. "K7PM-4XQ2"; case and the dash do not matter'),
    },
    async ({ code }: { code: string }) =>
      ok(await getApi().request("POST", "/auth/invites/check", { code })),
  );

  tool(
    "link_app_user",
    'Link an existing user of an app to a row, so the user "is" that row for every endpoint in row-level security mode "relation": link a coach to his Coaches row and he reaches the trainees whose Coach column points at it. This is the manual form of what an invite code does at sign-up; use it for someone who already has an account (find the userId with list_app_users). A user may be linked to several rows, and linking the same pair again changes nothing. The user must already be a member of the app\'s organization (anyone who signed in to the app is) and the row must be a live row in that organization, otherwise 404. Requires organization owner or admin.',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      userId: z
        .string()
        .describe("The user's id (userId from list_app_users), a UUID; not their externalId"),
      itemId: z
        .string()
        .describe("Id of the row that stands for this user (from query_items)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, userId, itemId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "POST",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/users/${idSeg(userId)}/links`,
          { itemId },
        ),
      );
    },
  );

  tool(
    "list_app_user_links",
    'List the rows one user of an app is linked to, oldest first: each link has itemId, source (invite or admin) and createdAt. These are the rows the user "is" under row-level security mode "relation". A user can also stand for a row with no link at all, through identityPhoneColumn or identityEmailColumn; those matches are computed on every request and do not appear here.',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      userId: z
        .string()
        .describe("The user's id (userId from list_app_users), a UUID"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, userId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/users/${idSeg(userId)}/links`,
        ),
      );
    },
  );

  tool(
    "unlink_app_user",
    "Remove the link between a user of an app and a row: the user stops being that row, and at once loses the rows of every relation endpoint they reached through it. The account, the row and the user's app access are not touched, and nothing is deleted. A user matched to the row by identityPhoneColumn or identityEmailColumn still reaches it; change the phone or email in the row to end that. Requires organization owner or admin. Removing a link that does not exist also answers success.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      userId: z
        .string()
        .describe("The user's id (userId from list_app_users), a UUID"),
      itemId: z
        .string()
        .describe("Id of the linked row (itemId from list_app_user_links)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, userId, itemId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "DELETE",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/users/${idSeg(userId)}/links/${idSeg(itemId)}`,
        ),
      );
    },
  );

  // ── Roles and board policies (permissions plan, stage 1) ───────────────
  // Roles are per project; endpoints in rowLevelSecurity mode "policy" enforce
  // what a board policy says. All of the admin routes need organization owner
  // or admin.
  const permBase = (orgId: string, appId: string) =>
    `/organizations/${idSeg(orgId)}/apps/${encodeURIComponent(appId)}/permissions`;
  // A refused policy comes back as 400 POLICY_INVALID with an errors list
  // naming each problem; the plain error message keeps only the headline, so
  // the whole body goes back for the builder to fix from.
  const policyWrite = async (run: () => Promise<unknown>) => {
    try {
      return ok(await run());
    } catch (e) {
      if (
        e instanceof TaskLiteApiError &&
        e.status === 400 &&
        e.body &&
        typeof e.body === "object"
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                { status: e.status, ...(e.body as object) },
                null,
                2,
              ),
            },
          ],
        };
      }
      throw e;
    }
  };
  const appIdShape = z
    .string()
    .describe("App id or slug (from list_apps / create_app)");
  const orgIdShape = z
    .string()
    .optional()
    .describe(
      "Organization id; defaults to the credential organization when omitted",
    );
  const roleKeyShape = z
    .string()
    .describe(
      'Role key: a short stable id such as "manager" or "agent" (what policies name). Built-in keys: "*" (every signed-in user of the app) and "public" (anonymous visitors); they need no definition and no grant',
    );

  tool(
    "list_app_roles",
    "List the business roles of an app's project, as { roles: [{ key, label }] }. Roles are what board policies (set_board_policy) name in their `roles` lists; they are separate from the app access role (viewer, editor, submitter) of add_app_user. Requires organization owner or admin.",
    { appId: appIdShape, organizationId: orgIdShape },
    async ({ appId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(await getApi().request("GET", `${permBase(orgId, appId)}/roles`));
    },
  );

  tool(
    "define_app_role",
    'Create a business role of an app\'s project, or change the label of an existing one (calling again with the same key and a label updates the label). A role is only a name; what it may do is written in the board policies. Example: key "manager", label "Agents manager". Roles can also come from the data itself with set_policy_identity (an employees board with a role column) instead of grant_app_role per person. Requires organization owner or admin.',
    {
      appId: appIdShape,
      key: z
        .string()
        .describe('Role key, e.g. "manager". Lowercase letters, digits, dash or underscore are safest; "*" and "public" are built in and cannot be defined'),
      label: z
        .string()
        .optional()
        .describe('Display name, e.g. "Agents manager". Defaults to the key'),
      organizationId: orgIdShape,
    },
    async ({ appId, key, label, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      const base = permBase(orgId, appId);
      const listed = await getApi().request<{ roles?: Array<{ key: string }> }>(
        "GET",
        `${base}/roles`,
      );
      const exists = (listed?.roles ?? []).some((r) => r.key === key);
      if (exists) {
        if (label === undefined) {
          return ok({ error: `Role "${key}" already exists; pass a label to change it.` });
        }
        return ok(
          await getApi().request(
            "PATCH",
            `${base}/roles/${encodeURIComponent(key)}`,
            { label },
          ),
        );
      }
      return ok(
        await getApi().request("POST", `${base}/roles`, {
          key,
          ...(label !== undefined ? { label } : {}),
        }),
      );
    },
  );

  tool(
    "delete_app_role",
    "Delete a business role of an app's project. Check first with list_app_role_grants who holds it and with get_board_policy where policies still name it: a policy that names a role that no longer exists simply matches nobody. Requires organization owner or admin.",
    { appId: appIdShape, key: roleKeyShape, organizationId: orgIdShape },
    async ({ appId, key, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "DELETE",
          `${permBase(orgId, appId)}/roles/${encodeURIComponent(key)}`,
        ),
      );
    },
  );

  tool(
    "grant_app_role",
    "Give an app user a business role (a user can hold several). Takes the userId from list_app_users and a role key from list_app_roles. expiresAt makes the grant temporary. Granting the same pair again changes only expiresAt. This is for personal exceptions; for a whole team prefer set_policy_identity, which reads the roles from an employees board. Requires organization owner or admin.",
    {
      appId: appIdShape,
      userId: z
        .string()
        .describe("The user's id (userId from list_app_users), a UUID"),
      roleKey: roleKeyShape,
      expiresAt: z
        .string()
        .optional()
        .describe("ISO 8601 date-time when the grant ends. Omit for no end"),
      organizationId: orgIdShape,
    },
    async ({ appId, userId, roleKey, expiresAt, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("POST", `${permBase(orgId, appId)}/grants`, {
          userId,
          roleKey,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        }),
      );
    },
  );

  tool(
    "revoke_app_role",
    "Take a business role away from an app user (a grant made with grant_app_role). A role the user gets from the employees board (set_policy_identity) is not a grant: change the board row instead. Revoking a grant that does not exist also succeeds. Requires organization owner or admin.",
    {
      appId: appIdShape,
      userId: z
        .string()
        .describe("The user's id (userId from list_app_users), a UUID"),
      roleKey: roleKeyShape,
      organizationId: orgIdShape,
    },
    async ({ appId, userId, roleKey, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "DELETE",
          `${permBase(orgId, appId)}/grants/${encodeURIComponent(userId)}/${encodeURIComponent(roleKey)}`,
        ),
      );
    },
  );

  tool(
    "list_app_role_grants",
    "List the role grants of an app's project, as { grants }: who holds which role and until when. Pass userId to see one person's. Roles that come from the employees board (set_policy_identity) are not grants and are not listed here; explain_access with a userId shows the roles a person ends up with. Requires organization owner or admin.",
    {
      appId: appIdShape,
      userId: z
        .string()
        .optional()
        .describe("Only this user's grants (userId from list_app_users)"),
      organizationId: orgIdShape,
    },
    async ({ appId, userId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      const q = userId ? `?userId=${encodeURIComponent(userId)}` : "";
      return ok(
        await getApi().request("GET", `${permBase(orgId, appId)}/grants${q}`),
      );
    },
  );

  tool(
    "get_policy_identity",
    "Read the project's role identity: which board holds the people and how their rows map to roles (see set_policy_identity). Returns { identity }, null when none is set. Requires organization owner or admin.",
    { appId: appIdShape, organizationId: orgIdShape },
    async ({ appId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("GET", `${permBase(orgId, appId)}/identity`),
      );
    },
  );

  tool(
    "set_policy_identity",
    'Derive "who is this user and what is their role" from the data, instead of a grant per person: point at the employees board, its phone/email column, the column that says what each person does, and a map from that column\'s values to role keys. A signed-in user whose verified phone (or email) is in a row of that board gets that row\'s roles; a row that is not active gives none. Full replace. Example: { "board": "<Employees board id>", "phoneColumn": "<Phone column id>", "roleColumn": "<Position column id>", "roleMap": { "Agent": ["agent"], "Agents manager": ["manager"], "Owner": ["owner"] }, "activeColumn": "<Status column id>", "activeValues": ["Active"] }. Board and columns are ids (get_board_schema). A grant (grant_app_role) adds to what the board gives. Requires organization owner or admin.',
    {
      appId: appIdShape,
      identity: z
        .object({
          board: z.string().describe("Id of the board whose rows stand for people"),
          phoneColumn: z.string().optional().describe("Phone column id on that board"),
          emailColumn: z.string().optional().describe("Email column id on that board"),
          roleColumn: z
            .string()
            .describe("Column id whose value says the person's position"),
          roleMap: z
            .record(z.array(z.string()))
            .describe('Value of roleColumn to role keys, e.g. { "Agent": ["agent"] }'),
          activeColumn: z
            .string()
            .optional()
            .describe("Column id that says whether the person is still active"),
          activeValues: z
            .array(z.string())
            .optional()
            .describe("Values of activeColumn that count as active"),
        })
        .strict(),
      organizationId: orgIdShape,
    },
    async ({ appId, identity, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return policyWrite(() =>
        getApi().request("PUT", `${permBase(orgId, appId)}/identity`, identity),
      );
    },
  );

  tool(
    "get_board_policy",
    'Read a board\'s access policy: { boardId, policy, updatedAt, updatedBy }, policy null when the board has none. A policy only takes effect on endpoints whose rowLevelSecurity mode is "policy". Requires organization owner or admin.',
    {
      appId: appIdShape,
      boardId: z.string().describe("Board id (from list_boards)"),
      organizationId: orgIdShape,
    },
    async ({ appId, boardId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "GET",
          `${permBase(orgId, appId)}/boards/${encodeURIComponent(boardId)}/policy`,
        ),
      );
    },
  );

  tool(
    "get_permission_history",
    "What changed in who may do what in an app, newest first: role defined, renamed or deleted (with who lost it), a role granted or revoked, the identity board set or cleared, a board policy set or deleted. Each change has when (at), who made it (by), the role, board or user it is about, and the value before and after. The server keeps it 180 days. A role that comes from the people board (set_policy_identity) changes by editing that row, and that change is in the row's history (get_item_history), not here. Requires organization owner or admin.",
    {
      appId: appIdShape,
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("How many changes (default 50, at most 200)"),
      before: z
        .string()
        .optional()
        .describe(
          "ISO 8601 time: only changes older than it (the at of the last change of the previous page)",
        ),
      organizationId: orgIdShape,
    },
    async ({ appId, limit, before, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      const qs = new URLSearchParams();
      if (limit !== undefined) qs.set("limit", String(limit));
      if (before) qs.set("before", before);
      const q = qs.toString();
      return ok(
        await getApi().request(
          "GET",
          `${permBase(orgId, appId)}/history${q ? `?${q}` : ""}`,
        ),
      );
    },
  );

  tool(
    "set_board_policy",
    `Set who may read, write, create and delete rows of a board, and which columns, as a JSON document (a FULL REPLACE of the board's policy; read get_board_policy first to change part of one). It is enforced on the app's endpoints of this board whose rowLevelSecurity.mode is "policy" (create_app_endpoint / update_app_endpoint). Organization owners, admins and editors using the app are let through unless internalBypass is false. Fields:
- schemaVersion: 1 (required).
- internalBypass: default true.
- rows.read / rows.write: a list of { roles, scope }. scope is "all", { "mine": "<column id>" } (rows whose column points at the caller: a relation to the row that stands for them, their verified phone or email, or a people column; add "via": "<relation column id>" for one more hop, or "via": ["<id>", "<id>"] for two, e.g. tenant -> apartment -> framework -> staff is { "mine": "<tenant.apartment>", "via": ["<apartment.framework>", "<framework.managers>"] }; each hop is a relation column of the board the step before points to, and the last one ends at the people board), { "created": true } (rows they created through the app) or { "where": CONDITION } (rows a condition selects, e.g. open cases older than 3 days, for an escalation view). A user gets the union of the rules that name any of their roles; no rule for their roles means no access.
- rows.create / rows.delete: plain role lists.
- columns: { "<column id or reserved field>": { "read": ACCESS, "write": ACCESS } }. ACCESS is a role list, or { "roles": [...], "orMine": "<column id>" } (these roles, or anyone for whom the row is theirs by that column). A column without an entry follows the row rules. An EMPTY list ("write": []) locks the column for everyone through the app: use it for assignedTo and for any field only an admin or an action may change. Reserved fields are title, description, status, priority, dueDate and assignedTo, addressed by those names. Reserved fields are open to anyone who may write the row unless you lock them, so lock assignedTo.
- CONDITION (in where, rules.when): { "all": [c...] } | { "any": [c...] } | { "not": c } | a leaf { "col": "<column id or reserved field>", "op": OP, ... }. OP: eq / neq (with "value"), in (value is a list), empty, notEmpty, isMe (the column points at the caller; optional "via", one column id or a list of two), olderThan (col is updatedAt, createdAt or a date column; give "hours" or "days"), changed (this write sets col; only in rules). No free expressions.
- rules: [{ "id", "when": CONDITION, "deny": { "write": "*" | [column ids], "except": [roles] }, "require": [column ids that must be filled after the write], "except": [roles], "message" }]. deny is judged on the row as it is BEFORE the write, require AFTER it. Rules bind people acting through the app; internal bypass users and an action's own columns are not held to deny.
- actions: { "<name>": { "roles": [...], "input": { "<input name>": { "col": "<column id the value is written to>", "required": true } }, "set": { "<column id>": constant }, "event": "TRANSFER", "scope": "write" | "read", "approval": "<approval workflow id of the board>" } }. An action is role-gated, validates its input (an input without col is only data; "reason" is always accepted and goes to the history), writes its set and bound inputs in one transaction, and records event and reason in the history. It is the only way to change a column whose write is []. With approval it files a request for that workflow instead of writing; the write happens when the last step approves. Roles named by approval steps must exist (define_app_role). Actions run through the App API only (see below).
Frontends run an action with POST /apps/<slug>/api/<endpoint>/<itemId>/actions/<name> and the inputs as the body; approvers read GET /apps/<slug>/api/me/approvals and answer POST /apps/<slug>/api/approvals/<requestId>/decide { "decision": "approve" | "reject", "comment"? }; GET /apps/<slug>/api/me/permissions lists the actions the caller may run as [{ name, allowed, roles, inputs, approval, event, scope }]. There is no MCP tool that runs an action.
Roles are keys from list_app_roles, plus "*" (any signed-in user) and "public". Column ids come from get_board_schema. An invalid document is refused with POLICY_INVALID and an errors list naming each problem. Example (agents see and edit only their own cases, the manager sees and edits all, bookkeeping reads all, commission is visible to the owner, the manager and to the agent on his own rows):
{ "schemaVersion": 1,
  "rows": {
    "read":  [ { "roles": ["owner","manager","bookkeeping"], "scope": "all" },
               { "roles": ["agent"], "scope": { "mine": "<agent column id>" } } ],
    "write": [ { "roles": ["owner","manager"], "scope": "all" },
               { "roles": ["agent"], "scope": { "mine": "<agent column id>" } } ],
    "create": ["owner","manager","agent"],
    "delete": ["owner"] },
  "columns": {
    "<commission column id>": { "read": { "roles": ["owner","manager"], "orMine": "<agent column id>" }, "write": ["owner"] },
    "<agent column id>": { "write": ["owner","manager"] },
    "assignedTo": { "write": [] } },
  "rules": [ { "id": "lock", "when": { "all": [ { "col": "<locked column id>", "op": "eq", "value": true } ] },
               "deny": { "write": "*", "except": ["owner","manager"] }, "message": "The case is locked to its agent" } ],
  "actions": {
    "transfer": { "roles": ["owner","manager"], "input": { "agent": { "col": "<agent column id>", "required": true }, "reason": { "required": true } },
                  "set": { "<locked column id>": false }, "event": "TRANSFER" },
    "unlock":   { "roles": ["owner","manager"], "input": { "reason": { "required": true } }, "set": { "<locked column id>": false }, "event": "UNLOCK" },
    "exception": { "roles": ["agent"], "input": { "reason": { "required": true } }, "set": { "<exception column id>": true }, "approval": "<workflow id, a role step>" } } }
(The Achituv shape: a locked case cannot be edited except by the owner and the manager; transfer and unlock are the only way to change the agent or the lock, with a recorded reason; an exception asks a role step for approval.) Test it with explain_access and simulate_request before telling the user it is done. Requires organization owner or admin.`,
    {
      appId: appIdShape,
      boardId: z.string().describe("Board id (from list_boards)"),
      policy: z
        .record(z.unknown())
        .describe(
          'The policy document as an object (not a string), e.g. { "schemaVersion": 1, "rows": { ... } }',
        ),
      organizationId: orgIdShape,
    },
    async ({ appId, boardId, policy, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return policyWrite(() =>
        getApi().request(
          "PUT",
          `${permBase(orgId, appId)}/boards/${encodeURIComponent(boardId)}/policy`,
          policy,
        ),
      );
    },
  );

  tool(
    "delete_board_policy",
    'Remove a board\'s access policy. An endpoint of that board in rowLevelSecurity mode "policy" then has no policy to follow; check what it allows afterwards with explain_access before leaving it on a live app. Requires organization owner or admin.',
    {
      appId: appIdShape,
      boardId: z.string().describe("Board id (from list_boards)"),
      organizationId: orgIdShape,
    },
    async ({ appId, boardId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "DELETE",
          `${permBase(orgId, appId)}/boards/${encodeURIComponent(boardId)}/policy`,
        ),
      );
    },
  );

  tool(
    "explain_access",
    "Say what a user, or a list of roles, may do on a board under its policy: which rows they read and write, which columns, create and delete. Pass boardId and exactly one of userId (an app user from list_app_users; the answer includes the roles that person has) or roles (role keys, to try a role before anyone holds it). Changes nothing; use it after every set_board_policy. Requires organization owner or admin.",
    {
      appId: appIdShape,
      boardId: z.string().describe("Board id (from list_boards)"),
      userId: z
        .string()
        .optional()
        .describe("An app user's id (from list_app_users). Pass this or roles"),
      roles: z
        .array(z.string())
        .optional()
        .describe('Role keys to explain, e.g. ["agent"]. Pass this or userId'),
      organizationId: orgIdShape,
    },
    async ({ appId, boardId, userId, roles, organizationId }) => {
      if ((userId === undefined) === (roles === undefined)) {
        return ok({ error: "Pass exactly one of userId and roles." });
      }
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("POST", `${permBase(orgId, appId)}/explain`, {
          boardId,
          ...(userId !== undefined ? { userId } : { roles }),
        }),
      );
    },
  );

  tool(
    "simulate_request",
    "Dry-run one app API request in the name of a user and get the verdict (allowed or refused, and why), changing nothing: the endpoint slug, the HTTP method (or the name of a policy action, with its itemId) and optionally the column keys the body would carry. Use it to prove that a forbidden thing is refused (an agent PATCHing assignedTo, reading another agent's row) and an allowed one passes. Requires organization owner or admin.",
    {
      appId: appIdShape,
      userId: z
        .string()
        .describe("The app user the request is made as (from list_app_users)"),
      endpoint: z
        .string()
        .describe("Endpoint slug (from list_app_endpoints)"),
      method: z
        .enum(["GET", "POST", "PATCH", "PUT", "DELETE"])
        .optional()
        .describe("HTTP method of the request. Pass this or action"),
      action: z
        .string()
        .optional()
        .describe("Name of a policy action to try on itemId (needs itemId) instead of a plain method"),
      itemId: z
        .string()
        .optional()
        .describe("The row the request is about (PATCH, DELETE, single GET)"),
      bodyKeys: z
        .array(z.string())
        .optional()
        .describe("Field or column keys the request body would write"),
      organizationId: orgIdShape,
    },
    async ({ appId, userId, endpoint, method, action, itemId, bodyKeys, organizationId }) => {
      if (!method && !action) {
        return ok({ error: "Pass method, or action together with itemId." });
      }
      if (action && !itemId) {
        return ok({ error: "An action runs on a row: pass itemId." });
      }
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request("POST", `${permBase(orgId, appId)}/simulate`, {
          userId,
          endpoint,
          ...(method !== undefined ? { method } : {}),
          ...(action !== undefined ? { action } : {}),
          ...(itemId !== undefined ? { itemId } : {}),
          ...(bodyKeys !== undefined ? { bodyKeys } : {}),
        }),
      );
    },
  );

  tool(
    "get_item_history",
    "Read the change history of one item (row), newest first: who changed which field, from what to what, when, through which channel, with the event and reason when a named action made the change. Returns { items: [{ field, fieldId, from, to, at, actor: { userId, name }, channel, event, reason }], nextBefore }. Page backwards by passing nextBefore as `before`. Needs access to the item's board.",
    {
      itemId: z.string().describe("Item (row) id, from query_items"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Entries per page (server default when omitted)"),
      before: z
        .string()
        .optional()
        .describe("The nextBefore of the previous page, to read older entries"),
      organizationId: orgIdShape,
    },
    async ({ itemId, limit, before, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      const q = new URLSearchParams();
      if (limit !== undefined) q.set("limit", String(limit));
      if (before !== undefined) q.set("before", before);
      const qs = q.toString();
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/items/${encodeURIComponent(itemId)}/history${qs ? `?${qs}` : ""}`,
        ),
      );
    },
  );

  tool(
    "create_app_api_key",
    "Create an API key for an app. SECURITY: the key must live server-side only (env var, Next.js API routes), never in browser code. If the app has its own users, the server also sends `X-App-User: <user id>` with the key so per-user endpoints know who is acting.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      name: z.string().optional().describe("Human-readable name"),
      scopes: z
        .array(z.enum(["read", "write", "email", "ai"]))
        .optional()
        .describe(
          'Permissions on the key: "read", "write", "email", "ai". Omit to match the app: write when any endpoint accepts POST, PATCH or DELETE. Sending email from the app server (POST /apps/<slug>/api/_email/send) needs the key to include "email" or "write"; a read-only key is refused with 403 APP_KEY_SCOPE_REQUIRED. Running the app\'s AI actions from its server (POST /apps/<slug>/api/_ai/v1/run, see configure_app_settings ai) needs "ai"; "write" does not include it.',
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, name, scopes, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "POST",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/api-keys`,
          {
            name: name || "frontend",
            ...(scopes?.length ? { scopes } : {}),
          },
        ),
      );
    },
  );

  // ── One-call backend ───────────────────────────────────────────────────────
  // The model designs; this executes. Ten tool calls became one because every
  // one of them was a place for the user to see plumbing: organization ids,
  // reserved aliases, column ids, and ten verbose results (an external review
  // of the ChatGPT connector scored exactly those). Deterministic, no model
  // in here, the caller already is one.
  const RESERVED_ALIASES = new Set([
    "id",
    "title",
    "description",
    "status",
    "priority",
    "duedate",
    "assignedto",
    "createdat",
    "updatedat",
    "order",
    "appuserid",
  ]);
  const toAlias = (name: string, index: number, used: Set<string>): string => {
    let base = name
      .replace(/[^A-Za-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .filter(Boolean)
      .map((w, i) =>
        i === 0
          ? w.charAt(0).toLowerCase() + w.slice(1)
          : w.charAt(0).toUpperCase() + w.slice(1),
      )
      .join("");
    if (!base || /^\d/.test(base)) base = `field${index + 1}`;
    if (RESERVED_ALIASES.has(base.toLowerCase())) base = `${base}Value`;
    let alias = base;
    let n = 2;
    while (used.has(alias.toLowerCase())) alias = `${base}${n++}`;
    used.add(alias.toLowerCase());
    return alias;
  };
  const toSlug = (name: string, index: number, used: Set<string>): string => {
    let base = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!base) base = `board-${index + 1}`;
    let slug = base;
    let n = 2;
    while (used.has(slug)) slug = `${base}-${n++}`;
    used.add(slug);
    return slug;
  };

  tool(
    "build_backend",
    'Build a whole backend in one call from a spec you compose: the project, its boards, their typed columns (including relations between the boards), optional sample rows, and optionally a published REST API with one endpoint per board and a server-side key. Use it whenever the user describes a system ("a backend for my repair shop: customers, orders, payments") instead of calling create_project, create_board, create_column, create_app, publish_app, create_app_endpoint and create_app_api_key one by one. You do the design, pick column types by meaning (phone, date, currency, dropdown/status with options for closed choices), link boards with a relation column (type "relation", relatedBoard: "<board name in this spec>", relationType: many_to_one for an order→customer link), and this tool executes it and returns one compact summary. API field names are derived from column names and never collide with reserved item fields, so there is nothing to retry. Boards are created as plain data tables (kind "data": only the columns you define, no task fields); set kind "tasks" on a board where people track work to do and want status, priority, assignee and due date built in. Every row still has a title. When the API has its own users, api.rowLevelSecurity: true gives every endpoint mode "owner"; a board may carry its own rowLevelSecurity instead (mode shared, phone or relation, with columns named as in this spec), e.g. Coaches { mode: "phone", phoneColumn: "Phone" } and Trainees { mode: "relation", relationColumn: "Coach", identityPhoneColumn: "Phone", allowInvites: true }.',
    {
      project: z
        .object({
          name: z.string().describe('Project name, e.g. "Bike Repair Shop"'),
          description: z
            .string()
            .optional()
            .describe("One line on what the system is for"),
        })
        .describe("The project that holds the boards"),
      boards: z
        .array(
          z.object({
            name: z
              .string()
              .describe('Board (table) name, e.g. "Repair Orders"'),
            description: z
              .string()
              .optional()
              .describe("One line on what a row is"),
            kind: z
              .enum(["tasks", "data"])
              .optional()
              .describe(
                '"data" (default here): a plain table with only the columns you define, right for customers, products, orders, payments. "tasks": also the built-in task columns (status, priority, assignee, due date, tags), only for boards where people track work to do.',
              ),
            columns: z
              .array(
                z.object({
                  name: z
                    .string()
                    .describe(
                      'Column name as the user would say it, e.g. "Customer", "Phone", "Repair Status"',
                    ),
                  type: z
                    .string()
                    .describe(
                      "text, rich_text, number, currency, date, datetime, phone, email, link, checkbox, dropdown, status, priority, rating, file, people, relation, label, duration",
                    ),
                  options: z
                    .array(z.string())
                    .optional()
                    .describe(
                      'The closed choices for dropdown/status/priority, e.g. ["Received","In Repair","Ready","Completed"]',
                    ),
                  required: z
                    .boolean()
                    .optional()
                    .describe("Reject API creates that leave it blank"),
                  validation: z
                    .record(z.any())
                    .optional()
                    .describe(
                      "{ unique, min, max, minLength, maxLength, pattern, patternMessage }",
                    ),
                  relatedBoard: z
                    .string()
                    .optional()
                    .describe(
                      'relation columns only: the name of another board in this spec that this column links to, e.g. "Customers"',
                    ),
                  relationType: z
                    .enum([
                      "many_to_one",
                      "one_to_many",
                      "many_to_many",
                      "one_to_one",
                    ])
                    .optional()
                    .describe(
                      "relation columns only. many_to_one: many rows here point at one row there (an order has one customer; a payment has one order). one_to_many: one row here owns many there. many_to_many: both sides several (a job has several tags). one_to_one: exactly one each way. Defaults to many_to_many, which is rarely what a business model means, say it.",
                    ),
                  settings: z
                    .record(z.any())
                    .optional()
                    .describe(
                      'Other type settings, e.g. { currency: "ILS" }. (relatedBoardName / relationType are also accepted here for compatibility.)',
                    ),
                  alias: z
                    .string()
                    .optional()
                    .describe(
                      "API field name to use instead of the derived one (letters, digits, underscore; not a reserved item field)",
                    ),
                }),
              )
              .min(1)
              .describe("Typed columns of the board"),
            rowLevelSecurity: BUILD_RLS_SCHEMA.optional().describe(
              'Row-level security of this board\'s endpoint, used only when "api" is given; overrides api.rowLevelSecurity for this board. Columns are given by NAME as written in this spec (the ids do not exist yet). Only the keys listed here exist; an unknown key is refused, not ignored',
            ),
            rows: z
              .array(z.record(z.any()))
              .optional()
              .describe(
                'Optional sample rows keyed by column name, e.g. [{ "Customer": "Sam Miller", "Phone": "052-555-0142", "Price": 80 }]. "title" sets the row title; without it the first plain text value is used, and failing that the row is named after its board and position. A row that other boards reference must carry a title (or a text value) so the reference can be resolved. A relation cell takes the title(s) of rows in the related board (any order in the spec; rows are created in dependency order).',
              ),
          }),
        )
        .min(1)
        .describe("The boards (tables) of the backend, in any order"),
      api: z
        .object({
          name: z
            .string()
            .optional()
            .describe('App name; defaults to "<project> API"'),
          methods: z
            .array(z.enum(["GET", "POST", "PATCH", "DELETE"]))
            .optional()
            .describe(
              "HTTP methods every endpoint accepts; defaults to all four",
            ),
          rowLevelSecurity: z
            .boolean()
            .optional()
            .describe(
              'true when the app has its own users and each may see only their rows (the caller then sends X-App-User): every endpoint gets mode "owner", except a board that carries its own rowLevelSecurity. For shared, phone or relation modes set rowLevelSecurity on the board itself',
            ),
        })
        .optional()
        .describe(
          "Include to publish a REST API over every board and mint a key; omit for a boards-only build",
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; needed only when the account belongs to several (the error then lists them)",
        ),
    },
    async ({ project, boards, api, organizationId }) => {
      // Validate the whole spec before creating anything: a half-built project
      // after a spec error is worse than a clear refusal.
      const problems: string[] = [];
      const boardNames = new Set(
        boards.map((b: { name: string }) => b.name.toLowerCase()),
      );
      for (const b of boards) {
        for (const c of b.columns) {
          if (
            (c.type === "dropdown" ||
              c.type === "status" ||
              c.type === "priority") &&
            !c.options?.length &&
            !(c.settings as any)?.options
          ) {
            problems.push(`${b.name}.${c.name}: ${c.type} needs options`);
          }
          if (c.alias && RESERVED_ALIASES.has(c.alias.toLowerCase())) {
            problems.push(
              `${b.name}.${c.name}: alias "${c.alias}" is a reserved item field`,
            );
          }
          if (c.type === "relation") {
            const target = String(
              c.relatedBoard ?? (c.settings as any)?.relatedBoardName ?? "",
            ).toLowerCase();
            if (!target || !boardNames.has(target)) {
              problems.push(
                `${b.name}.${c.name}: relation needs relatedBoard naming a board in this spec (have: ${boards.map((x: { name: string }) => x.name).join(", ")})`,
              );
            }
          } else if (c.relatedBoard || c.relationType) {
            problems.push(
              `${b.name}.${c.name}: relatedBoard/relationType only apply to type "relation" (got ${c.type})`,
            );
          }
        }
      }
      // Sample rows that link to other boards: the referenced row must be in
      // the spec (its title, or its first text value). Checked here so a typo
      // is refused before anything is built rather than reported as a note.
      const specTitles = new Map<string, Set<string>>();
      // Rows with neither a title nor a plain text value: they are built
      // (their title becomes "Orders 3") but nothing can reference them, so
      // say that plainly instead of reporting a missing title elsewhere.
      const untitled = new Map<string, number>();
      for (const b of boards) {
        const titles = new Set<string>();
        for (const row of b.rows || []) {
          const cols = b.columns;
          let title = typeof row.title === "string" ? row.title : "";
          if (!title) {
            for (const [k, v] of Object.entries(row)) {
              const col = cols.find(
                (c: { name: string }) =>
                  c.name.toLowerCase() === k.toLowerCase(),
              );
              if (col && col.type !== "relation" && typeof v === "string") {
                title = v;
                break;
              }
            }
          }
          if (title) titles.add(title.toLowerCase());
          else
            untitled.set(
              b.name.toLowerCase(),
              (untitled.get(b.name.toLowerCase()) ?? 0) + 1,
            );
        }
        specTitles.set(b.name.toLowerCase(), titles);
      }
      for (const b of boards) {
        for (const row of b.rows || []) {
          for (const [k, v] of Object.entries(row)) {
            const col = b.columns.find(
              (c: { name: string }) => c.name.toLowerCase() === k.toLowerCase(),
            );
            if (!col) continue;
            if (
              (col.type === "dropdown" ||
                col.type === "status" ||
                col.type === "priority") &&
              col.options?.length &&
              typeof v === "string" &&
              !col.options.includes(v)
            ) {
              problems.push(
                `${b.name} row "${String(row.title ?? "")}": "${col.name}" = "${v}" is not one of its options (${col.options.join(", ")})`,
              );
              continue;
            }
            if (col.type !== "relation") continue;
            const rt = col.relationType ?? (col.settings as any)?.relationType;
            if (
              (rt === "many_to_one" || rt === "one_to_one") &&
              Array.isArray(v) &&
              v.length > 1
            ) {
              problems.push(
                `${b.name} row "${String(row.title ?? "")}": relation "${col.name}" is ${rt}, so it takes one title, not ${v.length}`,
              );
              continue;
            }
            const target = String(
              col.relatedBoard ?? (col.settings as any)?.relatedBoardName ?? "",
            ).toLowerCase();
            const have = specTitles.get(target) || new Set<string>();
            for (const want of (Array.isArray(v) ? v : [v]).map(String)) {
              if (!have.has(want.toLowerCase())) {
                const targetName = String(
                  col.relatedBoard ??
                    (col.settings as any)?.relatedBoardName ??
                    "",
                );
                const blank = untitled.get(target) ?? 0;
                problems.push(
                  `${b.name} row "${String(row.title ?? "")}": relation "${col.name}" names "${want}", but no row with that title is in the spec for ${targetName}` +
                    (blank
                      ? `. ${blank} row(s) of ${targetName} have no title and no text value, so nothing can reference them, give each row a title.`
                      : ""),
                );
              }
            }
          }
        }
      }
      // Row-level security named per board: every column it names must be in
      // the spec, on the board the server will look for it on.
      const rlsRefs = new Map<string, BuildRlsRefs>();
      for (const b of boards) {
        if (!b.rowLevelSecurity) continue;
        if (!api) {
          problems.push(
            `${b.name}.rowLevelSecurity: row-level security belongs to an endpoint, and this spec has no "api". Add api, or remove it.`,
          );
          continue;
        }
        const plan = planBuildRls(b, b.rowLevelSecurity, boards);
        problems.push(...plan.problems);
        rlsRefs.set(b.name.toLowerCase(), plan.refs);
      }
      if (problems.length) return ok({ built: false, problems });

      const orgId = await resolveOrg(organizationId);

      const client = getApi();
      const notes: string[] = [];
      // Publishing an app is the one step that can be refused by the plan.
      // Ask first: a refusal after the project exists leaves a half-built
      // backend behind, which is worse than never starting.
      if (api) {
        try {
          const sub = await client.request<any>(
            "GET",
            `/organizations/${idSeg(orgId)}/subscription`,
          );
          const allowed = sub?.plan?.features?.limits?.publishedApps;
          if (typeof allowed === "number") {
            const apps = await client.request<any>(
              "GET",
              `/organizations/${idSeg(orgId)}/apps`,
            );
            const list: any[] = Array.isArray(apps)
              ? apps
              : (apps?.items ?? apps?.data ?? []);
            const published = list.filter(
              (a) => a?.status === "published" && !a?.deletedAt,
            ).length;
            if (published >= allowed) {
              return ok({
                built: false,
                problems: [
                  `The ${sub?.plan?.name ?? "current"} plan allows ${allowed} published app${allowed === 1 ? "" : "s"} and this organization already has ${published}. Nothing was created. Archive an app, upgrade the plan, or call build_backend again without "api" to build the project and publish later.`,
                ],
              });
            }
          }
        } catch {
          // No subscription endpoint, or no permission to read it: fall
          // through and let the publish call itself answer.
        }
      }

      let createdAppId: string | undefined;
      const created = await client.request<any>(
        "POST",
        `/organizations/${idSeg(orgId)}/projects`,
        {
          name: project.name,
          organizationId: orgId,
          ...(project.description ? { description: project.description } : {}),
        },
      );
      try {
        type Col = {
          id: string;
          name: string;
          type: string;
          alias: string;
          relatedBoardId?: string;
          relationType?: string;
        };
        type Built = {
          id: string;
          name: string;
          kind: string;
          slug: string;
          columns: Col[];
          rows: number;
          adminUrl: string;
        };
        const outBoards: Built[] = [];
        const boardIdByName = new Map<string, string>();
        const usedSlugs = new Set<string>();

        // 1. boards first, so relation columns can point at any of them
        for (const [bi, b] of boards.entries()) {
          const kind = b.kind || "data";
          const board = await client.request<any>(
            "POST",
            `/projects/${created.id}/boards`,
            {
              name: b.name,
              projectId: created.id,
              kind,
              ...(b.description ? { description: b.description } : {}),
            },
          );
          boardIdByName.set(b.name.toLowerCase(), board.id);
          outBoards.push({
            id: board.id,
            name: b.name,
            kind,
            slug: toSlug(b.name, bi, usedSlugs),
            columns: [],
            rows: 0,
            adminUrl: client.appUrl(
              `/projects/${created.id}/boards/${board.id}`,
            ),
          });
        }

        // 2. columns
        for (const [bi, b] of boards.entries()) {
          const built = outBoards[bi];
          const usedAliases = new Set<string>();
          for (const [ci, c] of b.columns.entries()) {
            let type = c.type;
            const settings: Record<string, unknown> = { ...(c.settings || {}) };
            if (c.options?.length) settings.options = c.options;
            if (c.validation) settings.validation = c.validation;
            let relatedBoardId: string | undefined;
            if (type === "relation") {
              relatedBoardId = boardIdByName.get(
                String(
                  c.relatedBoard ?? settings.relatedBoardName,
                ).toLowerCase(),
              );
              delete settings.relatedBoardName;
              settings.relatedBoardId = relatedBoardId;
              settings.projectId = created.id;
              settings.relationType =
                c.relationType || settings.relationType || "many_to_many";
            }
            const objection = columnTypeObjection(c.name, type, settings);
            if (objection && objection.suggestedType !== type) {
              notes.push(
                `${b.name}.${c.name}: created as ${objection.suggestedType} rather than ${type}, because the name says so`,
              );
              type = objection.suggestedType;
            }
            const column = await client.request<any>(
              "POST",
              `/projects/${created.id}/boards/${built.id}/columns`,
              {
                name: c.name,
                type,
                ...(Object.keys(settings).length ? { settings } : {}),
                ...(c.required !== undefined ? { isRequired: c.required } : {}),
              },
            );
            const alias = c.alias || toAlias(c.name, ci, usedAliases);
            if (c.alias) usedAliases.add(c.alias.toLowerCase());
            built.columns.push({
              id: column.id,
              name: c.name,
              type,
              alias,
              ...(relatedBoardId
                ? {
                    relatedBoardId,
                    relationType: String(settings.relationType),
                  }
                : {}),
            });
          }
        }

        // 3. rows, in dependency order: a board's rows after the rows of every
        // board it links to, whatever order the spec listed them in. A cycle
        // (A links B, B links A) falls back to spec order for what remains.
        const depsOf = (b: (typeof boards)[number]): string[] =>
          b.columns
            .filter((c: { type: string }) => c.type === "relation")
            .map(
              (c: {
                relatedBoard?: string;
                settings?: Record<string, unknown>;
              }) =>
                String(
                  c.relatedBoard ?? (c.settings as any)?.relatedBoardName ?? "",
                ).toLowerCase(),
            )
            .filter((n: string) => n && n !== b.name.toLowerCase());
        const rowOrder: number[] = [];
        const done = new Set<string>();
        let remaining = boards.map((_: unknown, i: number) => i);
        while (remaining.length) {
          const ready = remaining.filter((i: number) =>
            depsOf(boards[i]).every((d: string) => done.has(d)),
          );
          const next = ready.length ? ready : [remaining[0]];
          for (const i of next) {
            rowOrder.push(i);
            done.add(boards[i].name.toLowerCase());
          }
          remaining = remaining.filter((i: number) => !next.includes(i));
        }
        const itemIdByBoardTitle = new Map<string, Map<string, string>>();
        for (const bi of rowOrder) {
          const b = boards[bi];
          if (!b.rows?.length) continue;
          const built = outBoards[bi];
          const byName = new Map(
            built.columns.map((c) => [c.name.toLowerCase(), c]),
          );
          const titles = new Map<string, string>();
          itemIdByBoardTitle.set(built.id, titles);
          for (const row of b.rows) {
            const cells: Record<string, unknown> = {};
            let title = typeof row.title === "string" ? row.title : "";
            for (const [k, v] of Object.entries(row)) {
              if (k === "title") continue;
              const col = byName.get(k.toLowerCase());
              if (!col) {
                notes.push(
                  `${b.name}: row field "${k}" matches no column and was skipped`,
                );
                continue;
              }
              if (
                col.type === "relation" &&
                col.relatedBoardId &&
                (typeof v === "string" || Array.isArray(v))
              ) {
                const wanted = (Array.isArray(v) ? v : [v]).map(String);
                const lookup =
                  itemIdByBoardTitle.get(col.relatedBoardId) ||
                  new Map<string, string>();
                const ids = wanted
                  .map((t) => lookup.get(t.toLowerCase()))
                  .filter((x): x is string => Boolean(x));
                if (ids.length < wanted.length) {
                  notes.push(
                    `${b.name}: relation "${col.name}" could not find ${wanted.length - ids.length} of ${wanted.length} referenced rows by title`,
                  );
                }
                if (ids.length) cells[col.id] = { relatedItemIds: ids };
                continue;
              }
              cells[col.id] = v;
              if (!title && typeof v === "string") title = v;
            }
            const item = await client.request<any>(
              "POST",
              `/projects/${created.id}/boards/${built.id}/items`,
              {
                title: title || `${b.name} ${built.rows + 1}`,
                cells,
              },
            );
            if (item?.id)
              titles.set(String(item.title ?? title).toLowerCase(), item.id);
            built.rows++;
          }
        }

        let apiOut: Record<string, unknown> | undefined;
        if (api) {
          const app = await client.request<any>(
            "POST",
            `/organizations/${idSeg(orgId)}/apps`,
            {
              name: api.name || `${project.name} API`,
              projectId: created.id,
            },
          );
          createdAppId = app.id;
          await client.request(
            "POST",
            `/organizations/${idSeg(orgId)}/apps/${app.id}/publish`,
            {},
          );
          const methods = api.methods?.length
            ? api.methods
            : ["GET", "POST", "PATCH", "DELETE"];
          const endpoints: Array<Record<string, unknown>> = [];
          // The column names of each board's rowLevelSecurity, now as ids.
          const columnId = (ref?: { board: string; column: string }) =>
            ref
              ? outBoards
                  .find((x) => x.name.toLowerCase() === ref.board.toLowerCase())
                  ?.columns.find(
                    (c) => c.name.toLowerCase() === ref.column.toLowerCase(),
                  )?.id
              : undefined;
          const rlsFor = (
            boardIndex: number,
          ): Record<string, unknown> | undefined => {
            const spec = boards[boardIndex].rowLevelSecurity as
              | BuildRls
              | undefined;
            if (!spec) {
              return api.rowLevelSecurity ? { enabled: true } : undefined;
            }
            const refs =
              rlsRefs.get(boards[boardIndex].name.toLowerCase()) || {};
            const out: Record<string, unknown> = {
              enabled: spec.enabled ?? true,
            };
            if (spec.mode) out.mode = spec.mode;
            for (const k of [
              "phoneColumn",
              "emailColumn",
              "relationColumn",
              "viaColumn",
              "identityPhoneColumn",
              "identityEmailColumn",
              "lookupColumn",
            ] as const) {
              if (spec[k] === undefined) continue;
              const id = columnId(refs[k]);
              if (!id) {
                throw new Error(
                  `${boards[boardIndex].name}.rowLevelSecurity.${k}: column "${spec[k]}" was not found among the columns just created`,
                );
              }
              out[k] = id;
            }
            if (spec.phoneColumns !== undefined) {
              out.phoneColumns = (refs.phoneColumns ?? []).map((r, i) => {
                const id = columnId(r);
                if (!id) {
                  throw new Error(
                    `${boards[boardIndex].name}.rowLevelSecurity.phoneColumns: column "${spec.phoneColumns![i]}" was not found among the columns just created`,
                  );
                }
                return id;
              });
            }
            for (const k of [
              "allowInvites",
              "singleLink",
              "editOwnOnly",
            ] as const) {
              if (spec[k] !== undefined) out[k] = spec[k];
            }
            return out;
          };
          let anyRls = false;
          for (const [bi, b] of outBoards.entries()) {
            const rowLevelSecurity = rlsFor(bi);
            // server and lookup work with the key alone: no X-App-User to ask for.
            if (
              rowLevelSecurity?.enabled &&
              !["server", "lookup"].includes(String(rowLevelSecurity.mode))
            ) {
              anyRls = true;
            }
            await client.request(
              "POST",
              `/organizations/${idSeg(orgId)}/apps/${app.id}/endpoints`,
              {
                boardId: b.id,
                slug: b.slug,
                name: b.name,
                allowedMethods: methods,
                exposedColumns: b.columns.map((c) => ({
                  columnId: c.id,
                  alias: c.alias,
                })),
                ...(rowLevelSecurity ? { rowLevelSecurity } : {}),
              },
            );
            endpoints.push({
              board: b.name,
              url: `${client.apiUrl}/apps/${app.slug}/api/${b.slug}`,
              methods,
              fields: b.columns.map((c) => c.alias),
              // Shown only where a board set its own, so the result of a
              // plain build stays what it was.
              ...(boards[bi].rowLevelSecurity && rowLevelSecurity
                ? { rowLevelSecurity }
                : {}),
            });
          }
          const writes = methods.some((m: string) => m !== "GET");
          const scopes = writes ? ["read", "write"] : ["read"];
          const key = await client.request<any>(
            "POST",
            `/organizations/${idSeg(orgId)}/apps/${app.id}/api-keys`,
            {
              name: "frontend",
              scopes,
            },
          );
          apiOut = {
            appId: app.id,
            appSlug: app.slug,
            baseUrl: `${client.apiUrl}/apps/${app.slug}/api`,
            openapi: `${client.apiUrl}/apps/${app.slug}/api/openapi.json`,
            endpoints,
            apiKey: key.rawKey,
            scopes,
            keyRule:
              "This is the only time the key is shown. Keep it server-side (env var, API route); send it as Authorization: Bearer <key>." +
              (anyRls
                ? " Row-level security is on: also send X-App-User: <your user id> on every call."
                : ""),
            adminUrl: client.appUrl(`/apps/${app.id}`),
          };
        }

        return ok({
          built: true,
          project: {
            id: created.id,
            name: project.name,
            adminUrl: client.appUrl(`/projects/${created.id}`),
          },
          boards: outBoards.map(({ slug, columns, ...b }) => ({
            ...b,
            ...(api ? { endpoint: slug } : {}),
            columns: columns.map(({ relatedBoardId, relationType, ...c }) =>
              relatedBoardId
                ? {
                    ...c,
                    relatedBoard: outBoards.find((x) => x.id === relatedBoardId)
                      ?.name,
                    relationType,
                  }
                : c,
            ),
          })),
          ...(apiOut ? { api: apiOut } : {}),
          ...(notes.length ? { notes } : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Undo what this call made. A half-built project the caller did not
        // ask for is worse than no project: it takes a name, shows up in
        // lists, and its app counts against the plan.
        const undone: string[] = [];
        try {
          if (createdAppId) {
            await client.request(
              "DELETE",
              `/organizations/${idSeg(orgId)}/apps/${idSeg(createdAppId)}`,
            );
            undone.push("app");
          }
          await client.request(
            "DELETE",
            `/organizations/${idSeg(orgId)}/projects/${created.id}`,
          );
          undone.push("project");
        } catch {
          // Cleanup itself failed: say so rather than pretend.
        }
        const tail = undone.includes("project")
          ? " Nothing was left behind, the project and everything in it were removed."
          : ` The project "${project.name}" (${created.id}) could not be removed automatically; delete it at ${client.appUrl(`/projects/${created.id}`)}.`;
        throw new Error(
          `build_backend stopped: ${message}.${tail} Fix the spec and call again.`,
        );
      }
    },
  );

  tool(
    "create_automation",
    'Create an automation on a board: when something happens, do something. The most useful action here is http_request, which calls an external API and writes the answer back into columns, pair it with the "scheduled" trigger and the board keeps itself up to date (prices, exchange rates, shipment status, weather). Triggers: item_created, item_deleted, status_changed, column_value_changed, date_approaching, scheduled. Actions: http_request, send_notification, send_email, send_push, change_status, set_column_value, create_cross_board_item, send_webhook, recompute_related_rollup. The scheduled trigger takes a cron in triggerConfig, { cron, timezone }: cron is five fields (minute hour day-of-month month day-of-week) and timezone is an IANA zone that defaults to Asia/Jerusalem, so { cron: "0 22 * * *" } is 22:00 Israel time all year, daylight saving included, with no conversion to UTC, and { cron: "0 8 * * 1", timezone: "Europe/London" } is Mondays at 08:00 in London. The server checks every minute and runs each occurrence once; an occurrence that is more than about two hours late (after an outage) is skipped, not run late. The older form { intervalHours, runAtHour } still works (intervalHours: at least this many hours between runs, default 24; runAtHour: 0-23, run only during that hour of the day in UTC, so 08:00 in Israel is runAtHour 5 in summer and 6 in winter); when cron is present the other two are not read. By default a scheduled run executes the actions once for every row of the board that passes conditions, so filter with conditions, and a board with more than 500 rows is skipped. To run the actions ONCE per occurrence with no row (a daily report, a nightly call to your own server), add perBoard: true to the same triggerConfig, e.g. { cron: "0 22 * * *", perBoard: true }. A perBoard run reads no rows, so an empty board runs too and the 500 row limit does not apply. It allows only send_email with fixed addresses in to (no columnEmailField, no attachments), http_request (no responseMapping, because that writes into a row, so the rule below that http_request needs a responseMapping is waived) and send_webhook. Any other action, any conditions, and perBoard on another trigger are refused with a message when you save it. In a perBoard run the placeholders {{column name}}, {{item.title}} and {{column.<id>}} resolve to an empty string, and these are filled: {{run.date}} (the day of the occurrence in the timezone, YYYY-MM-DD), {{run.occurrence}} (the exact time of the occurrence as ISO, identical on every retry, so a receiver can use it to ignore a repeat), {{run.timezone}}, {{run.automationId}} and {{run.boardId}}. send_webhook sends its usual JSON with itemId and item null and adds perBoard: true, automationId, occurrence and timezone. Worked example, one daily report at 22:00 Israel time with no duplicates: trigger "scheduled", triggerConfig { cron: "0 22 * * *", perBoard: true }, actions [{ type: "http_request", config: { url: "https://my-app.example.com/jobs/daily-report", method: "POST", body: { day: "{{run.date}}", runId: "{{run.automationId}}@{{run.occurrence}}" } } }]; the app server ignores a runId it has already handled, builds the report from its own data and sends it with POST /apps/<slug>/api/_email/send (described below). For a fixed message with no server, one { type: "send_email", config: { to: ["owner@example.com"], subject: "Daily report {{run.date}}", body: "..." } } does it. send_push sends a notification to the phones of app users through the app\'s own Firebase project (set up once per app: push_status; try it with send_test_push). Its config: { title, body, data, userIds, recipientsFromRelation, includeRowOwner, sound, badge, dataOnly }. title and body take {{column name}} placeholders, title defaults to the row title. Recipients are the union of: the row\'s owner under row-level security (includeRowOwner, default true; false leaves them out), userIds (fixed user ids, as in list_app_users), and recipientsFromRelation, a dotted path of column NAMES such as "Client.Coach.Coach user" that walks relation columns from this row and whose LAST segment must be a people column holding user ids (a single segment is a people column on this board); it does not resolve the user linked to a row by an invite or by phone, so without such a people column use userIds or the row owner. data is a flat object of strings the app reads to decide where to open (itemId and boardId are added). sound: "default" or the file name of a sound bundled in the app; badge: 0 to 99999, 0 clears; dataOnly: true shows nothing and delivers only data (no title, body, sound or badge; iOS may throttle or drop it). With no recipient the action is skipped, not failed. recompute_related_rollup keeps one column of a parent row equal to an aggregate of its child rows (a case\'s next action date from its open activities, an order total from its lines): put the automation on the CHILD board (triggers item_created, item_deleted and column_value_changed with no column named, which fires on any column change), config { relationColumnId (a relation column of the child board; targetRelation = its name works too), targetColumnId (a column of the parent board, which must be in the same project), aggregate: "min" | "max" | "count" | "sum", sourceColumnId (child column; not needed for count), where?: [{ field: "<child column id>", operator, value }] (AND, same operators as conditions, e.g. done not_equals "true"), whenEmpty?: number | null }. min and max take number, date or datetime columns and the target must be the same type; sum and count write to a number column. With no matching child the target is cleared (min, max) or set to 0 (count, sum) unless whenEmpty says otherwise. It writes through the normal path, so history and the parent board\'s own automations see the change, but it does not start another rollup. At most 5000 children per parent; more fails the run and writes nothing. Rows imported with board-import (new rows) and edits through the App API fire it; updating existing rows through board-import does not. Two more things every action list can use: a { type: "delay", config: { minutes | hours | days } } action pauses the run and resumes the actions after it later (reminders, follow-ups); and any network action (http_request, send_webhook, send_email, send_whatsapp) may carry config.retry: { attempts (1-5), delaySeconds (1-60) }. send_webhook accepts config.secret for an HMAC signature. send_email sends mail from the organization to the people on a row. Its config: { to, subject, body, columnEmailField, fromName, fromAddress, replyTo, kind, attachments }. fromAddress is the sender address, interpolated like replyTo (so "{{column.<id>}}" works): the mail leaves from it only when the organization has a VERIFIED sender identity on exactly the same domain (no subdomains), otherwise it silently falls back to the system address; an empty, unresolved or not-a-plain-address value is ignored (fallback), so an empty column does not break the send. With fromAddress and no replyTo, replies go to fromAddress. kind is "transactional" (the default: orders, receipts, notifications) or "marketing" (promotional mail: it needs the Pro plan or higher and a verified sender domain, and it gets an unsubscribe footer; people who unsubscribed are skipped). attachments is an array of FILE column ids on the triggering row (or {{column.<id>}}): the stored files in those cells are attached, up to 5MB in total, and a missing file is skipped instead of failing the action. Email is counted per month by plan: Free 300, Plus 3000, Pro 20000 (read the numbers with get_email_usage); a message held back by the quota is recorded as skipped in the communications log and can be resent from there. To send email from an app\'s own server instead of an automation, POST /apps/<slug>/api/_email/send with the app server key (X-API-Key, never a user token; the key needs the \"email\" or \"write\" scope, see create_app_api_key): { to: [up to 50 addresses], subject, html or text, replyTo, kind, attachmentIds: [stored file ids] }; each app may send 500 a day (429 APP_EMAIL_DAILY_LIMIT). create_cross_board_item copies a new row to another board: config { targetBoardId, title?: "{{item.title}}", columnValues: { "<column id or NAME (case-insensitive) on the TARGET board>": "{{<column NAME on this board>}}" } }; an unknown or computed target column is skipped with a warning in the run log and the row is still created; there is no mapping field, and a column left out is not copied. http_request fills {{column name}}, {{item.title}} and {{column.<id>}} placeholders in url and in body from the triggering row (lookup, rollup and formula columns included). body is an object (every string in it is filled and stays a string) or a JSON string, where a value inside quotes is escaped in place and a placeholder written outside quotes, as in "UnitPrice":{{Amount}}, goes in as a number when the value is a number, null when it is empty and a quoted string otherwise. A JSON body that does not parse after filling is not sent and the run fails; a placeholder with an unknown name is left as written and listed in the run log (unresolvedPlaceholders). set_column_value: config { columnId, value }; a string value takes the same placeholders, e.g. "https://track.example/{{Tracking number}}". It writes nothing (the run log says why) when a placeholder is unknown, when the value is one placeholder whose source is empty, or when the result is not a number for a number, currency, rating or duration column. To total child rows by a price that comes from a lookup or a formula, copy it into a number column of the child row with set_column_value and then run recompute_related_rollup on that column, both actions in one automation in that order. In every action that interpolates (send_email subject, body, fromAddress and replyTo, set_column_value, create_cross_board_item columnValues, http_request) the scope {{trigger.*}} is filled with who and when: {{trigger.at}} (ISO 8601 UTC time of the triggering event, the same everywhere in one run), {{trigger.userId}}, {{trigger.userName}}, {{trigger.userEmail}} and {{trigger.userPhone}} (verified phone only) are the user whose action fired the automation, a platform user or an app end user who wrote through the App API; all of them are empty for scheduled and perBoard runs and for writes made by automations. {{item.updatedBy}} does not exist; dates in {{item.*}} render as ISO. Typical use, an audit or status log row: create_cross_board_item with columnValues { "<who column id>": "{{trigger.userName}}", "<when column id>": "{{trigger.at}}" }. To act only on some rows pass conditions, e.g. [{ field: "<column id on this board>", operator: "equals", value: "New seller" }]. Change an automation later with update_automation; call list_automations first so you do not add a second one that does the same thing.',
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
      name: z.string().describe("Human-readable name"),
      trigger: z
        .enum([
          "item_created",
          "status_changed",
          "column_value_changed",
          "date_approaching",
          "scheduled",
        ])
        .describe(
          "Event that starts the automation: item_created, status_changed, column_value_changed, date_approaching, or scheduled (a cron with a time zone, or the older interval in hours and an optional hour of the day in UTC; see triggerConfig)",
        ),
      triggerConfig: z
        .record(z.any())
        .optional()
        .describe(
          'For scheduled: { cron: "<5 fields>", timezone?: IANA zone (default Asia/Jerusalem), perBoard?: true }, e.g. { cron: "0 22 * * *" } for every day at 22:00 Israel time all year, or { cron: "*/15 * * * *" } for every 15 minutes. perBoard: true runs the actions once per occurrence with no row instead of once per row (only send_email to fixed addresses, http_request without responseMapping, and send_webhook; no conditions), see the tool description. The older form is { intervalHours?: number (default 24), runAtHour?: 0-23 in UTC }, e.g. { intervalHours: 1 } for every hour, or { runAtHour: 5, intervalHours: 23 } for once a day at 05:00 UTC; with runAtHour use 23, not 24, so a run that finished a little late the day before does not push this one out of its hour. When cron is present intervalHours and runAtHour are not read. For column_value_changed: { columnName }',
        ),
      actions: z
        .array(
          z.object({
            type: z
              .string()
              .describe(
                "Action type: http_request, send_notification, send_email, send_push, change_status, set_column_value, create_cross_board_item, send_webhook, send_whatsapp, delay",
              ),
            config: z
              .record(z.any())
              .describe(
                'Action-specific config, e.g. { url, method, headers, responseMapping } for http_request, { title, body, recipientsFromRelation, includeRowOwner, userIds, data, sound, badge, dataOnly } for send_push, or { to, subject, body, kind: "transactional" | "marketing", attachments: ["<file column id>"] } for send_email. A digest mail on a "scheduled" trigger (one run per row, not perBoard) can list rows of ANOTHER board of the same project that belong to that row: send_email config.relatedRows: [{ key: "late" (letters, digits, _), boardId, match: { columnId: "<column on that board>", to: "item" (a relation column on that board pointing to this board) | "<column id on this board>" (equal values: text and email case-insensitive, phone by digits, people by user id) }, conditions?: [{ field, operator, value }] (the automation condition grammar, AND), dateWindow?: { columnId: "dueDate" | "<date column>", from?: "today-7", to?: "today+3" } (days relative to today, inclusive; overdue = { to: "today-1" }), columns?: [up to 8 column ids or status, priority, dueDate, assignedTo, tags; the title is always first], sort?: { columnId, direction?: "asc" | "desc" }, limit?: 1..200 (default 50), emptyText?, moreText?: "ועוד {n} נוספים" }] (1 to 5 blocks), and skipIfAllEmpty?: true (send nothing when every block is empty). In body {{rows:<key>}} is the table and {{count:<key>}} the number of rows; in subject only {{count:<key>}}; every block must be used. The server refuses another project or organization, unknown keys, sealed columns, and more than 5000 candidate rows per block (the run fails, never a silent cut).',
              ),
          }),
        )
        .describe(
          'e.g. [{ type: "http_request", config: { url: "https://api.frankfurter.app/latest?from=USD&to=ILS", method: "GET", responseMapping: [{ path: "rates.ILS", columnId: "<column id from get_board_schema>" }] } }]',
        ),
      conditions: CONDITIONS_SCHEMA,
      isActive: z.boolean().optional().describe("Whether it is active"),
    },
    async ({
      projectId,
      boardId,
      name,
      trigger,
      triggerConfig,
      actions,
      conditions,
      isActive,
    }) => {
      const crossBoardProblem = checkCrossBoardActions(actions);
      if (crossBoardProblem) return ok({ error: crossBoardProblem });
      // http_request maps response paths onto real column ids. A model that
      // guessed a name instead would create an automation that runs, succeeds,
      // and writes nothing, so say it plainly rather than let it fail quietly.
      // A perBoard run has no row to write into, so it takes no responseMapping.
      const perBoardRun =
        (triggerConfig as { perBoard?: unknown } | undefined)?.perBoard ===
        true;
      for (const action of actions) {
        if (action.type !== "http_request" || perBoardRun) continue;
        const mapping = (action.config as { responseMapping?: unknown })
          ?.responseMapping;
        if (!Array.isArray(mapping) || !mapping.length) {
          return ok({
            error:
              "http_request needs responseMapping: [{ path, columnId }]. Without it the call runs and stores nothing. Get the column ids from get_board_schema.",
          });
        }
        const missing = mapping.filter(
          (m: { columnId?: string }) => !m?.columnId,
        );
        if (missing.length) {
          return ok({
            error:
              "Every responseMapping entry needs a columnId (not a column name). Call get_board_schema for the real ids.",
          });
        }
      }

      const automation = await getApi().request<any>(
        "POST",
        `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/automations`,
        {
          name,
          trigger,
          triggerConfig,
          actions,
          conditions,
          isActive: isActive ?? true,
        },
      );
      return ok({
        automation,
        adminUrl: getApi().appUrl(`/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}`),
      });
    },
  );

  tool(
    "update_automation",
    "Change an existing automation: its actions, conditions, trigger config or name, or switch it off with isActive false. Fields left out stay as they are; actions and conditions, when given, replace the whole list. Use it to fix an automation instead of creating a second one next to it. Get the id from list_automations. A scheduled automation can run once per occurrence with no row instead of once per row: triggerConfig { cron, timezone, perBoard: true }, see create_automation. For send_email actions, config.fromName, config.fromAddress (needs a verified sender identity on the same domain, else the system address is used), config.replyTo, config.kind is transactional (default) or marketing (Pro plan or higher, verified sender domain, unsubscribe footer) and config.attachments is an array of file column ids on the row; see create_automation.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z.string().describe("Board id the automation belongs to"),
      automationId: z
        .string()
        .describe("Automation id (from list_automations)"),
      name: z.string().optional().describe("New name"),
      triggerConfig: z
        .record(z.any())
        .optional()
        .describe(
          "New trigger config, same shape as in create_automation (scheduled: { cron, timezone, perBoard } with a 5-field cron and an IANA zone, default Asia/Jerusalem, or the older { intervalHours, runAtHour in UTC }). It replaces the old trigger config as a whole, so repeat cron, timezone and perBoard. perBoard: true needs no conditions and only send_email (fixed addresses), http_request (no responseMapping) and send_webhook as actions, so change the actions in the same call",
        ),
      actions: z
        .array(
          z.object({
            type: z.string().describe("Action type, as in create_automation"),
            config: z.record(z.any()).describe("Action-specific config, same shapes as in create_automation (send_email takes relatedRows and skipIfAllEmpty there too)"),
          }),
        )
        .optional()
        .describe("The full new list of actions (replaces the old one)"),
      conditions: CONDITIONS_SCHEMA,
      isActive: z
        .boolean()
        .optional()
        .describe("false switches it off, true on"),
    },
    async ({
      projectId,
      boardId,
      automationId,
      name,
      triggerConfig,
      actions,
      conditions,
      isActive,
    }) => {
      if (actions) {
        const crossBoardProblem = checkCrossBoardActions(actions);
        if (crossBoardProblem) return ok({ error: crossBoardProblem });
      }
      const body: Record<string, unknown> = {};
      if (name !== undefined) body.name = name;
      if (triggerConfig !== undefined) body.triggerConfig = triggerConfig;
      if (actions !== undefined) body.actions = actions;
      if (conditions !== undefined) body.conditions = conditions;
      if (isActive !== undefined) body.isActive = isActive;
      if (!Object.keys(body).length) {
        return ok({ error: "Nothing to change: pass at least one field." });
      }
      return ok(
        await getApi().request(
          "PATCH",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/automations/${idSeg(automationId)}`,
          body,
        ),
      );
    },
  );

  tool(
    "list_automations",
    "List the automations on a board, so you can see what already runs before adding another.",
    {
      projectId: z
        .string()
        .describe("Project id (from list_projects / create_project)"),
      boardId: z
        .string()
        .describe("Board id (from list_boards / create_board)"),
    },
    async ({ projectId, boardId }) =>
      ok(
        await getApi().request(
          "GET",
          `/projects/${idSeg(projectId)}/boards/${idSeg(boardId)}/automations`,
        ),
      ),
  );

  tool(
    "list_apps",
    "List the apps in the organization, id, slug, status. Call this first when you need an app id: the slug (app-xxxxxx) is what shows up in URLs and in generated code, and this is how you map it back to the app.",
    {
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(await getApi().request("GET", `/organizations/${idSeg(orgId)}/apps`));
    },
  );

  tool(
    "get_app_spec",
    'Get the machine-readable spec of an app: base URL, endpoints, methods, fields, auth. Two formats: "tasklite" (default), the compact shape the frontend prompts are built from, and "openapi", a standard OpenAPI 3.1 document for developers and other tools. When the user asks for the OpenAPI spec, or wants to hand the API to a developer, pass format "openapi". appId accepts either the app UUID or its slug (app-xxxxxx); list_apps shows both. The returned baseUrl is absolute, use it verbatim, do not rebuild it from the admin URL.',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      format: z
        .enum(["tasklite", "openapi"])
        .optional()
        .describe(
          '"tasklite" (default): compact endpoint list. "openapi": OpenAPI 3.1 document, every endpoint with typed fields, filter grammar, auth and errors',
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, format, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      const shape = format === "openapi" ? "openapi" : "json";
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/spec/${shape}`,
        ),
      );
    },
  );

  tool(
    "get_frontend_prompt",
    "Get a ready-made prompt describing the app backend, for pasting into a frontend generator (v0/bolt/lovable/cursor). appId accepts the app UUID or its slug (app-xxxxxx), use list_apps to find it.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      tool: z
        .enum(["v0", "bolt", "lovable", "cursor", "claude-code"])
        .describe("Target tool the prompt is written for"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, tool, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/spec/prompt/${tool}`,
        ),
      );
    },
  );

  // ── Search & fetch, the two tools ChatGPT connectors and deep research require ──

  type SearchHit = {
    id: string;
    type: string;
    title: string;
    subtitle?: string;
    highlight?: string;
    url: string;
    metadata?: Record<string, unknown>;
  };
  type DocRef =
    | { kind: "project"; projectId: string }
    | { kind: "board"; projectId: string; boardId: string }
    | { kind: "item"; projectId: string; boardId: string; itemId: string };

  const parseDocId = (id: string): DocRef => {
    let m =
      id.match(/^item:([^:]+):([^:]+):([^:]+)$/) ||
      id.match(/\/projects\/([^/]+)\/boards\/([^/]+)\/items\/([^/?#]+)/);
    if (m)
      return { kind: "item", projectId: m[1], boardId: m[2], itemId: m[3] };
    m =
      id.match(/^board:([^:]+):([^:]+)$/) ||
      id.match(/\/projects\/([^/]+)\/boards\/([^/?#]+)/);
    if (m) return { kind: "board", projectId: m[1], boardId: m[2] };
    m = id.match(/^project:([^:]+)$/) || id.match(/\/projects\/([^/?#]+)/);
    if (m) return { kind: "project", projectId: m[1] };
    throw new Error(
      `Unrecognized document id "${id}". Use an id returned by search (project:…, board:…:…, item:…:…:…) or an app URL path.`,
    );
  };
  const docId = (d: DocRef): string =>
    d.kind === "item"
      ? `item:${d.projectId}:${d.boardId}:${d.itemId}`
      : d.kind === "board"
        ? `board:${d.projectId}:${d.boardId}`
        : `project:${d.projectId}`;
  const docPath = (d: DocRef): string =>
    d.kind === "item"
      ? `/projects/${idSeg(d.projectId)}/boards/${idSeg(d.boardId)}/items/${idSeg(d.itemId)}`
      : d.kind === "board"
        ? `/projects/${idSeg(d.projectId)}/boards/${idSeg(d.boardId)}`
        : `/projects/${idSeg(d.projectId)}`;
  // ChatGPT contract: the object as structuredContent AND JSON-encoded in content.
  const structured = (doc: Record<string, unknown>) => {
    const clean = sanitizeUsersDeep(doc) as Record<string, unknown>;
    return {
      content: [{ type: "text" as const, text: JSON.stringify(clean) }],
      structuredContent: clean,
    };
  };

  tool(
    "search",
    "Full-text search across the projects, boards and items of the organization. Returns { results: [{ id, title, url }] }, the shape ChatGPT connectors and deep research expect; pass a result id to fetch for the full record. When you already know the board, query_items is cheaper and complete.",
    {
      query: z.string().min(1).max(100).describe("Search text"),
      projectId: z
        .string()
        .optional()
        .describe("Limit the search to one project"),
      limit: z
        .number()
        .int()
        .positive()
        .max(50)
        .optional()
        .describe("Max results, default 20"),
    },
    async ({ query, projectId, limit }) => {
      const qs = new URLSearchParams({
        q: query,
        types: "item,project,board",
        limit: String(limit ?? 20),
      });
      if (projectId) qs.set("projectId", projectId);
      const res = await getApi().request<{ results?: SearchHit[] }>(
        "GET",
        `/search?${qs.toString()}`,
      );
      const results: Record<string, unknown>[] = [];
      for (const r of res?.results ?? []) {
        let ref: DocRef;
        try {
          ref = parseDocId(r.url);
        } catch {
          continue; // users and anything else without a project path
        }
        results.push({
          id: docId(ref),
          title: r.title,
          url: getApi().appUrl(r.url),
          type: ref.kind,
          ...(r.subtitle ? { subtitle: r.subtitle } : {}),
          ...(r.highlight ? { snippet: r.highlight } : {}),
        });
      }
      return structured({ results });
    },
  );

  tool(
    "fetch",
    "One project, board or item in full, by the id search returned (project:<id>, board:<projectId>:<boardId>, item:<projectId>:<boardId>:<itemId>) or by an app URL path. Returns { id, title, text, url, metadata }, the ChatGPT fetch contract; text is the record as JSON.",
    {
      id: z
        .string()
        .describe(
          "An id from search, or an app URL path such as /projects/…/boards/…/items/…",
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Only needed for project ids when the credential has no default organization; otherwise resolved automatically",
        ),
    },
    async ({ id, organizationId }) => {
      const ref = parseDocId(id);
      const api = getApi();
      const url = api.appUrl(docPath(ref));
      if (ref.kind === "item") {
        const item = await api.request<any>("GET", docPath(ref));
        return structured({
          id: docId(ref),
          title: item?.title ?? item?.name ?? ref.itemId,
          text: JSON.stringify(sanitizeUsersDeep(item), null, 2),
          url,
          metadata: {
            type: "item",
            projectId: ref.projectId,
            boardId: ref.boardId,
          },
        });
      }
      if (ref.kind === "board") {
        const [board, columns] = await Promise.all([
          api.request<any>("GET", docPath(ref)),
          api.request<any>("GET", `${docPath(ref)}/columns`),
        ]);
        return structured({
          id: docId(ref),
          title: board?.name ?? ref.boardId,
          text: JSON.stringify(sanitizeUsersDeep({ board, columns }), null, 2),
          url,
          metadata: {
            type: "board",
            projectId: ref.projectId,
            columnCount: Array.isArray(columns) ? columns.length : undefined,
          },
        });
      }
      // The project record lives under its organization; boards do not.
      const loadProject = async (): Promise<unknown> => {
        let orgId: string | null = organizationId ?? null;
        if (!orgId) {
          try {
            orgId = await resolveOrg();
          } catch {
            orgId = null;
          }
        }
        const candidates: string[] = orgId ? [orgId] : [];
        if (!orgId) {
          const orgs = await api.request<any>("GET", "/organizations");
          for (const o of Array.isArray(orgs) ? orgs : (orgs?.items ?? [])) {
            if (o?.id) candidates.push(o.id);
          }
        }
        let lastErr: unknown = null;
        for (const c of candidates) {
          try {
            return await api.request<any>(
              "GET",
              `/organizations/${idSeg(c)}/projects/${idSeg(ref.projectId)}`,
            );
          } catch (e) {
            lastErr = e;
          }
        }
        throw (
          lastErr ??
          new Error(`Project ${ref.projectId} not found in any organization`)
        );
      };
      const [project, boards] = await Promise.all([
        loadProject() as Promise<any>,
        api.request<any>("GET", `${docPath(ref)}/boards`),
      ]);
      const boardList: unknown[] = Array.isArray(boards)
        ? boards
        : ((boards as any)?.items ?? (boards as any)?.data ?? []);
      return structured({
        id: docId(ref),
        title: project?.name ?? ref.projectId,
        text: JSON.stringify(
          sanitizeUsersDeep({ project, boards: boardList }),
          null,
          2,
        ),
        url,
        metadata: { type: "project", boardCount: boardList.length },
      });
    },
  );

  // ── Frontend hosting ({slug}.tasklite.dev) ────────────────────────────────

  // The hosting takes 95 MB packed (a copied WordPress site with its pages and scripts), under the 100 MB a request
  // through Cloudflare may carry.
  const MAX_BUNDLE = 95 * 1024 * 1024;
  const checkBundleSize = (n: number) => {
    if (n > MAX_BUNDLE) {
      throw new Error(
        `Bundle is ${Math.round(n / 1024 / 1024)}MB zipped, the limit is 95MB. Static frontends should not embed large media; upload those as attachments instead.`,
      );
    }
  };

  tool(
    "deploy_frontend",
    `Deploy a static frontend to TaskLite hosting and get a live URL https://{slug}.tasklite.dev (HTTPS, auto-published on first deploy, versions kept for rollback_deployment). Hand over the frontend in ONE of ${hosted ? "three" : "four"} ways: \`files\`, the files inline (path + content), the way to go from ChatGPT or any hosted client: write index.html and its assets, then deploy in the same turn; \`zipUrl\`, a public https URL of a zip (a Lovable/Bolt export, a GitHub release asset); ${hosted ? "" : "\`dir\`, a build output folder on this machine (only when the MCP runs locally next to the files); "}\`fromAppId\`, a version already hosted in the same organization, copied on the server (start a new app from an existing site, or bring an old version back as a new one; get_deployment_files reads a version first). A real build that already exists on the person's machine fits none of these from a hosted server: tell them to drop the zip on the app's Versions screen (the adminUrl of the app, then Versions), which deploys the same way and keeps the same version history. In the frontend, call the app API via relative /api/{endpoint}, the hosting proxy injects the app identity, so no key ships to the browser. Link previews: WhatsApp, Facebook and Telegram do not run JS, so every client-side route shows the home page's title and image. A site can ship \`_og-routes.json\` next to index.html: { "routes": [ { "path": "/store/:slug", "endpoint": "sites", "match": "slug", "title": "name", "description": "about", "image": "logo" } ] }. path has literal segments and exactly one :param; endpoint is the slug of an App API endpoint of the same app that anonymous visitors can read; match is the alias of the column holding the param's value; title, description and image are column aliases (each optional; image must hold an http(s) URL). Only crawlers get the tags; people get the site as before.`,
    {
      appId: z
        .string()
        .describe("App UUID or slug (app-xxxxxx), see list_apps"),
      files: z
        .array(
          z.object({
            path: z
              .string()
              .describe(
                'Path inside the site, e.g. "index.html", "app.js", "css/style.css"',
              ),
            content: z
              .string()
              .describe(
                'File content. Text as-is; binary as base64 with encoding "base64"',
              ),
            encoding: z
              .enum(["utf8", "base64"])
              .optional()
              .describe("Default utf8"),
          }),
        )
        .max(500)
        .optional()
        .describe(
          "The site files inline. Must include index.html. Up to 500 files / 8MB decoded, right for a frontend written in the conversation",
        ),
      zipUrl: z
        .string()
        .url()
        .optional()
        .describe(
          "Public https URL of a zip of the BUILD OUTPUT (index.html at the root, or inside a single top-level folder). Up to 95MB",
        ),
      // Not offered by the hosted server: there `dir` would be the server's own disk.
      ...(hosted
        ? {}
        : {
            dir: z
              .string()
              .optional()
              .describe(
                "Local path to the BUILD OUTPUT directory (the one containing index.html), not the project root. Only where the MCP runs on the same machine as the files. A folder too big for one upload (over 95MB zipped, a copied WordPress store) is sent in parts and goes live as one version",
              ),
          }),
      fromAppId: z
        .string()
        .optional()
        .describe(
          "Deploy a version that is already hosted, copied on the server: another app in the same organization (start a new app from it), or this same app (bring an old version back as a new one). Nothing passes through the conversation, so any size works",
        ),
      fromVersion: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "With fromAppId: which version to copy (from list_deployments). Default: the live one",
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      appId,
      files,
      zipUrl,
      dir,
      fromAppId,
      fromVersion,
      organizationId,
    }: {
      appId: string;
      files?: Array<{
        path: string;
        content: string;
        encoding?: "utf8" | "base64";
      }>;
      zipUrl?: string;
      dir?: string;
      fromAppId?: string;
      fromVersion?: number;
      organizationId?: string;
    }) => {
      if (hosted && dir !== undefined) {
        throw new Error(
          "dir is not available on the hosted server, which has no access to your files. Pass the site as `files` (inline) or `zipUrl` (a public https zip), or have the person upload the zip on the app's Versions screen.",
        );
      }
      const given = [
        files ? "files" : "",
        zipUrl ? "zipUrl" : "",
        dir ? "dir" : "",
        fromAppId ? "fromAppId" : "",
      ].filter(Boolean);
      if (given.length !== 1) {
        throw new Error(
          given.length === 0
            ? hosted
              ? "Pass the frontend as `files` (inline), `zipUrl` (public zip) or `fromAppId` (copy a hosted version)."
              : "Pass the frontend as `files` (inline), `zipUrl` (public zip), `dir` (local build folder) or `fromAppId` (copy a hosted version)."
            : `Pass only one of files / zipUrl / dir / fromAppId (got ${given.join(", ")}).`,
        );
      }
      if (fromVersion && !fromAppId) {
        throw new Error(
          "fromVersion goes with fromAppId. To make an old version of this app live again without a new version, use rollback_deployment.",
        );
      }
      const orgId = await resolveOrg(organizationId);

      // A hosted version is copied by the server itself: the bytes never come
      // through here, so the size limits of files / zipUrl do not apply.
      if (fromAppId) {
        const copied = await getApi().request<Record<string, unknown>>(
          "POST",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/deployments/copy`,
          { fromAppId, ...(fromVersion ? { fromVersion } : {}) },
        );
        const { published: publishedByThisDeploy, ...rest } = copied;
        return ok({
          ...rest,
          appPublished: true,
          note: `Live now${publishedByThisDeploy ? " (this deploy also published the app)" : ""}. The source version is untouched. Old versions are kept for rollback (rollback_deployment); only the last 5 stay on disk.`,
        });
      }

      let buffer: Buffer;

      if (files) {
        const zip = new AdmZip();
        let total = 0;
        const seen = new Set<string>();
        for (const f of files) {
          const rel = f.path.replace(/\\/g, "/").replace(/^\.?\//, "");
          if (
            !rel ||
            rel.startsWith("/") ||
            rel.split("/").some((seg) => seg === ".." || seg === "")
          ) {
            throw new Error(
              `Bad file path "${f.path}": use a relative path inside the site, e.g. "assets/app.js".`,
            );
          }
          if (seen.has(rel)) throw new Error(`Duplicate file path "${rel}".`);
          seen.add(rel);
          const data = Buffer.from(
            f.content,
            f.encoding === "base64" ? "base64" : "utf8",
          );
          total += data.length;
          if (total > 8 * 1024 * 1024) {
            throw new Error(
              "Inline files exceed 8MB decoded. Build the site and pass a zipUrl (up to 95MB), or keep media out of the bundle.",
            );
          }
          zip.addFile(rel, data);
        }
        if (!seen.has("index.html")) {
          throw new Error(
            `files must include "index.html" at the root (got: ${[...seen].slice(0, 8).join(", ")}${seen.size > 8 ? ", …" : ""}).`,
          );
        }
        buffer = zip.toBuffer();
      } else if (zipUrl) {
        // https only, public addresses only, redirects checked hop by hop,
        // body streamed and cut at the limit (see safe-fetch.ts).
        const raw = await downloadPublicZip(zipUrl, MAX_BUNDLE);
        let zip: AdmZip;
        try {
          zip = new AdmZip(raw);
        } catch {
          throw new Error(
            "zipUrl did not return a zip file. Point it at the archive itself (a GitHub release asset, an export download), not at a page.",
          );
        }
        buffer = normalizeBundle(zip).toBuffer();
      } else {
        const abs = resolvePath(dir as string);
        if (!existsSync(abs) || !statSync(abs).isDirectory()) {
          throw new Error(
            `Directory not found: ${abs}. Run the build first, then pass the output folder (dist/, build/, out/). If the MCP is not running on the machine with the files (a hosted connector never is), pass them as \`files\`, or a \`zipUrl\`, or have the person upload the zip on the app's Versions screen at ${getApi().appUrl(`/apps/${idSeg(appId)}/deployments`)}.`,
          );
        }
        if (!existsSync(joinPath(abs, "index.html"))) {
          const candidate = ["dist", "build", "out"].find((d) =>
            existsSync(joinPath(abs, d, "index.html")),
          );
          throw new Error(
            candidate
              ? `No index.html in ${abs}, did you mean ${joinPath(abs, candidate)}?`
              : `No index.html in ${abs}. Pass the build OUTPUT directory, and build first if you haven't.`,
          );
        }
        // A folder over one request (a copied WordPress store is 200 MB and
        // more) goes as parts, and the site goes live with the last one.
        const packed = packParts(abs, MAX_BUNDLE);
        if (packed.count > 1) {
          let uploadId = "";
          let last: Record<string, unknown> = {};
          for (let i = 0; i < packed.count; i++) {
            const fields: Record<string, string> = {
              final: String(i === packed.count - 1),
            };
            if (uploadId) fields.uploadId = uploadId;
            last = await getApi().requestUpload<Record<string, unknown>>(
              `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/deployments/parts`,
              "file",
              `part-${i + 1}.zip`,
              packed.part(i),
              fields,
            );
            uploadId = String(last.uploadId || "");
          }
          const { published: publishedByThisDeploy, ...rest } = last;
          return ok({
            ...rest,
            appPublished: true,
            note: `Live now, sent in ${packed.count} parts that went live together${publishedByThisDeploy ? " (this deploy also published the app)" : ""}. Old versions are kept for rollback (rollback_deployment); only the last 5 stay on disk.`,
          });
        }
        buffer = packed.part(0);
      }
      checkBundleSize(buffer.length);

      const result = await getApi().requestUpload<Record<string, unknown>>(
        `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/deployments`,
        "file",
        "frontend.zip",
        buffer,
      );
      // The server's `published` means "this deploy is the one that published
      // the app", false whenever it was already published. Next to "Live
      // now" that read as a contradiction, so say what actually happened.
      const { published: publishedByThisDeploy, ...rest } = result;
      return ok({
        ...rest,
        appPublished: true,
        note: `Live now${publishedByThisDeploy ? " (this deploy also published the app)" : ""}. Old versions are kept for rollback (rollback_deployment); only the last 5 stay on disk.`,
      });
    },
  );

  tool(
    "list_deployments",
    "List the hosted-frontend deployments of an app, versions, which one is live, and the public URL.",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/deployments`,
        ),
      );
    },
  );

  tool(
    "get_deployment_files",
    'Read back what a hosted frontend version is made of: every file with its size and its URL on that version, and the full text of the text files (HTML, CSS, JS, JSON, SVG...). This is how a new conversation continues a site an earlier one built: "take my Krispool site and keep going" starts here, not from scratch. For a site written by hand the files ARE the source. For a bundled build (Vite, React) the JS is minified output: fine to inspect, not something to edit, so ask for the project\'s source instead. Images and other binaries come back as URLs only. Text is capped at 512KB per file and 4MB per call; narrow with `paths` for a big site. To start another app from this version, or bring an old version back as a new one, use deploy_frontend with fromAppId.',
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      version: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Version to read (from list_deployments). Default: the live version",
        ),
      paths: z
        .array(z.string())
        .optional()
        .describe(
          'Only these files, as listed by a previous call, e.g. ["index.html", "css/site.css"]',
        ),
      includeContent: z
        .boolean()
        .optional()
        .describe(
          "false lists the files without their text, a cheap first look at a large site. Default true",
        ),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({
      appId,
      version,
      paths,
      includeContent,
      organizationId,
    }: {
      appId: string;
      version?: number;
      paths?: string[];
      includeContent?: boolean;
      organizationId?: string;
    }) => {
      const orgId = await resolveOrg(organizationId);
      const qs = new URLSearchParams();
      if (version) qs.set("version", String(version));
      if (paths?.length) qs.set("paths", paths.join(","));
      if (includeContent === false) qs.set("content", "false");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return ok(
        await getApi().request(
          "GET",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/deployments/files${suffix}`,
        ),
      );
    },
  );

  tool(
    "rollback_deployment",
    "Point the live URL back at a previous deployment version (see list_deployments for available versions).",
    {
      appId: z
        .string()
        .describe("App id or slug (from list_apps / create_app)"),
      version: z
        .number()
        .int()
        .positive()
        .describe("Deployment version number (from list_deployments)"),
      organizationId: z
        .string()
        .optional()
        .describe(
          "Organization id; defaults to the credential organization when omitted",
        ),
    },
    async ({ appId, version, organizationId }) => {
      const orgId = await resolveOrg(organizationId);
      return ok(
        await getApi().request(
          "POST",
          `/organizations/${idSeg(orgId)}/apps/${idSeg(appId)}/deployments/${version}/activate`,
        ),
      );
    },
  );
}

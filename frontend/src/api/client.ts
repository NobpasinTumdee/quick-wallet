/**
 * Transport for the Google Apps Script Web App.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS LOOKS THE WAY IT DOES
 * ---------------------------------------------------------------------------
 * Apps Script cannot answer a CORS preflight (OPTIONS), so every request has to
 * qualify as a "simple" request:
 *
 *   - POST bodies are sent as `text/plain;charset=utf-8` containing a JSON
 *     string. `Content-Type: application/json` would trigger a preflight.
 *   - No custom headers. In particular the session token travels in the query
 *     string (GET) or inside the JSON body (POST) — an `Authorization` header
 *     would preflight and fail.
 *   - PATCH / PUT / DELETE would also preflight, so they are tunnelled through
 *     POST with a `method` field that the script dispatches on.
 *
 * Apps Script also always answers HTTP 200, so the real status arrives in the
 * body as `{ ok, status, code, error }` and is converted back into a thrown
 * ApiError here. The rest of the app keeps catching ApiError exactly as before.
 *
 * The REST-shaped paths (`/api/wallets/:id`) are kept as the public surface and
 * translated to script actions (`wallets.update`) below, so `useExcelDB` and
 * every page and form carried on working unchanged through this migration.
 */

const GAS_URL = (import.meta.env.VITE_GAS_WEB_APP_URL ?? '').trim();
const TOKEN_KEY = 'quick-wallet.token';

/** The Apps Script /exec URL, for the widget setup screen. '' when unset. */
export function apiBaseUrl(): string {
  return GAS_URL;
}

export class ApiError extends Error {
  status: number;
  code: string;
  /** Planning's 409 CONFLICT carries the row as stored now (docs/planning-api.md). */
  current?: unknown;
  constructor(message: string, status: number, code = 'UNKNOWN') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let token: string | null = localStorage.getItem(TOKEN_KEY);
/** Notified when the script rejects our token so the app can bounce to login. */
const unauthorizedHandlers = new Set<() => void>();

export function getToken(): string | null {
  return token;
}

export function setToken(next: string | null): void {
  token = next;
  if (next) localStorage.setItem(TOKEN_KEY, next);
  else localStorage.removeItem(TOKEN_KEY);
}

export function onUnauthorized(handler: () => void): () => void {
  unauthorizedHandlers.add(handler);
  return () => unauthorizedHandlers.delete(handler);
}

export type QueryParams = Record<string, string | number | boolean | undefined | null>;
/* ------------------------------------------------------------------ */
/* Request tracing                                                     */
/* ------------------------------------------------------------------ */

/**
 * Opt-in logging of every script call, off unless you switch it on.
 *
 * In the browser console:
 *   qwDebug.on()                every request
 *   qwDebug.on('/api/budgets')  only paths containing that string
 *   qwDebug.off()
 *
 * The flag lives in localStorage, so it survives a reload and works against a
 * production build as well as the dev server.
 */
const DEBUG_KEY = 'quick-wallet.debug';

function debugFilter(): string | null {
  try {
    return localStorage.getItem(DEBUG_KEY);
  } catch {
    return null;
  }
}

function trace(path: string, action: string, ms: number, payload: unknown, error?: unknown): void {
  const filter = debugFilter();
  if (filter === null || (filter && !path.includes(filter))) return;

  /* eslint-disable no-console */
  console.groupCollapsed(
    '%c' + (error ? '✗' : '✓') + ' ' + action + '%c ' + path + ' %c' + Math.round(ms) + 'ms',
    'color:' + (error ? '#e5484d' : '#30a46c') + ';font-weight:600',
    'color:inherit',
    'color:#888',
  );
  if (error) console.error(error);
  else console.log(redactWalletFields(payload));
  console.groupEnd();
  /* eslint-enable no-console */
}

/**
 * Wallet `fields` (account and card numbers) never reach the console, even
 * with tracing on: every `fields` array on a wallet-shaped object is replaced.
 */
function redactWalletFields(payload: unknown): unknown {
  const scrub = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = key === 'fields' && Array.isArray(inner) ? `[${inner.length} field(s) redacted]` : scrub(inner);
    }
    return out;
  };
  return scrub(payload);
}

if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).qwDebug = {
    on: (filter = '') => {
      localStorage.setItem(DEBUG_KEY, filter);
      return filter ? 'API tracing on for paths containing "' + filter + '"' : 'API tracing on';
    },
    off: () => {
      localStorage.removeItem(DEBUG_KEY);
      return 'API tracing off';
    },
  };
}


/** Unchanged from the Express client — `useExcelQuery` uses it as its cache key. */
export function buildPath(path: string, params?: QueryParams): string {
  if (!params) return path;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `${path}?${qs}` : path;
}

/* ------------------------------------------------------------------ */
/* Path → action resolution                                            */
/* ------------------------------------------------------------------ */

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

interface ResolvedCall {
  action: string;
  query: Record<string, string>;
}

/** Endpoints whose name isn't derivable from the CRUD rules below. */
const NAMED_ACTIONS: Record<string, string> = {
  'health': 'health',
  'flush': 'flush',
  'auth/status': 'auth.status',
  'auth/me': 'auth.me',
  'auth/login': 'auth.login',
  'auth/register': 'auth.register',
  'auth/change-password': 'auth.changePassword',
  'auth/reset-password': 'auth.resetPassword',
  'investments/symbols': 'investments.symbols',
  'dashboard/periods': 'dashboard.periods',
  'budgets/copy': 'budgets.copy',
  /* Without these two the CRUD rules below would read "installment" as a
     transaction id and route them to transactions.update. Same reason
     budgets/copy is listed. */
  'transactions/installment': 'transactions.installment',
  'transactions/cancel-installment': 'transactions.cancelInstallment',
  /* Without this the CRUD rules below would read "raw-data" as a row id and
     resolve a GET to `analytics.get`. */
  'analytics/raw-data': 'analytics.getRawData',
  /* No row id to put in the path: it reorders a whole project's statuses. */
  'planStatuses/reorder': 'planStatuses.reorder',
};

/* NOTE: `bill-splits` must NOT be listed above. NAMED_ACTIONS is consulted
   before the method is, so an entry here would resolve *every* verb on the
   collection to the same action — POST included, which would silently call
   `billSplits.list`, hand the caller an array where it expected
   `{ billSplit, transaction }`, and put an `undefined` into the cache that
   crashes the next render. RESOURCE_ALIASES below already gives GET the right
   action, and the method rules give POST its own. */

/** `/bill-splits/:id/mark-paid` -> `billSplits.markPaid`. */
const RESOURCE_ALIASES: Record<string, string> = {
  'bill-splits': 'billSplits',
};

const ACTION_ALIASES: Record<string, string> = {
  'mark-paid': 'markPaid',
  'mark-unpaid': 'markUnpaid',
  'record-payment': 'recordPayment',
  'undo-payment': 'undoPayment',
  'write-off': 'writeOff',
  'undo-write-off': 'undoWriteOff',
};

function resolve(path: string, method: HttpMethod, params?: QueryParams): ResolvedCall {
  // The path may already carry a query string: useExcelQuery calls
  // api.get(buildPath(path, params)).
  const [rawPath, rawQuery = ''] = path.split('?');

  const query: Record<string, string> = {};
  new URLSearchParams(rawQuery).forEach((value, key) => {
    query[key] = value;
  });
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      query[key] = String(value);
    }
  }

  const segments = rawPath.replace(/^\/+|\/+$/g, '').split('/');
  if (segments[0] === 'api') segments.shift();

  const named = NAMED_ACTIONS[segments.join('/')];
  if (named) return { action: named, query };

  const [rawResource, second, third] = segments;
  if (!rawResource) throw new ApiError(`Cannot route "${path}"`, 500, 'BAD_ROUTE');
  const resource = RESOURCE_ALIASES[rawResource] ?? rawResource;

  // /investments/:id/sell, /bill-splits/:id/mark-paid
  if (third) {
    return {
      action: `${resource}.${ACTION_ALIASES[third] ?? third}`,
      query: { ...query, id: second },
    };
  }

  // /wallets/:id — anything in the second slot at this point is an id.
  if (second) {
    const verb =
      method === 'DELETE' ? 'delete' : method === 'GET' ? 'get' : 'update';
    return { action: `${resource}.${verb}`, query: { ...query, id: second } };
  }

  // Collection-level.
  if (method === 'POST') return { action: `${resource}.create`, query };
  if (method === 'PUT') return { action: `${resource}.save`, query };

  // A couple of singular GET resources don't have a ".list".
  const listAction =
    resource === 'settings' ? 'settings.get' : resource === 'dashboard' ? 'dashboard.get' : `${resource}.list`;
  return { action: listAction, query };
}

/* ------------------------------------------------------------------ */
/* Transport                                                           */
/* ------------------------------------------------------------------ */

interface RequestOptions {
  method?: HttpMethod;
  body?: unknown;
  params?: QueryParams;
  signal?: AbortSignal;
}

function assertConfigured(): void {
  if (!GAS_URL) {
    throw new ApiError(
      'VITE_GAS_WEB_APP_URL is not set. Copy frontend/.env.example to .env.local, paste your Apps Script /exec URL, and restart the dev server.',
      0,
      'CONFIG_MISSING',
    );
  }
  if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(GAS_URL)) {
    throw new ApiError(
      `VITE_GAS_WEB_APP_URL doesn't look like an Apps Script deployment URL (got "${GAS_URL}"). It should end in /exec.`,
      0,
      'CONFIG_INVALID',
    );
  }
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, params, signal } = options;
  assertConfigured();

  const { action, query } = resolve(path, method, params);
  const startedAt = Date.now();

  let response: Response;
  try {
    if (method === 'GET') {
      const search = new URLSearchParams({ action, ...query });
      if (token) search.set('token', token);
      response = await fetch(`${GAS_URL}?${search.toString()}`, {
        method: 'GET',
        // Apps Script 302s to script.googleusercontent.com, which is where the
        // permissive CORS headers come from. The redirect must be followed.
        redirect: 'follow',
        signal,
      });
    } else {
      response = await fetch(GAS_URL, {
        method: 'POST',
        // Deliberately text/plain — see the note at the top of this file.
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action,
          method,
          token: token ?? '',
          query,
          body: body ?? {},
        }),
        redirect: 'follow',
        signal,
      });
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(
      'Could not reach the Apps Script Web App. Check your connection, and that the deployment is set to "Anyone" access.',
      0,
      'NETWORK_ERROR',
    );
  }

  const text = await response.text();

  let payload: { ok?: boolean; data?: T; error?: string; code?: string; status?: number; current?: unknown };
  try {
    payload = JSON.parse(text);
  } catch {
    // Apps Script serves an HTML error page when the deployment is private,
    // stale, or the script threw before our handler ran.
    const hint = /accounts\.google\.com|Sign in|Moved Temporarily/i.test(text)
      ? 'The deployment is asking for a Google login — redeploy with "Who has access: Anyone".'
      : 'The script returned HTML instead of JSON, which usually means the deployment URL is stale. Deploy a new version and update VITE_GAS_WEB_APP_URL.';
    throw new ApiError(hint, response.status || 502, 'BAD_GATEWAY');
  }

  if (!payload || payload.ok !== true) {
    const status = payload?.status ?? 500;
    if (status === 401) {
      setToken(null);
      unauthorizedHandlers.forEach((handler) => handler());
    }
    const failure = new ApiError(payload?.error || 'Request failed', status, payload?.code ?? 'UNKNOWN');
    if (payload && 'current' in payload) failure.current = payload.current;
    trace(path, action, Date.now() - startedAt, undefined, failure);
    throw failure;
  }

  trace(path, action, Date.now() - startedAt, payload.data);
  return payload.data as T;
}

export const api = {
  get: <T>(path: string, params?: QueryParams, signal?: AbortSignal) =>
    request<T>(path, { method: 'GET', params, signal }),
  post: <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body }),
  patch: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body }),
  put: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PUT', body }),
  /**
   * `body` exists for one reason: deleting a wallet re-checks the user's
   * password, and a secret must never travel as a query parameter. Non-GET
   * requests are serialised into the POST envelope, so anything here stays in
   * the request body — out of URLs, history and server logs.
   */
  delete: <T>(path: string, params?: QueryParams, body?: unknown) =>
    request<T>(path, { method: 'DELETE', params, body }),
};

// Supabase REST (PostgREST) with the service role key, plain fetch: no SDK.

// Node (GitHub Actions) or Deno (the link-request Edge Function), read when first needed.
// deno-lint-ignore no-explicit-any
const runtime = globalThis as any;
const env = (name: string): string | undefined => runtime.process?.env?.[name] ?? runtime.Deno?.env.get(name);

function headers(extra: Record<string, string> = {}): Record<string, string> {
  // the anon key reads the public tables only: enough for the read-only checks (tools/verify.py)
  const key = env('SUPABASE_SERVICE_ROLE_KEY') ?? env('SUPABASE_ANON_KEY');
  if (!env('SUPABASE_URL') || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ANON_KEY) must be set');
  return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...extra };
}

// a dropped connection or a server-side failure (HTTP 5xx: 16/12/2026, a Cloudflare 522 stopped a sweep job) is tried
// again, twice, 5 then 20 s later (12/11/2026: one ECONNRESET stopped a 5-hour sweep). A 5xx may come after the server
// did the work, so it is retried only for calls that give the same result twice: reads, upserts, updates, deletes.
export const idempotent = (method: string, path: string) =>
  method === 'GET' || method === 'PATCH' || method === 'DELETE' || path.includes('on_conflict=') || path === 'rpc/pp_search';
export const retry = { waits: [5_000, 20_000, 0] }; // shortened by the tests
export async function send(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<Response> {
  for (const wait of retry.waits) {
    try {
      const res = await fetch(`${env('SUPABASE_URL')}/rest/v1/${path}`, {
        method,
        headers: headers(extra),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status >= 500 && wait && idempotent(method, path)) {
        await res.body?.cancel();
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      return res;
    } catch (e) {
      if (!wait) throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw new Error('unreachable');
}

// Shadow run (the Hetzner server beside GitHub and the Mac, owner 28/11/2026): every write is appended to the file
// SHADOW_OUT names and never sent; reads go to production. It runs with the public key, which may write nothing the
// collector writes (row rules: anon may only add link requests), so production cannot change even through a bug here.
const shadowOut = () => env('SHADOW_OUT');
const READ_RPCS = ['rpc/pp_search'];

async function call<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
  const out = shadowOut();
  if (out && method !== 'GET' && !READ_RPCS.includes(path)) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(out, JSON.stringify({ at: new Date().toISOString(), method, path, body }) + '\n');
    return (method === 'POST' ? (Array.isArray(body) ? body : [body]) : null) as T;
  }
  const res = await send(method, path, body, extra);
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

export const select = <T>(path: string) => call<T[]>('GET', path);

/** Every row, 1000 at a time: the API returns at most 1000 rows per call. `path` must set an order. */
export async function selectAll<T>(path: string): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await select<T>(`${path}&limit=1000&offset=${offset}`);
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

export const insert = <T>(table: string, rows: unknown) =>
  call<T[]>('POST', table, rows, { Prefer: 'return=representation' });

export const upsert = <T>(table: string, rows: unknown, onConflict: string) =>
  call<T[]>('POST', `${table}?on_conflict=${onConflict}`, rows, {
    Prefer: 'resolution=merge-duplicates,return=representation',
  });

/** The same without the rows sent back: the sweep's batches (08/12/2026, less work for the database). */
export const insertQuiet = (table: string, rows: unknown) => call<null>('POST', table, rows, { Prefer: 'return=minimal' });
export const upsertQuiet = (table: string, rows: unknown, onConflict: string) =>
  call<null>('POST', `${table}?on_conflict=${onConflict}`, rows, { Prefer: 'resolution=merge-duplicates,return=minimal' });

export const update = (table: string, filter: string, patch: unknown) =>
  call<null>('PATCH', `${table}?${filter}`, patch, { Prefer: 'return=minimal' });

export const remove = (table: string, filter: string) =>
  call<null>('DELETE', `${table}?${filter}`, undefined, { Prefer: 'return=minimal' });

export const rpc = <T>(fn: string, args: unknown) => call<T[]>('POST', `rpc/${fn}`, args);

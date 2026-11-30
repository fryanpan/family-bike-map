// Recovering a lazy chunk whose download failed.
//
// Sentry BIKE-MAP-1Z (2026-10-19): the deck.gl chunk failed to download, so
// the map loaded with no overlay on it and nothing on screen said why. Two
// causes produce that same error and they need different fixes:
//
//   - A transient network failure. The file is fine; the request wasn't.
//     Fixed by asking for it again.
//   - The rider is on a shell from a previous deploy, asking for a file that
//     deploy's successor deleted. `wrangler.toml` serves a missing asset as
//     200 HTML, so the import fails on a parse rather than a 404 and the code
//     cannot tell this case from the one above. Only a page reload fixes it.
//
// So the order here is: ask again, and if that fails too, let the caller
// reload once. Asking again is invisible to the rider; the reload is not, and
// is therefore last and capped at one per tab.
//
// IMPORTANT, and the reason the retry re-requests a DIFFERENT url: a plain
// re-`import()` of the same specifier does not reach the network. Measured
// 2026-11-14 in Playwright's bundled Chromium against a module served to fail
// once and then succeed — three attempts produced two requests, and the one
// that never left the browser was the repeat of the failed specifier. The
// module map caches the rejection. Appending a query param makes it a new
// url, and that request does go out. Vite's build docs describe the same
// behaviour and recommend reloading, which is the arm below it.

/** One reload per tab. `sessionStorage`, not `localStorage`: a rider who hits
 *  this today should still get the reload next week, but must never get a
 *  reload loop inside one session. */
const RELOAD_GUARD_KEY = 'bike-map-chunk-reload'

/** The param appended to make the retry a distinct url. Named so it is
 *  recognisable in a server log or a Sentry breadcrumb. */
const RETRY_PARAM = 'chunk-retry'

/**
 * Both attempts at a lazy chunk failed. Carries the original failure as
 * `cause` so the report names what actually broke, and `retried` to say
 * whether a second request was even possible — if the error carried no url
 * there was nothing to re-request and only the reload arm is left.
 */
export class ChunkLoadError extends Error {
  readonly retried: boolean
  readonly chunkUrl: string | null

  constructor(cause: unknown, opts: { retried: boolean; chunkUrl: string | null }) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'ChunkLoadError'
    this.retried = opts.retried
    this.chunkUrl = opts.chunkUrl
  }
}

/**
 * The chunk url named in a failed-dynamic-import error, or null.
 *
 * Browsers put it in the message rather than in a field, and they do not
 * agree on the wording — Chrome says "Failed to fetch dynamically imported
 * module: <url>", Firefox and Safari word it differently. Matching the url
 * itself rather than the sentence around it is what makes this work on more
 * than the one browser the behaviour above was measured in.
 */
export function chunkUrlFromError(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err)
  // An absolute http(s) url ending in .js/.mjs, with any existing query.
  const match = message.match(/https?:\/\/[^\s'"()]+?\.m?js(?:\?[^\s'"()]*)?/)
  return match ? match[0] : null
}

/** `url` with the retry param added, preserving any query it already had. */
export function withRetryParam(url: string, attempt = 1): string {
  try {
    const parsed = new URL(url)
    parsed.searchParams.set(RETRY_PARAM, String(attempt))
    return parsed.toString()
  } catch {
    // Not parseable as a url: fall back to a textual append rather than
    // giving up the retry entirely.
    return url + (url.includes('?') ? '&' : '?') + RETRY_PARAM + '=' + attempt
  }
}

/** Injected in tests. Production uses the real dynamic import. */
export interface ImportChunkDeps {
  importUrl?: (url: string) => Promise<unknown>
}

/**
 * Run `load()`, and if it fails because its chunk did not download, request
 * that chunk once more under a changed url.
 *
 * Resolves with whatever `load()` resolves with. Throws `ChunkLoadError` when
 * the retry fails too, or when the error named no url to retry — the caller
 * reports it and decides whether to reload (see `reloadOnceForChunkFailure`).
 */
export async function importChunkWithRetry<T>(
  load: () => Promise<T>,
  deps: ImportChunkDeps = {},
): Promise<T> {
  try {
    return await load()
  } catch (first) {
    const chunkUrl = chunkUrlFromError(first)
    if (chunkUrl == null) {
      throw new ChunkLoadError(first, { retried: false, chunkUrl: null })
    }
    const importUrl = deps.importUrl ?? ((url: string) => import(/* @vite-ignore */ url))
    try {
      return (await importUrl(withRetryParam(chunkUrl))) as T
    } catch {
      // Deliberately reporting the FIRST error, not the retry's. The retry
      // url is synthetic; the first failure is the one that describes what
      // the rider's browser actually could not fetch.
      throw new ChunkLoadError(first, { retried: true, chunkUrl })
    }
  }
}

export type ReloadOutcome = 'reloaded' | 'already-tried' | 'unavailable'

/**
 * Reload the page, at most once per tab.
 *
 * Call this only AFTER the failure has been reported and the report flushed:
 * a reload tears down the page and anything still in a transport queue with
 * it. Returns what it did, so a caller can record that instead of assuming.
 */
export function reloadOnceForChunkFailure(
  win: Pick<Window, 'location'> & { sessionStorage?: Storage } = globalThis.window,
): ReloadOutcome {
  if (win == null || typeof win.location?.reload !== 'function') return 'unavailable'

  // No sessionStorage (private mode, a blocked iframe) means no guard, and an
  // unguarded reload can loop forever on a shell that is broken every time.
  // Not reloading leaves a blank overlay; looping makes the app unusable.
  const store = (() => {
    try {
      return win.sessionStorage ?? null
    } catch {
      return null
    }
  })()
  if (store == null) return 'unavailable'

  try {
    if (store.getItem(RELOAD_GUARD_KEY) != null) return 'already-tried'
    store.setItem(RELOAD_GUARD_KEY, String(Date.now()))
  } catch {
    return 'unavailable'
  }

  win.location.reload()
  return 'reloaded'
}

/** Test seam: forget that this tab has already reloaded. */
export function resetReloadGuard(win: { sessionStorage?: Storage } = globalThis.window): void {
  try {
    win?.sessionStorage?.removeItem(RELOAD_GUARD_KEY)
  } catch {
    // nothing to reset
  }
}

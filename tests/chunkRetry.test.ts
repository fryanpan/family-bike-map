import { describe, it, expect } from 'bun:test'
import {
  ChunkLoadError,
  chunkUrlFromError,
  importChunkWithRetry,
  reloadOnceForChunkFailure,
  withRetryParam,
} from '../src/services/chunkRetry'

// Sentry BIKE-MAP-1Z (2026-10-19). The behaviour these pin is the reason the
// retry changes the url instead of repeating the specifier: a repeat of a
// failed specifier never reaches the network.

/** The wording Chrome used in the real report. */
const CHROME_MESSAGE =
  'Failed to fetch dynamically imported module: https://bike-map.fryanpan.com/assets/dist-dQKir3ii.js'

function fakeWindow(opts: { storage?: Storage | null } = {}) {
  const reloads: number[] = []
  const map = new Map<string, string>()
  const storage =
    opts.storage === null
      ? undefined
      : (opts.storage ??
        ({
          getItem: (k: string) => map.get(k) ?? null,
          setItem: (k: string, v: string) => void map.set(k, v),
          removeItem: (k: string) => void map.delete(k),
          clear: () => map.clear(),
          key: () => null,
          length: 0,
        } as unknown as Storage))
  return {
    win: {
      location: { reload: () => void reloads.push(Date.now()) },
      sessionStorage: storage,
    } as unknown as Parameters<typeof reloadOnceForChunkFailure>[0],
    reloads,
  }
}

describe('chunkUrlFromError', () => {
  it('pulls the url out of a browser message', () => {
    expect(chunkUrlFromError(new TypeError(CHROME_MESSAGE))).toBe(
      'https://bike-map.fryanpan.com/assets/dist-dQKir3ii.js',
    )
  })

  it('matches the url, not the sentence, so other browsers’ wording still works', () => {
    // Firefox and Safari word this differently; only the url is common.
    const safari = new TypeError(
      'Importing a module script failed. https://bike-map.fryanpan.com/assets/deck-a1b2.mjs',
    )
    expect(chunkUrlFromError(safari)).toBe('https://bike-map.fryanpan.com/assets/deck-a1b2.mjs')
  })

  it('keeps a query the url already carried', () => {
    const err = new TypeError('Failed to fetch dynamically imported module: https://x.test/a.js?v=2')
    expect(chunkUrlFromError(err)).toBe('https://x.test/a.js?v=2')
  })

  it('returns null when the error names no url', () => {
    expect(chunkUrlFromError(new TypeError('network error'))).toBeNull()
    expect(chunkUrlFromError('a string with no url')).toBeNull()
  })

  it('does not mistake a trailing quote or bracket for part of the url', () => {
    const err = new TypeError('failed to load "https://x.test/a.js" (import)')
    expect(chunkUrlFromError(err)).toBe('https://x.test/a.js')
  })
})

describe('withRetryParam', () => {
  it('adds the param', () => {
    expect(withRetryParam('https://x.test/a.js')).toBe('https://x.test/a.js?chunk-retry=1')
  })

  it('preserves an existing query instead of replacing it', () => {
    expect(withRetryParam('https://x.test/a.js?v=2')).toBe('https://x.test/a.js?v=2&chunk-retry=1')
  })

  it('still produces a changed url when the input will not parse', () => {
    // The whole point is a url the module map has not seen; a relative or
    // malformed specifier must not silently skip the retry.
    expect(withRetryParam('/assets/a.js')).toBe('/assets/a.js?chunk-retry=1')
  })
})

describe('importChunkWithRetry', () => {
  it('returns the module and never retries when the first attempt works', async () => {
    let retries = 0
    const mod = { PathLayer: 'ok' }
    const out = await importChunkWithRetry(async () => mod, {
      importUrl: async () => {
        retries += 1
        return {}
      },
    })
    expect(out).toBe(mod)
    expect(retries).toBe(0)
  })

  it('re-requests the failed chunk under a CHANGED url and resolves with it', async () => {
    const asked: string[] = []
    const recovered = { PathLayer: 'recovered' }
    const out = await importChunkWithRetry<typeof recovered>(
      async () => {
        throw new TypeError(CHROME_MESSAGE)
      },
      {
        importUrl: async (url) => {
          asked.push(url)
          return recovered
        },
      },
    )
    expect(out).toBe(recovered)
    expect(asked).toEqual([
      'https://bike-map.fryanpan.com/assets/dist-dQKir3ii.js?chunk-retry=1',
    ])
  })

  it('throws ChunkLoadError carrying the FIRST failure when the retry fails too', async () => {
    const first = new TypeError(CHROME_MESSAGE)
    const attempt = importChunkWithRetry(
      async () => {
        throw first
      },
      {
        importUrl: async () => {
          throw new TypeError('retry url 404')
        },
      },
    )
    const err = await attempt.then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ChunkLoadError)
    const chunkErr = err as ChunkLoadError
    expect(chunkErr.retried).toBe(true)
    expect(chunkErr.chunkUrl).toBe('https://bike-map.fryanpan.com/assets/dist-dQKir3ii.js')
    // The retry url is synthetic; the report should name what the browser
    // actually could not fetch.
    expect(chunkErr.cause).toBe(first)
  })

  it('does not attempt a retry at all when the error names no url', async () => {
    let asked = 0
    const err = await importChunkWithRetry(
      async () => {
        throw new TypeError('network error')
      },
      {
        importUrl: async () => {
          asked += 1
          return {}
        },
      },
    ).then(
      () => null,
      (e: unknown) => e,
    )
    expect(asked).toBe(0)
    expect(err).toBeInstanceOf(ChunkLoadError)
    expect((err as ChunkLoadError).retried).toBe(false)
  })
})

describe('reloadOnceForChunkFailure', () => {
  it('reloads the page', () => {
    const { win, reloads } = fakeWindow()
    expect(reloadOnceForChunkFailure(win)).toBe('reloaded')
    expect(reloads).toHaveLength(1)
  })

  it('reloads at most once per tab, so a permanently broken shell cannot loop', () => {
    const { win, reloads } = fakeWindow()
    expect(reloadOnceForChunkFailure(win)).toBe('reloaded')
    expect(reloadOnceForChunkFailure(win)).toBe('already-tried')
    expect(reloadOnceForChunkFailure(win)).toBe('already-tried')
    expect(reloads).toHaveLength(1)
  })

  it('declines to reload when there is no storage to guard with', () => {
    // Private mode or a blocked iframe. A blank overlay beats a reload loop.
    const { win, reloads } = fakeWindow({ storage: null })
    expect(reloadOnceForChunkFailure(win)).toBe('unavailable')
    expect(reloads).toHaveLength(0)
  })

  it('declines to reload when storage throws on read', () => {
    const throwing = {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {},
      removeItem: () => {},
    } as unknown as Storage
    const { win, reloads } = fakeWindow({ storage: throwing })
    expect(reloadOnceForChunkFailure(win)).toBe('unavailable')
    expect(reloads).toHaveLength(0)
  })

  it('reports unavailable rather than throwing when there is no window', () => {
    expect(reloadOnceForChunkFailure(undefined as never)).toBe('unavailable')
  })
})

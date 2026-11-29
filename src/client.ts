// Minimal NSLSolver REST client used by the MCP tools.
// Contract: https://docs.nslsolver.com/api-reference/solve/

export const DEFAULT_BASE_URL = 'https://api.nslsolver.com'
const SOLVE_TIMEOUT_MS = 120_000
const BALANCE_TIMEOUT_MS = 15_000
const MAX_RETRIES = 2

export type SolveType = 'turnstile' | 'challenge' | 'kasada' | 'akamai' | 'recaptchav3'

export class NSLSolverError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'NSLSolverError'
  }
}

/** What to tell the agent for each documented status code. */
const STATUS_HINTS: Record<number, string> = {
  400: 'Validation failed. Fix the field named in the error, then retry.',
  401: 'Missing or invalid API key. Set NSLSOLVER_API_KEY to an active key from https://nslsolver.com/dashboard.',
  402: 'Insufficient balance. Top up at https://nslsolver.com/dashboard (failed solves are never billed).',
  403: 'This key is not allowed to solve this type, from this IP, or for this domain. Check the key permissions in the dashboard.',
  429: 'Captchas-per-minute limit reached. Wait a few seconds and retry.',
  503: 'The solver could not complete this request. It is safe to retry; it was not billed.',
}

export interface ClientOptions {
  apiKey?: string
  baseUrl?: string
  userAgent?: string
}

export class NSLSolverClient {
  private readonly apiKey?: string
  private readonly baseUrl: string
  private readonly userAgent: string

  constructor(opts: ClientOptions) {
    this.apiKey = opts.apiKey?.trim() || undefined
    this.baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.userAgent = opts.userAgent || 'nslsolver-mcp'
  }

  solve(type: SolveType, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request('POST', '/solve', { type, ...stripEmpty(body) }, SOLVE_TIMEOUT_MS)
  }

  balance(): Promise<Record<string, unknown>> {
    return this.request('GET', '/balance', undefined, BALANCE_TIMEOUT_MS)
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (!this.apiKey) {
      throw new NSLSolverError(
        'NSLSOLVER_API_KEY is not set. Add it to the env block of this MCP server in your client config. Get a free key at https://nslsolver.com/auth/register.',
        401,
        false,
      )
    }

    let lastError: NSLSolverError | undefined
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) await sleep(Math.min(1000 * 2 ** (attempt - 1), 4000))
      try {
        return await this.once(method, path, body, timeoutMs)
      } catch (err) {
        if (!(err instanceof NSLSolverError) || !err.retryable) throw err
        lastError = err
      }
    }
    throw lastError!
  }

  private async once(
    method: 'GET' | 'POST',
    path: string,
    body: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    let res: Response
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: {
          'X-API-Key': this.apiKey!,
          'User-Agent': this.userAgent,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new NSLSolverError(
        timedOut
          ? `No response from NSLSolver within ${timeoutMs / 1000}s.`
          : `Could not reach NSLSolver: ${err instanceof Error ? err.message : String(err)}`,
        0,
        // Not retried: the solve may have completed (and been billed) server-side.
        false,
      )
    }

    let data: Record<string, unknown> = {}
    const text = await res.text()
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
    } catch {
      data = { error: text.slice(0, 300) }
    }

    if (!res.ok || data.success === false) {
      const apiMessage = typeof data.error === 'string' && data.error ? data.error : res.statusText
      const hint = STATUS_HINTS[res.status]
      throw new NSLSolverError(
        `HTTP ${res.status}: ${apiMessage}${hint ? ` — ${hint}` : ''}`,
        res.status,
        res.status === 429 || res.status === 503 || res.status >= 500,
      )
    }
    return data
  }
}

/** Drop undefined / empty-string optionals so they are absent from the request. */
function stripEmpty(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? stripEmpty(v as Record<string, unknown>) : v
  }
  return out
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

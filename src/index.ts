#!/usr/bin/env node
// NSLSolver MCP server: exposes the NSLSolver captcha / bot-protection API
// (Cloudflare Turnstile, Cloudflare Challenge, Kasada, Akamai, reCAPTCHA v3)
// as MCP tools over stdio.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { NSLSolverClient, NSLSolverError, type SolveType } from './client.js'

export const VERSION = '1.0.0'

const INSTRUCTIONS = `NSLSolver solves Cloudflare Turnstile, Cloudflare Challenge (cf_clearance), Kasada, Akamai Bot Manager and reCAPTCHA v3/Enterprise through one REST API.
- Each successful solve is billed to the user's NSLSolver balance (failed solves are free). Do not solve speculatively or in loops; call get_balance first if unsure.
- Pick the tool matching the protection actually on the page. Turnstile: a widget with data-sitekey starting 0x. Challenge: a full-page "Just a moment..." interstitial. reCAPTCHA v3: a 6L... site key loaded via recaptcha/api.js or enterprise.js. Kasada: requests carrying x-kpsdk-* headers. Akamai: an _abck cookie and sensor script.
- Cookies returned by challenge / akamai are bound to the proxy exit IP and the user agent: replay them with the same proxy and the same User-Agent.
- Only use this on sites the user is authorized to automate.
Docs: https://docs.nslsolver.com`

const proxy = z
  .string()
  .regex(/^(https?|socks[45]):\/\/\S+$/, 'Format: protocol://[user:pass@]host:port (http, https, socks4 or socks5)')
const pageUrl = z.string().url().max(2048).describe('Full URL of the page where the protection is loaded.')
const userAgent = z.string().max(512)

const client = new NSLSolverClient({
  apiKey: process.env.NSLSOLVER_API_KEY || process.env.NSL_API_KEY,
  baseUrl: process.env.NSLSOLVER_API_URL,
  userAgent: `nslsolver-mcp/${VERSION}`,
})

const server = new McpServer(
  { name: 'nslsolver', title: 'NSLSolver', version: VERSION },
  { instructions: INSTRUCTIONS },
)

const SOLVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  // Each call is a new, separately billed solve.
  idempotentHint: false,
  openWorldHint: true,
} as const

async function run(fn: () => Promise<Record<string, unknown>>) {
  try {
    const data = await fn()
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] }
  } catch (err) {
    const message =
      err instanceof NSLSolverError ? err.message : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`
    return { isError: true, content: [{ type: 'text' as const, text: message }] }
  }
}

function solve(type: SolveType, body: Record<string, unknown>) {
  return run(() => client.solve(type, body))
}

server.registerTool(
  'solve_turnstile',
  {
    title: 'Solve Cloudflare Turnstile',
    description:
      'Solve a Cloudflare Turnstile widget and return a token (~250 ms, $0.80 per 1,000). ' +
      'site_key is the data-sitekey attribute (starts with 0x4AAAA...) of the .cf-turnstile element, or the sitekey passed to turnstile.render(). ' +
      'Submit the returned token as the cf-turnstile-response form field (or wherever the site sends it). Tokens are single-use and expire after ~300 s. No proxy needed.',
    inputSchema: {
      url: pageUrl,
      site_key: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).describe('Turnstile data-sitekey, e.g. 0x4AAAAAAA...'),
      action: z.string().max(256).optional().describe('Only if the widget sets data-action. Must match exactly.'),
      cdata: z.string().max(512).optional().describe('Only if the widget sets data-cdata. Must match exactly.'),
      proxy: proxy.optional().describe('Optional. Turnstile is solved proxyless by default.'),
      user_agent: userAgent.optional().describe('Optional User-Agent to solve with.'),
    },
    annotations: SOLVE_ANNOTATIONS,
  },
  (args) => solve('turnstile', args),
)

server.registerTool(
  'solve_cloudflare_challenge',
  {
    title: 'Solve Cloudflare Challenge (cf_clearance)',
    description:
      'Solve a Cloudflare managed challenge / "Just a moment..." interstitial and return the cf_clearance cookie plus the user_agent it is bound to (~2.5 s, $1.00 per 1,000). ' +
      'site_key is the challenge widget id (0x...): in the browser Network tab, find the request to challenges.cloudflare.com ending in /new/normal and copy the path segment after /rch/xxxxx/. ' +
      'A proxy is required; replay cf_clearance through the same proxy with the returned user_agent.',
    inputSchema: {
      url: pageUrl,
      site_key: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).describe('Challenge widget id (0x...).'),
      proxy: proxy.describe('Required. cf_clearance is bound to this proxy exit IP.'),
      user_agent: userAgent.optional().describe('Optional override; use the UA you will replay the cookie with.'),
      accept_language: z.string().max(256).optional().describe('Optional Accept-Language override, e.g. en-US,en;q=0.9'),
    },
    annotations: SOLVE_ANNOTATIONS,
  },
  (args) => solve('challenge', args),
)

server.registerTool(
  'solve_kasada',
  {
    title: 'Solve Kasada',
    description:
      'Solve Kasada (KPSDK) bot protection and return the x-kpsdk-ct / x-kpsdk-cd / x-kpsdk-v / x-kpsdk-h headers to replay on the protected API (~6 s, $1.50 per 1,000). ' +
      'p_js_path is the path of the Kasada p.js script loaded by the page (starts with /, looks like /<uuid>/<uuid>/p.js); fp_host serves the fingerprint page; tl_host is the host receiving the /tl request.',
    inputSchema: {
      url: pageUrl,
      p_js_path: z.string().startsWith('/').max(512).describe('Path of Kasada p.js, e.g. /149e9513-.../2d206a39-.../p.js'),
      fp_host: z.string().min(1).max(253).describe('Hostname serving the Kasada fingerprint page, e.g. passport.twitch.tv'),
      tl_host: z.string().min(1).max(253).describe('Hostname of the /tl token endpoint, e.g. gql.twitch.tv'),
      cd_constant: z.string().max(256).optional().describe('Hex constant for the CD proof-of-work, only if the site needs one.'),
      user_agent: userAgent.optional().describe('Recommended: the UA you will replay the headers with.'),
      ua_version: z.number().int().min(80).max(300).optional().describe('Chrome major version matching user_agent, e.g. 145.'),
      proxy: proxy.optional(),
    },
    annotations: SOLVE_ANNOTATIONS,
  },
  ({ p_js_path, fp_host, tl_host, cd_constant, ...rest }) =>
    solve('kasada', { ...rest, kasada_config: { p_js_path, fp_host, tl_host, cd_constant } }),
)

server.registerTool(
  'solve_akamai',
  {
    title: 'Solve Akamai Bot Manager (beta)',
    description:
      'Solve Akamai Bot Manager and return validated cookies (_abck, bm_sz, ak_bmsc) (~9 s, $2.00 per 1,000, beta). ' +
      'url is the protected page that loads the Akamai sensor script. Replay the cookies with the same user_agent and through the same proxy.',
    inputSchema: {
      url: pageUrl,
      user_agent: userAgent.min(1).describe('Required. Akamai fingerprints the UA; replay with the same one.'),
      proxy: proxy.describe('Required. _abck is bound to this proxy exit IP.'),
    },
    annotations: SOLVE_ANNOTATIONS,
  },
  (args) => solve('akamai', args),
)

server.registerTool(
  'solve_recaptcha_v3',
  {
    title: 'Solve reCAPTCHA v3 / Enterprise',
    description:
      'Solve Google reCAPTCHA v3 or reCAPTCHA Enterprise (score-based) and return a token (~4.5 s, $1.00 per 1,000). ' +
      'site_key is the render= / data-sitekey value (usually starts with 6L). Set enterprise=true when the page loads recaptcha/enterprise.js. ' +
      'action must match the action the site passes to grecaptcha.execute. Submit the token as g-recaptcha-response.',
    inputSchema: {
      url: pageUrl,
      site_key: z.string().min(10).max(128).describe('reCAPTCHA site key, usually 6L...'),
      proxy: proxy.describe('Required. The score depends partly on the exit IP.'),
      action: z.string().max(256).optional().describe('Action passed to grecaptcha.execute. Defaults to "verify".'),
      enterprise: z.boolean().optional().describe('true for reCAPTCHA Enterprise (enterprise.js).'),
      user_agent: userAgent.optional(),
    },
    annotations: SOLVE_ANNOTATIONS,
  },
  ({ enterprise, ...rest }) => solve('recaptchav3', { ...rest, enterprise: enterprise ? true : undefined }),
)

server.registerTool(
  'get_balance',
  {
    title: 'Get NSLSolver balance',
    description:
      'Return the account balance in USD, the captcha types this API key may solve, and the captchas-per-minute limit (max_cpm, current_cpm, cpm_limit). Free; limited to 30 calls per minute per IP.',
    inputSchema: {},
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  },
  () => run(() => client.balance()),
)

async function main() {
  await server.connect(new StdioServerTransport())
}

main().catch((err) => {
  console.error('nslsolver-mcp failed to start:', err)
  process.exit(1)
})

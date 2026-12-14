/**
 * Talk to a local model server directly: list its models and check that it
 * speaks the Anthropic Messages API Claude Code needs.
 */

import { normalizeBaseUrl } from './endpoints.js';
import {
  findPeerForHost,
  hostOf,
  isLoopbackUrl,
  portOf,
  thisMachineName,
  type TailnetPeer,
} from './discovery.js';

export interface ProbeResult {
  ok: boolean;
  models: string[];
  /** Context window per model id, when the server reports it (LM Studio does). */
  contexts?: Record<string, number>;
  error?: string;
  /** Why it failed, so the UI can offer the right next step. */
  failure?: FailureKind | 'http';
}

export interface TestResult {
  ok: boolean;
  /** Short reply text from the model, when it answered. */
  reply?: string;
  error?: string;
  latencyMs?: number;
}

const LIST_TIMEOUT_MS = 5000;
/** Generous: LM Studio and Ollama load the model on first request. */
const TEST_TIMEOUT_MS = 120_000;

function authHeaders(apiKey?: string): Record<string, string> {
  const key = apiKey || 'local';
  return { Authorization: `Bearer ${key}`, 'x-api-key': key };
}

export type FailureKind = 'refused' | 'timeout' | 'not-found' | 'other';

/** Sort a fetch failure into the cases that need different advice. */
export function classifyFetchError(err: unknown): { kind: FailureKind; message: string } {
  const e = err as { name?: string; message?: string; cause?: { code?: string; name?: string } };
  const code = e.cause?.code;
  if (e.name === 'TimeoutError' || e.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
    return { kind: 'timeout', message: e.message ?? 'timed out' };
  }
  if (code === 'ECONNREFUSED') return { kind: 'refused', message: e.message ?? 'connection refused' };
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { kind: 'not-found', message: e.message ?? 'host not found' };
  return { kind: 'other', message: e.cause?.code ?? e.message ?? String(err) };
}

const SERVE_ON_NETWORK =
  'in LM Studio turn on "Serve on Local Network" (Developer tab, server settings); '
  + 'for Ollama set OLLAMA_HOST=0.0.0.0 and restart it';

export interface HintContext {
  peers?: TailnetPeer[];
  /** Name of the machine SI Hive runs on. */
  machineName?: string;
}

/**
 * Plain-words advice for a server that could not be reached. The usual trap:
 * SI Hive runs on one machine, the browser and the model server on another,
 * and 127.0.0.1 means the SI Hive machine.
 */
export function explainConnectionFailure(
  baseUrl: string,
  kind: FailureKind,
  ctx: HintContext = {},
  detail?: string,
): string {
  const host = hostOf(baseUrl);
  const port = portOf(baseUrl);
  const machine = ctx.machineName ?? thisMachineName();
  const where = host && port ? `${host}:${port}` : baseUrl;

  if (isLoopbackUrl(baseUrl)) {
    const others = (ctx.peers ?? []).filter((p) => !/android|ios/i.test(p.os));
    return `Nothing is answering at ${where}. That address means ${machine}, the computer SI Hive runs on, `
      + 'not the laptop or PC you are using right now. '
      + 'If the model runs on your own computer, use that computer\'s Tailscale address instead'
      + (others.length ? ' (pick one below)' : '')
      + `, and let it accept connections from other machines: ${SERVE_ON_NETWORK}. `
      + `If the model really is on ${machine}, start the server there `
      + '(LM Studio: Developer tab, Start Server; Ollama: `ollama serve`).';
  }

  const peer = findPeerForHost(host, ctx.peers ?? []);
  const name = peer?.name ?? host;
  switch (kind) {
    case 'refused':
      return `${name} is reachable, but nothing is listening on port ${port}. Start the model server there, `
        + `and make sure it accepts connections from other machines (out of the box it only listens to its own machine): ${SERVE_ON_NETWORK}.`;
    case 'timeout':
      if (peer && !peer.online) {
        return `Tailscale says ${peer.name} is offline. Wake it up and make sure Tailscale is running on it, then try again.`;
      }
      return `No answer from ${where}. Usually a firewall is silently dropping the connection, or the server only `
        + `listens to its own machine. Check that ${SERVE_ON_NETWORK}. On Windows, also allow LM Studio (or Ollama) `
        + 'through Windows Defender Firewall for private networks; Windows asks the first time the server is opened up.';
    case 'not-found':
      return `Can't find a machine called "${host}". Use its Tailscale address (100.x.y.z), or pick one with "Find model servers".`;
    default:
      return `Could not reach ${baseUrl}: ${detail ?? 'unknown error'}`;
  }
}

/** The message shown when Claude Code's API is missing but the server is up. */
export function openAiOnlyMessage(baseUrl: string): string {
  return `${baseUrl} is a model server, but it only speaks the OpenAI API (/v1/chat/completions), not the `
    + 'Anthropic Messages API (/v1/messages) that Claude Code needs. Update to LM Studio 0.4.1+ or Ollama 0.14+, '
    + 'or use a server that supports it (llama.cpp, vLLM).';
}

/**
 * LM Studio answers an unknown route with HTTP 200 and
 * {"error":"Unexpected endpoint or method. (POST /v1/messages)"}, so a status
 * check alone would call an old LM Studio a pass.
 */
export function isUnknownRouteBody(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    const msg = typeof parsed.error === 'string' ? parsed.error
      : (parsed.error as { message?: string } | undefined)?.message;
    return typeof msg === 'string' && /unexpected endpoint|not found|unknown (route|endpoint)/i.test(msg);
  } catch {
    return /^\s*404 page not found/i.test(text);
  }
}

/**
 * LM Studio's native listing carries each model's context window: the loaded
 * length when the model is in memory (what actually applies), else its max.
 * Other servers don't have this endpoint; they just get no hint.
 */
async function lmStudioContexts(baseUrl: string): Promise<Record<string, number> | undefined> {
  try {
    const res = await fetch(`${baseUrl}/api/v0/models`, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (!res.ok) return undefined;
    const body = await res.json() as {
      data?: Array<{ id?: string; loaded_context_length?: number; max_context_length?: number }>;
    };
    const contexts: Record<string, number> = {};
    for (const m of body.data ?? []) {
      const n = m.loaded_context_length ?? m.max_context_length;
      if (m.id && typeof n === 'number' && n > 0) contexts[m.id] = n;
    }
    return Object.keys(contexts).length ? contexts : undefined;
  } catch {
    return undefined;
  }
}

/** Model ids the server offers. Embedding models are dropped — they can't chat. */
export async function listModels(
  rawBaseUrl: string,
  apiKey?: string,
  getHintContext?: () => Promise<HintContext>,
): Promise<ProbeResult> {
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  try {
    const res = await fetch(`${baseUrl}/v1/models`, {
      headers: authHeaders(apiKey),
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
    if (res.ok) {
      const body = await res.json() as { data?: Array<{ id?: string }> };
      const models = (body.data ?? []).map((m) => m.id).filter((id): id is string => !!id);
      return {
        ok: true,
        models: models.filter((id) => !/embed/i.test(id)),
        contexts: await lmStudioContexts(baseUrl),
      };
    }
    // Older Ollama builds have no OpenAI-style listing; try its native one.
    const tags = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (tags.ok) {
      const body = await tags.json() as { models?: Array<{ name?: string }> };
      const models = (body.models ?? []).map((m) => m.name).filter((n): n is string => !!n);
      return { ok: true, models: models.filter((id) => !/embed/i.test(id)) };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, models: [], failure: 'http', error: `${baseUrl} wants an API key (HTTP ${res.status}). Enter it in the API key field.` };
    }
    return {
      ok: false,
      models: [],
      failure: 'http',
      error: `Something is running at ${baseUrl}, but it isn't a model server: it answered HTTP ${res.status} `
        + 'to both /v1/models and /api/tags. Check the port (LM Studio uses 1234, Ollama 11434).',
    };
  } catch (err) {
    const { kind, message } = classifyFetchError(err);
    const ctx = getHintContext ? await getHintContext().catch(() => ({})) : {};
    return { ok: false, models: [], failure: kind, error: explainConnectionFailure(baseUrl, kind, ctx, message) };
  }
}

/**
 * Send the smallest possible Messages API request — the same call Claude Code
 * makes — so a passing test means a session will actually work.
 */
export async function testMessages(rawBaseUrl: string, model: string, apiKey?: string): Promise<TestResult> {
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  const started = Date.now();
  try {
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        ...authHeaders(apiKey),
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with the single word: OK' }],
      }),
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    if (res.status === 404 || res.status === 405 || (res.status === 200 && isUnknownRouteBody(text))) {
      return { ok: false, latencyMs, error: openAiOnlyMessage(baseUrl) };
    }
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string };
        detail = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? detail;
      } catch { /* not JSON */ }
      return { ok: false, latencyMs, error: `HTTP ${res.status}: ${detail}` };
    }
    const reply = parseMessagesReply(text);
    if (reply === null) {
      return { ok: false, latencyMs, error: 'The server answered, but not with an Anthropic-format message' };
    }
    return { ok: true, latencyMs, reply };
  } catch (err) {
    const { kind, message } = classifyFetchError(err);
    if (kind === 'timeout' && Date.now() - started >= TEST_TIMEOUT_MS - 1000) {
      return {
        ok: false,
        error: `${baseUrl} accepted the request but the model sent no reply within ${TEST_TIMEOUT_MS / 1000}s. `
          + 'It may still be loading, or be too large for this machine. Try again once it shows as loaded.',
      };
    }
    return { ok: false, error: explainConnectionFailure(baseUrl, kind, {}, message) };
  }
}

/**
 * The text of an Anthropic Messages reply, or null when the body is not one.
 * A reasoning model may spend all 16 tokens thinking, so a reply with only a
 * thinking block (empty text) still counts: the API works.
 */
export function parseMessagesReply(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as { type?: string; content?: Array<{ type?: string; text?: string }> };
    if (!Array.isArray(parsed.content)) return null;
    return parsed.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('').trim();
  } catch {
    return null;
  }
}

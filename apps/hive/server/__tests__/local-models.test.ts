import { describe, it, expect } from 'vitest';
import { useTempHiveHome } from '../../../../packages/shared/src/test-utils/hive-home.js';

useTempHiveHome();

const { normalizeBaseUrl } = await import('../local-models/endpoints.js');
const {
  parseTailscaleStatus,
  getTailnetPeers,
  discoverServers,
  checkServer,
  peerSuggestions,
  isLoopbackUrl,
  findPeerForHost,
} = await import('../local-models/discovery.js');
const {
  explainConnectionFailure,
  classifyFetchError,
  isUnknownRouteBody,
  parseMessagesReply,
  listModels,
} = await import('../local-models/probe.js');

/** Trimmed-down `tailscale status --json` with the kinds of peers a real tailnet has. */
const STATUS = JSON.stringify({
  Self: { HostName: 'boxy', DNSName: 'boxy.example.ts.net.' },
  Peer: {
    a: { HostName: 'laptop', DNSName: 'laptop.example.ts.net.', OS: 'windows', TailscaleIPs: ['100.64.0.2', 'fd7a::2'], Online: true },
    b: { HostName: 'desk', DNSName: 'desk.example.ts.net.', OS: 'windows', TailscaleIPs: ['100.64.0.3'], Online: false },
    c: { HostName: 'phone', DNSName: 'phone.example.ts.net.', OS: 'android', TailscaleIPs: ['100.64.0.4'], Online: true },
    d: { HostName: 'funnel-ingress-node', TailscaleIPs: ['fd7a::99'], Online: true },
    e: { HostName: 'v6only', OS: 'linux', TailscaleIPs: ['fd7a::5'], Online: true },
  },
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function refused(): never {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
}

/** A fake network: url prefix → handler. Anything unlisted is refused. Records every call. */
function fakeFetch(routes: Record<string, (init?: RequestInit) => Response>) {
  const calls: Array<{ url: string; method: string }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    const handler = routes[url];
    if (!handler) refused();
    return handler(init);
  }) as typeof fetch;
  return { impl, calls };
}

describe('normalizeBaseUrl', () => {
  it('adds a scheme, drops trailing slashes and /v1', () => {
    expect(normalizeBaseUrl('192.168.1.5:1234')).toBe('http://192.168.1.5:1234');
    expect(normalizeBaseUrl('http://100.64.0.2:1234/v1/')).toBe('http://100.64.0.2:1234');
    expect(normalizeBaseUrl('  https://models.example.com/V1  ')).toBe('https://models.example.com');
  });

  it('pins localhost to IPv4', () => {
    expect(normalizeBaseUrl('localhost:1236')).toBe('http://127.0.0.1:1236');
    expect(normalizeBaseUrl('http://LOCALHOST/v1')).toBe('http://127.0.0.1');
  });

  it('leaves hostnames that merely start with localhost alone', () => {
    expect(normalizeBaseUrl('http://localhost.example:1234')).toBe('http://localhost.example:1234');
  });
});

describe('parseTailscaleStatus', () => {
  it('keeps real machines with an IPv4, online computers first, phones after', () => {
    const peers = parseTailscaleStatus(STATUS);
    expect(peers.map((p) => p.name)).toEqual(['laptop', 'phone', 'desk']);
    expect(peers[0]).toEqual({ name: 'laptop', dnsName: 'laptop.example.ts.net', os: 'windows', ip: '100.64.0.2', online: true });
  });

  it('returns [] for garbage', () => {
    expect(parseTailscaleStatus('not json')).toEqual([]);
    expect(parseTailscaleStatus('{}')).toEqual([]);
  });

  it('getTailnetPeers returns [] when tailscale is missing', async () => {
    expect(await getTailnetPeers(async () => { throw new Error('ENOENT'); })).toEqual([]);
    expect((await getTailnetPeers(async () => STATUS)).length).toBe(3);
  });

  it('finds a peer by IP, short name or MagicDNS name', () => {
    const peers = parseTailscaleStatus(STATUS);
    expect(findPeerForHost('100.64.0.3', peers)?.name).toBe('desk');
    expect(findPeerForHost('LAPTOP', peers)?.name).toBe('laptop');
    expect(findPeerForHost('laptop.example.ts.net', peers)?.name).toBe('laptop');
    expect(findPeerForHost('elsewhere', peers)).toBeUndefined();
  });
});

describe('connection hints', () => {
  const peers = parseTailscaleStatus(STATUS);

  it('recognises loopback addresses', () => {
    expect(isLoopbackUrl('http://127.0.0.1:1236')).toBe(true);
    expect(isLoopbackUrl('http://localhost:1234')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:1234')).toBe(true);
    expect(isLoopbackUrl('http://100.64.0.2:1234')).toBe(false);
  });

  it('says plainly that 127.0.0.1 is the SI Hive machine, not the laptop', () => {
    const msg = explainConnectionFailure('http://127.0.0.1:1236', 'refused', { peers, machineName: 'boxy' });
    expect(msg).toContain('127.0.0.1:1236');
    expect(msg).toContain('means boxy, the computer SI Hive runs on');
    expect(msg).toContain('not the laptop or PC you are using');
    expect(msg).toContain('Serve on Local Network');
    expect(msg).toContain('OLLAMA_HOST=0.0.0.0');
    expect(msg).toContain('pick one below');
  });

  it('omits "pick one below" when there are no computers to suggest', () => {
    const msg = explainConnectionFailure('http://127.0.0.1:1234', 'timeout', { peers: [], machineName: 'boxy' });
    expect(msg).not.toContain('pick one below');
  });

  it('gives remote-specific advice for refused, offline, firewalled and unknown hosts', () => {
    expect(explainConnectionFailure('http://100.64.0.2:1234', 'refused', { peers }))
      .toMatch(/laptop is reachable, but nothing is listening on port 1234.*Serve on Local Network/);
    expect(explainConnectionFailure('http://100.64.0.3:1234', 'timeout', { peers }))
      .toContain('Tailscale says desk is offline');
    expect(explainConnectionFailure('http://100.64.0.2:1234', 'timeout', { peers }))
      .toContain('Windows Defender Firewall');
    expect(explainConnectionFailure('http://nowhere:1234', 'not-found', { peers }))
      .toContain('Can\'t find a machine called "nowhere"');
  });

  it('classifies fetch errors', () => {
    expect(classifyFetchError(Object.assign(new Error('x'), { name: 'TimeoutError' })).kind).toBe('timeout');
    expect(classifyFetchError({ message: 'fetch failed', cause: { code: 'ECONNREFUSED' } }).kind).toBe('refused');
    expect(classifyFetchError({ message: 'fetch failed', cause: { code: 'ENOTFOUND' } }).kind).toBe('not-found');
    expect(classifyFetchError(new Error('boom')).kind).toBe('other');
  });

  it('suggests computers on the same port, never phones', () => {
    expect(peerSuggestions('http://127.0.0.1:1236', peers)).toEqual([
      { name: 'laptop', os: 'windows', online: true, baseUrl: 'http://100.64.0.2:1236' },
      { name: 'desk', os: 'windows', online: false, baseUrl: 'http://100.64.0.3:1236' },
    ]);
  });
});

describe('Messages API detection', () => {
  it("treats LM Studio's 200 'Unexpected endpoint' body and Ollama's 404 text as an unknown route", () => {
    expect(isUnknownRouteBody('{"error":"Unexpected endpoint or method. (POST /v1/messages)"}')).toBe(true);
    expect(isUnknownRouteBody('404 page not found')).toBe(true);
    expect(isUnknownRouteBody('{"type":"message","content":[]}')).toBe(false);
  });

  it('accepts an Anthropic reply, including one that only thought', () => {
    expect(parseMessagesReply('{"type":"message","content":[{"type":"text","text":" OK "}]}')).toBe('OK');
    expect(parseMessagesReply('{"type":"message","content":[{"type":"thinking","thinking":"hm"}]}')).toBe('');
  });

  it('rejects an OpenAI-shaped or error body', () => {
    expect(parseMessagesReply('{"choices":[{"message":{"content":"OK"}}]}')).toBeNull();
    expect(parseMessagesReply('{"error":"Unexpected endpoint or method."}')).toBeNull();
    expect(parseMessagesReply('<html>')).toBeNull();
  });
});

describe('listModels failure hints', () => {
  it('uses the hint context for a refused loopback URL', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = fakeFetch({}).impl;
    try {
      const r = await listModels('http://localhost:1236', undefined, async () => ({ peers: [], machineName: 'boxy' }));
      expect(r.ok).toBe(false);
      expect(r.failure).toBe('refused');
      expect(r.error).toContain('127.0.0.1:1236. That address means boxy');
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('peer discovery', () => {
  const peers = parseTailscaleStatus(STATUS);

  it('finds LM Studio on an online peer with models and context sizes, using GET only', async () => {
    const { impl, calls } = fakeFetch({
      'http://100.64.0.2:1234/v1/models': () => jsonResponse({ data: [{ id: 'qwen/qwen3-coder-30b' }, { id: 'text-embedding-nomic' }] }),
      'http://100.64.0.2:1234/api/v0/models': () => jsonResponse({
        data: [{ id: 'qwen/qwen3-coder-30b', loaded_context_length: 32768, max_context_length: 262144 }],
      }),
    });
    const servers = await discoverServers({ peers, ports: [1234, 11434], fetchImpl: impl, timeoutMs: 200 });
    expect(servers).toEqual([{
      host: 'laptop',
      os: 'windows',
      port: 1234,
      baseUrl: 'http://100.64.0.2:1234',
      kind: 'lmstudio',
      models: ['qwen/qwen3-coder-30b'],
      contexts: { 'qwen/qwen3-coder-30b': 32768 },
    }]);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    // Offline peer (desk) is skipped, so no request ever goes to it.
    expect(calls.some((c) => c.url.includes('100.64.0.3'))).toBe(false);
    // This machine and the online phone are checked.
    expect(calls.some((c) => c.url.startsWith('http://127.0.0.1:1234/'))).toBe(true);
    expect(calls.some((c) => c.url.startsWith('http://100.64.0.4:11434/'))).toBe(true);
  });

  it('recognises an Ollama server that only has /api/tags', async () => {
    const { impl } = fakeFetch({
      'http://127.0.0.1:11434/v1/models': () => new Response('404 page not found', { status: 404 }),
      'http://127.0.0.1:11434/api/v0/models': () => new Response('404 page not found', { status: 404 }),
      'http://127.0.0.1:11434/api/tags': () => jsonResponse({ models: [{ name: 'qwen3:8b' }] }),
    });
    const servers = await discoverServers({ peers: [], ports: [11434], fetchImpl: impl });
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ host: 'this machine', kind: 'ollama', models: ['qwen3:8b'] });
  });

  it('ignores something on the port that is not a model server', async () => {
    const { impl } = fakeFetch({
      'http://127.0.0.1:8080/v1/models': () => new Response('<html>', { status: 404 }),
      'http://127.0.0.1:8080/api/v0/models': () => new Response('<html>', { status: 404 }),
      'http://127.0.0.1:8080/api/tags': () => new Response('<html>', { status: 404 }),
    });
    expect(await checkServer('http://127.0.0.1:8080', impl, 200)).toBeNull();
  });

  it('asks a host that refuses only once', async () => {
    const { impl, calls } = fakeFetch({});
    expect(await checkServer('http://100.64.0.2:1234', impl, 200)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('treats a peer that never answers as nothing found, within the timeout', async () => {
    const hang = (async (_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('t'), { name: 'TimeoutError' })));
    })) as typeof fetch;
    const started = Date.now();
    const servers = await discoverServers({ peers, ports: [1234], includeLocal: false, fetchImpl: hang, timeoutMs: 100 });
    expect(servers).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

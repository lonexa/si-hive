/**
 * Finding model servers on other machines.
 *
 * SI Hive often runs on a small always-on box while the person using it works
 * from a laptop, and the model server (LM Studio, Ollama) runs on that laptop.
 * `http://127.0.0.1:1234` then points at the box, not the laptop. This module
 * knows the machines on the user's Tailscale network and can look for a model
 * server on each of them.
 *
 * Everything here only ever sends GET requests with short timeouts: discovery
 * must never start a model load or change anything on another machine.
 */

import { execFile } from 'node:child_process';
import os from 'node:os';

export interface TailnetPeer {
  /** Machine name as Tailscale shows it, e.g. "laptop". */
  name: string;
  /** MagicDNS name without the trailing dot, when there is one. */
  dnsName?: string;
  /** "windows", "macOS", "linux", "android", "iOS", … */
  os: string;
  /** The peer's Tailscale IPv4 address. */
  ip: string;
  online: boolean;
}

export interface DiscoveredServer {
  /** Peer name, or "this machine" for loopback. */
  host: string;
  os?: string;
  /** Ready to paste into the Server URL field. */
  baseUrl: string;
  port: number;
  /** Best guess from the endpoints that answered. */
  kind: 'lmstudio' | 'ollama' | 'openai-compatible';
  models: string[];
  contexts?: Record<string, number>;
}

/** LM Studio, LM Studio's second default, Ollama, llama.cpp's server, vLLM. */
export const DEFAULT_SCAN_PORTS = [1234, 1236, 11434, 8080, 8000];

const DISCOVERY_TIMEOUT_MS = 1500;
const TAILSCALE_TIMEOUT_MS = 3000;

/** Hosts that mean "the machine SI Hive itself runs on". */
export function isLoopbackUrl(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === 'localhost' || host === '[::1]' || host === '::1' || host === '0.0.0.0' || /^127\./.test(host);
}

/** The port a base URL points at, with the scheme's default filled in. */
export function portOf(baseUrl: string): number | undefined {
  try {
    const u = new URL(baseUrl);
    if (u.port) return Number(u.port);
    return u.protocol === 'https:' ? 443 : 80;
  } catch {
    return undefined;
  }
}

/** The hostname part of a base URL, lower-cased; '' when it doesn't parse. */
export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

interface RawStatus {
  Self?: { HostName?: string; DNSName?: string };
  Peer?: Record<string, {
    HostName?: string;
    DNSName?: string;
    OS?: string;
    TailscaleIPs?: string[];
    Online?: boolean;
  }>;
}

/**
 * Turn `tailscale status --json` into the machines worth offering. Funnel
 * ingress relays and peers without an IPv4 address are not machines a person
 * runs a model server on, so they are left out.
 */
export function parseTailscaleStatus(json: string): TailnetPeer[] {
  let raw: RawStatus;
  try {
    raw = JSON.parse(json) as RawStatus;
  } catch {
    return [];
  }
  const peers: TailnetPeer[] = [];
  for (const p of Object.values(raw.Peer ?? {})) {
    const ip = (p.TailscaleIPs ?? []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
    if (!ip || !p.HostName || p.HostName === 'funnel-ingress-node') continue;
    peers.push({
      name: p.HostName,
      dnsName: p.DNSName ? p.DNSName.replace(/\.$/, '') : undefined,
      os: p.OS ?? '',
      ip,
      online: !!p.Online,
    });
  }
  // Online first, then computers before phones, then by name.
  const rank = (p: TailnetPeer) => (p.online ? 0 : 2) + (/android|ios/i.test(p.os) ? 1 : 0);
  return peers.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export type StatusRunner = () => Promise<string>;

function tailscaleBinary(): string {
  return process.platform === 'win32' ? 'C:\\Program Files\\Tailscale\\tailscale.exe' : 'tailscale';
}

const defaultRunner: StatusRunner = () => new Promise((resolve, reject) => {
  execFile(tailscaleBinary(), ['status', '--json'], { timeout: TAILSCALE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
    (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

/** Tailscale peers, or [] when Tailscale isn't installed or isn't running. */
export async function getTailnetPeers(run: StatusRunner = defaultRunner): Promise<TailnetPeer[]> {
  try {
    return parseTailscaleStatus(await run());
  } catch {
    return [];
  }
}

/** The peer a URL's host refers to (by IP, short name or MagicDNS name). */
export function findPeerForHost(host: string, peers: TailnetPeer[]): TailnetPeer | undefined {
  const h = host.toLowerCase();
  return peers.find((p) => p.ip === h
    || p.name.toLowerCase() === h
    || (p.dnsName && (p.dnsName.toLowerCase() === h || p.dnsName.toLowerCase().split('.')[0] === h)));
}

/** The name of the machine SI Hive runs on, for messages. */
export function thisMachineName(): string {
  return os.hostname() || 'the SI Hive server';
}

type FetchLike = typeof fetch;

/** Marks a host:port that did not answer at all (refused, timed out). */
const DOWN = Symbol('down');

async function getJson(fetchImpl: FetchLike, url: string, timeoutMs: number): Promise<unknown | undefined | typeof DOWN> {
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return DOWN;
  }
  if (!res.ok) return undefined;
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

function orNone(v: unknown): unknown {
  return v === DOWN ? undefined : v;
}

/**
 * Ask one host:port whether a model server is there. Tries the OpenAI-style
 * listing every server has, then LM Studio's native listing (context sizes,
 * and a sure sign it's LM Studio), then Ollama's.
 */
export async function checkServer(
  baseUrl: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<Omit<DiscoveredServer, 'host' | 'os' | 'port'> | null> {
  const first = await getJson(fetchImpl, `${baseUrl}/v1/models`, timeoutMs);
  // Nothing there: don't spend two more timeouts finding that out again.
  if (first === DOWN) return null;
  const openai = first as { data?: Array<{ id?: string }> } | undefined;
  const lmstudio = await getJson(fetchImpl, `${baseUrl}/api/v0/models`, timeoutMs).then(orNone) as
    { data?: Array<{ id?: string; loaded_context_length?: number; max_context_length?: number }> } | undefined;
  const ollama = openai && lmstudio ? undefined
    : await getJson(fetchImpl, `${baseUrl}/api/tags`, timeoutMs).then(orNone) as { models?: Array<{ name?: string }> } | undefined;

  const ids = new Set<string>();
  for (const m of openai?.data ?? []) if (m.id) ids.add(m.id);
  for (const m of ollama?.models ?? []) if (m.name) ids.add(m.name);
  const hasOpenAi = Array.isArray(openai?.data);
  const hasLmStudio = Array.isArray(lmstudio?.data);
  const hasOllama = Array.isArray(ollama?.models);
  if (!hasOpenAi && !hasLmStudio && !hasOllama) return null;
  if (hasLmStudio && ids.size === 0) for (const m of lmstudio!.data!) if (m.id) ids.add(m.id);

  const contexts: Record<string, number> = {};
  for (const m of lmstudio?.data ?? []) {
    const n = m.loaded_context_length ?? m.max_context_length;
    if (m.id && typeof n === 'number' && n > 0) contexts[m.id] = n;
  }
  return {
    baseUrl,
    kind: hasLmStudio ? 'lmstudio' : hasOllama ? 'ollama' : 'openai-compatible',
    models: [...ids].filter((id) => !/embed/i.test(id)),
    contexts: Object.keys(contexts).length ? contexts : undefined,
  };
}

export interface DiscoverOptions {
  peers: TailnetPeer[];
  ports?: number[];
  /** Also look on this machine (127.0.0.1). Default true. */
  includeLocal?: boolean;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/**
 * Look for model servers on this machine and every online Tailscale peer.
 * Peers that Tailscale reports offline are skipped: they can't answer and
 * would only make the scan wait for timeouts.
 */
export async function discoverServers(opts: DiscoverOptions): Promise<DiscoveredServer[]> {
  const ports = [...new Set(opts.ports?.length ? opts.ports : DEFAULT_SCAN_PORTS)];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const targets: Array<{ host: string; os?: string; address: string }> = [];
  if (opts.includeLocal !== false) targets.push({ host: 'this machine', address: '127.0.0.1' });
  for (const p of opts.peers) if (p.online) targets.push({ host: p.name, os: p.os, address: p.ip });

  const checks = targets.flatMap((t) => ports.map(async (port): Promise<DiscoveredServer | null> => {
    const baseUrl = `http://${t.address}:${port}`;
    const found = await checkServer(baseUrl, fetchImpl, opts.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
    return found ? { ...found, host: t.host, os: t.os, port } : null;
  }));
  return (await Promise.all(checks)).filter((s): s is DiscoveredServer => s !== null);
}

export interface PeerSuggestion {
  name: string;
  os: string;
  online: boolean;
  baseUrl: string;
}

/**
 * Same port, other machines: what the user most likely meant when a loopback
 * URL found nothing. Computers only (no phones); online ones first. Offline
 * ones stay in the list (marked) because a sleeping laptop is the usual case.
 */
export function peerSuggestions(baseUrl: string, peers: TailnetPeer[]): PeerSuggestion[] {
  const port = portOf(baseUrl) ?? 1234;
  return peers
    .filter((p) => !/android|ios/i.test(p.os))
    .map((p) => ({ name: p.name, os: p.os, online: p.online, baseUrl: `http://${p.ip}:${port}` }));
}

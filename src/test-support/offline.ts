import net, { Socket } from "node:net";
import tls from "node:tls";

/**
 * Keeps a test off the network: only the loopback address the tests' stubs listen on can be reached. The tracker
 * library sends DMarket and Steam on an `undici` dispatcher of its own, not on the global `fetch`, so the guard sits
 * where every connection starts: `net.connect` / `net.createConnection` and `tls.connect`, the functions `undici` calls
 * for each socket. The global `fetch` is guarded as well, for a test's own requests. A connection to any other host is
 * refused before a DNS lookup and recorded, rather than leaving the machine. Import it before anything that sends.
 */
export const refusedHosts: string[] = [];

const ALLOWED = new Set(["127.0.0.1"]);

/** The host a `connect` call names: `(options)`, `(port, host)` or `(path)`; `null` for a Unix socket. */
function hostOf(args: readonly unknown[]): { host: string | null; port: string } {
  const [first, second] = args;
  if (typeof first === "object" && first !== null) {
    const o = first as { host?: unknown; hostname?: unknown; port?: unknown; path?: unknown };
    // A Unix socket: `http` passes its `socketPath` as `path`, with a `host` it does not use.
    if (typeof o.path === "string") return { host: null, port: "" };
    const host = typeof o.host === "string" ? o.host : typeof o.hostname === "string" ? o.hostname : "localhost";
    return { host, port: typeof o.port === "number" || typeof o.port === "string" ? String(o.port) : "" };
  }
  if (typeof first === "string" && Number.isNaN(Number(first))) return { host: null, port: "" };
  const port = typeof first === "number" || typeof first === "string" ? String(first) : "";
  return { host: typeof second === "string" ? second : "localhost", port };
}

/** A socket that fails at once, as a refused connection does, without touching the network. */
function refused(host: string, port: string): Socket {
  refusedHosts.push(port === "" ? host : `${host}:${port}`);
  const socket = new Socket();
  process.nextTick(() => socket.destroy(new Error(`a test sent a request off the machine: ${host}`)));
  return socket;
}

type Connect = (...args: unknown[]) => Socket;

function guard(real: Connect): Connect {
  return (...args: unknown[]) => {
    const { host, port } = hostOf(args);
    if (host !== null && !ALLOWED.has(host)) return refused(host, port);
    return real(...args);
  };
}

const writable = net as unknown as Record<"connect" | "createConnection", Connect>;
writable.connect = guard(net.connect.bind(net) as Connect);
writable.createConnection = guard(net.createConnection.bind(net) as Connect);
(tls as unknown as Record<"connect", Connect>).connect = guard(tls.connect.bind(tls) as Connect);

const realFetch = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (ALLOWED.has(url.hostname)) return realFetch(input, init);
  refusedHosts.push(url.host);
  return Promise.reject(new Error(`a test sent a request off the machine: ${url.host}`));
};

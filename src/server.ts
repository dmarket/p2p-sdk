import { chmodSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import type { V1Router } from "./api/v1.js";
import type { V2Request, V2Response, V2Router } from "./api/v2.js";
import type { Log } from "./log.js";

const INTERNAL_BODY = JSON.stringify({ error: "INTERNAL", reason: "the request could not be handled" });

/** What a connection may cost before the gate has seen it: how long its headers take, its request, and how many at once. */
export interface ServerLimits {
  readonly headersTimeoutMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly maxConnections?: number | undefined;
}

export interface ServerOptions {
  /** The `/v2` router; its gate also decides every path outside `/v1` and `/v2`. */
  readonly v2: V2Router;
  /** The `/v1` router, 1.x translated onto the account `default`. */
  readonly v1?: V1Router | undefined;
  readonly limits?: ServerLimits | undefined;
}

const DEFAULT_LIMITS = { headersTimeoutMs: 10_000, requestTimeoutMs: 60_000, maxConnections: 64 } as const;
const SOCKET_MODE = 0o660;

/**
 * The management API's listener over `node:http`, on TCP and, when asked, on a Unix socket; both serve the same
 * routes. Every request goes to a router as soon as the headers are read, and the router's gate decides it before any
 * body byte is read, so a refused caller is answered and disconnected without a body byte consumed: `/v1` to the `/v1`
 * router, everything else to the `/v2` one. Logs the method, the route and the status of each request: never a header
 * value or a body, both of which carry secrets.
 */
export class ManagementServer {
  #tcp: Server | null = null;
  #unix: Server | null = null;
  #socketPath: string | null = null;
  /** The connections open on both listeners together. */
  #open = 0;
  readonly #v2: V2Router;
  readonly #v1: V1Router | undefined;
  readonly #limits: { headersTimeoutMs: number; requestTimeoutMs: number; maxConnections: number };

  constructor(
    private readonly log: Log,
    options: ServerOptions,
  ) {
    this.#v2 = options.v2;
    this.#v1 = options.v1;
    this.#limits = {
      headersTimeoutMs: options.limits?.headersTimeoutMs ?? DEFAULT_LIMITS.headersTimeoutMs,
      requestTimeoutMs: options.limits?.requestTimeoutMs ?? DEFAULT_LIMITS.requestTimeoutMs,
      maxConnections: options.limits?.maxConnections ?? DEFAULT_LIMITS.maxConnections,
    };
  }

  async listen(host: string, port: number): Promise<void> {
    const server = this.#create(false);
    this.#tcp = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  }

  /**
   * Listens on a Unix socket at `path`: a stale file there is removed first, the new socket is mode 0660 before the
   * call returns, and it is removed again on `close`.
   */
  async listenSocket(path: string): Promise<void> {
    rmSync(path, { force: true });
    const server = this.#create(true);
    this.#unix = server;
    this.#socketPath = path;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        chmodSync(path, SOCKET_MODE);
        resolve();
      });
    });
  }

  /** The port actually bound: the one asked for, or the one the OS picked for `0`. */
  boundPort(): number {
    const address = this.#tcp?.address();
    if (typeof address !== "object" || address === null) throw new Error("the server is not listening");
    return address.port;
  }

  /** Stops accepting connections; requests in flight are not waited for. */
  close(): void {
    for (const server of [this.#tcp, this.#unix]) {
      server?.close();
      server?.closeIdleConnections();
    }
    if (this.#socketPath !== null) rmSync(this.#socketPath, { force: true });
  }

  #create(viaSocket: boolean): Server {
    const { headersTimeoutMs, requestTimeoutMs, maxConnections } = this.#limits;
    // The timeouts are enforced on a timer: the default period would let a slow caller outlive a short limit.
    const server = createServer({ connectionsCheckingInterval: Math.min(1000, headersTimeoutMs, requestTimeoutMs) }, (request, response) => {
      this.#serve(request, response, viaSocket);
    });
    server.headersTimeout = headersTimeoutMs;
    server.requestTimeout = requestTimeoutMs;
    // One count for both listeners: the cap is the process's, not each listener's. Each server's own cap stays as a backstop.
    server.maxConnections = maxConnections;
    server.on("connection", (socket: Socket) => {
      if (this.#open >= maxConnections) {
        socket.destroy();
        return;
      }
      this.#open++;
      socket.once("close", () => {
        this.#open--;
      });
    });
    return server;
  }

  #serve(request: IncomingMessage, response: ServerResponse, viaSocket: boolean): void {
    const route = (request.url ?? "").split("?")[0] ?? "";
    const v1 = this.#v1 !== undefined && (route === "/v1" || route.startsWith("/v1/")) ? this.#v1 : undefined;
    // Every other path, unknown ones included, is decided by the /v2 gate from the headers: a refusal, or a 404.
    void this.#serveRouted(v1 ?? this.#v2, request, response, viaSocket);
  }

  /** The router answers from the headers alone and reads any body it needs itself; what it leaves unread is drained. */
  async #serveRouted(router: { handle(request: V2Request): Promise<V2Response> }, request: IncomingMessage, response: ServerResponse, viaSocket: boolean): Promise<void> {
    const method = request.method ?? "";
    const url = request.url ?? "";
    const split = url.indexOf("?");
    const route = split < 0 ? url : url.slice(0, split);
    let answer: V2Response;
    try {
      answer = await router.handle({
        method,
        path: route,
        query: split < 0 ? "" : url.slice(split + 1),
        authorization: request.headers.authorization,
        peer: request.socket.remoteAddress,
        viaSocket,
        body: request,
      });
    } catch {
      answer = { status: 500, body: INTERNAL_BODY };
    }
    // A refusal ends the connection and the body is never read; any other answer lets the unread rest go by.
    if (answer.close === true) response.setHeader("connection", "close");
    else request.resume();
    write(response, answer, answer.headers);
    this.log.info("management request", { method, route, status: String(answer.status) });
  }
}

function write(
  response: ServerResponse,
  answer: { readonly status: number; readonly body: string },
  headers: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  response.end(answer.body);
}

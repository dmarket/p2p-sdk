import { createServer, type Server, type Socket } from "node:net";

/**
 * An HTTP CONNECT proxy on loopback that tunnels nowhere: it records each CONNECT's target, answers `502`, and closes.
 * Anything sent through it is seen here and never leaves the machine.
 */
export class ProxyStub {
  /** Each CONNECT's `host:port`, in order. */
  readonly connects: string[] = [];
  readonly #sockets = new Set<Socket>();

  private constructor(private readonly server: Server) {}

  static async start(): Promise<ProxyStub> {
    const server = createServer();
    const stub = new ProxyStub(server);
    server.on("connection", (socket) => {
      stub.#sockets.add(socket);
      socket.on("close", () => stub.#sockets.delete(socket));
      let head = "";
      socket.on("data", (chunk: Buffer) => {
        head += chunk.toString("latin1");
        if (!head.includes("\r\n\r\n")) return;
        const [request = ""] = head.split("\r\n");
        const target = /^CONNECT (\S+) HTTP\/1\.[01]$/.exec(request)?.[1];
        stub.connects.push(target ?? `not a CONNECT: ${request.split(" ")[0] ?? ""}`);
        socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      });
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return stub;
  }

  /** `http://user:pass@127.0.0.1:<port>`. */
  url(user: string, pass: string): string {
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("the proxy stub is not listening");
    return `http://${user}:${pass}@127.0.0.1:${String(address.port)}`;
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => { resolve(); }));
  }
}

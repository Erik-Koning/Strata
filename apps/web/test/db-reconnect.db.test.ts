// The app's MongoDB client after an outage at start (task #84), on a database of its own on MONGODB_URI's server,
// dropped afterwards: the app points at a port where nothing answers yet, its first call fails, and once MongoDB answers
// there the same mongo()/db()/auth() helpers work again without a restart. The port is a small proxy to the real server,
// closed at first, so the URI the app reads never changes, as in a real outage.
import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket, connect as tcpConnect } from "node:net";
import { afterAll, describe, expect, it } from "vitest";

const name = `am_reconnect_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const real = new URL(
  (process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true").replace(/^mongodb:/, "http:"),
);

// A port nothing listens on yet: taken from the system, then let go.
const port = await new Promise<number>((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});
process.env.MONGODB_URI = `mongodb://127.0.0.1:${port}/${name}?directConnection=true`;
process.env.MEMORY_AI_PROVIDER = "stub";

const { db, mongo, closeMongo } = await import("../server/db.ts");
const { auth } = await import("../server/auth.ts");

let proxy: Server | undefined;
const sockets = new Set<Socket>();
// MongoDB comes back: the port starts answering, forwarding to the real server.
function mongoComesBack(): Promise<void> {
  proxy = createServer((socket) => {
    const upstream = tcpConnect(Number(real.port || 27017), real.hostname);
    for (const s of [socket, upstream]) {
      sockets.add(s);
      s.on("error", () => {});
      s.on("close", () => sockets.delete(s));
    }
    socket.pipe(upstream).pipe(socket);
  });
  return new Promise((resolve) => proxy?.listen(port, "127.0.0.1", resolve));
}

afterAll(async () => {
  await db()
    .dropDatabase()
    .catch(() => {});
  await closeMongo();
  for (const s of sockets) s.destroy();
  await new Promise((resolve) => (proxy ? proxy.close(resolve) : resolve(undefined)));
});

describe("the MongoDB client after an outage at start", () => {
  it("fails while MongoDB doesn't answer, then works through the same helpers once it does", async () => {
    const first = mongo();
    const firstAuth = auth();
    await expect(db().collection("probe").insertOne({ n: 1 })).rejects.toThrow();

    await mongoComesBack();
    // The failed client was dropped, not kept closed for good.
    expect(mongo()).not.toBe(first);
    await db().collection("probe").insertOne({ n: 2 });
    expect(await db().collection("probe").countDocuments()).toBe(1);
    expect(db().databaseName).toBe(name);

    // Sign-in's Better Auth is built again on the fresh client, and reaches the database.
    const again = auth();
    expect(again).not.toBe(firstAuth);
    expect(auth()).toBe(again);
    const email = `reconnect-${randomBytes(4).toString("hex")}@example.test`;
    await again.api.signUpEmail({ body: { name: "Reconnect", email, password: "a-long-test-password" } });
    expect(await db().collection("user").countDocuments({ email })).toBe(1);
  });
});

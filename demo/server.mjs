import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1";

const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/demo.css": ["demo.css", "text/css; charset=utf-8"],
  "/demo.js": ["demo.js", "text/javascript; charset=utf-8"]
};

const ORDERS = [
  {
    id: "ORD-1042",
    customer: { name: "Maya Chen", email: "maya.chen@example.com", plan: "Enterprise" },
    status: "Shipped",
    total: 1249.5,
    items: 4,
    placedAt: "2026-12-22"
  },
  {
    id: "ORD-1043",
    customer: { name: "Liam Okafor", email: "liam.okafor@example.com", plan: "Starter" },
    status: "Pending",
    total: 89.99,
    items: 1,
    placedAt: "2026-12-23"
  },
  {
    id: "ORD-1044",
    customer: { name: "Priya Nair", email: "priya.nair@example.com", plan: "Growth" },
    status: "Shipped",
    total: 432,
    items: 2,
    placedAt: "2026-12-23"
  },
  {
    id: "ORD-1045",
    customer: { name: "Diego Alvarez", email: "diego.alvarez@example.com", plan: "Growth" },
    status: "Cancelled",
    total: 156.75,
    items: 3,
    placedAt: "2026-12-24"
  },
  {
    id: "ORD-1046",
    customer: { name: "Sofia Rossi", email: "sofia.rossi@example.com", plan: "Enterprise" },
    status: "Pending",
    total: 2380,
    items: 6,
    placedAt: "2026-12-25"
  },
  {
    id: "ORD-1047",
    customer: { name: "Noah Williams", email: "noah.williams@example.com", plan: "Starter" },
    status: "Shipped",
    total: 64.25,
    items: 1,
    placedAt: "2026-12-26"
  }
];

const PROFILE = {
  user: {
    name: "Maya Chen",
    email: "maya.chen@example.com",
    role: "Operations Lead",
    initials: "MC"
  },
  notifications: 3,
  stats: {
    openTickets: 12,
    resolved: 27,
    avgResponseMinutes: 14
  }
};

const PRODUCT = {
  id: "PRD-88",
  name: "Aurora Desk Lamp",
  sku: "AUR-LMP-01",
  price: 129.99,
  stock: 42,
  rating: 4.8,
  reviews: 128
};

const TEAM = {
  lead: "Priya Nair",
  members: 8,
  timezone: "UTC+5:30",
  onCall: true
};

const ANNOUNCEMENT = {
  title: "Free shipping ends Friday",
  code: "SHIPFREE",
  expires: "2026-12-31"
};
const STRESS_OWNERS = ["Maya Chen", "Liam Okafor", "Priya Nair", "Diego Alvarez", "Sofia Rossi", "Noah Williams"];
const STRESS_STATUSES = ["Shipped", "Pending", "Cancelled"];
const STRESS_AMOUNTS = [1249.5, 89.99, 432, 156.75, 2380];
const STRESS_BATCHES = 12;
const STRESS_SLOTS = 10;

let requestSeq = 0;
let snapshotSequence = 0;

function sendJson(res, status, body, delayMs) {
  const send = () => {
    const payload = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": payload.length,
      "cache-control": "no-store"
    });
    res.end(payload);
  };
  if (delayMs > 0) setTimeout(send, delayMs);
  else send();
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 100_000) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(""));
  });
}

function handleApi(req, res, url) {
  const requestId = "req-" + ++requestSeq;
  const generatedAt = new Date().toISOString();

  if (url.pathname === "/api/snapshot" && req.method === "GET") {
    const first = snapshotSequence++ === 0;
    sendJson(res, 200, { value: first ? "tulip" : "garnet" }, first ? 250 : 0);
    return true;
  }

  if (url.pathname === "/api/profile" && req.method === "GET") {
    sendJson(res, 200, { data: PROFILE, meta: { requestId, generatedAt } }, 140);
    return true;
  }

  if (url.pathname === "/api/orders" && req.method === "GET") {
    const status = (url.searchParams.get("status") || "all").toLowerCase();
    const filtered =
      status === "all"
        ? ORDERS
        : ORDERS.filter((order) => order.status.toLowerCase() === status);
    const revenue = Number(filtered.reduce((sum, order) => sum + order.total, 0).toFixed(2));
    sendJson(
      res,
      200,
      {
        data: {
          orders: filtered,
          summary: { count: filtered.length, revenue, currency: "USD" },
          page: { index: 1, pageSize: 10, hasMore: false }
        },
        meta: { status: status === "all" ? null : status, requestId, generatedAt }
      },
      180
    );
    return true;
  }

  if (url.pathname === "/api/team" && req.method === "GET") {
    sendJson(res, 200, { team: TEAM, meta: { requestId, generatedAt } }, 110);
    return true;
  }

  if (url.pathname === "/api/announcements" && req.method === "GET") {
    sendJson(res, 200, { announcement: ANNOUNCEMENT, meta: { requestId, generatedAt } }, 90);
    return true;
  }

  if (url.pathname === "/api/stress" && req.method === "GET") {
    const batch = Math.max(0, Math.min(STRESS_BATCHES - 1, Number(url.searchParams.get("b")) || 0));
    const slot = Math.max(0, Math.min(STRESS_SLOTS - 1, Number(url.searchParams.get("s")) || 0));
    const index = batch * STRESS_SLOTS + slot;
    sendJson(
      res,
      200,
      {
        batch,
        slot,
        record: {
          ticket: "TKT-" + (index + 1),
          owner: STRESS_OWNERS[index % STRESS_OWNERS.length],
          status: STRESS_STATUSES[index % STRESS_STATUSES.length],
          amount: STRESS_AMOUNTS[index % STRESS_AMOUNTS.length],
          sku: "SKU-" + (index % 8)
        },
        meta: { requestId, generatedAt }
      },
      0
    );
    return true;
  }

  if (url.pathname === "/api/graphql" && req.method === "POST") {
    readBody(req).then((raw) => {
      let operationName = null;
      try {
        operationName = JSON.parse(raw).operationName || null;
      } catch {
        /* ignore */
      }
      if (operationName === "ProductDetails") {
        sendJson(res, 200, { data: { product: PRODUCT }, extensions: { requestId, generatedAt } }, 160);
      } else {
        sendJson(res, 400, { errors: [{ message: "Unknown GraphQL operation" }] }, 40);
      }
    });
    return true;
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://" + (req.headers.host || HOST + ":" + PORT));

    if (url.pathname.startsWith("/api/") && handleApi(req, res, url)) return;

    const entry = STATIC_FILES[url.pathname];
    if (entry && req.method === "GET") {
      const content = await readFile(path.join(here, entry[0]));
      res.writeHead(200, {
        "content-type": entry[1],
        "content-length": content.length,
        "cache-control": "no-store"
      });
      res.end(content);
      return;
    }

    sendJson(res, 404, { error: "Not found", path: url.pathname });
  } catch (error) {
    sendJson(res, 500, { error: String((error && error.message) || error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`API Value Mapper demo listening on http://${HOST}:${PORT}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}

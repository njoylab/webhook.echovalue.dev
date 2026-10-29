import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { clientIp } from "./middleware/client-ip.js";
import { rateLimit, stopRateLimitCleanup } from "./middleware/rate-limit.js";
import api from "./routes/api.js";
import pages from "./routes/pages.js";
import webhook from "./routes/webhook.js";
import { clearSessions, stopCleanup } from "./store.js";

const app = new Hono();
const identifyClient = clientIp();

// CORS for API endpoints
app.use("/api/*", cors());

// Rate limiting for webhook and API endpoints
app.use("/api/*", identifyClient);
app.use("/w/*", identifyClient);
app.use("/api/*", rateLimit());
app.use("/w/*", rateLimit());

// Health check
app.get("/health", (c) => c.json({ status: "ok" }));

// Static files
app.use(
  "/public/*",
  serveStatic({
    root: "./",
    onFound: (path, c) => {
      const maxAge = /\.(?:ico|png|svg|webp|jpg|jpeg|avif)$/i.test(path) ? 604800 : 86400;
      c.header("Cache-Control", `public, max-age=${maxAge}, stale-while-revalidate=604800`);
    },
  }),
);

// Routes
app.route("/", webhook);
app.route("/", api);
app.route("/", pages);

const port = Number(process.env.PORT || "3000") || 3000;

const server = serve({ fetch: app.fetch, port }, () => {
  console.log(`🚀 EchoValue running on http://localhost:${port}`);
});

function shutdown() {
  console.log("Shutting down...");
  clearSessions();
  stopCleanup();
  stopRateLimitCleanup();
  server.close();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

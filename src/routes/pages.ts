import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { getSession } from "../store.js";

const pages = new Hono();

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, "..", "..", "public");

let indexHtml: string;
let termsHtml: string;
try {
  indexHtml = readFileSync(join(publicDir, "index.html"), "utf-8");
} catch {
  indexHtml = "<h1>index.html not found</h1>";
}
try {
  termsHtml = readFileSync(join(publicDir, "terms.html"), "utf-8");
} catch {
  termsHtml = "<h1>terms.html not found</h1>";
}

pages.get("/robots.txt", (c) =>
  c.text(
    "User-agent: *\nDisallow: /api/\nDisallow: /w/\n\nSitemap: https://webhook.echovalue.dev/sitemap.xml\n",
  ),
);

pages.get("/sitemap.xml", (c) => {
  c.header("Content-Type", "application/xml; charset=utf-8");
  return c.body(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://webhook.echovalue.dev/</loc></url>
  <url><loc>https://webhook.echovalue.dev/terms</loc></url>
</urlset>`);
});

// Landing page
pages.get("/", (c) => {
  return c.html(indexHtml);
});

// The production proxy overrides Referrer-Policy. Set it before any session resources load.
const inspectorHtml = indexHtml.replace(
  "<head>",
  '<head>\n  <meta name="referrer" content="no-referrer">',
);

pages.get("/s/:id", (c) => {
  c.header("X-Robots-Tag", "noindex, nofollow");
  // Session URLs grant access to captures. Keep them out of injected analytics and referrers.
  c.header("Cache-Control", "private, no-store, no-transform");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Content-Security-Policy", "script-src 'self'");
  const session = getSession(c.req.param("id"));
  if (!session) {
    return c.html(inspectorHtml); // Let client handle 404
  }
  return c.html(inspectorHtml);
});

// Terms & Conditions
pages.get("/terms", (c) => {
  return c.html(termsHtml);
});

export default pages;

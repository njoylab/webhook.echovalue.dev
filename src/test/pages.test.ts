import assert from "node:assert/strict";
import { after, it } from "node:test";
import pages from "../routes/pages.js";
import { clearSessions, createSession, stopCleanup } from "../store.js";

after(() => {
  clearSessions();
  stopCleanup();
});

it("advertises only canonical public pages in the sitemap", async () => {
  const robots = await pages.request("/robots.txt");
  assert.match(await robots.text(), /Sitemap: https:\/\/webhook\.echovalue\.dev\/sitemap\.xml/);
  const sitemap = await pages.request("/sitemap.xml");
  assert.match(sitemap.headers.get("content-type") ?? "", /^application\/xml/);
  const urls = Array.from(
    (await sitemap.text()).matchAll(/<loc>(.*?)<\/loc>/g),
    (match) => match[1],
  );
  assert.deepEqual(urls, ["https://webhook.echovalue.dev/", "https://webhook.echovalue.dev/terms"]);
  for (const url of urls) {
    const response = await pages.request(url);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(`rel="canonical" href="${url}"`));
    assert.equal(response.headers.has("x-robots-tag"), false);
  }
});

it("keeps inspector sessions out of the index", async () => {
  const response = await pages.request("/s/example");
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
});

it("keeps live and expired session URLs out of automatic analytics and referrers", async () => {
  const referrerMeta = '<meta name="referrer" content="no-referrer">';
  const { id } = createSession();
  for (const path of [`/s/${id}`, "/s/expired"]) {
    const response = await pages.request(path);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.slice(0, html.indexOf("<link")).includes(referrerMeta));
    assert.equal(response.headers.get("cache-control"), "private, no-store, no-transform");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("content-security-policy"), "script-src 'self'");
  }

  for (const path of ["/", "/terms"]) {
    const response = await pages.request(path);
    assert.doesNotMatch(response.headers.get("cache-control") ?? "", /no-transform/);
    assert.equal(response.headers.has("content-security-policy"), false);
    assert.ok(!(await response.text()).includes(referrerMeta));
  }
});

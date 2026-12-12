import assert from "node:assert/strict";
import { after, it } from "node:test";
import pages from "../routes/pages.js";
import { stopCleanup } from "../store.js";

after(() => stopCleanup());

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

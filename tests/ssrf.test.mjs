import test from "node:test";
import assert from "node:assert/strict";
import { checkTarget, fetchResource, isBlockedAddress, MAX_REDIRECTS_CAP } from "../scripts/lib/fetch.mjs";
import { crawlSite } from "../scripts/lib/crawl.mjs";

const PUBLIC = async () => [{ address: "93.184.216.34", family: 4 }];
const BASE = { userAgent: "seo-crawl-test", timeoutMs: 2_000, maxBytes: 1_024, lookupImpl: PUBLIC };

test("blocks private, loopback, link-local, metadata and reserved addresses", () => {
  const blocked = [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "127.255.255.254", "169.254.169.254",
    "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1", "::ffff:127.0.0.1",
    "::ffff:169.254.169.254", "64:ff9b::7f00:1", "64:ff9b:1:a9fe:a9:fe00::", "64:ff9b:1::a9fe:a9fe",
    "2002:7f00:1::1", "2001:db8::1", "not-an-ip",
  ];
  for (const address of blocked) assert.equal(isBlockedAddress(address), true, address);
  const allowed = [
    "93.184.216.34", "8.8.8.8", "172.32.0.1", "1.1.1.1", "2606:4700:4700::1111",
    "::ffff:8.8.8.8", "64:ff9b::808:808", "64:ff9b:1:808:8:800::",
  ];
  for (const address of allowed) assert.equal(isBlockedAddress(address), false, address);
});

test("checkTarget refuses non-http protocols, embedded credentials and private resolutions", async () => {
  assert.equal((await checkTarget("file:///etc/passwd", { lookupImpl: PUBLIC })).code, "protocol");
  assert.equal((await checkTarget("https://user:pw@example.com/", { lookupImpl: PUBLIC })).code, "blocked");
  assert.equal((await checkTarget("http://127.0.0.1:8080/")).code, "blocked");
  assert.equal((await checkTarget("http://[::1]/")).code, "blocked");
  assert.equal((await checkTarget("http://2130706433/")).code, "blocked");
  const toMetadata = async () => [{ address: "169.254.169.254", family: 4 }];
  assert.equal((await checkTarget("http://metadata.example/", { lookupImpl: toMetadata })).code, "blocked");
  const mixed = async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "10.0.0.5", family: 4 },
  ];
  assert.equal((await checkTarget("https://mixed.example/", { lookupImpl: mixed })).code, "blocked");
  assert.equal((await checkTarget("http://[64:ff9b:1:a9fe:a9:fe00::]/latest/meta-data/")).code, "blocked");
  assert.equal(await checkTarget("http://[64:ff9b:1:808:8:800::]/"), null);
  assert.equal(await checkTarget("https://example.com/", { lookupImpl: PUBLIC }), null);
  assert.equal(await checkTarget("http://127.0.0.1/", { allowPrivateHosts: true }), null);
});

test("a redirect to a host that resolves privately is refused before it is requested", async () => {
  const requested = [];
  const lookupImpl = async (host) =>
    host === "internal.example" ? [{ address: "10.0.0.8", family: 4 }] : PUBLIC();
  const fetchImpl = async (url) => {
    requested.push(url);
    return new Response(null, { status: 302, headers: { location: "http://internal.example/admin" } });
  };
  const result = await fetchResource("https://example.com/start", { ...BASE, lookupImpl, fetchImpl });
  assert.equal(result.error.code, "blocked");
  assert.deepEqual(requested, ["https://example.com/start"]);
  assert.equal(result.finalUrl, "http://internal.example/admin");
  assert.equal(result.redirects.length, 1);
});

test("a redirect straight to the cloud metadata IP is refused", async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    return new Response(null, { status: 301, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
  };
  const result = await fetchResource("https://example.com/", { ...BASE, fetchImpl });
  assert.equal(result.error.code, "blocked");
  assert.equal(requested.length, 1);
});

test("the hop count is capped even when the caller asks for more", async () => {
  let hits = 0;
  const fetchImpl = async () => {
    hits += 1;
    return new Response(null, { status: 302, headers: { location: `/hop-${hits + 1}` } });
  };
  const result = await fetchResource("https://example.com/hop-1", { ...BASE, maxRedirects: 1_000, fetchImpl });
  assert.equal(result.error.code, "redirects");
  assert.equal(hits, MAX_REDIRECTS_CAP + 1);
});

test("crawlSite refuses a loopback start URL unless allowPrivateHosts is set", async () => {
  await assert.rejects(() => crawlSite({ url: "http://127.0.0.1:9/", delayMs: 0 }), /private, loopback/);
  await assert.rejects(() => crawlSite({ url: "http://169.254.169.254/", delayMs: 0 }), /private, loopback/);
});

import http from "node:http";
import { createPinnedFetch } from "../scripts/lib/fetch.mjs";

async function localServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

test("pinned fetch connects to the validated address and returns a Response", async () => {
  const server = await localServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "x-host": req.headers.host });
    res.end("hello");
  });
  try {
    const lookupImpl = async () => [{ address: "127.0.0.1", family: 4 }];
    const pinned = createPinnedFetch({ allowPrivateHosts: true, lookupImpl });
    const response = await pinned(`http://pinned.test:${server.port}/`, { headers: {}, signal: AbortSignal.timeout(2_000) });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "hello");
    assert.equal(response.headers.get("x-host"), `pinned.test:${server.port}`);
  } finally {
    await server.close();
  }
});

test("pinned fetch refuses loopback literals, which never reach the lookup hook", async () => {
  let served = 0;
  let lookups = 0;
  const server = await localServer((req, res) => { served += 1; res.end("secret"); });
  try {
    const lookupImpl = async () => {
      lookups += 1;
      return [{ address: "127.0.0.1", family: 4 }];
    };
    const pinned = createPinnedFetch({ allowPrivateHosts: false, lookupImpl });
    const urls = [
      `http://127.0.0.1:${server.port}/`,
      `http://2130706433:${server.port}/`,
      `http://0:${server.port}/`,
      `http://[::1]:${server.port}/`,
      `http://[::ffff:127.0.0.1]:${server.port}/`,
      "http://[64:ff9b:1:a9fe:a9:fe00::]/latest/meta-data/",
    ];
    for (const url of urls) {
      await assert.rejects(
        () => pinned(url, { signal: AbortSignal.timeout(1_000) }),
        (error) => {
          assert.equal(error.code, "EBLOCKED", url);
          assert.match(error.message, /private, loopback/, url);
          return true;
        },
      );
    }
    assert.equal(served, 0);
    assert.equal(lookups, 0);
  } finally {
    await server.close();
  }
});

test("DNS rebinding: a host that is public at pre-check but private at connect time is refused", async () => {
  let served = 0;
  const server = await localServer((req, res) => { served += 1; res.end("secret"); });
  try {
    let calls = 0;
    const lookupImpl = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };
    // localhost is the name the system resolver maps to this fixture. A lookup that
    // ignored the pinned function and fell back to getaddrinfo would hit the server.
    const result = await fetchResource(`http://localhost:${server.port}/`, {
      userAgent: "t", timeoutMs: 2_000, lookupImpl,
    });
    assert.equal(served, 0);
    assert.equal(result.status, null);
    assert.equal(result.error.code, "network");
    assert.match(result.error.message, /private, loopback|EBLOCKED|refusing/);
  } finally {
    await server.close();
  }
});

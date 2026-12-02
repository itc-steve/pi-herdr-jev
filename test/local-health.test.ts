import "./test-env.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLocalModelProbe } from "../src/local/preflight.ts";

const registry = (baseUrl: string) => ({ find: () => ({ id: "test/model", baseUrl }) }) as unknown as Pick<ExtensionContext["modelRegistry"], "find">;
it("local admission probes only the registry model-list endpoint, matching model ID without task/auth", async t => {
  let status = 200, body = { data: [{ id: "test/model" }] }, path = "", headers: unknown;
  const server = createServer((req, res) => { path = req.url!; headers = req.headers; res.writeHead(status, { "Content-Type": "application/json", ...(status === 302 ? { Location: "/other" } : {}) }); res.end(JSON.stringify(body)); });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const address = server.address() as { port: number }, probe = createLocalModelProbe(registry(`http://127.0.0.1:${address.port}/v1`));
  assert.equal(await probe("vllm/test/model"), true);
  assert.equal(path, "/v1/models"); assert.doesNotMatch(JSON.stringify(headers), /authorization|api.key/i);
  body = { data: [{ id: "different/model" }] }; assert.equal(await probe("vllm/test/model"), false);
  status = 503; assert.equal(await probe("vllm/test/model"), false);
  status = 302; assert.equal(await probe("vllm/test/model"), false); assert.equal(path, "/v1/models");
  assert.equal(await createLocalModelProbe({ find: () => undefined })("vllm/test/model"), false);
});
it("offline, malformed, authenticated URL and redirected model lists fail closed; caller cancellation propagates", async () => {
  let calls = 0;
  const request = (async () => { calls++; throw new Error("synthetic endpoint detail must never escape"); }) as typeof fetch;
  assert.equal(await createLocalModelProbe(registry("http://127.0.0.1:1/v1"), request)("vllm/test/model"), false);
  for (const url of ["http://user:synthetic@localhost/v1", "http://localhost/v1?key=synthetic", "not a URL"]) {
    assert.equal(await createLocalModelProbe(registry(url), request)("vllm/test/model"), false);
  }
  assert.equal(calls, 1);
  const malformed = (async () => new Response("not JSON")) as typeof fetch;
  assert.equal(await createLocalModelProbe(registry("http://localhost/v1"), malformed)("vllm/test/model"), false);
  const abort = new AbortController();
  const delayed = (async (_url: unknown, opts: RequestInit) => new Promise((_, reject) => opts.signal!.addEventListener("abort", () => reject(opts.signal!.reason)))) as typeof fetch;
  const pending = createLocalModelProbe(registry("http://localhost/v1"), delayed)("vllm/test/model", abort.signal);
  abort.abort(); await assert.rejects(Promise.resolve(pending), /abort/i);
});

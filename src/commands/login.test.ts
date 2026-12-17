import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeSlackWorkspace } from "../utility/config.js";
import { parseLoginPaste } from "./login.js";

describe("normalizeSlackWorkspace", () => {
  it("keeps the enterprise label", () => {
    assert.equal(
      normalizeSlackWorkspace("solana-foundation.enterprise.slack.com"),
      "solana-foundation.enterprise"
    );
    assert.equal(
      normalizeSlackWorkspace("https://solana-foundation.enterprise.slack.com/signin"),
      "solana-foundation.enterprise"
    );
  });

  it("strips a normal workspace host", () => {
    assert.equal(normalizeSlackWorkspace("acme.slack.com"), "acme");
  });

  it("rejects a value that is not a workspace host", () => {
    assert.throws(() => normalizeSlackWorkspace("not a host"), /Invalid Slack workspace/);
    assert.throws(
      () => normalizeSlackWorkspace("https://user:pass@evil.example"),
      /Invalid Slack workspace/
    );
  });
});

describe("parseLoginPaste", () => {
  it("keeps a percent-encoded d cookie intact", () => {
    const parsed = parseLoginPaste("xoxd-abc%2Bdef%2Fghi%3D");
    assert.deepEqual(parsed, { kind: "cookie", cookieD: "xoxd-abc%2Bdef%2Fghi%3D" });
  });

  it("encodes a decoded d cookie instead of cutting it at +", () => {
    const parsed = parseLoginPaste("xoxd-abc+def/ghi=");
    assert.deepEqual(parsed, { kind: "cookie", cookieD: "xoxd-abc%2Bdef%2Fghi%3D" });
  });

  it("reads a d cookie from a cookie header", () => {
    const parsed = parseLoginPaste("d=xoxd-abc%2Bdef%3D; d-s=1");
    assert.deepEqual(parsed, { kind: "cookie", cookieD: "xoxd-abc%2Bdef%3D" });
  });

  it("still accepts a magic token", () => {
    const token = "z-app-T0123ABC-123-0123456789abcdef0123456789abcdef";
    assert.deepEqual(parseLoginPaste(`https://slack.example/magic-login/${token}`), {
      kind: "magic",
      magicToken: token,
    });
  });
});

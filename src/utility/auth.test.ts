import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCookieHeader, encodeSlackCookieValue } from "./auth.js";

describe("encodeSlackCookieValue", () => {
  it("percent-encodes a decoded d cookie", () => {
    assert.equal(encodeSlackCookieValue("xoxd-abc+def/ghi="), "xoxd-abc%2Bdef%2Fghi%3D");
  });

  it("does not double-encode an already encoded d cookie", () => {
    assert.equal(encodeSlackCookieValue("xoxd-abc%2Bdef%2Fghi%3D"), "xoxd-abc%2Bdef%2Fghi%3D");
  });

  it("leaves a cookie with no reserved characters unchanged", () => {
    assert.equal(encodeSlackCookieValue("xoxd-abcDEF123"), "xoxd-abcDEF123");
  });
});

describe("buildCookieHeader", () => {
  it("sends the d cookie in wire form", () => {
    assert.equal(
      buildCookieHeader({ cookieD: "xoxd-abc+def=" }),
      "d=xoxd-abc%2Bdef%3D"
    );
  });

  it("encodes the d-s cookie the same way", () => {
    assert.equal(
      buildCookieHeader({ cookieD: "xoxd-plain", cookieDS: "a+b" }),
      "d=xoxd-plain; d-s=a%2Bb"
    );
  });
});

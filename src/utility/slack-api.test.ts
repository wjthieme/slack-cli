import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { fetchAuthBootstrap, parseTeamsFromHtml } from "./slack-api.js";

const TOKEN = "xoxc-1-2-3-abc";
const ENTERPRISE_TOKEN = "xoxc-9-9-9-eee";

describe("parseTeamsFromHtml", () => {
  it("reads a nested incomingConfig document", () => {
    const html = `sessionStorage.incomingConfig = JSON.stringify({"teams":{"T0123ABC":{"id":"T0123ABC","token":"${TOKEN}","domain":"acme","user_id":"U0123ABC","name":"Acme","icon":{"image_34":"https://a.example/x"}}}});`;
    const teams = parseTeamsFromHtml(html);
    assert.equal(teams.length, 1);
    assert.deepEqual(teams[0], {
      id: "T0123ABC",
      domain: "acme",
      token: TOKEN,
      userId: "U0123ABC",
      name: "Acme",
    });
  });

  it("keeps the enterprise host when the page was fetched from it", () => {
    const html = `sessionStorage.incomingConfig = JSON.stringify({"teams":{"T0123ABC":{"id":"T0123ABC","token":"${TOKEN}","domain":"acme","user_id":"W0123ABC","name":"Acme"}}});`;
    const teams = parseTeamsFromHtml(html, { fallbackDomain: "acme.enterprise" });
    assert.equal(teams[0]?.domain, "acme.enterprise");
    assert.equal(teams[0]?.userId, "W0123ABC");
  });

  it("reads api_token boot data, preferring it over the org token", () => {
    const html = `<script>boot_data = {"enterprise_api_token":"${ENTERPRISE_TOKEN}","api_token":"${TOKEN}","team_id":"T0123ABC","user_id":"W0123ABC","team_url":"https://acme.enterprise.slack.com/","team_name":"Acme"};</script>`;
    const teams = parseTeamsFromHtml(html);
    assert.equal(teams.length, 1);
    assert.equal(teams[0]?.token, TOKEN);
    assert.equal(teams[0]?.id, "T0123ABC");
    assert.equal(teams[0]?.userId, "W0123ABC");
    assert.equal(teams[0]?.domain, "acme.enterprise");
    assert.equal(teams[0]?.name, "Acme");
  });

  it("reads boot data embedded as an escaped JSON string", () => {
    const html = `<script>var boot = "{\\"api_token\\":\\"${TOKEN}\\",\\"team_id\\":\\"E111ORG\\",\\"user_id\\":\\"W222USER\\",\\"team_url\\":\\"https://acme.enterprise.slack.com/\\",\\"team_name\\":\\"Acme\\"}";</script>`;
    const teams = parseTeamsFromHtml(html);
    assert.equal(teams[0]?.token, TOKEN);
    assert.equal(teams[0]?.id, "E111ORG");
    assert.equal(teams[0]?.userId, "W222USER");
    assert.equal(teams[0]?.domain, "acme.enterprise");
  });

  it("reads a loose team object whose user id starts with W", () => {
    const html = `"T0123ABC":{"token":"${TOKEN}","domain":"acme","user_id":"W0123ABC","name":"Acme"}`;
    const teams = parseTeamsFromHtml(html);
    assert.equal(teams[0]?.userId, "W0123ABC");
    assert.equal(teams[0]?.domain, "acme");
  });

  it("returns nothing for a sign-in page", () => {
    const html = "<html><title>Sign in to Slack</title><body>Sign in</body></html>";
    assert.deepEqual(parseTeamsFromHtml(html), []);
  });
});

describe("fetchAuthBootstrap", () => {
  const originalDispatcher = getGlobalDispatcher();
  after(() => {
    setGlobalDispatcher(originalDispatcher);
  });

  it("requests the enterprise host with a percent-encoded d cookie", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    const seen: string[] = [];
    const html = `<script>{"api_token":"${TOKEN}","team_id":"T0123ABC","user_id":"W0123ABC","team_url":"https://acme.enterprise.slack.com/","team_name":"Acme"}</script>`;
    agent
      .get("https://acme.enterprise.slack.com")
      .intercept({ path: "/", method: "GET" })
      .reply(200, (opts) => {
        seen.push(cookieHeader(opts.headers));
        return html;
      });

    try {
      const teams = await fetchAuthBootstrap("xoxd-abc+def=", undefined, "acme.enterprise");
      assert.equal(seen[0], "d=xoxd-abc%2Bdef%3D");
      assert.equal(teams[0]?.domain, "acme.enterprise");
      assert.equal(teams[0]?.token, TOKEN);
      assert.equal(teams[0]?.userId, "W0123ABC");
    } finally {
      await agent.close();
    }
  });

  it("follows a redirect and sends the cookie again on the enterprise host", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    const seen: string[] = [];
    const html = `<script>{"api_token":"${TOKEN}","team_id":"T0123ABC","user_id":"W0123ABC","team_url":"https://acme.enterprise.slack.com/","team_name":"Acme"}</script>`;
    agent
      .get("https://app.slack.com")
      .intercept({ path: (path) => path.startsWith("/auth"), method: "GET" })
      .reply(302, (opts) => {
        seen.push(`auth ${cookieHeader(opts.headers)}`);
        return "";
      }, {
        headers: { location: "https://acme.enterprise.slack.com/" },
      });
    agent
      .get("https://acme.enterprise.slack.com")
      .intercept({ path: "/", method: "GET" })
      .reply(200, (opts) => {
        seen.push(`workspace ${cookieHeader(opts.headers)}`);
        return html;
      });

    try {
      const teams = await fetchAuthBootstrap("xoxd-abc%2Bdef%3D");
      assert.deepEqual(seen, [
        "auth d=xoxd-abc%2Bdef%3D",
        "workspace d=xoxd-abc%2Bdef%3D",
      ]);
      assert.equal(teams[0]?.id, "T0123ABC");
    } finally {
      await agent.close();
    }
  });
});

function cookieHeader(headers: Headers | Record<string, string> | undefined): string {
  if (!headers) return "";
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get("cookie") ?? "";
  }
  const record = headers as Record<string, string>;
  return record.cookie ?? record.Cookie ?? "";
}

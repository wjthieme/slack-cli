import { normalizeSlackWorkspace, SLACK_APP_ORIGIN, SLACK_BROWSER_UA } from "./config.js";
import { buildCookieHeader, type SlackCredentials } from "./auth.js";
import { debug } from "./debug.js";

export interface SlackTeamInfo {
  id: string;
  domain: string;
  name?: string;
  token: string;
  userId: string;
}

interface ProfileSetBody {
  status_emoji: string;
  status_text: string;
  status_text_canonical: string | null;
  status_expiration?: number;
  status_is_dnd?: boolean;
  ooo_message?: string;
}

function apiUrl(teamDomain: string, method: string): string {
  return `https://${teamDomain}.slack.com/api/${method}`;
}

async function postMultipart(
  creds: SlackCredentials,
  method: string,
  fields: Record<string, string>
): Promise<unknown> {
  const form = new FormData();
  form.set("token", creds.token);
  for (const [k, v] of Object.entries(fields)) {
    form.set(k, v);
  }
  form.set("_x_mode", "online");
  form.set("_x_sonic", "true");
  form.set("_x_app_name", "client");

  const url = apiUrl(creds.teamDomain, method);
  debug("slack:", method, url);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: buildCookieHeader(creds),
      Origin: SLACK_APP_ORIGIN,
      Accept: "*/*",
    },
    body: form,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Slack ${method} returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  const ok = typeof data === "object" && data !== null && (data as { ok?: boolean }).ok === true;
  if (!res.ok || !ok) {
    const err =
      typeof data === "object" && data !== null && "error" in data
        ? String((data as { error: unknown }).error)
        : text.slice(0, 200);
    throw new Error(`Slack ${method} failed (${res.status}): ${err}`);
  }
  return data;
}

/** Set Slack custom status (HAR: CustomStatusModal:handle_save). */
export async function setStatus(
  creds: SlackCredentials,
  opts: {
    statusText: string;
    statusEmoji: string;
    statusExpiration?: number;
  }
): Promise<void> {
  const profile: ProfileSetBody = {
    status_emoji: opts.statusEmoji,
    status_is_dnd: false,
    status_text: opts.statusText,
    status_text_canonical: "",
    ooo_message: "",
    status_expiration:
      opts.statusExpiration != null && opts.statusExpiration > 0 ? opts.statusExpiration : 0,
  };
  await postMultipart(creds, "users.profile.set", {
    profile: JSON.stringify(profile),
    _x_reason: "CustomStatusModal:handle_save",
  });
}

/** Clear Slack custom status (HAR: UserMenu:clear_status). */
export async function clearStatus(creds: SlackCredentials): Promise<void> {
  const profile: ProfileSetBody = {
    status_emoji: "",
    status_expiration: 0,
    status_text: "",
    status_text_canonical: null,
  };
  await postMultipart(creds, "users.profile.set", {
    profile: JSON.stringify(profile),
    _x_reason: "UserMenu:clear_status",
  });
}

/**
 * Redeem magic login token(s) via auth.loginMagicBulk.
 * Returns Set-Cookie d / d-s and team info from the response.
 */
export async function redeemMagicTokens(magicTokens: string[]): Promise<{
  cookieD: string;
  cookieDS?: string;
  teams: Array<{
    magicToken: string;
    userId: string;
    teamId: string;
    teamDomain: string;
    teamName?: string;
  }>;
}> {
  const url = new URL(`${SLACK_APP_ORIGIN}/api/auth.loginMagicBulk`);
  url.searchParams.set("magic_tokens", magicTokens.join(","));
  url.searchParams.set("ssb", "1");

  debug("slack: loginMagicBulk", magicTokens.map((t) => t.slice(0, 24) + "…").join(","));
  const res = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json",
      Origin: SLACK_APP_ORIGIN,
    },
    redirect: "manual",
  });

  const setCookies = collectSetCookies(res);
  const cookieD = extractCookieValue(setCookies, "d");
  const cookieDS = extractCookieValue(setCookies, "d-s");

  const text = await res.text();
  let data: {
    ok?: boolean;
    error?: string;
    token_results?: Record<
      string,
      {
        ok?: boolean;
        user?: string;
        team?: { id?: string; domain?: string; name?: string };
        error?: string;
      }
    >;
  };
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    throw new Error(`loginMagicBulk returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!data.ok) {
    throw new Error(`loginMagicBulk failed: ${data.error ?? text.slice(0, 200)}`);
  }

  if (!cookieD?.startsWith("xoxd-")) {
    // Sometimes d is already present / returned differently — try parsing from any set-cookie style.
    throw new Error(
      "loginMagicBulk did not return a d=xoxd-… cookie. The magic token may already have been redeemed (e.g. by the Slack app)."
    );
  }

  const teams: Array<{
    magicToken: string;
    userId: string;
    teamId: string;
    teamDomain: string;
    teamName?: string;
  }> = [];
  for (const [magicToken, result] of Object.entries(data.token_results ?? {})) {
    if (!result.ok || !result.user || !result.team?.id || !result.team?.domain) continue;
    teams.push({
      magicToken,
      userId: result.user,
      teamId: result.team.id,
      teamDomain: result.team.domain,
      ...(result.team.name ? { teamName: result.team.name } : {}),
    });
  }
  if (teams.length === 0) {
    throw new Error("loginMagicBulk succeeded but returned no team results");
  }

  return {
    cookieD,
    ...(cookieDS ? { cookieDS } : {}),
    teams,
  };
}

export interface SlackPageContext {
  /** Subdomain of the page that was fetched, e.g. `acme` or `acme.enterprise`. */
  fallbackDomain?: string;
  pageUrl?: string;
}

/**
 * Bootstrap xoxc token(s) from the session cookie.
 *
 * Enterprise Grid does not publish the client token on `app.slack.com/auth`.
 * The workspace host (`https://<org>.enterprise.slack.com/`) embeds `api_token`.
 * Redirects are followed manually so the `d` cookie is not dropped on the
 * cross-host hop from `app.slack.com`.
 */
export async function fetchAuthBootstrap(
  cookieD: string,
  cookieDS?: string,
  workspace?: string
): Promise<SlackTeamInfo[]> {
  const cookieHeader = buildCookieHeader({
    cookieD,
    ...(cookieDS ? { cookieDS } : {}),
  });
  const subdomain = normalizeSlackWorkspace(workspace);

  const urls: string[] = [];
  if (subdomain) urls.push(`https://${subdomain}.slack.com/`);
  const authUrl = new URL(`${SLACK_APP_ORIGIN}/auth`);
  authUrl.searchParams.set("app", "client");
  authUrl.searchParams.set("return_to", "/client");
  authUrl.searchParams.set("teams", "");
  authUrl.searchParams.set("iframe", "1");
  urls.push(authUrl.toString());
  if (!subdomain) urls.push(`${SLACK_APP_ORIGIN}/`);

  const notes: string[] = [];
  for (const startUrl of urls) {
    const page = await fetchSlackHtml(startUrl, cookieHeader);
    const fallbackDomain = slackSubdomainFromUrl(page.finalUrl) ?? subdomain;
    const ctx: SlackPageContext = { fallbackDomain, pageUrl: page.finalUrl };
    const teams = parseTeamsFromHtml(page.html, ctx);
    debug("slack: bootstrap", page.status, safeSlackUrl(page.finalUrl), "teams", teams.length);
    if (teams.length > 0) return teams;

    const token = firstClientToken(page.html);
    if (token && fallbackDomain) {
      const filled = await fillSessionFromAuthTest(
        { token, domain: fallbackDomain },
        cookieHeader
      );
      if (filled) return [filled];
    }
    notes.push(describeBootstrapMiss(page));
  }

  throw new Error(
    `Could not parse teams/token from Slack. ${notes.join(" ")} ` +
      "Enterprise Grid needs the host you signed in on, for example `yarn start login org.enterprise`. " +
      "Paste the d cookie with %2B / %2F / %3D kept, or paste the magic-login URL."
  );
}

/** Teams embedded in a Slack workspace or `/auth` HTML document. */
export function parseTeamsFromHtml(html: string, ctx: SlackPageContext = {}): SlackTeamInfo[] {
  const fromConfig = parseIncomingConfigTeams(html, ctx);
  if (fromConfig.length > 0) return fromConfig;
  const boot = parseBootDataTeam(html, ctx);
  if (boot) return [boot];
  return parseTeamsLoose(html, ctx);
}

interface FetchedSlackPage {
  status: number;
  finalUrl: string;
  html: string;
}

async function fetchSlackHtml(startUrl: string, cookieHeader: string): Promise<FetchedSlackPage> {
  let url = startUrl;
  for (let hop = 0; hop < 8; hop++) {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        Cookie: cookieHeader,
        "User-Agent": SLACK_BROWSER_UA,
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return { status: res.status, finalUrl: url, html: "" };
      const next = new URL(location, url);
      if (!isSlackHost(next.hostname)) {
        return { status: res.status, finalUrl: next.toString(), html: "" };
      }
      url = next.toString();
      continue;
    }
    return { status: res.status, finalUrl: url, html: await res.text() };
  }
  return { status: 310, finalUrl: url, html: "" };
}

function describeBootstrapMiss(page: FetchedSlackPage): string {
  const host = hostOf(page.finalUrl);
  if (page.status === 403) {
    return `${host} returned 403.`;
  }
  if (!page.html.includes("xoxc-") && /sign[_ ]?in|\/login/i.test(page.html)) {
    return `${host} returned a sign-in page, so the d cookie was not accepted.`;
  }
  if (page.html.includes("xoxc-")) {
    return `${host} included a client token but team id, user id, or domain was missing.`;
  }
  return `${host} returned HTTP ${page.status} without a client token.`;
}

async function fillSessionFromAuthTest(
  partial: { token: string; domain: string },
  cookieHeader: string
): Promise<SlackTeamInfo | undefined> {
  const res = await fetch(`https://${partial.domain}.slack.com/api/auth.test`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Cookie: cookieHeader,
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: `https://${partial.domain}.slack.com`,
    },
    body: new URLSearchParams({ token: partial.token }),
  });
  const text = await res.text();
  let data: {
    ok?: boolean;
    error?: string;
    url?: string;
    team?: string;
    team_id?: string;
    user_id?: string;
  };
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    debug("slack: auth.test non-JSON", res.status);
    return undefined;
  }
  if (!res.ok || !data.ok || !data.team_id || !data.user_id) {
    debug("slack: auth.test", data.error ?? res.status);
    return undefined;
  }
  const fromUrl = data.url ? slackSubdomainFromUrl(data.url) : undefined;
  const domain = chooseDomain(fromUrl, partial.domain);
  if (!domain || !isTeamId(data.team_id) || !isUserId(data.user_id)) return undefined;
  return {
    id: data.team_id,
    domain,
    token: partial.token,
    userId: data.user_id,
    ...(data.team ? { name: data.team } : {}),
  };
}

function parseIncomingConfigTeams(html: string, ctx: SlackPageContext): SlackTeamInfo[] {
  const jsonText = extractIncomingConfigJson(html);
  if (!jsonText) return [];

  let config: { teams?: Record<string, Record<string, unknown>> };
  try {
    config = JSON.parse(jsonText) as typeof config;
  } catch {
    return [];
  }

  const out: SlackTeamInfo[] = [];
  for (const [teamId, team] of Object.entries(config.teams ?? {})) {
    const parsed = teamRecordToInfo(teamId, team, ctx);
    if (parsed) out.push(parsed);
  }
  return out;
}

function extractIncomingConfigJson(html: string): string | undefined {
  const marker = /incomingConfig\s*=\s*JSON\.stringify\(/.exec(html);
  if (!marker || marker.index == null) return undefined;
  const start = marker.index + marker[0].length;
  if (html[start] !== "{") return undefined;
  const end = matchBrace(html, start);
  if (end == null) return undefined;
  return html.slice(start, end + 1);
}

function matchBrace(text: string, openIndex: number): number | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIndex; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return undefined;
}

function parseBootDataTeam(html: string, ctx: SlackPageContext): SlackTeamInfo | undefined {
  const normalized = unescapeHtmlQuotes(html);
  for (const key of ["api_token", "enterprise_api_token"]) {
    const re = new RegExp(`\\\\?"${key}\\\\?"\\s*:\\s*\\\\?"(xoxc-[A-Za-z0-9-]+)`, "g");
    let match: RegExpExecArray | null;
    while ((match = re.exec(normalized))) {
      const token = match[1]!;
      const teamUrl = readJsonStringNear(normalized, match.index, "team_url", "teamUrl");
      const domain = chooseDomain(
        slackSubdomainFromUrl(teamUrl) ?? readJsonStringNear(normalized, match.index, "domain"),
        ctx.fallbackDomain
      );
      const userId = readJsonStringNear(normalized, match.index, "user_id", "userId");
      const teamId =
        readJsonStringNear(normalized, match.index, "team_id", "teamId", "enterprise_id", "enterpriseId") ??
        teamIdFromUrl(ctx.pageUrl) ??
        teamIdFromUrl(teamUrl);
      const name = readJsonStringNear(normalized, match.index, "team_name", "teamName", "enterprise_name");
      if (!domain || !userId || !isUserId(userId) || !teamId || !isTeamId(teamId)) continue;
      return {
        id: teamId,
        domain,
        token,
        userId,
        ...(name ? { name } : {}),
      };
    }
  }
  return undefined;
}

function firstClientToken(html: string): string | undefined {
  const normalized = unescapeHtmlQuotes(html);
  for (const key of ["api_token", "enterprise_api_token"]) {
    const match = normalized.match(
      new RegExp(`\\\\?"${key}\\\\?"\\s*:\\s*\\\\?"(xoxc-[A-Za-z0-9-]+)`)
    );
    if (match?.[1]) return match[1];
  }
  return normalized.match(/xoxc-[A-Za-z0-9-]+/)?.[0];
}

function parseTeamsLoose(html: string, ctx: SlackPageContext): SlackTeamInfo[] {
  const out: SlackTeamInfo[] = [];
  const teamBlocks = html.matchAll(
    /"((?:T|E)[A-Z0-9]+)"\s*:\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g
  );
  for (const match of teamBlocks) {
    const id = match[1]!;
    const body = match[2]!;
    const token = body.match(/"token"\s*:\s*"(xoxc-[^"]+)"/)?.[1];
    const domain = chooseDomain(body.match(/"domain"\s*:\s*"([^"]+)"/)?.[1], ctx.fallbackDomain);
    const userId = body.match(/"user_id"\s*:\s*"([UW][A-Z0-9]+)"/)?.[1];
    const name = body.match(/"name"\s*:\s*"([^"]+)"/)?.[1];
    if (!token || !domain || !userId || !isTeamId(id)) continue;
    out.push({ id, domain, token, userId, ...(name ? { name } : {}) });
  }
  const seen = new Set<string>();
  return out.filter((team) => {
    if (seen.has(team.id)) return false;
    seen.add(team.id);
    return true;
  });
}

function teamRecordToInfo(
  teamId: string,
  team: Record<string, unknown>,
  ctx: SlackPageContext
): SlackTeamInfo | undefined {
  const token = typeof team.token === "string" ? team.token : "";
  const domain = chooseDomain(typeof team.domain === "string" ? team.domain : "", ctx.fallbackDomain);
  const userId = typeof team.user_id === "string" ? team.user_id : "";
  const name = typeof team.name === "string" ? team.name : undefined;
  const id = typeof team.id === "string" ? team.id : teamId;
  if (!token.startsWith("xoxc-") || !domain || !isUserId(userId) || !isTeamId(id)) return undefined;
  return { id, domain, token, userId, ...(name ? { name } : {}) };
}

function chooseDomain(parsed: string | undefined, fallback: string | undefined): string {
  const parsedDomain = parsed?.replace(/\.slack\.com$/i, "") || "";
  if (fallback?.includes(".enterprise")) return fallback;
  if (parsedDomain.includes(".enterprise")) return parsedDomain;
  return parsedDomain || fallback || "";
}

function readJsonStringNear(html: string, index: number, ...keys: string[]): string | undefined {
  for (const radius of [2500, 12000, 60000]) {
    const window = html.slice(Math.max(0, index - radius), index + radius);
    const value = readJsonString(window, ...keys);
    if (value) return value;
  }
  return undefined;
}

function readJsonString(window: string, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const match = window.match(new RegExp(`\\\\?"${key}\\\\?"\\s*:\\s*\\\\?"([^"\\\\]*)`));
    if (!match?.[1]) continue;
    try {
      return JSON.parse(`"${match[1]}"`) as string;
    } catch {
      return match[1];
    }
  }
  return undefined;
}

function unescapeHtmlQuotes(html: string): string {
  return html.replace(/&quot;/g, '"').replace(/&#34;/g, '"');
}

function teamIdFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return url.match(/\/client\/([TE][A-Z0-9]+)/)?.[1];
}

function slackSubdomainFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return slackSubdomainFromHost(new URL(url).hostname);
  } catch {
    return undefined;
  }
}

function slackSubdomainFromHost(hostname: string): string | undefined {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host.endsWith(".slack.com")) return undefined;
  if (host === "app.slack.com" || host === "slack.com") return undefined;
  return host.slice(0, -".slack.com".length);
}

function isSlackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "slack.com" || host.endsWith(".slack.com");
}

function isTeamId(id: string): boolean {
  return /^[TE][A-Z0-9]+$/.test(id);
}

function isUserId(id: string): boolean {
  return /^[UW][A-Z0-9]+$/.test(id);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "slack";
  }
}

function safeSlackUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "slack";
  }
}

function collectSetCookies(res: Response): string[] {
  // undici / Node may expose getSetCookie()
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function extractCookieValue(setCookies: string[], name: string): string | undefined {
  for (const sc of setCookies) {
    const m = sc.match(new RegExp(`(?:^|,\\s*|\\n)${name}=([^;\\s,]+)`, "i")) ??
      sc.match(new RegExp(`^${name}=([^;\\s]+)`, "i"));
    if (m?.[1]) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
  }
  // Also handle concatenated set-cookie without getSetCookie
  for (const sc of setCookies) {
    const m = sc.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    if (m?.[1] && (name !== "d" || m[1].startsWith("xoxd-") || m[1].startsWith("xoxd%"))) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
  }
  return undefined;
}

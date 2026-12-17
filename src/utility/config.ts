import path from "node:path";
import os from "node:os";

/** JSON auth file with cookieD, token, and team identity. */
export const AUTH_DIR = path.join(os.homedir(), ".config", "slack-cli");
export const AUTH_FILE = path.join(AUTH_DIR, "auth.json");

export const SLACK_APP_ORIGIN = "https://app.slack.com";
export const SLACK_SSB_SIGNIN_URL = `${SLACK_APP_ORIGIN}/ssb/signin`;

/**
 * Browser-like UA. Slack's workspace HTML (where the xoxc token is embedded)
 * is not the same document a bare client identifier receives.
 */
export const SLACK_BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * `acme`, `acme.enterprise`, or a workspace URL → subdomain used in
 * `https://<subdomain>.slack.com`. Enterprise Grid hosts keep the
 * `.enterprise` label (`org.enterprise`).
 */
export function normalizeSlackWorkspace(input?: string): string | undefined {
  if (input == null) return undefined;
  let workspace = input.trim();
  if (!workspace) return undefined;
  workspace = workspace.replace(/^https?:\/\//i, "");
  workspace = workspace.split("/")[0] ?? workspace;
  workspace = workspace.replace(/\.slack\.com$/i, "").replace(/\.$/, "");
  if (
    !workspace ||
    !/^[a-z0-9](?:[a-z0-9-]{0,62})?(?:\.[a-z0-9](?:[a-z0-9-]{0,62})?)*$/i.test(workspace)
  ) {
    throw new Error(
      `Invalid Slack workspace "${input}". Use a host like acme or acme.enterprise.`
    );
  }
  return workspace.toLowerCase();
}

/** Slack custom status text max length. */
export const STATUS_TEXT_MAX_LEN = 100;

export const MUSIC_STATUS_EMOJI = ":musical_note:";

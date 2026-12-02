/**
 * The GitHub App account an app manager links once for every caller (an `app` requirement).
 *
 * The private key is a `raw()` field: app code must read it to sign the App JWT, and Executor's
 * connect form warns about that. It is never returned from a tool. Agents never link or see this
 * account.
 *
 * The provider's identity comes from its name, method name, label and fields. Changing any of
 * them after an account is linked forces operators to link the account again.
 */

import { defineProvider, object, plain, raw, secrets, string, type AccountOf } from "apps";
import { type AppCredentials, getApp } from "./services/github.js";
import { BrokerError } from "./services/errors.js";

export const githubApp = defineProvider({
  name: "GitHub App",
  hosts: ["api.github.com"],
  auth: {
    privateKey: secrets({
      label: "GitHub App ID and private key",
      guide: `
        Link a GitHub App installed on an **organization** (personal accounts are unsupported).
        Full steps are in docs/GITHUB_APP_SETUP.md in the broker's repository.

        1. Create the App under your organization's Settings > Developer settings > GitHub Apps, with webhooks off and Repository permissions Contents and Pull requests set to Read and write.
        2. On the App's General page, copy the App ID and click **Generate a private key**.
        3. Install the App on the repositories agents may use, and note the installation ID from the page URL.

        The broker reads the private key to sign short-lived App JWTs. It never returns the key from a tool. Delete the downloaded .pem file after linking.
      `,
      fields: object({
        appId: plain(
          string({
            minLength: 1,
            title: "App ID or Client ID",
            description:
              "The numeric **App ID** (or the `Iv1...` Client ID) from the App's General page.",
          }),
        ),
        privateKey: raw(
          string({
            minLength: 1,
            title: "Private key",
            description:
              "The whole contents of the downloaded `.pem` file, including the `-----BEGIN` and `-----END` lines. Lost line breaks are fine.",
          }),
        ),
        defaultInstallationId: plain(
          string({
            title: "Default installation ID",
            description:
              "Optional. The number at the end of `github.com/organizations/<org>/settings/installations/<id>`. Used when an agent identity has none.",
          }),
        ).optional(),
      }),
    }),
  },
  health: async ({ account, fetch, signal }) => {
    const app = await getApp(toAppCredentials(account), {
      fetch,
      signal,
      now: () => Date.now(),
    });
    return { accountInfo: { displayName: `${app.slug}[bot]` } };
  },
});

export type GitHubAppAccount = AccountOf<typeof githubApp>;

/** Reduce the linked account to what the services need. */
export function toAppCredentials(account: GitHubAppAccount): AppCredentials {
  const fields = account.fields;
  const rawDefault = fields.defaultInstallationId?.trim();
  let defaultInstallationId: number | undefined;
  if (rawDefault) {
    defaultInstallationId = Number(rawDefault);
    if (!Number.isSafeInteger(defaultInstallationId) || defaultInstallationId <= 0) {
      throw new BrokerError(
        "invalid_input",
        "The linked GitHub App account's default installation ID is not a positive whole number.",
      );
    }
  }
  return {
    accountId: String(account.id),
    appId: fields.appId,
    privateKey: fields.privateKey,
    defaultInstallationId,
  };
}

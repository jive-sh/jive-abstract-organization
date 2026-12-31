/** Only these messages may cross into deploy logs. Connector refusals and validator errors can echo credentials. */
export const SIGNATURE_WARNINGS = {
  accounts: "Could not list connected accounts. Check the connector and redeploy.",
  read: "Could not read the repository. Check the name and the connected account’s access.",
  identity: "The repository identity changed. Check the declared name and immutable ID.",
  account: "No assigned account can update this repository. Check the repository’s connector account.",
  sshKey: "Signed commits were not enabled because the connected account’s SSH key setup is incomplete. Finish SSH key setup and redeploy.",
  refused: "The host refused signed commits. Check the repository plan and the account’s administration permissions.",
  update: "Could not enable signed commits. Check that the connector supports this setting and redeploy.",
} as const;

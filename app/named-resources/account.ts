import { Array, Option } from "effect";

/** One account as its connector lists it, with the resource types enabled on it. */
export interface EnabledAccount {
  readonly connection: string;
  readonly account: { readonly id: string };
  readonly resources: ReadonlyArray<{ readonly provider: string; readonly resourceType: string }>;
}

/** The exact attached account with the resource type enabled, or none. The connector renews its access token on use. */
export const findEnabledAccount = <Account extends EnabledAccount>(
  attached: ReadonlyArray<Account>,
  wanted: { readonly connection: string; readonly provider: string; readonly type: string },
): Option.Option<Account> => {
  const matches = attached.filter(({ connection }) => connection === wanted.connection);
  if (matches.length !== 1) return Option.none();
  return Option.filter(
    Array.head(matches),
    ({ account, resources }) =>
      account.id.trim() !== "" && resources.filter(({ provider, resourceType }) => provider === wanted.provider && resourceType === wanted.type).length === 1,
  );
};

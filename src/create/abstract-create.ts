import { Effect, Option, Record } from "effect";
import { type AbstractCreate, CreateInput, JiveAccount, type OrganizationHosting } from "jive-abstract-abstraction";

/** The `--hosting` options, each with the hosting the server records. */
const HOSTING: ReadonlyMap<string, OrganizationHosting> = new Map([
  ["managed", "managed"],
  ["self-hosted", "selfHosted"],
]);

/**
 * What `jive create organization` adds to the template: the choice of who runs the organization's Convex server, and,
 * once the package is written, the Jive organization itself (`organizations:create`), created by jive as the person.
 */
export const abstractCreate = {
  inputs: {
    hosting: CreateInput.Choice({
      *options() {
        return [...HOSTING.keys()];
      },
    }),
  },
  *afterTemplate({ inputs }) {
    const maybeHosting = Option.flatMap(Record.get(inputs, "hosting"), (picked) => Option.fromUndefinedOr(HOSTING.get(picked)));
    const maybeOrganization = Option.all({ name: Record.get(inputs, "organization"), hosting: maybeHosting });
    if (Option.isNone(maybeOrganization)) return yield* Effect.fail("jive gave no organization name or hosting");
    const maybeAccount = yield* Effect.serviceOption(JiveAccount);
    if (Option.isNone(maybeAccount)) {
      return yield* Effect.fail("this jive can't create an organization on Jive; run `jive upgrade`, remove the new package and create it again");
    }
    yield* maybeAccount.value.createOrganization(maybeOrganization.value);
  },
} satisfies AbstractCreate;

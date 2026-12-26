import { Array, Option, Schema } from "effect";

/** What a workflow registered, of all that `workflowFunctions`' `workflow` answers: what each step may use, and the package it came from. */
const Registered = Schema.Struct({
  graph: Schema.Struct({
    steps: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        access: Schema.OptionFromOptionalKey(
          Schema.Struct({
            services: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
            tasks: Schema.OptionFromOptionalKey(Schema.Struct({ read: Schema.Array(Schema.String) })),
          }),
        ),
      }),
    ),
  }),
});
const Packaged = Schema.Struct({ package: Schema.Struct({ version: Schema.String }) });

/** What a step may use, as its own workflow registered it: none for a step or a workflow that isn't there. */
const findAccess = (registered: unknown, step: string) =>
  Option.flatMap(Schema.decodeUnknownOption(Registered)(registered), ({ graph }) =>
    Option.flatMap(
      Array.findFirst(graph.steps, ({ id }) => id === step),
      ({ access }) => access,
    ),
  );

/** The workflows whose tasks a step may read. */
export const readsOfStep = (registered: unknown, step: string): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.flatMap(findAccess(registered, step), ({ tasks }) => Option.map(tasks, ({ read }) => read)),
    () => [],
  );

/** The services a step lists, by their keys. */
export const servicesOfStep = (registered: unknown, step: string): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.flatMap(findAccess(registered, step), ({ services }) => services),
    () => [],
  );

/** The version of the package a workflow was registered from, or none for one that isn't registered or came from no package. */
export const findRegisteredVersion = (registered: unknown): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(Packaged)(registered), (one) => one.package.version);

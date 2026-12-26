import { Array, Option, Schema } from "effect"

/** What a workflow registered, of all that `workflowFunctions`' `workflow` answers: whose tasks each step may read, and the package it came from. */
const Registered = Schema.Struct({
  graph: Schema.Struct({ steps: Schema.Array(Schema.Struct({
    id: Schema.String,
    access: Schema.OptionFromOptionalKey(Schema.Struct({
      tasks: Schema.OptionFromOptionalKey(Schema.Struct({ read: Schema.Array(Schema.String) })),
    })),
  })) }),
})
const Packaged = Schema.Struct({ package: Schema.Struct({ version: Schema.String }) })

/** The workflows whose tasks a step may read, as its own workflow registered it: none for a step or a workflow that isn't there. */
export const readsOfStep = (registered: unknown, step: string): ReadonlyArray<string> => {
  const maybeAccess = Option.flatMap(Schema.decodeUnknownOption(Registered)(registered), ({ graph }) =>
    Option.flatMap(Array.findFirst(graph.steps, ({ id }) => id === step), ({ access }) => access))
  return Option.getOrElse(Option.flatMap(maybeAccess, ({ tasks }) => Option.map(tasks, ({ read }) => read)), () => [])
}

/** The version of the package a workflow was registered from, or none for one that isn't registered or came from no package. */
export const findRegisteredVersion = (registered: unknown): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(Packaged)(registered), (one) => one.package.version)

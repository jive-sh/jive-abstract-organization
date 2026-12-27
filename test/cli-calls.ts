import { Array, Option } from "effect";

/** What a deploy asked of the Convex CLI, one row for each time it ran. */
export type CliCalls = ReadonlyArray<{ readonly args: ReadonlyArray<string> }>;

/** The calls of one of the CLI's commands (`run`, `deploy`), each as what followed the command's name. */
export const callsOf = (calls: CliCalls, command: string): ReadonlyArray<ReadonlyArray<string>> =>
  calls.filter(({ args }) => Option.contains(Array.head(args), command)).map(({ args }) => args.slice(1));
/** The server functions the deploy ran, in order. */
export const ranNames = (calls: CliCalls): ReadonlyArray<string> => callsOf(calls, "run").flatMap((args) => args.slice(0, 1));

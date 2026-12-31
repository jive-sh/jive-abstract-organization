#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, pipe, Runtime } from "effect";
import { Cli } from "jive-abstract-library";
import { version } from "../../package.json";
import { bootstrapCommand, cicd, devCommand } from "../deploy/cicd";

const jiveOrganization = Cli.make("jive-organization", { cicd, dev: devCommand, bootstrap: bootstrapCommand });

BunRuntime.runMain(pipe(Cli.run(jiveOrganization, { version }), Effect.provide(Cli.terminalLogger), Effect.provide(BunServices.layer)), {
  // Exit as soon as the command is done, whatever it leaves open (an HTTP client's idle connections): a pipeline
  // step waits for the process, not for the command.
  teardown: (exit, onExit) =>
    Runtime.defaultTeardown(exit, (code) => {
      onExit(code);
      process.exit(code);
    }),
});

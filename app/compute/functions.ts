import { computeFunctions as platformComputeFunctions } from "@jive-sh/workflow-platform";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { callerOfCall } from "../connectors/caller";
import type { InstalledConnector } from "../connectors/inventory";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthSettings } from "../teams/index";

/**
 * Organization wiring around `@jive-sh/workflow-platform`'s `computeFunctions`: an owner's `allow` (the IaC team
 * permission `compute:grant` when `teams` is supplied) and the route a worker's machine reports its result on. Workers and
 * filesystems run through the generic `connectors:on` (0.98.0), never through functions of their own here.
 */
export const computeFunctions = (
  input: {
    readonly organization: string;
    /** The connectors the organization installs: a job may call only from one of its git host connectors' pipelines. */
    readonly installed: ReadonlyArray<InstalledConnector>;
    /** The name the compute connector is mounted under (`computeDigitalOcean`) and the system it connects to (`digitalocean`). */
    readonly mount: string;
    readonly system: string;
    readonly components: Readonly<Record<string, object>>;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
) => {
  const { organization, mount, system, components } = input;
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);

  const { allow, workerReportPath, workerReport } = platformComputeFunctions({
    organization,
    mount,
    system,
    components,
    authorizeCaller: async (ctx, credential) => {
      const who = await callerOfCall(ctx, {
        organization,
        pipelineIdentities,
        credential,
      });
      if (who.status !== "allowed") return who;
      if (who.caller.kind === "job")
        return {
          status: "allowed",
          caller: { kind: "job", holder: who.caller.holder },
        };
      const canGrant = await authorizePersonCapability(ctx, {
        organization,
        person: who.caller,
        teams,
        capability: "compute:grant",
        ownerOnlyFallback: true,
      });
      return {
        status: "allowed",
        caller: {
          kind: "person",
          holder: who.caller.holder,
          role: canGrant ? "owner" : "member",
        },
      };
    },
  });

  return { allow, workerReportPath, workerReport };
};

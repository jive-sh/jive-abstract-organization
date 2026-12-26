import { componentsGeneric } from "convex/server";
import { computeFunctions } from "../../app/index";
import { connectors, organization } from "./installed";

const compute = computeFunctions({
  organization,
  installed: connectors,
  mount: "computeDigitalOcean",
  system: "digitalocean",
  components: componentsGeneric(),
});
export const { allow, run, get, remove, createFilesystem, removeFilesystem, createVolume, removeVolume } = compute;

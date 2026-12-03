import { componentsGeneric } from "convex/server"
import { computeFunctions } from "../../app/index"
import { organization } from "./installed"

const compute = computeFunctions({ organization, mount: "computeDigitalOcean", system: "digitalocean", components: componentsGeneric() })
export const { allow, run, get, remove, createVolume, removeVolume } = compute

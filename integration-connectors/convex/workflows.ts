import { componentsGeneric } from "convex/server"
import { workflowFunctions } from "../../app/index"
import { connectors, organization, workflows } from "./installed"

export const { register, registerOne, startSubWorkflowTasks, subWorkflowTaskEnded, bindResource, unboundResources, list, requirements, checkNeeds, bind, unbind } = workflowFunctions({ workflows, components: componentsGeneric(), connectors: { organization, installed: connectors } })

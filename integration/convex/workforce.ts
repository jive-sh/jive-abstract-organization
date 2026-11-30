import { componentsGeneric } from "convex/server"
import { exposeAction, exposeMutation, exposeQuery } from "../../src/expose-workforce"

const workforce = componentsGeneric().workforce!.workforce as any
export const ask = exposeQuery(workforce.ask)
export const tell = exposeMutation(workforce.tell)
export const register = exposeAction(workforce.register)
export const hidden = exposeQuery(workforce.hidden)

import { internalActionGeneric } from "convex/server"

/**
 * The organization's workforce: the workflows it runs. It runs none yet, so this server has no public function.
 *
 * `register` is what each deploy runs after its push. It is internal, so only the deployment's own key reaches it, and
 * with no workflow it has nothing to register.
 *
 * Never export a workforce's functions here as public ones: they answer anyone, with no sign-in.
 */
export const register = internalActionGeneric({
  args: {},
  handler: async () => null,
})

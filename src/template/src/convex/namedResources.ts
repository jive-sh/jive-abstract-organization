import { installedResources } from "./resources"

// Only index and call are public. The snapshot reads private connector state.
export const { index, call, snapshot } = installedResources()

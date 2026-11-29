import { workforceFunctions } from "jive-abstract-agentic-workforce/src/index"

/**
 * The organization's workforce: the workflows it runs, each with its component installed in `convex.config.ts`. It runs
 * none yet. Its clients and workers call these functions, and the deploy runs `workforce:register` after each push.
 */
export const {
  register,
  remove,
  setBudgets,
  createTask,
  setTaskFields,
  requeueTask,
  moveToFront,
  task,
  subWorkflowTasks,
  counts,
  tasksAt,
  stepStats,
  stepRuns,
  workflow,
  take,
  complete,
  fail,
  heartbeat,
  findTasks,
  prune,
  startSubWorkflowTasks,
  subWorkflowTaskEnded,
} = workforceFunctions({ module: "workforce", workflows: [] })

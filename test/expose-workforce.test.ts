import { expect, test } from "bun:test"
import { makeFunctionReference } from "convex/server"
import { exposeAction, exposeMutation, exposeQuery } from "../src/expose-workforce"

test("every exposed function is internal, never public: a workforce checks no sign-in", () => {
  const exposed = [exposeQuery(makeFunctionReference("a:b") as any), exposeMutation(makeFunctionReference("a:b") as any), exposeAction(makeFunctionReference("a:b") as any)]
  for (const fn of exposed as unknown as ReadonlyArray<{ isPublic?: boolean; isInternal?: boolean }>) {
    expect({ isPublic: fn.isPublic === true, isInternal: fn.isInternal === true }).toEqual({ isPublic: false, isInternal: true })
  }
})

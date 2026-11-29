import { ConvexHttpClient } from "convex/browser"

/**
 * The tests run against the anonymous local deployment `convex dev` wrote to `.env.local`, and refuse any other, so no
 * test can write to a cloud deployment.
 */
const localDeploymentUrl = async (): Promise<string> => {
  const env = await Bun.file(new URL("../.env.local", import.meta.url)).text()
  const deployment = /^CONVEX_DEPLOYMENT=(.*)$/m.exec(env)?.[1] ?? ""
  const url = /^CONVEX_URL=(.*)$/m.exec(env)?.[1] ?? ""
  if (!deployment.startsWith("anonymous:") || !url.startsWith("http://127.0.0.1:")) {
    throw new Error(`.env.local names ${deployment} at ${url}; the tests only run against an anonymous local deployment`)
  }
  return url
}

export const url = await localDeploymentUrl()

export const newClient = () => new ConvexHttpClient(url)

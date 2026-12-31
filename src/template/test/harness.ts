import { ConvexHttpClient } from "convex/browser";
import { Array, Option, pipe } from "effect";

/**
 * The tests run against the anonymous local deployment `convex dev` wrote to `.env.local`, and refuse any other, so no
 * test can write to a cloud deployment.
 */
const localDeploymentUrl = async (): Promise<string> => {
  const env = await Bun.file(new URL("../dist/.env.local", import.meta.url)).text();
  const valueOf = (name: string): string =>
    pipe(
      Array.findFirst(env.split("\n"), (line) => line.startsWith(`${name}=`)),
      Option.map((line) => line.slice(name.length + 1).trimEnd()),
      Option.getOrElse(() => ""),
    );
  const deployment = valueOf("CONVEX_DEPLOYMENT");
  const url = valueOf("CONVEX_URL");
  if (!deployment.startsWith("anonymous:") || !url.startsWith("http://127.0.0.1:")) {
    throw new Error(`.env.local names ${deployment} at ${url}; the tests only run against an anonymous local deployment`);
  }
  return url;
};

export const url = await localDeploymentUrl();

export const newClient = () => new ConvexHttpClient(url);

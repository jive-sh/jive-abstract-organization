import { describe, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Option } from "effect";
import type { ConnectionAddress } from "../app/connectors/inventory";
import { resourceFunctionOf } from "../app/connectors/resource-function";
import { PLAIN } from "./github-pipeline";

const addressOf = (mount: string, system: string, componentConnection = "c1"): ConnectionAddress => ({
  connector: { ...PLAIN, mount, identity: { system, name: system, reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } } },
  componentConnection,
});

const actionOf = (name: string) => makeFunctionReference<"action">(name);

const components = {
  packageRegistryNpm: {
    packages: {
      get: actionOf("npm:packages.get"),
      list: actionOf("npm:packages.list"),
      create: actionOf("npm:packages.create"),
      update: actionOf("npm:packages.update"),
      remove: actionOf("npm:packages.remove"),
      setup: actionOf("npm:packages.setup"),
    },
  },
  gitHostGithub: {
    sites: {
      get: actionOf("github:sites.get"),
      list: actionOf("github:sites.list"),
      create: actionOf("github:sites.create"),
      update: actionOf("github:sites.update"),
      remove: actionOf("github:sites.remove"),
      publication: actionOf("github:sites.publication"),
      setup: actionOf("github:sites.setup"),
    },
  },
  computeDigitalOcean: {
    filesystems: {
      get: actionOf("digitalocean:filesystems.get"),
      list: actionOf("digitalocean:filesystems.list"),
      create: actionOf("digitalocean:filesystems.create"),
      update: actionOf("digitalocean:filesystems.update"),
      remove: actionOf("digitalocean:filesystems.remove"),
      setup: actionOf("digitalocean:filesystems.setup"),
    },
  },
  customWidgets: {
    widgets: {
      get: actionOf("custom:widgets.get"),
      list: actionOf("custom:widgets.list"),
      create: actionOf("custom:widgets.create"),
      update: actionOf("custom:widgets.update"),
      remove: actionOf("custom:widgets.remove"),
      setup: actionOf("custom:widgets.setup"),
    },
  },
};

describe("resourceFunctionOf", () => {
  test.each([
    { label: "npm packages.setup", mount: "packageRegistryNpm", system: "npm", module: "packages" },
    { label: "github sites.setup", mount: "gitHostGithub", system: "github", module: "sites" },
    { label: "custom widgets.setup", mount: "customWidgets", system: "custom", module: "widgets" },
    // What makes a shared volume, which only the deploy may run (connectors:runDeploySetup).
    { label: "digitalocean filesystems.setup", mount: "computeDigitalOcean", system: "digitalocean", module: "filesystems" },
  ])("refuses $label generically before reading the connection", async ({ mount, system, module }) => {
    let lookedUp = false;
    const result = await resourceFunctionOf({
      findAddress: async () => {
        lookedUp = true;
        return Option.some(addressOf(mount, system));
      },
      components,
      module,
      function: "setup",
      args: { id: "example" },
    });
    expect(result).toEqual({ status: "refused", reason: "setup runs only through organization deploy setup." });
    expect(lookedUp).toBe(false);
  });

  test.each([
    { label: "npm packages.get", mount: "packageRegistryNpm", system: "npm", module: "packages", fn: "get", args: { id: "@acme/lib" } },
    { label: "npm packages.list", mount: "packageRegistryNpm", system: "npm", module: "packages", fn: "list", args: {} },
    { label: "npm packages.create", mount: "packageRegistryNpm", system: "npm", module: "packages", fn: "create", args: { spec: { name: "@acme/lib" } } },
    {
      label: "npm packages.update",
      mount: "packageRegistryNpm",
      system: "npm",
      module: "packages",
      fn: "update",
      args: { id: "@acme/lib", changes: { publishers: [] } },
    },
    { label: "npm packages.remove", mount: "packageRegistryNpm", system: "npm", module: "packages", fn: "remove", args: { id: "@acme/lib" } },
    { label: "github sites.get", mount: "gitHostGithub", system: "github", module: "sites", fn: "get", args: { id: "acme/docs" } },
    {
      label: "github sites.publication",
      mount: "gitHostGithub",
      system: "github",
      module: "sites",
      fn: "publication",
      args: { id: "acme/docs", revision: "rev-1" },
    },
    { label: "custom widgets.get", mount: "customWidgets", system: "custom", module: "widgets", fn: "get", args: { id: "w-1" } },
    { label: "custom widgets.list", mount: "customWidgets", system: "custom", module: "widgets", fn: "list", args: {} },
    { label: "custom widgets.create", mount: "customWidgets", system: "custom", module: "widgets", fn: "create", args: { spec: {} } },
    { label: "custom widgets.update", mount: "customWidgets", system: "custom", module: "widgets", fn: "update", args: { id: "w-1", changes: {} } },
    { label: "custom widgets.remove", mount: "customWidgets", system: "custom", module: "widgets", fn: "remove", args: { id: "w-1" } },
  ])("allows ordinary operation $label", async ({ mount, system, module, fn, args }) => {
    const address = addressOf(mount, system);
    const result = await resourceFunctionOf({
      findAddress: async () => Option.some(address),
      components,
      module,
      function: fn,
      args,
    });
    expect(result.status).toBe("callable");
    if (result.status === "callable") {
      expect(result.address).toEqual(address);
      expect(result.args).toEqual(args);
    }
  });

  test.each([
    { label: "connection", args: { id: "w-1", connection: "c2" } },
    { label: "organization", args: { id: "w-1", organization: "other-org" } },
    { label: "caller", args: { id: "w-1", caller: { holder: "account:root" } } },
  ])("refuses caller-supplied server argument $label before reading the connection", async ({ args }) => {
    let lookedUp = false;
    const result = await resourceFunctionOf({
      findAddress: async () => {
        lookedUp = true;
        return Option.some(addressOf("customWidgets", "custom"));
      },
      components,
      module: "widgets",
      function: "get",
      args,
    });
    expect(result).toEqual({
      status: "refused",
      reason: "a call's arguments are an object, and never name the connection, organization, or caller: this server does",
    });
    expect(lookedUp).toBe(false);
  });
});

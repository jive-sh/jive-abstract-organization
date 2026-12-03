import { componentsGeneric } from "convex/server"
import { pipelineSiteFunctions } from "../../app/index"
import { organization } from "./installed"

export const { archiveUploadUrl, publish, publication, archiveSize, reserveArchive, beginArchive, completeArchive, claimArchive, expireArchive, disposeArchive } = pipelineSiteFunctions({
  organization, mount: "staticSiteHostGithubPages", components: componentsGeneric(), module: "pipelineSites",
})

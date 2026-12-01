import { workerAuthConfig } from "../../src/worker-access/index"
import { jwks } from "./keys"

export default workerAuthConfig({ organization: "fixture", jwks })

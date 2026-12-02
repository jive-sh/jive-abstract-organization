import { workerAuthConfig } from "../../app/worker-access/index"
import { jwks } from "./keys"

export default workerAuthConfig({ organization: "fixture", jwks })

import { httpRouter } from "convex/server"
import { workerHttp } from "../../app/worker-access/index"
import { internal } from "./_generated/api"
import { access } from "./workers"

const routes = workerHttp(access, internal.workers as any)
const http = httpRouter()
http.route({ path: "/worker/files", method: "POST", handler: routes.storeFile })
http.route({ path: "/worker/files", method: "GET", handler: routes.readFile })
http.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback })
export default http

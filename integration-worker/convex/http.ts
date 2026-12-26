import { httpRouter } from "convex/server";
import { workerHttp } from "../../app/worker-access/index";
import { access, references } from "./workers";

const routes = workerHttp(access, references);
const http = httpRouter();
http.route({ path: "/worker/files", method: "POST", handler: routes.storeFile });
http.route({ path: "/worker/files", method: "GET", handler: routes.readFile });
http.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });
export default http;

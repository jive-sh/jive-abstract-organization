import { defineApp } from "convex/server"
import workforce from "./components/workforce/convex.config"

const app = defineApp()
app.use(workforce)
export default app

import { createRoot } from "react-dom/client"
import { AgentsApp } from "./agents/app"

const root = document.getElementById("root")
if (!root) throw new Error("Missing app root")
createRoot(root).render(<AgentsApp />)

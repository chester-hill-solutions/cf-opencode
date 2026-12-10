import { createRoot } from "react-dom/client"
import { ResetPasswordPage } from "./auth/reset-password"

const mount = document.getElementById("root")
if (mount) createRoot(mount).render(<ResetPasswordPage />)

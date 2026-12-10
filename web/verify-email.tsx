import { createRoot } from "react-dom/client"
import { VerifyEmailPage } from "./auth/verify-email"

const mount = document.getElementById("root")
if (mount) createRoot(mount).render(<VerifyEmailPage />)

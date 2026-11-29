import { auth, authEnabled } from "@/auth";

// Server actions are reachable by a direct POST, so every action checks the login itself, not only proxy.ts.
export async function requireLogin() {
  if (authEnabled && !(await auth())) throw new Error("Unauthorized");
}

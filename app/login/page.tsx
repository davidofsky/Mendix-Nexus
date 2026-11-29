import { redirect } from "next/navigation";
import { authEnabled, signIn } from "@/auth";

// Reads searchParams on every request; nothing here is worth prerendering.
export const instant = false;

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  if (!authEnabled) redirect("/");
  const { callbackUrl, error } = await searchParams;
  // Only allow relative paths, so the login can't be used to redirect off-site.
  const redirectTo = typeof callbackUrl === "string" && callbackUrl.startsWith("/") && !callbackUrl.startsWith("//") ? callbackUrl : "/";

  async function login() {
    "use server";
    await signIn("oidc", { redirectTo });
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4">
      {error && <p>Login failed, please try again.</p>}
      <form action={login}>
        <button type="submit" className="bg-foreground px-6 py-3 font-medium text-background">
          Log in
        </button>
      </form>
    </main>
  );
}

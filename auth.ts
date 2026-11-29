import NextAuth from "next-auth";

// Login is on by default; set AUTH_DISABLED=true to run without it.
export const authEnabled = process.env.AUTH_DISABLED !== "true";

// There is a single role: everyone who can log in through the OIDC provider is an admin.
export const { handlers, auth, signIn } = NextAuth({
  trustHost: true,
  pages: { signIn: "/login", error: "/login" },
  providers: [{
    id: "oidc",
    name: "SSO",
    type: "oidc",
    issuer: process.env.AUTH_OIDC_ISSUER,
    clientId: process.env.AUTH_OIDC_CLIENT_ID,
    clientSecret: process.env.AUTH_OIDC_CLIENT_SECRET,
    checks: ["pkce", "state"], // Auth.js only sends PKCE for "oidc" by default; providers like Pocket ID also require `state`.
    authorization: { params: { scope: "openid" } },
    profile: (profile) => ({ id: profile.sub ?? undefined }),
  }],
});

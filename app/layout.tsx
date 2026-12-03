import type { Metadata } from "next";
import { Geist_Mono, Inter_Tight } from "next/font/google";
import "./globals.css";
import ThemeToggle from "./components/ThemeToggle";
import TargetCursor from "./components/TargetCursor";

const interTight = Inter_Tight({
  variable: "--font-inter-tight",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Mendix Nexus",
  description: "Syncs Mendix apps into a Neo4j graph",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${interTight.variable} ${geistMono.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        {/* Apply the saved theme before first paint, so there's no flash of the wrong theme. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem("theme");if(t)document.documentElement.setAttribute("data-theme",t)}catch(e){}})()`,
          }}
        />
      </head>
      <body className="min-h-full flex flex-col overflow-x-clip">
        <ThemeToggle />
        <TargetCursor
          targetSelector="button:not(:disabled), a[href], input, select, textarea, summary, [role='button']"
          cursorColor="var(--foreground)"
          cursorColorOnTarget="var(--danger)"
          blendMode="normal"
          spinDuration={0}
        />
        <div className="w-full max-w-[1800px] mx-auto">{children}</div>
      </body>
    </html>
  );
}

import Logo from "./components/Logo";
import AppOverviewSection from "./components/AppOverviewSection";
import SettingsSection from "./components/SettingsSection";
import LogPanel from "./components/LogPanel";
import MarketplaceSection from "./components/MarketplaceSection";
import { Suspense } from "react";

// Dashboard: one column on small screens; from xl two columns (apps and logs | marketplace and settings).
export default function Home() {
  return (
    <div className="flex flex-col gap-[2em] px-[2em] pb-[2em]">
      <Logo/>
      <div className="sections grid items-start gap-[2em] xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div className="flex min-w-0 flex-col gap-[2em]">
          <Suspense fallback={null}>
            <AppOverviewSection/>
          </Suspense>
          <LogPanel/>
        </div>
        <div className="flex min-w-0 flex-col gap-[2em]">
          <Suspense fallback={null}>
            <MarketplaceSection/>
          </Suspense>
          <Suspense fallback={null}>
            <SettingsSection/>
          </Suspense>
        </div>
      </div>
    </div>
  );
}

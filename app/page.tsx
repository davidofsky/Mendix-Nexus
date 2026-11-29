import Logo from "./components/Logo";
import AppOverviewSection from "./components/AppOverviewSection";
import SettingsSection from "./components/SettingsSection";
import LogPanel from "./components/LogPanel";
import { Suspense } from "react";

export default function Home() {
  return (
    <div className="flex flex-col gap-[2em] px-[2em] pb-[2em]">
      <Logo/>
      <div className="sections flex flex-col gap-[2em]">
        <Suspense fallback={null}>
          <AppOverviewSection/>
        </Suspense>
        <LogPanel/>
        <Suspense fallback={null}>
          <SettingsSection/>
        </Suspense>
      </div>
    </div>
  );
}

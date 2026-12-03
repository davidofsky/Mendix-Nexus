import TypewriterText from "./TypewriterText";

export default function Logo() {
  return (
    <div className="dot-pattern mx-[calc(50%-50vw)]">
      {/* Plain see-through accent colour over the dot pattern. */}
      <div className="flex items-center justify-center bg-accent px-[1em] py-[2.5em]">
        <h1 className="text-[3em] font-medium tracking-[-0.03em]">
          <TypewriterText text="MENDIX NEXUS" speed={80} />
        </h1>
      </div>
    </div>
  );
}

import { Database, ShieldCheck, ChevronDown, Play } from "lucide-react";
import journey from "../../../shared/pilot-journey.json";
import { PilotRequestDialog } from "@/components/PilotRequestDialog";
import type { PilotInterest } from "@/lib/api/commerce";
import { HudButton, HudCluster } from "@/components/hud/Hud";

const OFFERS: Array<{ interest: PilotInterest; icon: typeof Database; title: string; body: string; points: string[] }> = [
  {
    interest: "data-api",
    icon: Database,
    title: "Refined Data API",
    body: "The feeds behind this view, delivered to your systems with source and freshness metadata.",
    points: ["Keys per organisation, revocable", "Latest values and 24h history", "Usage reporting for your team"],
  },
  {
    interest: "connectivity",
    icon: ShieldCheck,
    title: "Assured Connectivity",
    body: "Keep a distributed operations team reachable on hotspots and public Wi-Fi, inside an approved-country policy.",
    points: [
      "Argo agent on Mac laptops and Linux hosts",
      "Self-healing network, power, memory and disk",
      "Wi-Fi security checks and phone alerts",
      "Team status in the operator console",
    ],
  },
];

/** "Available on pilot" offers, as a compact HUD cluster over the open visualisation. */
export function PilotPanels({ className }: { className?: string }) {
  return (
    <HudCluster label="Available on pilot" className={className}>
      <nav aria-label="Explore Gauss" className="flex flex-wrap items-center gap-x-3 px-3 pt-1">
        <span className="w-full font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
          Synthetic log · measured storm
        </span>
        {[journey.replay, journey.pack].map(({ href, label }) => (
          <a key={href} href={`https://lightbound.space${href}`}
            className="inline-flex min-h-11 items-center gap-1 text-xs font-semibold text-signal hover:underline focus-visible:ring-2 focus-visible:ring-ring">
            {href === journey.replay.href && <Play size={14} aria-hidden="true" />}{label}
          </a>
        ))}
      </nav>
      <details className="group border-t border-charcoal">
        <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 px-3 text-xs font-medium focus-visible:ring-2 focus-visible:ring-ring">
          Pilot options <ChevronDown size={14} aria-hidden="true" className="group-open:rotate-180" />
        </summary>
        <div className="flex flex-wrap gap-3 px-3">
          {[journey.edge, journey.pilot].map(({ href, label }) => (
            <a key={href} href={`https://lightbound.space${href}`} className="inline-flex min-h-11 items-center text-xs text-signal hover:underline">{label}</a>
          ))}
        </div>
        <div className="flex flex-wrap gap-1.5 p-1.5">
          {OFFERS.map(({ interest, icon: Icon, title, body, points }) => (
            <PilotRequestDialog key={interest} interest={interest}>
              <HudButton
                label={`Request a pilot: ${title}`}
                side="top"
                hint={
                  <>
                    <span className="block font-medium text-foreground">{title}</span>
                    <span className="mt-1 block text-muted-foreground">{body}</span>
                    <span className="mt-1 block text-muted-foreground">{points.join(" · ")}</span>
                    <span className="mt-1 block text-signal">Click to request a pilot</span>
                  </>
                }
                className="text-foreground"
              >
                <Icon size={14} aria-hidden="true" />
                {title}
              </HudButton>
            </PilotRequestDialog>
          ))}
        </div>
      </details>
    </HudCluster>
  );
}

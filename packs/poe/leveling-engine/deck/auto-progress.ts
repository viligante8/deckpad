// Stands in for exile-leveling's components/AutoProgress (a WebSocket to exile-log-api on localhost):
// the pack hands over the game's log lines itself, from Client.txt on the gaming PC, through the hub.
// exile-leveling's own activeEdgeAtom reads each line ("Generating level N area …") and moves along the
// route when it's the next area, exactly as with exile-log-api.

import { useSetAtom } from "jotai";
import { useEffect } from "react";
import { activeEdgeAtom } from "@el/state/route";

type Feed = (lines: string[]) => void;
let feed: Feed | null = null;
const queued: string[] = [];

// Called by deck/main.tsx when the pack sends lines.
export function logLines(lines: string[]) {
  const areas = lines.filter((l) => l.includes("Generating level "));
  if (!areas.length) return;
  if (feed) feed(areas);
  else queued.push(...areas);
}

export function useAutoProgress() {
  const write = useSetAtom(activeEdgeAtom);
  useEffect(() => {
    let chain = Promise.resolve();
    // One line at a time: each step depends on where the previous one left the route.
    feed = (lines) => {
      for (const l of lines) chain = chain.then(() => write(l)).catch(() => {});
    };
    feed(queued.splice(0));
    return () => {
      feed = null;
    };
  }, [write]);
}

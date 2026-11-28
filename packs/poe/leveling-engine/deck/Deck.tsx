// exile-leveling on the Deck: its route, PoB import, gems and tree (its own state and components), laid
// out for a 1280×800 touch screen held at arm's length. The route follows the game's log by itself; the
// steps around where you are show large, with your build's tree and gems beside them. No scrolling: the
// step list pages with buttons, and "Now" jumps back to where the log says you are.

import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Suspense, useEffect, useMemo, useState } from "react";
import classNames from "classnames";
import { FragmentStep } from "@el/components/FragmentStep";
import { GemReward } from "@el/components/ItemReward";
import { DeckTree, type TreeLink } from "./DeckTree";
import "./tree.css";
import { GemLinkViewer } from "@el/components/GemLinkViewer";
import { activeEdgeAtom, nextEdgeAtom, routeSelector } from "@el/state/route";
import { routeProgressFamily } from "@el/state/route-progress";
import { gemProgressFamily } from "@el/state/gem-progress";
import { urlTreesSelector } from "@el/state/tree/url-tree";
import { buildTreesSelector } from "@el/state/tree/build-tree";
import { gemLinksSelector } from "@el/state/gem-links";
import { searchStringsSelector } from "@el/state/search-strings";
import { buildDataSelector } from "@el/state/build-data";
import { useAutoProgress } from "./auto-progress";
import { Layouts, type Area } from "./Layouts";
import type { RouteData } from "common";

const WINDOW = 7; // steps on screen
const BEFORE = 1; // steps shown before the current one

interface Item {
  key: string;
  section: string;
  index: number; // within its section
  step: RouteData.Step;
}

// Exile-UI's zone layouts index (exileui-sync.mjs), next to the pack's leveling.html.
const ZONES_URL = "exileui/zones.json";
let zonesIndex: Promise<Record<string, Record<string, Area>>> | null = null;

export function Deck({ level, zone, game, mine }: { level: number | null; zone: string | null; game: string; mine: TreeLink | null }) {
  useAutoProgress();
  const [area, setArea] = useState<Area | null>(null);
  useEffect(() => {
    zonesIndex ??= fetch(ZONES_URL).then((r) => r.json()).catch(() => ({}));
    zonesIndex.then((z) => setArea(zone ? z[game]?.[zone] ?? null : null));
  }, [zone, game]);
  return (
    <div className={classNames("dk", { wide: area !== null })}>
      <Suspense fallback={<div className="dk-loading">Loading the route…</div>}>
        <Steps level={level} />
      </Suspense>
      <Suspense fallback={<aside className="dk-side" />}>
        <Side area={area} game={game} mine={mine} />
      </Suspense>
    </div>
  );
}

function Steps({ level }: { level: number | null }) {
  const route = useAtomValue(routeSelector);
  const [active] = useAtom(activeEdgeAtom);
  const build = useAtomValue(buildDataSelector);

  const items = useMemo(() => {
    const out: Item[] = [];
    route.sections.forEach((section, si) => {
      section.steps.forEach((step, i) => out.push({ key: `${si},${i}`, section: section.name, index: i, step }));
    });
    return out;
  }, [route]);

  // Where you are: the step that leads to the next area on the route.
  const anchor = useMemo(() => {
    const next = active[0] + 1;
    const i = items.findIndex((it) => it.step.type === "fragment_step" && it.step.edgeIndex === next);
    return i >= 0 ? i : items.length - 1;
  }, [items, active]);

  const [offset, setOffset] = useState(0);
  useEffect(() => setOffset(0), [anchor]); // follow the log again when you move on

  const start = Math.max(0, Math.min(items.length - WINDOW, anchor - BEFORE + offset));
  const shown = items.slice(start, start + WINDOW);
  const cur = items[anchor];
  const recommended = useMemo(() => {
    // The route's own "Recommended Level" hints, the nearest ahead.
    for (let i = anchor; i < Math.min(items.length, anchor + 30); i++) {
      const s = items[i].step;
      if (s.type !== "fragment_step") continue;
      for (const sub of s.subSteps) {
        for (const p of sub.parts) {
          if (typeof p === "string") {
            const m = /Recommended Level:\s*([\d-]+)/.exec(p);
            if (m) return m[1];
          }
        }
      }
    }
    return null;
  }, [items, anchor]);

  return (
    <section className="dk-main">
      <header className="dk-head">
        <div className="dk-where">
          <b>{cur?.section ?? "Route"}</b>
          <span>
            Step {anchor + 1} of {items.length}
            {build.characterClass && build.characterClass !== "None" ? ` · ${build.characterClass}` : ""}
          </span>
        </div>
        {level !== null && (
          <div className="dk-level">
            <span>Level</span>
            <b>{level}</b>
            {recommended && <small>next boss {recommended}</small>}
          </div>
        )}
      </header>
      <ol className="dk-steps">
        {shown.map((it, i) => (
          <Row key={it.key} item={it} n={start + i} state={start + i < anchor ? "past" : start + i === anchor ? "now" : "next"} />
        ))}
      </ol>
      <footer className="dk-pager">
        <button disabled={start === 0} onClick={() => setOffset(offset - WINDOW + 1)}>▲ Earlier</button>
        <button className={classNames("dk-now", { off: offset === 0 })} onClick={() => setOffset(0)}>Now</button>
        <button disabled={start + WINDOW >= items.length} onClick={() => setOffset(offset + WINDOW - 1)}>▼ Later</button>
      </footer>
    </section>
  );
}

function Row({ item, n, state }: { item: Item; n: number; state: "past" | "now" | "next" }) {
  const step = item.step;
  const doneAtom = step.type === "fragment_step" ? routeProgressFamily(item.key) : gemProgressFamily(step.requiredGem.id);
  const [done, setDone] = useAtom(doneAtom);
  const setHere = useSetAtom(nextEdgeAtom(step.type === "fragment_step" ? step.edgeIndex : null));
  return (
    <li className={classNames("dk-row", state, { done, gem: step.type === "gem_step" })} onClick={() => setDone(!done)}>
      <span className="dk-n">{String(n + 1).padStart(2, "0")}</span>
      <div className="dk-task">
        {step.type === "fragment_step" ? (
          <FragmentStep step={step} />
        ) : (
          <GemReward requiredGem={step.requiredGem} count={step.count} rewardType={step.rewardType} />
        )}
      </div>
      {step.type === "fragment_step" && step.edgeIndex !== null && state !== "now" && (
        <button
          className="dk-here"
          onClick={(e) => {
            e.stopPropagation();
            setHere();
          }}
        >
          I'm here
        </button>
      )}
    </li>
  );
}

function Side({ area, game, mine }: { area: Area | null; game: string; mine: TreeLink | null }) {
  const trees = useAtomValue(urlTreesSelector);
  const links = useAtomValue(buildTreesSelector) ?? [];
  const [pick, setPick] = useState<number | null>(null);
  const gems = useAtomValue(gemLinksSelector);
  const search = useAtomValue(searchStringsSelector);
  const tabs = [
    area && "Layout",
    trees.length > 0 && "Tree",
    gems.length > 0 && "Gems",
    search && search.length > 0 && "Search",
  ].filter(Boolean) as string[];
  const [tab, setTab] = useState<string | null>(null);
  // Entering an area with layouts shows them; leaving it goes back to what was open.
  useEffect(() => {
    if (area) setTab("Layout");
  }, [area]);
  const cur = tab && tabs.includes(tab) ? tab : tabs[0];

  if (!tabs.length && !area)
    return (
      <aside className="dk-side dk-empty">
        <b>No leveling build</b>
        <span>Pick one in the pack's Leveling tab: a PoB build with trees and skill sets by level makes the route show which gems to take and which nodes to allocate.</span>
      </aside>
    );

  return (
    <aside className="dk-side">
      <nav className="dk-tabs">
        {tabs.map((t) => (
          <button key={t} aria-pressed={t === cur} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      <div className="dk-pane">
        {cur === "Layout" && area && <Layouts area={area} base={`exileui/zones/${game}/`} />}
        {cur === "Tree" && (
          <DeckTree
            guide={links.filter((l) => l.version === trees[0]?.version)}
            mine={mine}
            compact
            pick={pick}
            onPick={setPick}
            onFull={() => window.parent.postMessage({ deckpad: "open-tree" }, "*")}
          />
        )}
        {cur === "Gems" && <GemLinkViewer gemLinks={gems} />}
        {cur === "Search" && (
          <div className="dk-search">
            {search!.map((s, i) => (
              <button key={i} onClick={() => navigator.clipboard.writeText(s.text)}>
                {s.alias || s.text}
              </button>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}

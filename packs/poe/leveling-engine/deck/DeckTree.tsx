// The passive tree on the Deck: exile-leveling's own tree drawing (its data, SVG and delta), comparing the
// guide's tree with yours. Green: the guide has it and you don't (to take); blue: both; red: you have it and
// the guide doesn't (to respec). The next points are worked out from where you are, nearest notable first,
// numbered on the tree. Drag to move, pinch or + − to zoom, tap a node for what it does; tap a step or a
// respec chip to see its nodes ringed.
//
// Without your tree (no character), each guide tree is compared with the one before it, as exile-leveling does.

import { useEffect, useMemo, useRef, useState } from "react";
import classNames from "classnames";
import { TREE_DATA_LOOKUP } from "@el/state/tree";
import { buildUrlTree, type UrlTree } from "@el/state/tree/url-tree";
import { buildUrlTreeDelta, calculateBounds, type UrlTreeDelta } from "@el/components/SkillTreeViewer/url-tree-delta";
import type { SkillTree } from "common";

export interface TreeLink {
  name: string;
  version: string;
  url: string;
}

interface Loaded {
  skillTree: SkillTree.Data & { deckStarts?: Record<string, string[]> };
  nodes: SkillTree.NodeLookup;
  svg: string;
  viewBox: { x: number; y: number; w: number; h: number };
  style: (ctx: object) => string;
}

export interface Step {
  name: string;   // the notable or keystone it reaches, or what it is
  kind: string;   // Notable, Keystone, Mastery, Normal, Jewel
  ids: string[];  // the nodes to take, in order
  mastery?: string;
}

const STYLE_ID = "dtree";
const NUMBERED = 12; // next points numbered on the tree
const SHOWN = 6;     // steps listed beside it
const CHIPS = 6;     // respec / ascendancy names listed

// ---- data ----------------------------------------------------------------------------------------------

async function load(version: string): Promise<Loaded | null> {
  const lookup = TREE_DATA_LOOKUP[version];
  if (!lookup) return null;
  const [skillTree, nodes, svg, viewBox, style] = await lookup;
  return { skillTree, nodes, svg, viewBox, style } as Loaded;
}

function classOf(url: string): number | null {
  const data = /.*\/(.*?)$/.exec(url)?.[1];
  if (!data) return null;
  try {
    const bin = atob(data.replace(/-/g, "+").replace(/_/g, "/"));
    return bin.charCodeAt(4);
  } catch {
    return null;
  }
}

function adjacency(tree: SkillTree.Data) {
  const adj = new Map<string, string[]>();
  const add = (a: string, b: string) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a)!.push(b);
  };
  for (const g of tree.graphs) for (const c of g.connections) { add(c.a, c.b); add(c.b, c.a); }
  return adj;
}

// The order to take the guide's nodes in, from what you have: the nearest notable or keystone (fewest
// points through nodes the guide takes), its path, again; masteries once their notables are in; leftover
// travel nodes last.
export function nextSteps(target: string[], have: string[], tree: Loaded, classId: number | null, masteries: Record<string, string>): Step[] {
  const adj = adjacency(tree.skillTree);
  // Ascendancy nodes are taken in the labyrinth: not part of the passive points' order.
  const asc = new Set<string>();
  tree.skillTree.graphs.forEach((g, i) => { if (i !== tree.skillTree.graphIndex) for (const id of Object.keys(g.nodes)) asc.add(id); });
  const owned = new Set(have);
  const want = new Set(target.filter((id) => !owned.has(id) && !asc.has(id) && tree.nodes[id]));
  // The class start is always yours: the nodes next to it can always be taken.
  const starts = new Set(classId !== null ? tree.skillTree.deckStarts?.[String(classId)] ?? [] : []);
  const isGoal = (id: string) => ["Notable", "Keystone", "Jewel", "Mastery"].includes(tree.nodes[id]?.k);
  const steps: Step[] = [];
  while (want.size) {
    // Breadth first from everything you have, through nodes the guide takes only.
    const prev = new Map<string, string | null>();
    const queue: string[] = [];
    for (const id of want) {
      if (starts.has(id) || (adj.get(id) ?? []).some((n) => owned.has(n))) { prev.set(id, null); queue.push(id); }
    }
    if (!queue.length) break; // the rest doesn't connect to you (a different class's tree)
    let goal: string | null = null;
    for (let i = 0; i < queue.length && !goal; i++) {
      const id = queue[i];
      if (isGoal(id)) { goal = id; break; }
      for (const n of adj.get(id) ?? []) if (want.has(n) && !prev.has(n)) { prev.set(n, id); queue.push(n); }
    }
    goal ??= queue[0]; // travel nodes that lead to no notable
    const path: string[] = [];
    for (let id: string | null = goal; id !== null; id = prev.get(id) ?? null) path.unshift(id);
    for (const id of path) { want.delete(id); owned.add(id); }
    const node = tree.nodes[goal];
    const m = node?.k === "Mastery" ? masteries[goal] : undefined;
    steps.push({
      name: node?.k === "Normal" ? (node.stats?.join(", ") || node.text) : node?.text ?? goal,
      kind: node?.k ?? "Normal",
      ids: path,
      mastery: m ? tree.skillTree.masteryEffects[m]?.stats.join(" / ") : undefined,
    });
  }
  return steps;
}

// ---- the view --------------------------------------------------------------------------------------------

export interface DeckTreeProps {
  guide: TreeLink[];             // the guide's trees (PoB's tree sets), in order
  mine: TreeLink | null;         // yours, when there's a character
  compact?: boolean;             // the Leveling tab's side panel: no side list
  onFull?: () => void;           // compact: open the big one
  pick?: number | null;          // a guide tree chosen by hand
  onPick?: (i: number | null) => void;
}

export function DeckTree({ guide, mine, compact = false, onFull, pick = null, onPick }: DeckTreeProps) {
  const [trees, setTrees] = useState<UrlTree.Data[]>([]);
  const [mineTree, setMineTree] = useState<UrlTree.Data | null>(null);
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [hl, setHl] = useState<Highlight | null>(null);
  const highlight = (ids: string[], label: string, last?: string) => { setHl({ ids, label, key: Date.now() }); setSel(last ?? null); };

  // Decode the links with exile-leveling's own reader.
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const out: UrlTree.Data[] = [];
        for (const g of guide) {
          try { out.push(await buildUrlTree({ name: g.name, version: g.version, url: g.url } as never)); } catch (e) { console.error("guide tree", g.name, e); }
        }
        let m: UrlTree.Data | null = null;
        if (mine) {
          // Your tree is drawn on the guide's tree version: node ids carry over between versions.
          const v = out[0]?.version ?? mine.version;
          try { m = await buildUrlTree({ name: mine.name, version: TREE_DATA_LOOKUP[mine.version] ? mine.version : v, url: mine.url } as never); } catch (e) { console.error("your tree", e); }
        }
        if (!live) return;
        setTrees(out);
        setMineTree(m);
        const v = out[0]?.version ?? m?.version;
        setError(!v ? "No tree to show" : !TREE_DATA_LOOKUP[v] ? `No data for tree version ${v.replace("_", ".")}` : null);
        setData(v && TREE_DATA_LOOKUP[v] ? await load(v) : null);
      } catch (e) {
        if (live) setError(String(e));
      }
    })();
    return () => { live = false; };
  }, [JSON.stringify(guide), JSON.stringify(mine)]);

  // Which guide tree: picked by hand, else the first with at least as many points as you have.
  const index = useMemo(() => {
    if (!trees.length) return -1;
    if (pick !== null && pick >= 0 && pick < trees.length) return pick;
    if (!mineTree) return trees.length - 1;
    const mainCount = (t: UrlTree.Data) => t.nodes.filter((id) => data?.nodes[id] && data.nodes[id].k !== "Ascendancy_Start").length;
    const have = mainCount(mineTree);
    const i = trees.findIndex((t) => mainCount(t) >= have);
    return i >= 0 ? i : trees.length - 1;
  }, [trees, mineTree, pick, data]);

  const guideTree = index >= 0 ? trees[index] : null;
  const base: UrlTree.Data | null = mineTree ?? (index > 0 ? trees[index - 1] : guideTree ? { ...guideTree, nodes: [], masteries: {} } : null);
  const current = guideTree ?? mineTree;

  const delta: UrlTreeDelta | null = useMemo(() => {
    if (!data || !current || !base) return null;
    // Your tree alone (no guide): everything you have, as "both".
    if (!guideTree) return buildUrlTreeDelta(current, current, data.skillTree);
    return buildUrlTreeDelta(current, base, data.skillTree);
  }, [data, current, base, guideTree]);

  const classId = useMemo(() => (mine ? classOf(mine.url) : guide[0] ? classOf(guide[0].url) : null), [mine, guide]);
  const steps = useMemo(() => {
    if (!data || !guideTree || !base) return [];
    return nextSteps(guideTree.nodes, mineTree ? mineTree.nodes : base.nodes, data, classId, guideTree.masteries);
  }, [data, guideTree, base, mineTree, classId]);
  const numbered = useMemo(() => steps.flatMap((s) => s.ids).slice(0, NUMBERED), [steps]);

  if (error) return <div className="dt-empty"><b>Passive tree</b><span>{error}</span></div>;
  if (!data || !delta || !current) return <div className="dt-empty"><span>Loading the tree…</span></div>;

  const ascendancy = current.ascendancy?.id;
  const style = data.style({
    styleId: STYLE_ID,
    backgroundColor: "#00000000",
    ascendancy,
    // DeckPad's theme: the guide's nodes to take in its "target" magenta, yours in bone, respec in alert red
    nodeColor: "#2c3640",
    nodeActiveColor: "#ebe6da",
    nodeAddedColor: "#e27ad0",
    nodeRemovedColor: "#ff6153",
    connectionColor: "#222a32",
    connectionActiveColor: "#aab0b5",
    connectionAddedColor: "#c766b6",
    connectionRemovedColor: "#e0503f",
    nodesActive: delta.nodesActive,
    nodesAdded: delta.nodesAdded,
    nodesRemoved: delta.nodesRemoved,
    connectionsActive: delta.connectionsActive,
    connectionsAdded: delta.connectionsAdded,
    connectionsRemoved: delta.connectionsRemoved,
  });
  const focusIds = numbered.length ? [...numbered, ...(mineTree ? [] : delta.nodesAdded)] : [];
  const mainAdded = delta.nodesAdded.filter((id) => !isAsc(data, id));
  const mainRemoved = delta.nodesRemoved.filter((id) => !isAsc(data, id));
  const ascAdded = delta.nodesAdded.filter((id) => isAsc(data, id) && data.nodes[id].k !== "Ascendancy_Start");
  const selState = sel ? (delta.nodesAdded.includes(sel) ? "add" : delta.nodesRemoved.includes(sel) ? "remove" : delta.nodesActive.includes(sel) ? "have" : "none") : null;

  return (
    <div className={classNames("dt", { compact })}>
      <div className="dt-view">
        <TreeCanvas data={data} style={style} delta={delta} numbered={numbered} focus={focusIds} sel={sel} onSel={(id) => { setSel(id); if (!id) setHl(null); }} hl={hl} />
        <div className="dt-legend">
          {mineTree && guideTree ? (
            <>
              <span className="add">{mainAdded.length} to take</span>
              {mainRemoved.length > 0 && <span className="remove">{mainRemoved.length} to respec</span>}
              {ascAdded.length > 0 && <span className="asc">{ascAdded.length} ascendancy</span>}
            </>
          ) : guideTree ? (
            <span>{index > 0 ? `changes from ${trees[index - 1].name}` : "the guide's tree"}</span>
          ) : (
            <span>your tree</span>
          )}
        </div>
        {sel && data.nodes[sel] && (
          <div className="dt-node" onClick={() => setSel(null)}>
            <b>{data.nodes[sel].text}</b>
            <small data-state={selState}>{({ add: "the guide takes it: you don't have it", remove: "you have it: the guide doesn't", have: "you both have it", none: "not in the guide" } as Record<string, string>)[selState ?? "none"]}</small>
            {(data.nodes[sel].stats ?? []).flatMap((s) => s.split("\n")).map((s, i) => <span key={i}>{s}</span>)}
            {delta.masteries[sel] && data.skillTree.masteryEffects[delta.masteries[sel]] && (
              <span className="m">{data.skillTree.masteryEffects[delta.masteries[sel]].stats.join(" / ")}</span>
            )}
          </div>
        )}
        {compact && onFull && <button className="dt-full" onClick={onFull}>⤢ Full tree</button>}
      </div>
      {compact ? (
        <div className="dt-bar">
          {trees.length > 1 && <button disabled={index <= 0} onClick={() => onPick?.(index - 1)}>‹</button>}
          <span>{guideTree?.name ?? "Your tree"}{steps[0] ? ` · next: ${steps[0].name}` : ""}</span>
          {trees.length > 1 && <button disabled={index >= trees.length - 1} onClick={() => onPick?.(index + 1)}>›</button>}
        </div>
      ) : (
        <aside className="dt-side">
          {trees.length > 1 && (
            <div className="dt-specs">
              {trees.map((t, i) => (
                <button key={i} aria-pressed={i === index} onClick={() => onPick?.(pick === i ? null : i)}>
                  {t.name}
                  {pick === null && i === index && mineTree ? <small>auto</small> : null}
                </button>
              ))}
            </div>
          )}
          <h3>{mineTree && guideTree ? "Next points" : guideTree ? (index > 0 ? "New in this tree" : "In order") : "Your tree"}</h3>
          <ol className="dt-steps">
            {steps.slice(0, SHOWN).map((s, i) => {
              const n0 = steps.slice(0, i).reduce((a, x) => a + x.ids.length, 0);
              return (
                <li key={i} onClick={() => highlight(s.ids, `Points ${n0 + 1}${s.ids.length > 1 ? `–${n0 + s.ids.length}` : ""}: ${s.name}`, s.ids[s.ids.length - 1])} data-kind={s.kind}
                  aria-current={hl?.ids.join() === s.ids.join() || undefined}>
                  <span className="pts">{n0 + 1}{s.ids.length > 1 ? `–${n0 + s.ids.length}` : ""}</span>
                  <span className="nm">{s.name}{s.mastery ? <small>{s.mastery}</small> : null}</span>
                </li>
              );
            })}
            {steps.length > SHOWN && <li className="more">then {steps.slice(SHOWN).reduce((a, s) => a + s.ids.length, 0)} more points</li>}
            {!steps.length && guideTree && <li className="more">{mainRemoved.length ? "Nothing left to take: respec the red ones." : "You have the whole tree."}</li>}
          </ol>
          {ascAdded.length > 0 && (
            <div className="dt-asc"><h3>Ascendancy to take</h3>{ascAdded.filter((id) => ["Notable"].includes(data.nodes[id].k)).slice(0, CHIPS).map((id) => <span key={id} onClick={() => highlight([id], `Ascendancy: ${data.nodes[id].text}`, id)}>{data.nodes[id].text}</span>)}</div>
          )}
          {mainRemoved.length > 0 && (
            <div className="dt-rm"><h3>To respec</h3>{mainRemoved.filter((id) => ["Notable", "Keystone"].includes(data.nodes[id].k)).slice(0, CHIPS).map((id) => <span key={id} onClick={() => highlight([id], `Respec: ${data.nodes[id].text}`, id)}>{data.nodes[id].text}</span>)}<span className="all" onClick={() => highlight(mainRemoved, `All ${mainRemoved.length} points to respec`)}>Show all {mainRemoved.length}</span></div>
          )}
        </aside>
      )}
    </div>
  );
}

const isAsc = (data: Loaded, id: string) => data.skillTree.graphs.some((g, i) => i !== data.skillTree.graphIndex && g.nodes[id] !== undefined);

// The drawing: exile-leveling's SVG in a pan/zoom world, numbers over the next points, rings on what's
// highlighted. Pan and zoom are pointer events of our own (d3-zoom's touch and mouse handling got stuck in
// Game Mode, where touches arrive as mouse events: a drag carried on from its old start, and taps outside the
// frame stopped landing). One finger or the mouse pans, two pinch, the wheel zooms; + − and fit for Game Mode,
// which has no pinch. A tap picks the nearest node within a finger's reach.
const K_MIN = 0.02;
const K_MAX = 1.2;

export interface Highlight { ids: string[]; label: string; key: number }

function TreeCanvas({ data, style, delta, numbered, focus, sel, onSel, hl }: {
  data: Loaded; style: string; delta: UrlTreeDelta; numbered: string[]; focus: string[]; sel: string | null; onSel: (id: string | null) => void; hl: Highlight | null;
}) {
  const viewRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const t = useRef({ k: 0.1, x: 0, y: 0 });
  const [k, setK] = useState(0.1); // for sizes that stay the same on screen (rings)
  const vb = data.viewBox;
  const focusKey = focus.join(",") + "|" + delta.nodesAdded.length + "|" + delta.nodesActive.length;

  const apply = (animate = false) => {
    const w = worldRef.current;
    if (!w) return;
    w.classList.toggle("anim", animate);
    w.style.transform = `translate(${t.current.x}px, ${t.current.y}px) scale(${t.current.k})`;
  };
  const settle = () => setK(t.current.k);

  // Show tree points (ids) with room around them: as large as fits, between kMin and kMax.
  const show = (ids: string[], pad: number, kMin: number, kMax: number, animate: boolean) => {
    const view = viewRef.current;
    if (!view) return;
    const r = view.getBoundingClientRect();
    if (!r.width || !r.height) return;
    let b: { x: number; y: number; width: number; height: number };
    const nodes = ids.map((id) => data.nodes[id]).filter(Boolean);
    if (nodes.length) {
      const xs = nodes.map((n) => n.x), ys = nodes.map((n) => n.y);
      b = { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, width: Math.max(...xs) - Math.min(...xs) + pad * 2, height: Math.max(...ys) - Math.min(...ys) + pad * 2 };
    } else {
      const c = calculateBounds(delta.nodesActive, delta.nodesAdded, delta.nodesRemoved, data.nodes, vb);
      b = { x: c.x + vb.x, y: c.y + vb.y, width: c.width, height: c.height };
    }
    const kk = Math.max(kMin, Math.min(r.width / b.width, r.height / b.height, kMax));
    // world coordinates: the SVG's viewBox starts at vb.x, vb.y
    t.current = { k: kk, x: r.width / 2 - (b.x - vb.x + b.width / 2) * kk, y: r.height / 2 - (b.y - vb.y + b.height / 2) * kk };
    apply(animate);
    settle();
  };

  // Fit what matters: the next points and yours around them, else the whole change.
  const fit = (animate = false) => show(focus, 900, K_MIN, 0.5, animate);
  useEffect(() => { fit(); }, [focusKey]);
  useEffect(() => { if (hl?.ids.length) show(hl.ids, 500, 0.12, 0.4, true); }, [hl?.key]);

  const zoomBy = (f: number, cx?: number, cy?: number) => {
    const view = viewRef.current;
    if (!view) return;
    const r = view.getBoundingClientRect();
    const px = cx ?? r.width / 2, py = cy ?? r.height / 2;
    const { k: k0, x, y } = t.current;
    const k1 = Math.max(K_MIN, Math.min(K_MAX, k0 * f));
    t.current = { k: k1, x: px - (px - x) * (k1 / k0), y: py - (py - y) * (k1 / k0) };
    apply(cx === undefined);
    settle();
  };

  // ---- pointers ----
  const g = useRef<{ pts: Map<number, { x: number; y: number }>; start: { k: number; x: number; y: number }; at: Map<number, { x: number; y: number }>; moved: boolean } | null>(null);
  const local = (e: { clientX: number; clientY: number }) => {
    const r = viewRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const begin = () => {
    // a new baseline: from here, with the pointers where they are now
    const cur = g.current!;
    cur.start = { ...t.current };
    cur.at = new Map(cur.pts);
  };
  const end = (e: React.PointerEvent) => {
    const cur = g.current;
    if (!cur || !cur.pts.has(e.pointerId)) return;
    cur.pts.delete(e.pointerId);
    try { viewRef.current?.releasePointerCapture(e.pointerId); } catch { /* already */ }
    if (cur.pts.size) { begin(); return; }
    const wasTap = !cur.moved && e.type === "pointerup";
    g.current = null;
    settle();
    if (wasTap) tap(e);
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    try { viewRef.current?.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer */ }
    if (!g.current) g.current = { pts: new Map(), start: { ...t.current }, at: new Map(), moved: false };
    g.current.pts.set(e.pointerId, local(e));
    begin();
    worldRef.current?.classList.remove("anim");
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const cur = g.current;
    if (!cur || !cur.pts.has(e.pointerId)) return;
    if (e.pointerType === "mouse" && !(e.buttons & 1)) { end(e); return; } // the release never came
    cur.pts.set(e.pointerId, local(e));
    const ids = [...cur.pts.keys()];
    if (ids.length === 1) {
      const a = cur.at.get(ids[0])!, p = cur.pts.get(ids[0])!;
      const dx = p.x - a.x, dy = p.y - a.y;
      if (!cur.moved && Math.hypot(dx, dy) < 10) return;
      cur.moved = true;
      t.current = { k: cur.start.k, x: cur.start.x + dx, y: cur.start.y + dy };
    } else {
      const [i, j] = ids;
      const a1 = cur.at.get(i)!, a2 = cur.at.get(j)!, p1 = cur.pts.get(i)!, p2 = cur.pts.get(j)!;
      const d0 = Math.hypot(a2.x - a1.x, a2.y - a1.y) || 1;
      const d1 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const m0 = { x: (a1.x + a2.x) / 2, y: (a1.y + a2.y) / 2 }, m1 = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const k1 = Math.max(K_MIN, Math.min(K_MAX, cur.start.k * (d1 / d0)));
      cur.moved = true;
      t.current = { k: k1, x: m1.x - (m0.x - cur.start.x) * (k1 / cur.start.k), y: m1.y - (m0.y - cur.start.y) * (k1 / cur.start.k) };
    }
    apply();
  };
  const onWheel = (e: React.WheelEvent) => {
    const p = local(e);
    zoomBy(Math.exp(-e.deltaY * 0.002), p.x, p.y);
  };

  const tap = (e: { clientX: number; clientY: number }) => {
    const svg = worldRef.current?.querySelector("svg.dt-base") as SVGSVGElement | null;
    const ctm = svg?.getScreenCTM();
    if (!svg || !ctm) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
    let best: string | null = null;
    let bestD = Infinity;
    const reach = 28 / t.current.k; // ~28 px of finger, in tree units
    for (const [id, n] of Object.entries(data.nodes)) {
      const d = Math.hypot(n.x - p.x, n.y - p.y);
      if (d < bestD && n.k !== "Ascendancy_Start") { bestD = d; best = id; }
    }
    onSel(best && bestD <= Math.max(reach, 80) ? best : null);
  };

  const svgHTML = useMemo(() => data.svg.replace("<svg ", '<svg class="dt-base" '), [data.svg]);
  const px = (n: number) => n / k; // screen pixels in tree units
  return (
    <div className="dt-canvas" ref={viewRef} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onWheel={onWheel}>
      <div className="dt-world" ref={worldRef}>
        <style dangerouslySetInnerHTML={{ __html: style }} />
        <div id={STYLE_ID} dangerouslySetInnerHTML={{ __html: svgHTML }} />
        <svg className="dt-over" width={vb.w} height={vb.h} viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}>
          {numbered.map((id, i) => {
            const n = data.nodes[id];
            if (!n) return null;
            return (
              <g key={id} transform={`translate(${n.x} ${n.y})`}>
                <circle r={95} className="num" />
                <text dy={38} className="num">{i + 1}</text>
              </g>
            );
          })}
          {hl?.ids.map((id) => data.nodes[id] && (
            <circle key={`hl${id}`} cx={data.nodes[id].x} cy={data.nodes[id].y} r={Math.max(130, px(26))} strokeWidth={Math.max(24, px(5))} className="hl" />
          ))}
          {sel && data.nodes[sel] && <circle cx={data.nodes[sel].x} cy={data.nodes[sel].y} r={Math.max(150, px(32))} strokeWidth={Math.max(30, px(4))} className="sel" />}
        </svg>
      </div>
      <div className="dt-zoom">
        <button onClick={() => zoomBy(1.6)} aria-label="Zoom in">+</button>
        <button onClick={() => zoomBy(1 / 1.6)} aria-label="Zoom out">−</button>
        <button onClick={() => (hl?.ids.length ? show(hl.ids, 500, 0.12, 0.4, true) : fit(true))} aria-label="Fit">⌖</button>
      </div>
      {hl && <div className="dt-hl">{hl.label}</div>}
    </div>
  );
}

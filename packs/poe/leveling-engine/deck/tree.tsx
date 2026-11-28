// The tree frame (../../tree.html): the Character tab's passive tree (DeckTree.tsx), full size.
// The pack (character.js) sends {deckpad: 'tree', guide: [{name, version, url}], mine: {name, version, url} | null}
// whenever either changes; the frame answers {deckpad: 'ready'} once it listens.

import "@el/index.css";
import "./deck.css";
import "./tree.css";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { DeckTree, type TreeLink } from "./DeckTree";

const parentWindow = window.parent;
let push: (m: { guide: TreeLink[]; mine: TreeLink | null }) => void = () => {};
let pending: { guide: TreeLink[]; mine: TreeLink | null } | null = null;

window.addEventListener("message", (e) => {
  if (e.source !== parentWindow) return;
  const m = e.data ?? {};
  if (m.deckpad !== "tree") return;
  const v = { guide: Array.isArray(m.guide) ? m.guide : [], mine: m.mine ?? null };
  pending = v;
  push(v);
});

const PICK = "deckpad-tree-pick";

function App() {
  const [trees, setTrees] = useState<{ guide: TreeLink[]; mine: TreeLink | null }>(pending ?? { guide: [], mine: null });
  const key = trees.guide.map((g) => g.url).join("|");
  const [pick, setPick] = useState<number | null>(null);
  useEffect(() => {
    push = setTrees;
    if (pending) setTrees(pending);
  }, []);
  // A tree picked by hand stays picked for that guide.
  useEffect(() => {
    const saved = JSON.parse(localStorage.getItem(PICK) ?? "null");
    setPick(saved?.key === key ? saved.pick : null);
  }, [key]);
  if (!trees.guide.length && !trees.mine)
    return <div className="dt-empty"><b>No tree yet</b><span>Pick your character or a build with Builds…</span></div>;
  return (
    <DeckTree
      guide={trees.guide}
      mine={trees.mine}
      pick={pick}
      onPick={(p) => {
        setPick(p);
        localStorage.setItem(PICK, JSON.stringify({ key, pick: p }));
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(<App />);
parentWindow.postMessage({ deckpad: "ready" }, "*");

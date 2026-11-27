// The leveling frame (../../leveling.html): exile-leveling's state with the Deck layout (Deck.tsx).
// The pack (../../leveling.js) talks to it with postMessage:
//   {deckpad: 'log', lines}       the game's log lines (the route follows "Generating level … area")
//   {deckpad: 'level', level}     the character's level, from the log
//   {deckpad: 'pob', code}        a leveling build (a PoB code): exile-leveling's own import
//   {deckpad: 'reset'}            start the route over
//   {deckpad: 'zone', id, game}   the area you're in (its Exile-UI layouts show)
// and the frame answers {deckpad: 'paste', text} when exile-leveling copies a search string, so the pack
// can paste it into the game's search box on the PC, and {deckpad: 'build', ...} after an import.

import "@el/index.css";
import "./deck.css";
import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { getDefaultStore } from "jotai";
import { RESET } from "jotai/utils";
import { useEffect, useState } from "react";
import { ToastContainer } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import { pobAtom } from "@el/state/pob";
import { buildDataSelector } from "@el/state/build-data";
import { Deck } from "./Deck";
import { logLines } from "./auto-progress";

const store = getDefaultStore();
const parentWindow = window.parent;

// exile-leveling copies search strings to the clipboard: on the Deck, they go to the game instead.
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    writeText: async (text: string) => {
      parentWindow.postMessage({ deckpad: "paste", text: String(text) }, "*");
    },
  },
});

let setLevel: (n: number | null) => void = () => {};
let setZone: (z: { id: string | null; game: string }) => void = () => {};

window.addEventListener("message", (e) => {
  if (e.source !== parentWindow) return;
  const m = e.data ?? {};
  if (m.deckpad === "log" && Array.isArray(m.lines)) logLines(m.lines);
  else if (m.deckpad === "level") setLevel(typeof m.level === "number" ? m.level : null);
  else if (m.deckpad === "zone") setZone({ id: typeof m.id === "string" ? m.id : null, game: m.game === "poe2" ? "poe2" : "poe1" });
  else if (m.deckpad === "pob" && typeof m.code === "string") {
    if (store.get(pobAtom) !== m.code) store.set(pobAtom, m.code); // a new build starts the route over
    const b = store.get(buildDataSelector);
    parentWindow.postMessage({ deckpad: "build", characterClass: b.characterClass, bandit: b.bandit }, "*");
  } else if (m.deckpad === "reset") store.set(pobAtom, RESET);
});

function App() {
  const [level, set] = useState<number | null>(null);
  const [zone, setZ] = useState<{ id: string | null; game: string }>({ id: null, game: "poe1" });
  useEffect(() => {
    setLevel = set;
    setZone = setZ;
  }, []);
  return (
    <HashRouter>
      <Deck level={level} zone={zone.id} game={zone.game} />
      <ToastContainer position="bottom-left" autoClose={1500} closeOnClick theme="dark" pauseOnFocusLoss={false} pauseOnHover={false} />
    </HashRouter>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
parentWindow.postMessage({ deckpad: "ready" }, "*");

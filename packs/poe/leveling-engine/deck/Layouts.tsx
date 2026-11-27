// Exile-UI's Act-Decoder on the Deck: the current area's layouts (its images, its rules, synced into
// ../../exileui/ by exileui-sync.mjs). First the possible starts, as the minimap shows them near the
// entrance: tap the one you see, and its full layout follows (in parts for long areas). Its instruction
// cards come along. Rotate and flip, like Exile-UI, for areas the game mirrors or turns.

import { useEffect, useState } from "react";

export interface Area {
  starts: { id: string; file: string }[];
  parts: Record<string, string[]>;
  notes: string[];
  partNotes: string[];
}

export function Layouts({ area, base }: { area: Area; base: string }) {
  const [choice, setChoice] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const [flip, setFlip] = useState(false);
  useEffect(() => {
    // A single start without parts is the whole layout already.
    setChoice(area.starts.length === 1 && !area.parts[area.starts[0].id] ? area.starts[0].id : null);
    setTurn(0);
    setFlip(false);
  }, [area]);

  const style = { transform: `rotate(${turn}deg) scaleX(${flip ? -1 : 1})` };
  const img = (file: string, extra = "") => <img className={`lo-img ${extra}`} src={`${base}${encodeURIComponent(file)}`} style={extra.includes("note") ? undefined : style} alt="" />;

  const picked = choice !== null;
  const files = picked ? (area.parts[choice!] ?? [area.starts.find((s) => s.id === choice)!.file]) : [];
  return (
    <div className="lo">
      <div className="lo-bar">
        <span>{picked ? "Layout" : "Which start matches your minimap?"}</span>
        <button onClick={() => setTurn((turn + 90) % 360)}>⟳ Turn</button>
        <button aria-pressed={flip} onClick={() => setFlip(!flip)}>⇋ Flip</button>
        {picked && area.starts.length > 1 && <button onClick={() => setChoice(null)}>All starts</button>}
      </div>
      {!picked ? (
        <div className={`lo-grid n${Math.min(area.starts.length + area.notes.length, 9)}`}>
          {area.notes.map((n) => <div key={n} className="lo-cell note">{img(n, "note")}</div>)}
          {area.starts.map((s) => (
            <button key={s.id} className="lo-cell" onClick={() => setChoice(s.id)}>
              {img(s.file)}
            </button>
          ))}
        </div>
      ) : (
        <div className={`lo-grid parts n${files.length + area.partNotes.length}`}>
          {area.partNotes.map((n) => <div key={n} className="lo-cell note">{img(n, "note")}</div>)}
          {files.map((f) => <div key={f} className="lo-cell">{img(f)}</div>)}
        </div>
      )}
    </div>
  );
}

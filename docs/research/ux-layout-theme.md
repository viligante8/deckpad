# Layout, theme and settings for the game packs (research, 2026-11-28)

A design study for the PoE packs on the Deck's 1280×800 touchscreen, held in both hands (thumbs) or set down.
Workspaces, the theme, Settings and hold-to-control were built from it (see DEVELOPMENT.md, 2026-11-28);
this keeps the reasoning and what's left.

## Facts that drive the design
- Moving an iframe in the DOM reloads it: views are placed over panes, never moved. QtWebEngine 6.11 is
  Chromium 140 (container queries, `moveBefore()`, view transitions available).
- The two native web views (`screen.qml`'s browser and panel) paint over all HTML, modals included: hide them
  while a sheet or the layout editor is open.
- Context switching existed in one place (a map jumped to Session); now the workspaces follow zone kinds.
- Linux: `host/sys_other.go` has no clipboard, key press, foreground check or install; detection by exe name
  fails under Proton (the exe is Wine's preloader).

## Grouping
Views (today's tools) inside workspaces (activities). Rail: Leveling, Mapping, Trade, Build, Stash, Lookup, then
Settings and the link status. New tools become views. A Start/setup view replaces the workspaces until setup passes
(not built yet).

## Layout approach (built)
Fixed split templates, a view per pane, snap ratios (⅓ ½ ⅗ ⅔, a 150 px bottom strip), switching by tap or game
context. Rejected: gridstack.js (MIT, touch since v6, but panes shrink below use and it re-renders the DOM),
dockview (IDE docking), golden-layout (touch dropped in 2.x), react-grid-layout (React). Prior art: CarPlay and
Android Auto fixed splits, Stream Deck Smart Profiles (auto by app, off while editing), iPad Split View ratios,
Home Assistant's explicit edit mode.

Views declare a minimum size: APT needs a column, the tree ≥ 560×400, gear ≥ 700 wide; map-info and zone
layouts fit a quarter; Session, Wealth and Live go down to a strip. **Still to do: size variants for Character,
Economy, Tools, Web, Wealth (only Session and Live have them), and size-aware views inside frames.**

Editing: tap the current workspace → Edit; templates, divider pills, "Change view" (views that don't fit greyed
with the reason, picking one that's in another pane swaps), "Use when" chips, Cancel/Done. Auto switching only on
a zone change, never within the hold after a touch, while a sheet is open or editing; a pin holds the workspace.

## Visual direction (built: "glass cockpit")
Why the old look read as generated: gold for everything (56 uses), 10 radii, 29 font sizes, cards in cards,
`system-ui` (different on Mac and Deck), tracked uppercase labels, emoji icons, chatty empty states, a muted text
colour that failed contrast. The direction: graphite and bone; colour is meaning (cyan selected, magenta the
guide/route/goal, green live, amber caution, red alert); hairline rules instead of cards; square panes with 2 px
gutters; small caps for labels; money in bold ink. Options not taken: "Ledger" (warm serif, rust accent) and
"Console hardware" (one orange accent). Barlow (OFL) or Atkinson Hyperlegible Next (OFL) as an A/B at arm's
length on the Deck is still worth doing. Tokens are in `packs/poe/theme.css`.

**Still to do:** the remaining boxed cards (Wealth total and goal, chips), DeckPad's own screen page (Status,
Inputs, Keys) in the same theme, the goal/meter in magenta.

## Settings
Exists today, spread out: the daemon (`/var/lib/deckpad/settings.json`: ble, ble_hosts, macros, macro_profile,
bridge_when, nav_button), the screen page toggles (bridge, Steam Input source, gyro, USB gadget, Bluetooth, pair),
CLI flags, the hub's flags and files (`~/.deckpad/ggg.json`, token, rate-limit state, ninja cache, pairing), and
the pack store (build-, account-, pob-source- with Config overrides, league-, apt-config, live-, searches-,
guide-settings-, guide-progress-, maps-, mapinfo-ranks-, wiki-recent-, wealth-settings, layouts-, prefs-).
Hard-coded and worth exposing: gear refresh at 45 s / 60 s, text size and density.

Proposed structure (partly built): DeckPad-wide — Setup & connection (host, link, pairing, detection test),
Controller (what L4/L5/R4/R5 do), Screen (text size, density, clock, rotation, haptics), Browser, Keys; per game —
Game & account (one league for APT, Economy and Wealth), Workspaces, Build, Trade, Leveling, Session & maps, Stash,
Data (export/import, clear caches). Controls: a toggle is the whole row with On/Off written out, ≤4 choices a
segmented control, numbers with steppers, destructive actions tap-twice.

## A second user (Linux desktop, Steam Deck, no Moonlight)
Start checklist (not built): controller link → hub reachable or install command → where the game runs → game and
log found (test) → R4 copy test → account (optional) → GGG sign-in only where available → starting workspaces.
Nothing should assume a Mac, Moonlight, Windows or a PoE version.

## npm
Keep the pack as plain ES modules with no bundler; vendor fonts and icons; hand-written layout code; no layout
library (revisit gridstack only for a free grid).

## Open questions (some answered)
- Six activity workspaces instead of nine tools: **yes** (owner). Auto switching: **yes**. Cockpit look, gold
  dropped: **yes**.
- When the current workspace has no Item pane, should R4/R5 take over the screen or open a half sheet? (now: they
  go to Trade with a Back button)
- Layouts per game (now) or shared; export/import so a friend starts from the owner's layouts?

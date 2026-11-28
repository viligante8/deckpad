# Game packs

A pack turns the Deck's screen into a companion for one game. When the game starts, the Deck
switches to that game's pack; when you copy an item, a pack can price it; while you play, it can
read the game's log. A pack is one folder: share it as a zip or a git repository.

```
packs/poe/
  pack.json      what the game is and what the pack needs
  index.html     the screen the Deck shows (1280×800, touch)
  *.js, *.css    the rest of the page, plain ES modules: no build step
```

## How it fits together

```
 gaming PC                     Mac                              Steam Deck
 deckhost (agent)  ── LAN ──▶  deckhost hub   ── USB cable ──▶  DeckPad screen
  · which game runs             · loads packs                     · shows the pack's page
  · tails its log               · serves their pages              · full screen, touch
  · copied item text            · fetches declared sites
```

- The **agent** runs where the game runs (`deckhost.exe` on Windows; the hub has one built in for games on
  the Mac). It runs no pack code: it follows what `pack.json` declares, and finds the hub by itself
  (and works only for a hub with its pairing code: `deckhost pair`).
- The **hub** runs on the Mac the Deck is plugged into. It serves pack pages to the Deck and fetches the web
  sites a pack lists, because the Deck has no internet of its own.
- The **page** is the pack's code. It runs on the Deck, sandboxed, and talks to the world only through the SDK.

## pack.json

```json
{
  "id": "poe",
  "name": "Path of Exile",
  "version": "0.1.0",
  "description": "One line for people deciding whether to install it.",
  "detect": [
    {"process": "PathOfExile*.exe", "path": "*/Path of Exile/*", "variant": "poe1"},
    {"process": "Path of Exile", "os": "darwin", "variant": "poe1"}
  ],
  "tail": ["%EXE_DIR%/logs/Client.txt"],
  "clipboard": {"match": "^(Item Class|Rarity): "},
  "buttons": {"R4": "price"},
  "press": ["ctrl+c"],
  "paste": false,
  "files": {"pob": {"dirs": ["%USERPROFILE%/Documents/Path of Building/Builds"], "ext": [".xml"]}},
  "services": ["pob"],
  "network": ["poe.ninja", "pathofexile.com"],
  "bookmarks": [{"name": "Wiki", "url": "https://www.poewiki.net/"}]
}
```

| Field | What it does |
|---|---|
| `id` | 1-32 lowercase letters, digits, `-`, `_`. The URL is `/packs/<id>/`. |
| `detect` | Rules, first match wins. `process`: glob on the executable's name; `path`: glob on its full path (`*` matches across folders); `os`: `windows`, `darwin` or `linux`; `variant`: handed to the page (e.g. `poe2`). Matching ignores case. With several matches, the window in front wins. |
| `tail` | Log files to follow, first existing one wins. `%EXE_DIR%` is the game's folder, `%HOME%` and `~/` the user's home, `%NAME%` any environment variable. |
| `clipboard` | `match`: only text matching this regexp is sent, and only while the game is in front. Leave it out and the pack never sees the clipboard. `anywhere`: text matching this (anchored with `^`) is sent whatever is in front, from the PC or the Mac, like a build link copied in a browser; keep it narrow. |
| `buttons` | Deck buttons the pack takes while it's on screen, each with an action name: the page gets `deck.on('button')` and the game doesn't see the button. Back grips (`L4`, `R4`, `L5`, `R5`) are the usual choice; `STEAM` and `QAM` can't be taken. |
| `press` | Key chords the page may press on the gaming PC with `deck.press()`, like `ctrl+c`: modifiers `ctrl`, `shift`, `alt`, then one key. Only while the game is in front. |
| `paste` | `true` lets the page put text on the PC's clipboard and press chords from `press` with `deck.paste()` (the clipboard is restored after), like Awakened PoE Trade's stash search. Only while the game is in front. |
| `files` | Folders on the gaming PC the page may list and read, by name: `dirs` are candidates (first existing wins; `%USERPROFILE%`, `%HOME%`, `~/` and other variables, not `%EXE_DIR%`), `ext` the extensions allowed. Read only, nothing outside the folder, game running or not. |
| `services` | Hub services the page uses. `pob`: Path of Building's own calculations on the Mac (import a character, load a build, compare an item). `ggg`: Path of Exile's API with your own sign-in (GET `/api/packs/<id>/ggg/api/<path>` for profile, characters, stash; the hub holds the token). `wealth`: stash snapshots priced with Exilence CE's code, kept in the pack's store (`wealth-latest`, `wealth-history-<league>`), with `deck.on('wealth')` news; needs `ggg`. |
| `network` | Hosts the page may fetch, subdomains included. Nothing else is reachable. |
| `bookmarks` | Sites the Deck's browser view lists on its Sites page: `{"name", "url", "note"}`. The browser view opens any site (through the Mac over the cable); pages the pack itself `fetch`es are still limited to `network`. |

## The SDK

```js
import { deck } from '/sdk/deckpad.js';

deck.on('game', (g) => { /* {running, variant, foreground, host} */ });
deck.on('lines', (lines, { reset }) => {
  // reset: these lines are the recent history (up to ~512 KB of the log); rebuild your state from them.
  // Otherwise they're new lines, in order.
});
deck.on('clipboard', (text, { replay }) => { /* replay: the last copy, sent when the page loads */ });
deck.on('button', (action, { button }) => { /* a button from "buttons" was pressed */ });

const r = await deck.fetch('https://poe.ninja/...');      // like fetch(), hosts from "network" only
await deck.store.set('league', 'Covens');                 // small JSON values kept on the Mac
await deck.store.get('league');                           // null if unset
await deck.press('ctrl+c');                               // the agent presses it on the PC; throws why not
await deck.paste('"Ventor\'s"', ['ctrl+f', 'ctrl+v', 'enter']);  // text via the PC's clipboard ("paste": true)
await deck.keys('{ctrl+d}');                              // type through DeckPad's USB keyboard (on the Mac)
```

Files and services are plain HTTP on the hub, next to the page:

```js
await fetch('/api/packs/poe/files/pob');                  // {files: [{path, size, mtime, host}]}, newest first
await fetch('/api/packs/poe/files/pob/3.30/My build.xml'); // the file's text
await fetch('/api/packs/poe/pob/import?game=poe1', {method: 'POST', body: JSON.stringify({account, character})});
// pob commands: import, load ({xml} or {code}: a code or a pobb.in/maxroll/poe.ninja link), select
// ({spec, skillSet, itemSet, mainSocketGroup}), sheet, compare ({text}: a copied item), decode ({code})
```

## Designing for the Deck

- **1280×800, touch, arm's length.** The Deck's 7" panel is ~216 px per inch, so the ~1 cm touch target
  research and platform guides agree on (Apple 44 pt, Material 48 dp, Parhi et al. 9.2 mm) is ~80 px here.
  Rows of 64 px or more with the whole row as the target, buttons 52–64 px, 6–8 px between them, text 18 px+.
- **No hover, no cursor.** Game Mode turns touches into mouse clicks: hide the cursor (`cursor: none`), give
  every control a pressed state, and never hide anything behind hover. There's no keyboard either: use
  steppers, chips and pads, not text fields.
- **Thumbs.** You hold the Deck by its grips: the left and right edges and the bottom are easy, the top
  middle is not. Primary actions bottom right, navigation on the left.
- **No scrolling.** Game Mode delivers touches as mouse clicks, so a drag doesn't scroll. Fit the screen,
  and page long lists with buttons.
- **Glanceable.** You look at it between fights. Show the one number that matters biggest, and switch
  views by yourself when something happens (the PoE pack jumps to Item when you copy one).

## Building one

```bash
./dist/deckhost hub --packs ./packs --pack mygame       # always show mygame on the Deck
./dist/deckhost hub --sim mygame=/path/to/sample.log    # pretend the game runs, tail this file
open http://127.0.0.1:8766/packs/mygame/                # the page works in a desktop browser too
curl -X POST 127.0.0.1:8766/api/packs/mygame/clipboard --data-binary @item.txt   # pretend a copy
```

The PoE pack's Awakened PoE Trade build has checks that run in a browser, served by the hub
(`packs/poe/tests/apt-smoke.html`, `apt-ui.html`); `tools/snapshot.swift` renders any page headless.

Pages are read from disk on every request: edit and reload. A page may load another bundled pack's files by
their absolute path (`/packs/poe/app.js`): the Path of Exile 2 pack is the PoE pack's code with a different
`globalThis.DECKPAD_POE` set before it loads (see `packs/poe/shared.js`). Packs in `~/.deckpad/packs` override the
bundled ones with the same id.

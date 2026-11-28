// Path of Exile's Client.txt -> a play session: where you are, map runs, deaths, levels, and what each map
// had in it. Pure functions over log lines, so the same code rebuilds a session from the history and keeps
// it current line by line. Works for PoE 1 and PoE 2 (same log format).
//
// What a map had in it follows Exile-UI's map tracker (exileui/mapping.json, from exileui-sync.mjs): the
// league NPCs' lines in the log (the game writes them there with "output all dialogue to chat" on) and its
// side areas (a vaal area, a lab trial…), which belong to the map you're running rather than ending it.

const LINE = /^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d) \d+ \S+ \[\w+ Client \d+\] (.*)$/;
const GENERATING = /^Generating level (\d+) area "([^"]+)"(?: with seed (\d+))?/;
const ENTERED = /^: You have entered (.+?)\.?$/;
const SLAIN = /^: (\S+) has been slain\.$/;
const LEVEL_UP = /^: (\S+) \(([^)]+)\) is now level (\d+)$/;

let tracking = { dialogue: {}, sideAreas: {}, skipAreas: [], killed: null };

// Exile-UI's map tracking definitions for this game (exileui/mapping.json).
export function configure(mapping, variant = 'poe1') {
  const g = mapping?.[variant === 'poe2' ? 'poe2' : 'poe1'] ?? {};
  const killed = mapping?.killed ? new RegExp(mapping.killed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('#', '([\\d,. ]+)')) : null;
  tracking = { dialogue: g.dialogue ?? {}, sideAreas: g.sideAreas ?? {}, skipAreas: g.skipAreas ?? [], killed };
}

function sideArea(id) {
  const low = id.toLowerCase();
  for (const [name, part] of Object.entries(tracking.sideAreas)) if (low.includes(part.toLowerCase())) return name;
  return null;
}

export function newSession() {
  return {
    start: null,        // ms, the first line of this game session
    now: null,          // ms, the newest line
    character: null, cls: null, level: null,
    zone: null,         // {name, id, level, kind, seed, since}
    pending: null,      // the "Generating level" before "You have entered"
    run: null,          // the map run in progress (also between portals, while in hideout)
    kills: null,        // {count, at}: the last /kills answer (typed by you)
    runs: [],           // finished runs, oldest first
    deaths: [],         // {at, zone}
    levels: [],         // {level, at}
  };
}

// What kind of area an internal area id is.
export function areaKind(id, name = '') {
  if (/^hideout/i.test(id) || /hideout$/i.test(name)) return 'hideout';
  if (/town/i.test(id)) return 'town';
  if (/^map/i.test(id)) return 'map';
  if (/^\d+_\d+/.test(id) || /^g\d+_/i.test(id)) return 'campaign';
  return 'area';
}

// Map tier from the area level: PoE 1 maps are 68 (T1) to 83 (T16); PoE 2 waystones 65 (T1) up.
export function tierOf(level, variant = 'poe1') {
  const base = variant === 'poe2' ? 64 : 67;
  const t = level - base;
  return t >= 1 && t <= 17 ? t : null;
}

export function parseTime(line) {
  const m = LINE.exec(line);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, msg] = m;
  return { at: new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime(), msg };
}

function closeSegment(run, at) {
  if (run.inside !== null) {
    run.time += Math.max(0, at - run.inside);
    run.inside = null;
  }
}

function finishRun(s, at) {
  if (!s.run) return;
  closeSegment(s.run, at);
  s.run.end = at;
  s.runs.push(s.run);
  if (s.runs.length > 500) s.runs.shift();
  s.run = null;
}

// Feed one log line. Returns the kind of event it was (or null), so the UI can react.
export function feed(s, line) {
  if (line.includes('***** LOG FILE OPENING *****')) {
    // The game started: a new session. (No timestamp on this line; the next one sets start.)
    finishRun(s, s.now ?? 0);
    Object.assign(s, newSession());
    return 'restart';
  }
  const p = parseTime(line);
  if (!p) return null;
  const { at, msg } = p;
  s.now = at;
  s.start ??= at;

  let m;
  if ((m = GENERATING.exec(msg))) {
    s.pending = { level: +m[1], id: m[2], seed: m[3] ?? null };
    return null;
  }
  if ((m = ENTERED.exec(msg))) {
    const name = m[1];
    const area = s.pending ?? { level: null, id: '', seed: null };
    s.pending = null;
    const kind = areaKind(area.id, name);
    const from = s.zone?.kind ?? null;
    s.zone = { name, id: area.id, level: area.level, kind, seed: area.seed, since: at };
    const side = s.run ? sideArea(area.id) : null; // (a vaal side area's id starts with "Map" too)
    if (side) {
      // Part of the map (Exile-UI's side areas): its time counts, and it's content.
      s.zone.kind = 'map';
      s.zone.side = side;
      closeSegment(s.run, at);
      s.run.inside = at;
      if (!s.run.content.includes(side)) s.run.content.push(side);
    } else if (kind === 'map') {
      const same = s.run && s.run.id === area.id && s.run.seed === area.seed && area.seed !== null;
      if (!same) {
        finishRun(s, at);
        s.run = { name, id: area.id, level: area.level, seed: area.seed, start: at, end: null, time: 0, inside: at, deaths: 0, portals: 1, content: [], kills: null,
          killsStart: s.kills && s.kills.at >= (s.leftMap ?? 0) ? s.kills.count : null };
      } else {
        s.run.inside = at;
        if (from === 'hideout' || from === 'town') s.run.portals += 1; // back through a portal (Exile-UI counts these)
      }
    } else if (s.run) {
      closeSegment(s.run, at);
      s.leftMap = at; // a /kills answer from now on is the count before the next map
      // A campaign zone or another town means the map is over; hideout and town trips aren't.
      if (kind === 'campaign' || kind === 'area') finishRun(s, at);
    }
    return 'zone';
  }
  if ((m = SLAIN.exec(msg))) {
    if (s.character && m[1] !== s.character) return null;
    s.deaths.push({ at, zone: s.zone?.name ?? null });
    if (s.run && s.zone?.kind === 'map') s.run.deaths += 1;
    return 'death';
  }
  if (tracking.killed && (m = tracking.killed.exec(msg))) {
    // The /kills answer (a running total): like Exile-UI, a map's kills are the total after it (in the
    // hideout or town) minus the total before it (the last answer before the map started).
    const count = Number(m[1].replace(/[,. ]/g, ''));
    if (s.run && (s.zone?.kind === 'hideout' || s.zone?.kind === 'town') && s.run.killsStart !== null) s.run.kills = count - s.run.killsStart;
    else if (s.run && s.zone?.kind === 'map' && s.run.killsStart === null) s.run.killsStart = count;
    s.kills = { count, at };
    return 'kills';
  }
  // A league NPC talking while you're in a map (not in that league's own instances).
  if (s.run && s.zone?.kind === 'map' && !tracking.skipAreas.some((a) => s.zone.id.toLowerCase().includes(a))) {
    for (const [name, ids] of Object.entries(tracking.dialogue)) {
      if (s.run.content.includes(name) || s.zone.id.toLowerCase().includes(name)) continue;
      if (ids.some((id) => msg.includes(id))) {
        s.run.content.push(name);
        return 'content';
      }
    }
  }
  if ((m = LEVEL_UP.exec(msg))) {
    s.character = m[1];
    s.cls = m[2];
    s.level = +m[3];
    s.levels.push({ level: s.level, at });
    return 'level';
  }
  return null;
}

// Numbers for the screen, at time `now` (ms, in the log's clock).
export function stats(s, now) {
  const runs = s.runs;
  const current = s.run ? s.run.time + (s.run.inside !== null ? Math.max(0, now - s.run.inside) : 0) : 0;
  const done = runs.length + (s.run ? 1 : 0);
  const mapTime = runs.reduce((t, r) => t + r.time, 0) + current;
  const elapsed = s.start ? Math.max(0, now - s.start) : 0;
  const recent = runs.slice(-10);
  return {
    elapsed,
    maps: done,
    mapTime,
    avgMap: runs.length ? runs.reduce((t, r) => t + r.time, 0) / runs.length : null,
    avgRecent: recent.length ? recent.reduce((t, r) => t + r.time, 0) / recent.length : null,
    perHour: elapsed > 10 * 60_000 ? done / (elapsed / 3_600_000) : null,
    deaths: s.deaths.length,
    runTime: current,
    inZone: s.zone ? Math.max(0, now - s.zone.since) : 0,
  };
}

export function clock(ms) {
  if (ms === null || ms === undefined) return '–';
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

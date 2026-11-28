// The regex engine: poe.re's own logic (veiset/poe.re, AGPL-3.0), nothing of ours but this list of what the
// Deck's Regex tool uses. Built from your checkout of poe.re by build.mjs into ../regexui/engine.js (gitignored).
// This folder is AGPL-3.0, as poe.re is (LICENSE here); the rest of DeckPad is MIT.

import {loadGeneratedData} from "@shared/generatedData";
import {loadMapMods} from "@poe/utils/loadData";
import {defaultSettings} from "@poe/utils/SavedSettings";
import type {FlaskSettings, MapSettings} from "@poe/utils/SavedSettings";
import {generateMapModRegex} from "@poe/pages/maps/OptimizedMapOutput";
import {mapRewardText} from "@poe/pages/maps/MapRewards";
import {flaskPrefix, flaskSuffix} from "@poe/generated/GeneratedFlaskMods";
import {generateFlaskOutput, minItemLevel} from "@poe/utils/FlaskOuput";

let found: ReturnType<typeof loadGeneratedData> | null = null;
const flaskMods = flaskPrefix.concat(flaskSuffix);

/** Map mods (the current patch's, from data.poe.re through the hub) and the map regex for settings. */
export async function maps() {
  await (found ??= loadGeneratedData("poe1"));
  const data = await loadMapMods("ENGLISH");
  return {
    tokens: data.tokens,
    defaults: structuredClone(defaultSettings.map) as MapSettings,
    generate: (s: MapSettings) => generateMapModRegex(s, data, "ENGLISH"),
    rewardText: mapRewardText,
  };
}

/** Flask mods (built into poe.re) and the flask regex for settings. */
export function flasks() {
  return {
    prefix: flaskPrefix,
    suffix: flaskSuffix,
    defaults: structuredClone(defaultSettings.flask) as FlaskSettings,
    generate: (s: FlaskSettings) => generateFlaskOutput(flaskMods, s),
    minLevel: (s: FlaskSettings) => minItemLevel(flaskMods, s),
  };
}

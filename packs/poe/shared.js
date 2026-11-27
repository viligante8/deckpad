// What the PoE pack's modules share with the PoE 2 pack (packs/poe2 loads them from here): where the
// Exile-UI data is, and the page's settings. The PoE 2 page sets globalThis.DECKPAD_POE before loading
// app.js: {game: 'poe2', apt: URL of its Exiled Exchange 2 frame, leveling: 'guide', tools: [...views]}.

export const EUI = new URL('./exileui/', import.meta.url).href;   // Exile-UI's data (exileui-sync.mjs)
export const HERE = new URL('./', import.meta.url).href;          // this pack's folder
export const PACK = globalThis.DECKPAD_POE ?? {};

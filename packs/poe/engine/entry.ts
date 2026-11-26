// What the PoE pack uses from Awakened PoE Trade, unchanged: its parser, data, filters and presets, trade
// and bulk searches with their rate limiter, poe.ninja prices and trends, leagues, price prediction, map
// check and config. Built into ../apt/apt.js by build.mjs.

export { setHost } from './shims/IPC'
export { MainProcess, Host } from '@/web/background/IPC'

export * as data from '@/assets/data'
export * as parser from '@/parser'
export { parseClipboard, ItemRarity, ItemInfluence, ItemCategory } from '@/parser'
export * as meta from '@/parser/meta'
export * as modifiers from '@/parser/modifiers'
export * as q20 from '@/parser/calc-q20'

export { AppConfig, initConfig, updateConfig, defaultConfig, poeWebApi } from '@/web/Config'
export { useLeagues, PERMANENT_SC } from '@/web/background/Leagues'
export { usePoeninja, displayRounding } from '@/web/background/Prices'

export * as filterTypes from '@/web/price-check/filters/interfaces'
export { createFilters } from '@/web/price-check/filters/create-item-filters'
export { createPresets } from '@/web/price-check/filters/create-presets'
export { initUiModFilters, createExactStatFilters } from '@/web/price-check/filters/create-stat-filters'
export * as filterUtil from '@/web/price-check/filters/util'

export * as trade from '@/web/price-check/trade/pathofexile-trade'
export * as bulk from '@/web/price-check/trade/pathofexile-bulk'
export * as tradeCommon from '@/web/price-check/trade/common'
export { RateLimiter } from '@/web/price-check/trade/RateLimiter'
export * as poeprices from '@/web/price-check/price-prediction/poeprices'
export * as trends from '@/web/price-check/trends/getDetailsId'

export * as mapCheck from '@/web/map-check/common'
export * as mapStats from '@/web/map-check/prepare-map-stats'

// Vue's reactivity, which APT's state (config, leagues, prices, rate limiters) is built on.
export { watch, watchEffect, computed, toRaw, isRef, unref } from 'vue'

// ---- the UI: APT's widgets on a page, started like its main.ts -------------------------------------

import { createApp } from 'vue'
import * as I18n from '@/web/i18n'
import * as Data from '@/assets/data'
import { initConfig as _initConfig, AppConfig as _AppConfig } from '@/web/Config'
import { Host as _Host, MainProcess as _MainProcess } from '@/web/background/IPC'
import '@/web/App.vue' // its global styles: Tailwind, Font Awesome, APT's fonts
import DeckHost from './DeckHost.vue'
import './deck.css'

export async function mount (el: Element) {
  await _initConfig()
  const i18n = await I18n.init(_AppConfig().language)
  await Data.init(_AppConfig().language)
  await _Host.init()
  return createApp(DeckHost).use(i18n).mount(el)
}

// What APT's main process sends when its price-check (or item-check) hotkey copied an item.
export function itemText (clipboard: string, target: 'price-check' | 'item-check' = 'price-check') {
  _MainProcess.selfDispatch({
    name: 'MAIN->CLIENT::item-text',
    payload: { target, clipboard, position: { x: 1, y: 1 }, focusOverlay: false }
  } as never)
}

// New lines of the game's log (Client.txt), as APT's main process forwards them.
export function gameLog (lines: string[]) {
  _MainProcess.selfDispatch({ name: 'MAIN->CLIENT::game-log', payload: { lines } } as never)
}

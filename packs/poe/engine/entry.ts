// What the PoE pack uses from Awakened PoE Trade, unchanged: its parser, data, filters and presets, trade
// and bulk searches with their rate limiter, poe.ninja prices and trends, leagues, price prediction, map
// check and config. Built into ../apt/apt.js by build.mjs.

// First, as the apps' own main.ts does: their modules import each other in a cycle (Exiled Exchange 2's
// help/tips.ts reads an enum from Config.ts while loading), and this order is the one that resolves it.
import '@/web/App.vue' // also its global styles: Tailwind, Font Awesome, the app's fonts

export { setHost } from './shims/IPC'
export { MainProcess, Host } from '@/web/background/IPC'

export * as data from '@/assets/data'
export * as parser from '@/parser'
export * as meta from '@/parser/meta'
export * as modifiers from '@/parser/modifiers'
export * as q20 from '@/parser/calc-q20'

// Modules as namespaces, and the names the tests and pages use taken from them: Exiled Exchange 2 (the PoE 2
// fork, built from this same file) renamed or dropped some, and a missing name mustn't break its build.
import * as Parser from '@/parser'
import * as Config from '@/web/Config'
import * as Leagues from '@/web/background/Leagues'
import * as Prices from '@/web/background/Prices'
import * as ItemFilters from '@/web/price-check/filters/create-item-filters'
import * as Presets from '@/web/price-check/filters/create-presets'
import * as StatFilters from '@/web/price-check/filters/create-stat-filters'
import * as Limiter from '@/web/price-check/trade/RateLimiter'
const pick = (m: object, name: string) => (m as Record<string, any>)[name]
export const parseClipboard = pick(Parser, 'parseClipboard')
export const ItemRarity = pick(Parser, 'ItemRarity')
export const ItemInfluence = pick(Parser, 'ItemInfluence')
export const ItemCategory = pick(Parser, 'ItemCategory')
export const AppConfig = pick(Config, 'AppConfig')
export const initConfig = pick(Config, 'initConfig')
export const updateConfig = pick(Config, 'updateConfig')
export const defaultConfig = pick(Config, 'defaultConfig')
export const poeWebApi = pick(Config, 'poeWebApi')
export const useLeagues = pick(Leagues, 'useLeagues')
export const PERMANENT_SC = pick(Leagues, 'PERMANENT_SC')
export const usePoeninja = pick(Prices, 'usePoeninja')
export const displayRounding = pick(Prices, 'displayRounding')
export const createFilters = pick(ItemFilters, 'createFilters')
export const createPresets = pick(Presets, 'createPresets')
export const initUiModFilters = pick(StatFilters, 'initUiModFilters')
export const createExactStatFilters = pick(StatFilters, 'createExactStatFilters')
export const RateLimiter = pick(Limiter, 'RateLimiter')

export * as filterTypes from '@/web/price-check/filters/interfaces'
export * as filterUtil from '@/web/price-check/filters/util'

export * as trade from '@/web/price-check/trade/pathofexile-trade'
export * as bulk from '@/web/price-check/trade/pathofexile-bulk'
export * as tradeCommon from '@/web/price-check/trade/common'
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
const _initConfig = initConfig
const _AppConfig = AppConfig
import { Host as _Host, MainProcess as _MainProcess } from '@/web/background/IPC'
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

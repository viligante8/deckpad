<!-- Stands in for Awakened PoE Trade's OverlayWindow.vue on the Deck: provides the same widget manager
     ('wm') over APT's own config, and renders APT's widgets (price check, item check, settings) from its
     registry. No game overlay, so no panel offsets, click-through or focus juggling. -->
<script lang="ts">
import { defineComponent, provide, computed, shallowRef, watch } from 'vue'
import { AppConfig, saveConfig, pushHostConfig } from '@/web/Config'
import { registry } from '@/web/overlay/widget-registry'
import type { WidgetManager, Widget } from '@/web/overlay/interfaces'
import { usePoeninja } from '@/web/background/Prices'
import { useLeagues } from '@/web/background/Leagues'
import { Host } from '@/web/background/IPC'
import * as clientLog from '@/web/client-log/client-log'

const SHOWN = ['price-check', 'item-check', 'settings']

export default defineComponent({
  setup () {
    // What OverlayWindow.vue starts: poe.ninja prices, the trade leagues, the game log reader.
    usePoeninja()
    useLeagues().load()
    // APT exports handleLine; Exiled Exchange 2 keeps it in useClientLog() (its leveling tracker reads it too).
    const cl = clientLog as Record<string, any>
    const handleLine: (line: string) => void = cl.handleLine ?? cl.useClientLog().handleLine
    Host.onEvent('MAIN->CLIENT::game-log', (e) => {
      for (const line of e.lines) handleLine(line)
    })
    Host.onEvent('MAIN->CLIENT::config-changed', () => {
      const settings = widgets.value.find(w => w.wmType === 'settings')
      if (settings) hide(settings.wmId)
    })
    pushHostConfig()

    const widgets = computed(() => AppConfig().widgets)
    const find = (wmId: number) => widgets.value.find(w => w.wmId === wmId)

    function show (wmId: number) {
      for (const w of widgets.value) {
        if (w.wmId !== wmId && w.wmZorder === 'exclusive') w.wmWants = 'hide'
      }
      find(wmId)!.wmWants = 'show'
    }
    function hide (wmId: number) {
      const w = find(wmId)
      if (w) w.wmWants = 'hide'
      if (w?.wmType === 'settings') saveConfig()
    }
    function setFlag (wmId: number, flag: Widget['wmFlags'][number], state: boolean) {
      const w = find(wmId)!
      const has = w.wmFlags.includes(flag)
      if (!state && has) { w.wmFlags = w.wmFlags.filter(f => f !== flag); return true }
      if (state && !has) { w.wmFlags.push(flag); return true }
      return false
    }

    provide<WidgetManager>('wm', {
      poePanelWidth: computed(() => 0),
      size: shallowRef({ width: window.innerWidth, height: window.innerHeight }),
      active: shallowRef(true),
      widgets,
      show,
      hide,
      remove: () => {},
      bringToTop: () => {},
      create: () => {},
      setFlag
    })

    // Like the overlay: one exclusive widget at a time; the one shown last wins.
    let lastShown: number[] = []
    watch(() => widgets.value.filter(w => w.wmZorder === 'exclusive' && w.wmWants === 'show').map(w => w.wmId), (now) => {
      const fresh = now.filter(id => !lastShown.includes(id))
      if (fresh.length && now.length > 1) {
        for (const w of widgets.value) if (w.wmZorder === 'exclusive' && w.wmWants === 'show' && !fresh.includes(w.wmId)) w.wmWants = 'hide'
      }
      lastShown = now
    }, { deep: false })

    const visible = computed(() => widgets.value.filter(w => SHOWN.includes(w.wmType)))
    return { visible, component: (type: string) => registry.getWidgetComponent(type) }
  }
})
</script>

<template>
  <div class="deck-host">
    <template v-for="w of visible" :key="w.wmId">
      <component :is="component(w.wmType)" v-show="w.wmWants === 'show'" :config="w" :id="`widget-${w.wmType}`" />
    </template>
  </div>
</template>

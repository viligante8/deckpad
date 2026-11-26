// Stands in for Awakened PoE Trade's renderer/src/web/background/IPC.ts, the one module that talks to
// its Electron main process. Same API; the PoE pack provides the host side with setHost():
//   proxy(url, init)   web requests (APT passes "www.pathofexile.com/api/..."), through the DeckPad hub
//   getConfig()        APT's config JSON, or null for its defaults
//   sendEvent(event)   APT's events to its main process (config saves and so on)

import { shallowRef } from 'vue'
import type { IpcEvent, IpcEventPayload, UpdateInfo } from '@ipc/types'

export interface HostSide {
  proxy: (url: string, init?: RequestInit) => Promise<Response>
  getConfig?: () => Promise<string | null>
  sendEvent?: (event: IpcEvent) => void
}

let host: HostSide | null = null

export function setHost (h: HostSide) {
  host = h
}

class HostTransport {
  private evBus = new EventTarget()
  logs = shallowRef('')
  version = shallowRef('0.0.00000')
  updateInfo = shallowRef<UpdateInfo>({ state: 'initial' } as UpdateInfo)

  async init () {}

  selfDispatch (event: IpcEvent) {
    this.evBus.dispatchEvent(new CustomEvent(event.name, { detail: event.payload }))
  }

  sendEvent (event: IpcEvent) {
    host?.sendEvent?.(event)
  }

  onEvent<Name extends IpcEvent['name']> (
    name: Name,
    cb: (payload: IpcEventPayload<Name>) => void
  ): AbortController {
    const controller = new AbortController()
    this.evBus.addEventListener(name, (e) => {
      cb((e as CustomEvent<IpcEventPayload<Name>>).detail)
    }, { signal: controller.signal })
    return controller
  }

  async getConfig (): Promise<string | null> {
    return await (host?.getConfig?.() ?? Promise.resolve(null))
  }

  async importFile (_file: File): Promise<string> {
    throw new Error('not available on the Deck')
  }

  proxy: typeof window['fetch'] = async (url, init) => {
    if (!host) throw new Error('Awakened PoE Trade engine: setHost() first')
    return await host.proxy(String(url), init)
  }

  get isElectron () {
    return false
  }
}

export const MainProcess = new HostTransport()
export const Host = MainProcess

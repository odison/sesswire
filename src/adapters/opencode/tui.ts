import { Plugin } from '@opencode/plugin/tui'
import { createEffect } from 'solid-js'
import { createWindow } from './window.js'

export default Plugin.define({ id: 'sesswire', setup(context) {
  const window = createWindow(context)
  createEffect(window.update)
  void window.refresh()
  const timer = setInterval(window.refresh, 2000)
  return () => {
    clearInterval(timer)
    return window.close()
  }
} })

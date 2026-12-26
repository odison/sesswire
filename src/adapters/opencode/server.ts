import { Plugin } from '@opencode/plugin'
import { attachServer } from './service.js'

export default Plugin.define({ id: 'sesswire', setup: context => attachServer(context) })

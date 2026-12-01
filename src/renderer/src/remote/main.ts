import { createApp } from 'vue'
import { initializeAppTheme } from '@/theme'
import '@/theme/themes.less'
import './remote.css'
import PhoneRemote from './PhoneRemote.vue'

initializeAppTheme(() => {})
createApp(PhoneRemote).mount('#remote-app')

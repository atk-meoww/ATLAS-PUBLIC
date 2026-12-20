import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopRendererConfig } from './electron-security';

const IPC_GET_CONFIG_CHANNEL = 'atlas:get-config';

function readConfigFromMain(): DesktopRendererConfig {
  const raw = ipcRenderer.sendSync(IPC_GET_CONFIG_CHANNEL) as DesktopRendererConfig | null;
  if (
    !raw ||
    typeof raw.apiBaseUrl !== 'string' ||
    typeof raw.agentBaseUrl !== 'string' ||
    typeof raw.webUrl !== 'string'
  ) {
    throw new Error('ATLAS Desktop configuration is unavailable in this frame');
  }

  return Object.freeze({
    apiBaseUrl: raw.apiBaseUrl,
    agentBaseUrl: raw.agentBaseUrl,
    webUrl: raw.webUrl,
  });
}

contextBridge.exposeInMainWorld(
  'atlasDesktop',
  Object.freeze({
    getConfig: (): DesktopRendererConfig => readConfigFromMain(),
  }),
);

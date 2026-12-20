import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, session } from 'electron';
import {
  DEFAULT_ELECTRON_WEB_PREFERENCES,
  isAllowedNavigationUrl,
  mergeFrameCspResponseHeaders,
  resolveElectronConfigFromEnv,
  type DesktopRendererConfig,
  type ValidatedElectronRuntimeConfig,
} from './electron-security';

const IPC_GET_CONFIG_CHANNEL = 'atlas:get-config';
const ERR_ABORTED = -3;

let mainWindow: BrowserWindow | null = null;

function createMainWindow(
  runtimeConfig: ValidatedElectronRuntimeConfig,
  fallbackHtmlPath: string,
  fallbackFileUrl: string,
): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'ATLAS',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: DEFAULT_ELECTRON_WEB_PREFERENCES.contextIsolation,
      nodeIntegration: DEFAULT_ELECTRON_WEB_PREFERENCES.nodeIntegration,
      sandbox: DEFAULT_ELECTRON_WEB_PREFERENCES.sandbox,
      webSecurity: DEFAULT_ELECTRON_WEB_PREFERENCES.webSecurity,
      allowRunningInsecureContent: DEFAULT_ELECTRON_WEB_PREFERENCES.allowRunningInsecureContent,
      webviewTag: DEFAULT_ELECTRON_WEB_PREFERENCES.webviewTag,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  win.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isAllowedNavigationUrl(navigationUrl, runtimeConfig.webOrigin, fallbackFileUrl)) {
      event.preventDefault();
    }
  });

  win.webContents.on('will-redirect', (event, navigationUrl) => {
    if (!isAllowedNavigationUrl(navigationUrl, runtimeConfig.webOrigin, fallbackFileUrl)) {
      event.preventDefault();
    }
  });

  win.webContents.on(
    'did-fail-load',
    (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame && errorCode !== ERR_ABORTED && validatedURL !== fallbackFileUrl) {
        void win.loadFile(fallbackHtmlPath);
      }
    },
  );

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  void win.loadURL(runtimeConfig.webUrl).catch(() => {
    if (!win.isDestroyed()) {
      void win.loadFile(fallbackHtmlPath);
    }
  });

  return win;
}

function registerSessionSecurityHandlers(runtimeConfig: ValidatedElectronRuntimeConfig): void {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });

  session.defaultSession.webRequest.onHeadersReceived(
    {
      urls: ['http://*/*', 'https://*/*', 'file://*/*'],
      types: ['mainFrame', 'subFrame'],
    },
    (details, callback) => {
      callback({
        responseHeaders: mergeFrameCspResponseHeaders(
          details.url,
          details.responseHeaders,
          runtimeConfig,
        ),
      });
    },
  );
}

async function bootstrapElectron(): Promise<void> {
  const runtimeConfig = resolveElectronConfigFromEnv(process.env);
  const fallbackHtmlPath = path.resolve(__dirname, '../dist-shell/index.html');
  const fallbackFileUrl = pathToFileURL(fallbackHtmlPath).href;
  const rendererConfig: DesktopRendererConfig = Object.freeze({
    apiBaseUrl: runtimeConfig.apiUrl,
    agentBaseUrl: runtimeConfig.agentUrl,
    webUrl: runtimeConfig.webUrl,
  });

  ipcMain.on(IPC_GET_CONFIG_CHANNEL, (event) => {
    const senderUrl = event.senderFrame?.url ?? '';
    if (!isAllowedNavigationUrl(senderUrl, runtimeConfig.webOrigin, fallbackFileUrl)) {
      event.returnValue = null;
      return;
    }
    event.returnValue = rendererConfig;
  });

  await app.whenReady();
  registerSessionSecurityHandlers(runtimeConfig);

  mainWindow = createMainWindow(runtimeConfig, fallbackHtmlPath, fallbackFileUrl);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow(runtimeConfig, fallbackHtmlPath, fallbackFileUrl);
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

void bootstrapElectron();

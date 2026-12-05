import { app } from "electron";
import updater from "electron-updater";

/**
 * Updates are announced by updates/latest.yml on the main branch, which points at the installer in a GitHub release. A newer version is downloaded in the background, and installed only when
 * the person presses the button, never by itself.
 */
const EVERY_MS = 60 * 60 * 1000;

export function createUpdates(onReady: () => void) {
  let ready: string | null = null;
  if (app.isPackaged) { // run from source, there is nothing to replace
    const { autoUpdater } = updater;
    autoUpdater.disableDifferentialDownload = true; // releases carry no blockmap
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.on("update-downloaded", ({ version }) => {
      ready = version;
      onReady();
    });
    autoUpdater.on("error", () => {}); // offline, or no update file: tried again later
    const check = () => void autoUpdater.checkForUpdates().catch(() => {});
    void app.whenReady().then(check);
    setInterval(check, EVERY_MS).unref();
  }
  return {
    /** The version waiting to be installed, if one has downloaded. */
    ready: () => ready,
    /** Closes the app, installs without any installer windows and opens it again. */
    install: () => updater.autoUpdater.quitAndInstall(true, true),
  };
}

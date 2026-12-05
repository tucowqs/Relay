import { app } from "electron";
import updater from "electron-updater";

/**
 * Updates from the project's GitHub releases. A newer version is downloaded in the background, and installed only when
 * the person presses the button, never by itself.
 */
const EVERY_MS = 60 * 60 * 1000;

export function createUpdates(onReady: () => void) {
  let ready: string | null = null;
  if (app.isPackaged) { // run from source, there is nothing to replace
    const { autoUpdater } = updater;
    // stable.yml, not latest.yml: that one is kept for the development builds (see build/update-feeds.mjs).
    autoUpdater.channel = "stable";
    autoUpdater.allowDowngrade = false; // setting the channel turns it on
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.on("update-downloaded", ({ version }) => {
      ready = version;
      onReady();
    });
    autoUpdater.on("error", () => {}); // offline, or a release without update files: tried again later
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

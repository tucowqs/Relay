const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("hub", {
  call: (action, arg) => ipcRenderer.invoke("hub", action, arg),
  onChange: (fn) => ipcRenderer.on("changed", () => fn()),
});

/* eslint-disable */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electron", {
  selectDirectory: () => ipcRenderer.invoke("select-directory"),
  checkSystemPermissions: () => ipcRenderer.invoke("check-system-permissions"),
  requestFolderAccess: (folderName) => ipcRenderer.invoke("request-folder-access", folderName),
  openPrivacySettings: (pane) => ipcRenderer.invoke("open-privacy-settings", pane),
  revealInFinder: (targetPath) => ipcRenderer.invoke("reveal-in-finder", targetPath),
  setWindowTitle: (title) => ipcRenderer.invoke("set-window-title", title),
  getSystemTheme: () => ipcRenderer.invoke("get-system-theme"),
  showMessageBox: (options) => ipcRenderer.invoke("show-message-box", options),
  showContextMenu: (items) => ipcRenderer.invoke("show-context-menu", items),
  updateDockMenu: (recentWorkspaces) => ipcRenderer.invoke("update-dock-menu", recentWorkspaces),
  onSystemThemeUpdated: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on("system-theme-updated", handler);
    return () => {
      ipcRenderer.removeListener("system-theme-updated", handler);
    };
  },
  onMenuAction: (callback) => {
    const handler = (_event, action, payload) => callback(action, payload);
    ipcRenderer.on("menu-action", handler);
    return () => {
      ipcRenderer.removeListener("menu-action", handler);
    };
  },
});

const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('embed', {
  rect: r => ipcRenderer.send('rect', r),
  pointer: p => ipcRenderer.send('pointer', p),
});

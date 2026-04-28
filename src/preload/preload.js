const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // Window controls
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  close:    () => ipcRenderer.send('window-close'),

  // Members
  getMembers:   ()         => ipcRenderer.invoke('db:getMembers'),
  addMember:    (data)     => ipcRenderer.invoke('db:addMember', data),
  updateMember: (id, data) => ipcRenderer.invoke('db:updateMember', id, data),
  deleteMember: (id)       => ipcRenderer.invoke('db:deleteMember', id),

  // Logsheet / Invoices
  getInvoices:   ()     => ipcRenderer.invoke('db:getInvoices'),
  addInvoice:    (data) => ipcRenderer.invoke('db:addInvoice', data),
  markPaid:      (id)   => ipcRenderer.invoke('db:markPaid', id),
  deleteInvoice: (id)   => ipcRenderer.invoke('db:deleteInvoice', id),

  // Products
  getProducts:   ()         => ipcRenderer.invoke('db:getProducts'),
  addProduct:    (data)     => ipcRenderer.invoke('db:addProduct', data),
  updateProduct: (id, data) => ipcRenderer.invoke('db:updateProduct', id, data),
  deleteProduct: (id)       => ipcRenderer.invoke('db:deleteProduct', id),

  // Sales
  getSales: ()     => ipcRenderer.invoke('db:getSales'),
  addSale:  (data) => ipcRenderer.invoke('db:addSale', data),

  // Reports
  getStats:       ()      => ipcRenderer.invoke('db:getStats'),
  getRevenueData: (range) => ipcRenderer.invoke('db:getRevenueData', range),
});

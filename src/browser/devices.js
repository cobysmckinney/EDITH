// Pages in Wingman's browser get no devices: no Bluetooth, USB, serial or HID
// device is chosen for them or granted. Nobody is asked, because the browser
// has no way to ask the user which device (Electron would otherwise pick the
// first Bluetooth device it finds, without asking). Independent of Electron.

// browserSession: the browser's own session. No device a page asks for is granted.
export function refuseDevicePermissions(browserSession) {
  browserSession.setDevicePermissionHandler(() => false);
}

// contents: a tab's webContents. A page's Bluetooth device request is
// cancelled (an empty device id) instead of answered with the first device;
// onRefused() is told each time.
export function refuseBluetoothChoice(contents, onRefused = () => {}) {
  contents.on("select-bluetooth-device", (event, _devices, choose) => {
    event.preventDefault();
    choose("");
    onRefused();
  });
}

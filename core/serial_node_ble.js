(function () {

/*
  In order to allow a connection with the DBus daemon, you have to set up right permissions.

  Create the file `/etc/dbus-1/system.d/node-ble.conf` with the following content (customize with userid)

<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-BUS Bus Configuration 1.0//EN"
  "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <policy user="%userid%">
   <allow own="org.bluez"/>
    <allow send_destination="org.bluez"/>
    <allow send_interface="org.bluez.GattCharacteristic1"/>
    <allow send_interface="org.bluez.GattDescriptor1"/>
    <allow send_interface="org.freedesktop.DBus.ObjectManager"/>
    <allow send_interface="org.freedesktop.DBus.Properties"/>
  </policy>
</busconfig>

  */

  if (typeof process === 'undefined') return;
  if (require("os").platform() != "linux") {
    console.log("serial_node_ble: Not running Linux - disabling Bluetooth DBUS support");
    return;
  }

  const NORDIC_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
  const NORDIC_TX = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
  const NORDIC_RX = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
  const NORDIC_TX_MAX_LENGTH = 20;
  const SCAN_STOP_TIMEOUT = 5000;

  var adapter = undefined;
  var errored = false;

  var bluetooth;

  var txInProgress = false;
  var scanStopTimeout = undefined;


  function init() {
    Espruino.Core.Config.add("BLUETOOTH_LOW_ENERGY_DBUS", {
      section: "Communications",
      subSection: "Connections",
      name: "Connect over Bluetooth LE via 'node-ble'",
      descriptionHTML: 'Allow connection to Espruino via BLE with the Nordic UART implementation',
      type: "boolean",
      defaultValue: true
    });
  }

  async function getAdapter() {
    if (adapter)
      return adapter;

    try {
      var {createBluetooth} = require('node-ble');
      var BT = createBluetooth();
      bluetooth = BT.bluetooth;
      process.on('exit', () => BT.destroy());
    } catch (e) {
      console.log("serial_node_ble: module couldn't be loaded, no node.js Bluetooth Low Energy\n", e);
      errored = true;
    }

    adapter = await bluetooth.defaultAdapter();
    if (Espruino.Config.WEB_BLUETOOTH || Espruino.Config.BLUETOOTH_LOW_ENERGY) {
      // Everything has already initialised, so we must disable
      // web bluetooth this way instead
      console.log("serial_node_ble: Disable other bluetooth plugins as we have Node-ble instead");
      Espruino.Config.WEB_BLUETOOTH = false;
      Espruino.Config.BLUETOOTH_LOW_ENERGY = false;
    }

    return adapter;
  }

  async function scanDevices(adapter) {


    if (scanStopTimeout === undefined) {
      console.log("serial_node_ble: Start Scanning...");
      await adapter.startDiscovery();
    } else clearTimeout(scanStopTimeout);
    scanStopTimeout = setTimeout(function() {
      console.log("serial_node_ble: Stop Scanning...");
      scanStopTimeout = undefined;
      adapter.stopDiscovery();
    }, SCAN_STOP_TIMEOUT);

    var devices = await adapter.devices();
    var reportedDevices = [];

    for (const address of devices) {
      var d;
      try {
        d = await adapter.getDevice(address);
        // UUIDs may be missing if BlueZ hasn't seen any services yet
        var uuids = await d.helper.prop('UUIDs').catch(() => []);
        var name = await d.getAlias().catch(() => '');
        if (uuids.includes(NORDIC_SERVICE) || Espruino.Core.Utils.isRecognisedBluetoothDevice(name))
          reportedDevices.push({ path: address, type: "bluetooth", description: name });
      } catch (e) {
        // device went away between devices() and getDevice() - ignore it
        console.log("serial_node_ble: skipping device "+address+": "+e);
      }
      // reading props subscribes this (throwaway) Device object to DBus property change
      // signals - unsubscribe, or every scan leaks a listener per device
      if (d) d.helper.removeListeners();
    }

    return reportedDevices;
  }

  var getPorts = function (callback) {
    console.log("Getting ports");
    if (errored || !Espruino.Config.BLUETOOTH_LOW_ENERGY_DBUS) {
      console.log("serial_node_ble: getPorts - disabled");
      callback([], true);
      return;
    }

    getAdapter().then((adapter) =>
    scanDevices(adapter)).then((devices) =>
      callback(devices, false)
    ).catch((err) => {
      console.error("serial_node_ble", "error on scanDevices", err)
      callback([], true)
    })
  };

  /* The current connection (or connection attempt), or undefined. Each openSerial makes a new
  object, so events that arrive late from an older connection's node-ble objects can be told
  apart and ignored.

  node-ble makes new Device/GattCharacteristic objects on every getDevice/getCharacteristic, so
  listeners have to be removed from the objects of the connection that's ending - removing them
  from the next connection's (new, empty) objects does nothing, and the old ones then keep
  delivering every notification (duplicating received data) and disconnect event. */
  var connection;

  /// Remove our listeners from a connection's node-ble objects and forget it
  function detach(conn) {
    if (conn.rx) {
      conn.rx.removeAllListeners('valuechanged');
      conn.rx.helper.removeListeners(); // the DBus signal subscription startNotifications made
    }
    if (conn.device) {
      conn.device.removeAllListeners('disconnect');
      conn.device.helper.removeListeners(); // the DBus signal subscription connect() made
    }
    if (connection === conn) {
      connection = undefined;
      txInProgress = false;
    }
  }

  /// The connection has gone (or failed while opening): tell serial.js, once
  function connectionLost(conn) {
    if (connection !== conn) return; // already handled, or an older connection
    detach(conn);
    if (conn.opened) conn.disconnectCallback();
    else conn.finishOpen(); // failed while opening
  }

  var closeSerial = function () {
    var conn = connection;
    if (!conn) return;
    if (!conn.device) return connectionLost(conn);
    // Device.disconnect() unsubscribes from DBus signals as soon as the call returns, so
    // the 'disconnect' event often never arrives: report the disconnect ourselves
    conn.device.disconnect().catch((e) => {
      console.error("BT> ERROR disconnecting: " + e);
    }).then(() => connectionLost(conn));
  };

  var openSerial = function (serialPort, openCallback, receiveCallback, disconnectCallback) {
    if (connection) {
      console.error("BT> open called while already connected/connecting - forgetting old connection");
      detach(connection);
    }
    var conn = connection = { opened: false, disconnectCallback: disconnectCallback };
    var callbackCalled = false;
    conn.finishOpen = function (ok) { // call openCallback exactly once
      if (callbackCalled) return;
      callbackCalled = true;
      if (ok) {
        conn.opened = true;
        openCallback(true);
      } else openCallback();
    };
    // stop if closeSerial/openSerial was called while we were opening this connection
    var checkCurrent = function () {
      if (connection !== conn) throw new Error("connection closed while opening");
    };
    txInProgress = false;

    console.log("BT> Connecting");

    adapter.getDevice(serialPort).then((d) => {
      checkCurrent();
      conn.device = d;
      d.on('disconnect', function () {
        console.log("BT> Disconnected");
        connectionLost(conn);
      });
      return d.connect().catch((e) => {
        console.error("BT> ERROR Connecting");
        conn.notConnected = true;
        throw e; // skip the rest of the chain
      });

    }).then(() => {
      checkCurrent();
      return conn.device.gatt();

    }).then((g) => {
      checkCurrent();
      return g.getPrimaryService(NORDIC_SERVICE);

    }).then((sv) => {
      checkCurrent();
      conn.service = sv;
      return sv.getCharacteristic(NORDIC_TX);

    }).then((tx) => {
      checkCurrent();
      conn.tx = tx;
      return conn.service.getCharacteristic(NORDIC_RX);

    }).then((rx) => {
      checkCurrent();
      conn.rx = rx;
      rx.on('valuechanged', (data) => {
        if (connection === conn) receiveCallback(new Uint8Array(data).buffer);
      });
      return rx.isNotifying();

    }).then((n) => {
      checkCurrent();
      if (n)
        console.error("Another process is connected to this device, problems may occur.");
      return conn.rx.startNotifications();

    }).then(() => {
      checkCurrent();
    }).then(() => {
      console.log("BT> Connected");
      // not inside the chain's error handler, so if openCallback throws it can't be
      // called a second time
      conn.finishOpen(true);
    }, (e) => {
      if (connection !== conn) return; // closed while opening - closeSerial/openSerial dealt with it
      console.error("BT> ERROR connecting/getting services/characteristics: " + e);
      var d = conn.device;
      detach(conn);
      if (d && !conn.notConnected)
        d.disconnect().catch((e) => console.error("BT> ERROR disconnecting: " + e));
      conn.finishOpen();
    });
  };

  /** Throttled serial write */
  var writeSerial = function (data, callback) {
    var conn = connection;
    if (!conn || !conn.opened) {
      // serial.js has cleared its queue already, but don't leave the caller waiting forever
      console.error("BT> write while not connected");
      return callback();
    }

    if (data.length>NORDIC_TX_MAX_LENGTH) {
      console.error("BT> TX length >"+NORDIC_TX_MAX_LENGTH);
      return callback();
    }
    if (txInProgress) {
      console.error("BT> already sending!");
      return callback();
    }

    console.log("BT> send "+JSON.stringify(data));
    txInProgress = true;
    conn.tx.writeValue(Espruino.Core.Utils.stringToBuffer(data), {type:'command'}).then(() => {
      if (connection !== conn) return; // closed meanwhile
      txInProgress = false;
      // outside .catch, so an exception from callback isn't treated as a send error
      callback();
    }, (e) => {
      console.error("BT> SEND ERROR " + e);
      if (connection === conn) closeSerial();
    });
  };

  // ----------------------------------------------------------

  Espruino.Core.Serial.devices.push({
    "name" : "Node-ble Bluetooth LE",
    "init": init,
    "getPorts": getPorts,
    "open": openSerial,
    "write": writeSerial,
    "close": closeSerial,
    "maxWriteLength" : NORDIC_TX_MAX_LENGTH,
  });
})();

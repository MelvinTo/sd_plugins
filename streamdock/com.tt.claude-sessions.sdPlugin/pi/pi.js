/* Property-inspector glue: registration + settings load/save.
   The Stream Dock app calls connectElgatoStreamDeckSocket() on this page. */

let piWebsocket = null;
let piUuid = null;
let piSettings = {};
let onSettings = null; // page sets this to receive settings

function connectElgatoStreamDeckSocket(inPort, inUUID, inRegisterEvent, inInfo, inActionInfo) {
  piUuid = inUUID;
  try {
    const actionInfo = JSON.parse(inActionInfo || "{}");
    piSettings = (actionInfo.payload && actionInfo.payload.settings) || {};
  } catch {
    piSettings = {};
  }

  piWebsocket = new WebSocket("ws://127.0.0.1:" + inPort);
  piWebsocket.onopen = () => {
    piWebsocket.send(JSON.stringify({ event: inRegisterEvent, uuid: inUUID }));
    if (onSettings) onSettings(piSettings);
  };
  piWebsocket.onmessage = (evt) => {
    let msg;
    try {
      msg = JSON.parse(evt.data);
    } catch {
      return;
    }
    if (msg.event === "didReceiveSettings") {
      piSettings = (msg.payload && msg.payload.settings) || {};
      if (onSettings) onSettings(piSettings);
    }
  };
}

function saveSettings(patch) {
  piSettings = Object.assign({}, piSettings, patch);
  if (piWebsocket && piWebsocket.readyState === 1) {
    piWebsocket.send(JSON.stringify({ event: "setSettings", context: piUuid, payload: piSettings }));
  }
}

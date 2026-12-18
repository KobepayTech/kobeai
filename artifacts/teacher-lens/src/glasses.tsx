import { useEffect, useRef, useState } from "react";
import { benchmarkCapture, type SessionReport } from "../../../glasses/src/k9/CaptureScheduler";
import {
  NativeAdapter,
  NativeTransport,
  type NativeGlasses,
  type NativeHost,
  type NativeReply,
} from "../../../glasses/src/adapters/native/NativeAdapter";

declare global {
  interface Window {
    KobeNative?: NativeHost & {
      onmessage?: (event: MessageEvent<string>) => void;
    };
  }
}
let transport: NativeTransport | null = null;
let active: NativeGlasses | null = null;
function native(): NativeTransport | null {
  if (!window.KobeNative) return null;
  if (!transport) {
    transport = new NativeTransport(window.KobeNative);
    window.KobeNative.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data) as NativeReply & {
          event?: string;
          reason?: string;
        };
        if (message.event === "disconnected")
          active?.connectionLost(message.reason ?? "Connection lost");
        else if (message.event === "reconnected")
          window.dispatchEvent(new Event("kobe-native-reconnected"));
        else transport?.receive(message);
      } catch {
        /* malformed native message is ignored */
      }
    };
  }
  return transport;
}

/** Returns null only when the wearer explicitly chose the phone camera. */
export async function captureGlasses(): Promise<Blob | null> {
  if (!active) return null;
  const bytes = await active.camera.capture();
  return new Blob([new Uint8Array(bytes)], { type: "image/jpeg" });
}
/**
 * Exam Mode's proof of concept, run on the glasses actually in the room.
 *
 * A vendor command that returns "photo taken" says nothing about the image
 * being on the phone — capture and transfer are separate operations, and the
 * second one is slow and variable. So before anyone is promised a cadence,
 * this takes N photographs through the real path and reports what arrived:
 * how many, how fast, and the shortest interval the hardware actually held.
 *
 * Returns null when no glasses are connected, rather than inventing a number.
 */
export async function benchmarkGlasses(shots = 10): Promise<SessionReport | null> {
  if (!active || active.state !== "connected") return null;
  return benchmarkCapture(active, shots);
}

export function speakThroughGlasses(text: string): boolean {
  const bridge = native();
  if (!bridge) return false;
  // Rokid speaks through its own SDK TTS; the phone's engine is the fallback
  // when no glasses are connected. Errors are visible rather than discarded.
  const speech =
    active?.state === "connected"
      ? active.speaker.speak(text)
      : bridge.request("phone.speak", { text });
  void speech
    .catch(() => bridge.request("phone.speak", { text }))
    .catch((error) => {
      window.dispatchEvent(
        new CustomEvent("kobe-glasses-error", { detail: String(error) }),
      );
    });
  if (active?.state === "connected")
    void active
      .getCapabilities()
      .then((caps) => {
        if (caps.display) return active?.display.text(text.slice(0, 250));
        return undefined;
      })
      .catch(() => undefined);
  return true;
}


/** Device permission and selection stay in the browser's Bluetooth picker. */
type MoYoungGattCharacteristic = EventTarget & {
  value?: DataView;
  startNotifications(): Promise<unknown>;
  stopNotifications(): Promise<unknown>;
  writeValueWithoutResponse(bytes: Uint8Array<ArrayBuffer>): Promise<unknown>;
};
type WindowsGlassesService = {
  getCharacteristic(uuid: string): Promise<MoYoungGattCharacteristic>;
};
type WindowsGlassesServer = {
  getPrimaryService(uuid: string): Promise<WindowsGlassesService>;
};
type WindowsGlassesDevice = EventTarget & {
  name?: string;
  gatt?: {
    connected: boolean;
    connect(): Promise<WindowsGlassesServer>;
    disconnect(): void;
  };
};
type WindowsBluetooth = {
  requestDevice(options: {
    filters: Array<{ namePrefix: string } | { services: string[] }>;
    optionalServices: string[];
  }): Promise<WindowsGlassesDevice>;
};

// Publicly documented identifiers for two HeyCyan-compatible BLE families.
// A name match only makes a device discoverable: require an actual service.
const HEYCYAN_SERVICES = [
  "de5bf728-d711-4e47-af26-65e3012a5dc7",
  "7905fff0-b5ce-4e99-a40f-4b1e122d00d0",
];
// Physical V03 Pro firmware MOY-A253-0.1.2 replied on FE10 to a read-only FE11 query.
const moYoungUuid = (short: string) => `0000${short}-0000-1000-8000-00805f9b34fb`;
const MOYOUNG_SERVICE = moYoungUuid("fea8");
const MOYOUNG_VERSION_QUERY = [0x4d, 0x59, 4, 0, 1, 0, 8, 0, 24, 0] as const;

async function identifyMoYoung(service: WindowsGlassesService): Promise<string> {
  const [notify, write] = await Promise.all([
    service.getCharacteristic(moYoungUuid("fe10")),
    service.getCharacteristic(moYoungUuid("fe11")),
  ]);
  let pending: number[] = [];
  let listener: EventListener | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = new Promise<string | null>((resolve) => {
      timer = setTimeout(() => resolve(null), 7000);
      listener = () => {
        const value = notify.value;
        if (!value || value.byteLength > 518) return;
        if (pending.length + value.byteLength > 1036) pending = [];
        pending.push(...new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
        while (pending.length >= 6) {
          const length = pending[2] + pending[3] * 256;
          if (pending[0] !== 0x4d || pending[1] !== 0x59 || length > 512) {
            pending = [];
            return;
          }
          if (pending.length < length + 6) return;
          const frame = pending.splice(0, length + 6);
          if (frame[4] !== 1 || frame[5] !== 0) continue;
          const payload = frame.slice(6);
          // Proto2: version kind may be omitted if zero; field 2 is the firmware.
          const start = payload[0] === 8 && payload[1] === 0 ? 2 : 0;
          const size = payload[start + 1];
          if (payload[start] !== 18 || !size || size > 78 || start + 2 + size > payload.length) continue;
          const label = String.fromCharCode(...payload.slice(start + 2, start + 2 + size));
          if (/^MOY-[A-Za-z0-9.-]{3,70}$/.test(label)) resolve(label);
        }
      };
      notify.addEventListener("characteristicvaluechanged", listener);
    });
    await notify.startNotifications();
    await write.writeValueWithoutResponse(new Uint8Array(MOYOUNG_VERSION_QUERY));
    const firmware = await response;
    if (!firmware) throw new Error("The MoYoung glasses did not answer. Wake them and disconnect them from your phone.");
    return firmware;
  } finally {
    if (timer) clearTimeout(timer);
    if (listener) notify.removeEventListener("characteristicvaluechanged", listener);
    void notify.stopNotifications().catch(() => {});
  }
}
const HEYCYAN_NAMES = ["HeyCyan", "Hey Cyan", "W610", "W630", "W640", "W660", "M02S", "A02S", "AG08", "V03"];

export function isWindowsGlassesClient() {
  return !window.KobeNative && /Windows/i.test(navigator.userAgent);
}

function WindowsGlassesControl() {
  const bt = (navigator as Navigator & { bluetooth?: WindowsBluetooth }).bluetooth;
  const current = useRef<WindowsGlassesDevice | null>(null);
  const dispose = useRef<(() => void) | null>(null);
  const generation = useRef(0);
  const busy = useRef(false);
  const [working, setWorking] = useState(false);
  const [connected, setConnected] = useState(false);
  const [found, setFound] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [status, setStatus] = useState("Turn on your glasses, then search for them.");

  useEffect(() => () => {
    generation.current++;
    dispose.current?.();
  }, []);

  async function search() {
    if (!bt || busy.current || current.current) return;
    const attempt = ++generation.current;
    const stillCurrent = () => attempt === generation.current;
    busy.current = true;
    setWorking(true);
    setFound(false);
    setStatus("Choose your glasses in the Bluetooth picker.");
    try {
      const chosen = await bt.requestDevice({
        filters: [
          ...HEYCYAN_NAMES.map((namePrefix) => ({ namePrefix })),
          ...HEYCYAN_SERVICES.map((uuid) => ({ services: [uuid] })),
        ],
        optionalServices: [...HEYCYAN_SERVICES, MOYOUNG_SERVICE],
      });
      if (!stillCurrent()) return;
      setFound(true);
      const gatt = chosen.gatt;
      if (!gatt) throw new Error("This device has no Bluetooth data connection.");
      current.current = chosen;
      const isMoYoungCandidate = /^(V03|AG08)/i.test(chosen.name ?? "");
      const verify = async () => {
        const server = await gatt.connect();
        if (!stillCurrent()) { gatt.disconnect(); return null; }
        if (isMoYoungCandidate) {
          const service = await server.getPrimaryService(MOYOUNG_SERVICE).catch(() => null);
          if (service) {
            const version = await identifyMoYoung(service);
            if (!gatt.connected) throw new Error("The MoYoung Bluetooth link dropped.");
            return `MoYoung Bluetooth control confirmed · ${version}. Photo import is not enabled in this build.`;
          }
        }
        for (const uuid of HEYCYAN_SERVICES) {
          if (!stillCurrent()) { gatt.disconnect(); return null; }
          const service = await server.getPrimaryService(uuid).catch(() => null);
          if (service && gatt.connected) {
            return `${chosen.name || "HeyCyan glasses"} connected over Bluetooth. Photo import is not enabled in this build.`;
          }
        }
        throw new Error("No supported camera-control service was found on this pair.");
      };
      const lost = async () => {
        if (current.current !== chosen || !stillCurrent() || busy.current) return;
        setConnected(false);
        if (!isMoYoungCandidate) {
          dispose.current?.();
          setStatus("Glasses disconnected. Search again to reconnect.");
          return;
        }
        busy.current = true;
        setReconnecting(true);
        setStatus("Bluetooth dropped. Reconnecting to your selected glasses…");
        try {
          for (const delay of [1000, 2500, 5000]) {
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
            if (!stillCurrent() || current.current !== chosen) return;
            try {
              const label = await verify();
              if (!stillCurrent()) return;
              if (label && gatt.connected) {
                setConnected(true);
                setStatus(label);
                return;
              }
            } catch {
              if (!stillCurrent()) return;
              try { gatt.disconnect(); } catch { /* Already disconnected. */ }
            }
          }
          if (!stillCurrent()) return;
          dispose.current?.();
          setStatus("Glasses didn’t reconnect. Wake them, disconnect from your phone, then search again.");
        } finally {
          if (stillCurrent()) {
            busy.current = false;
            setReconnecting(false);
          }
        }
      };
      chosen.addEventListener("gattserverdisconnected", lost);
      dispose.current = () => {
        chosen.removeEventListener("gattserverdisconnected", lost);
        current.current = null;
        dispose.current = null;
        try { gatt.disconnect(); } catch { /* Already disconnected. */ }
      };
      setStatus("Checking the glasses connection…");
      const label = await verify();
      if (!stillCurrent()) return;
      if (!label || !gatt.connected) throw new Error("Bluetooth disconnected. Search again.");
      setConnected(true);
      setStatus(label);
    } catch (error) {
      if (!stillCurrent()) return;
      dispose.current?.();
      setConnected(false);
      if (error instanceof DOMException && error.name === "NotFoundError") {
        setStatus("No glasses selected. Turn them on, disconnect from the phone if needed, and search again.");
      } else {
        setStatus(error instanceof Error ? error.message : "Could not connect to the glasses.");
      }
    } finally {
      if (stillCurrent()) {
        busy.current = false;
        setWorking(false);
      }
    }
  }

  return (
    <section aria-label="Windows glasses connection" className="glasses-control">
      <h2>V03 Pro and HeyCyan glasses</h2>
      <p>Turn on the glasses, then search and choose your pair. If the phone is connected to them, disconnect it first.</p>
      <ol aria-label="Glasses setup progress" className="lens-pill-row">
        <li className={found ? "lens-pill lens-pill-strong" : "lens-pill"}>1. Found: {found ? "Yes" : "Waiting"}</li>
        <li className={connected ? "lens-pill lens-pill-strong" : "lens-pill"}>2. Connected: {connected ? "Yes" : "Not connected"}</li>
        <li className="lens-pill">3. Photo received: Not available in this build</li>
      </ol>
      <div className="glasses-row">
        {connected || reconnecting ? (
          <button className="lens-secondary" onClick={() => {
            generation.current++;
            dispose.current?.();
            busy.current = false;
            setReconnecting(false);
            setConnected(false);
            setStatus("Glasses disconnected.");
          }}>Disconnect glasses</button>
        ) : (
          <button className="lens-secondary" disabled={working || !bt || !window.isSecureContext}
            onClick={() => void search()}>
            {working ? "Connecting…" : "Search for glasses"}
          </button>
        )}
      </div>
      <div role="status" className="glasses-status">
        {bt && window.isSecureContext ? status : "Open Teacher Lens in Chrome or Edge using HTTPS or localhost for Bluetooth."}
      </div>
    </section>
  );
}

export function GlassesControl({
  onSource,
}: {
  onSource: (source: string | null, connected?: boolean) => void;
}) {
  const mounted = useRef(true);
  const [devices, setDevices] = useState<
    Array<{ id: string; model: string; vendor: string }>
  >([]);
  const [selected, setSelected] = useState("");
  const [status, setStatus] = useState("Phone camera");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const connecting = useRef(false);
  const nextAttempt = useRef(0);
  const backoff = useRef(3000);
  const knownDevices = useRef(devices);
  async function runConnect(provider: string, automatic = false) {
    const bridge = native();
    if (!bridge || connecting.current) return;
    connecting.current = true;
    setBusy(true);
    setError("");
    try {
      if (!provider) {
        await bridge.request("pause");
        active = null;
        onSource(null);
        setStatus("Phone camera · automatic glasses connection paused");
        return;
      }
      const device = knownDevices.current.find((d) => d.id === provider);
      if (!device) throw new Error("Choose a glasses model");
      if (!automatic) await bridge.request("disconnect");
      const glasses = await new NativeAdapter(bridge).open(device);
      active = glasses;
      onSource(device.model, false);
      setStatus("Connecting in the background…");
      await glasses.connect({ automatic });
      if (!mounted.current) return;
      active = glasses;
      glasses.on("disconnected", () => {
        if (!mounted.current || active !== glasses) return;
        setStatus(
          provider === "rokid"
            ? "Rokid reconnecting automatically…"
            : "Glasses disconnected",
        );
        onSource(device.model, false);
      });
      setSelected(provider);
      onSource(device.model, true);
      setStatus(
        `${device.model} connected${provider === "rokid" ? " · reconnects automatically" : ""}`,
      );
      backoff.current = 3000;
      nextAttempt.current = 0;
    } catch (e) {
      if (!mounted.current) return;
      setStatus(
        automatic
          ? "Waiting for Rokid · retrying automatically"
          : "Connection needs attention",
      );
      if (!automatic) setError(String(e));
      nextAttempt.current = Date.now() + backoff.current;
      backoff.current = Math.min(backoff.current * 2, 60_000);
    } finally {
      connecting.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    const bridge = native();
    if (!bridge) return;
    let checking = false;
    async function sync() {
      if (
        !mounted.current ||
        document.visibilityState === "hidden" ||
        connecting.current ||
        checking
      )
        return;
      checking = true;
      try {
        const info = await bridge!.request<{
          automaticRokid?: boolean;
          connected?: boolean;
          provider?: string;
        }>("info");
        if (!mounted.current) return;
        if (!info.connected && active?.state === "connected")
          active.connectionLost("Connection interrupted");
        if (
          info.connected &&
          info.provider === "rokid" &&
          active?.state !== "connected"
        ) {
          await runConnect("rokid", true);
        } else if (
          info.automaticRokid &&
          !info.provider &&
          Date.now() >= nextAttempt.current
        ) {
          await runConnect("rokid", true);
        }
      } catch {
        /* bounded request; next status check retries */
      } finally {
        checking = false;
      }
    }
    void new NativeAdapter(bridge)
      .discover()
      .then((found) => {
        if (!mounted.current) return;
        knownDevices.current = found;
        setDevices(found);
        setSelected(found.find((d) => d.id === "rokid")?.id ?? "");
        void sync();
      })
      .catch((e) => {
        if (mounted.current) setError(String(e));
      });
    const timer = window.setInterval(() => void sync(), 3000);
    const resume = () => {
      nextAttempt.current = 0;
      void sync();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("kobe-native-reconnected", resume);
    return () => {
      mounted.current = false;
      active = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("kobe-native-reconnected", resume);
      void bridge.request("disconnect").catch(() => undefined);
    };
  }, []);
  if (isWindowsGlassesClient())
    return <WindowsGlassesControl />;
  if (!window.KobeNative)
    return (
      <div className="glasses-hint">
        Rokid reconnects automatically in the Android app after its first setup.
        Phone camera works here.
      </div>
    );
  const connect = () => runConnect(selected);
  const forget = async () => {
    if (connecting.current) return;
    connecting.current = true;
    setBusy(true);
    try {
      await native()?.request("forget");
      active = null;
      onSource(null);
      setStatus("Pairing removed. Connect Rokid to set up again.");
      setError("");
    } catch {
      setError("Could not remove pairing. Try again.");
    } finally {
      connecting.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <section aria-label="Glasses connection" className="glasses-control">
      <div className="glasses-row">
        <select
          aria-label="Camera source"
          className="mark-input"
          value={selected}
          disabled={busy}
          onChange={(e) => setSelected(e.target.value)}
        >
          <option value="">Phone camera</option>
          {devices.map((d) => (
            <option key={d.id} value={d.id}>
              {d.model}
            </option>
          ))}
        </select>
        <button
          className="lens-secondary"
          onClick={() => void connect()}
          disabled={busy}
        >
          {busy
            ? "Connecting…"
            : selected === "rokid"
              ? "Connect Rokid"
              : "Connect"}
        </button>
      </div>
      <div role="status" className="glasses-status">
        {status}
      </div>
      <button
        className="mark-ghost"
        disabled={busy}
        onClick={() => void forget()}
      >
        Forget pairing
      </button>
      {error && (
        <div role="alert" className="mark-error">
          {error}
        </div>
      )}
    </section>
  );
}

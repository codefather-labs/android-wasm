// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// The phone's Bluetooth surroundings, mocked (HW-BT, journal#629, spec journal#627,
// docs/HARDWARE.md): unkernel's emulated BLE controller (VirtualLeController)
// over a FakeGattCentral holding mock devices nearby. Android's Bluetooth HAL
// (hal/kwbt) drives that controller through hci0, so Android scans, sees, and
// connects to these devices as to real ones. The same in node and in the page;
// `sdk` is unkernel's module (createKernel's), which has both classes.

const te = new TextEncoder();
const battery = (pct) => ({ uuid: 0x180f, characteristics: [{ uuid: 0x2a19, properties: ["read", "notify"], value: Uint8Array.of(pct) }] });
const deviceInfo = (maker, model) => ({ uuid: 0x180a, characteristics: [{ uuid: 0x2a29, properties: ["read"], value: te.encode(maker) }, { uuid: 0x2a24, properties: ["read"], value: te.encode(model) }] });

/** The devices around the phone by default: a watch, earbuds and a beacon (generic names, no vendor's). */
export function defaultDevices() {
	return [
		{ id: "mock-watch", name: "Smart Watch", rssi: -48, services: [battery(76), { uuid: 0x180d, characteristics: [{ uuid: 0x2a37, properties: ["notify"] }, { uuid: 0x2a38, properties: ["read"], value: Uint8Array.of(2) }] }, deviceInfo("android-wasm", "Watch")] },
		{ id: "mock-earbuds", name: "Wireless Earbuds", rssi: -55, services: [battery(64), deviceInfo("android-wasm", "Earbuds")] },
		{ id: "mock-beacon", name: "BLE Beacon", rssi: -70, services: [battery(91)] },
	];
}

/**
 * The bluetooth option for createKernel ({ attach: controller }) and the handle the
 * router uses: list(), add(device), remove(id). Each device is a FakePeripheral
 * (unkernel js/core/bluetooth-gatt.ts): { id, name, rssi, services }.
 */
export function mockBluetooth(sdk, { devices = defaultDevices(), log } = {}) {
	const central = new sdk.FakeGattCentral(devices);
	const known = new Map(devices.map((d) => [d.id, d]));
	const controller = new sdk.VirtualLeController({ central, label: "android-wasm mock", log });
	return {
		option: { attach: controller },
		central,
		list: () => [...known.values()].map((d) => ({ id: d.id, name: d.name ?? null, rssi: d.rssi ?? null, services: d.services.map((s) => s.uuid) })),
		add(d) { central.add(d); known.set(d.id, d); },
		remove(id) { central.remove(id); return known.delete(id); },
	};
}

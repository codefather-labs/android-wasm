// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
package dev.codefather.kwble;

import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/** am start -n dev.codefather.kwble/.Main [--es connect NAME]: scans BLE for 15 s and logs "kwble: found NAME rssi", then (with connect) reads NAME's battery level over GATT: "kwble: battery NAME N". */
public class Main extends Activity {
    private static final String T = "kwble";
    private final Handler h = new Handler(Looper.getMainLooper());
    private final Set<String> seen = new HashSet<>();
    private BluetoothDevice target;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        String want = getIntent().getStringExtra("connect");
        BluetoothAdapter a = getSystemService(BluetoothManager.class).getAdapter();
        Log.i(T, "adapter enabled " + a.isEnabled() + " name " + a.getName());
        if (a.getBluetoothLeScanner() == null) { Log.i(T, "not found: adapter off"); finish(); return; }
        ScanCallback cb = new ScanCallback() {
            @Override public void onScanResult(int type, ScanResult r) {
                String n = r.getDevice().getName();
                if (n == null) n = r.getScanRecord() != null ? r.getScanRecord().getDeviceName() : null;
                if (n != null && seen.add(n)) Log.i(T, "found " + n + " " + r.getRssi());
                if (n != null && n.equals(want)) target = r.getDevice();
            }
            @Override public void onScanFailed(int code) { Log.i(T, "scan failed " + code); }
        };
        a.getBluetoothLeScanner().startScan(cb);
        Log.i(T, "scanning");
        h.postDelayed(() -> {
            a.getBluetoothLeScanner().stopScan(cb);
            Log.i(T, "scan done " + seen.size());
            if (want == null || target == null) { Log.i(T, want == null ? "done" : "not found " + want); finish(); return; }
            target.connectGatt(this, false, new BluetoothGattCallback() {
                @Override public void onConnectionStateChange(BluetoothGatt g, int st, int ns) {
                    Log.i(T, "gatt state " + ns + " status " + st);
                    if (ns == BluetoothProfile.STATE_CONNECTED) g.discoverServices();
                }
                @Override public void onServicesDiscovered(BluetoothGatt g, int st) {
                    BluetoothGattCharacteristic c = g.getService(UUID.fromString("0000180f-0000-1000-8000-00805f9b34fb")) == null ? null
                        : g.getService(UUID.fromString("0000180f-0000-1000-8000-00805f9b34fb")).getCharacteristic(UUID.fromString("00002a19-0000-1000-8000-00805f9b34fb"));
                    Log.i(T, "services " + g.getServices().size() + " battery char " + (c != null));
                    if (c != null) g.readCharacteristic(c); else { g.close(); finish(); }
                }
                @Override public void onCharacteristicRead(BluetoothGatt g, BluetoothGattCharacteristic c, byte[] v, int st) {
                    Log.i(T, "battery " + want + " " + (v.length > 0 ? (v[0] & 0xff) : -1) + " status " + st);
                    g.disconnect(); g.close(); Log.i(T, "done"); finish();
                }
            });
            h.postDelayed(() -> { Log.i(T, "timeout"); finish(); }, 60000);
        }, 15000);
    }
}

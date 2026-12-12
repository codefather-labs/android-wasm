// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
package dev.codefather.kwsens;

import android.app.Activity;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import java.util.Locale;

/**
 * am start -n dev.codefather.kwsens/.Main [--ei secs N]: logs (tag kwsens) every sensor
 * ("sensor TYPE NAME VENDOR"), then for N seconds each accelerometer value that differs
 * from the last ("accel x y z"), each light value ("light v") and the first rotation
 * vector ("rotvec x y z"), each with the guest's uptime in ms; then "done".
 */
public class Main extends Activity implements SensorEventListener {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private SensorManager sm;
    private float[] last;
    private boolean rot;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        int secs = getIntent().getIntExtra("secs", 10);
        sm = getSystemService(SensorManager.class);
        for (Sensor s : sm.getSensorList(Sensor.TYPE_ALL))
            Log.i("kwsens", "sensor " + s.getType() + " " + s.getName() + " | " + s.getVendor());
        for (int t : new int[] { Sensor.TYPE_ACCELEROMETER, Sensor.TYPE_LIGHT, Sensor.TYPE_ROTATION_VECTOR }) {
            Sensor s = sm.getDefaultSensor(t);
            Log.i("kwsens", "default " + t + ": " + (s == null ? "none" : s.getName()));
            if (s != null) sm.registerListener(this, s, SensorManager.SENSOR_DELAY_UI);
        }
        handler.postDelayed(() -> { sm.unregisterListener(this); Log.i("kwsens", "done"); finish(); }, secs * 1000L);
    }

    @Override
    public void onSensorChanged(SensorEvent e) {
        long t = SystemClock.uptimeMillis();
        switch (e.sensor.getType()) {
        case Sensor.TYPE_ACCELEROMETER:
            if (last != null && Math.abs(last[0] - e.values[0]) < 0.01 && Math.abs(last[1] - e.values[1]) < 0.01 && Math.abs(last[2] - e.values[2]) < 0.01) return;
            last = e.values.clone();
            Log.i("kwsens", String.format(Locale.ROOT, "accel %.3f %.3f %.3f at %d", e.values[0], e.values[1], e.values[2], t));
            break;
        case Sensor.TYPE_LIGHT:
            Log.i("kwsens", String.format(Locale.ROOT, "light %.1f at %d", e.values[0], t));
            break;
        case Sensor.TYPE_ROTATION_VECTOR:
            if (rot) return;
            rot = true;
            Log.i("kwsens", String.format(Locale.ROOT, "rotvec %.3f %.3f %.3f at %d", e.values[0], e.values[1], e.values[2], t));
            break;
        }
    }

    @Override
    public void onAccuracyChanged(Sensor s, int accuracy) {}
}

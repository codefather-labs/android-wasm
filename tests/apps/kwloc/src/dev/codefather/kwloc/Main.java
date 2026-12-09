// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
package dev.codefather.kwloc;

import android.app.Activity;
import android.location.GnssStatus;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

/** am start -n dev.codefather.kwloc/.Main [--ei fixes N]: logs N GPS fixes ("kwloc: fix lat lon acc speed bearing") and the satellites seen, then finishes. */
public class Main extends Activity {
    private int left;
    private final Handler handler = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        left = getIntent().getIntExtra("fixes", 3);
        LocationManager lm = getSystemService(LocationManager.class);
        Log.i("kwloc", "gps provider: " + lm.getAllProviders().contains(LocationManager.GPS_PROVIDER) + ", enabled " + lm.isProviderEnabled(LocationManager.GPS_PROVIDER));
        lm.registerGnssStatusCallback(getMainExecutor(), new GnssStatus.Callback() {
            @Override public void onSatelliteStatusChanged(GnssStatus s) {
                int used = 0;
                for (int i = 0; i < s.getSatelliteCount(); i++) if (s.usedInFix(i)) used++;
                Log.i("kwloc", "satellites " + s.getSatelliteCount() + " used " + used);
            }
        });
        LocationListener l = new LocationListener() {
            @Override public void onLocationChanged(Location x) {
                Log.i("kwloc", String.format(java.util.Locale.ROOT, "fix %.6f %.6f %.1f %.1f %.1f %s", x.getLatitude(), x.getLongitude(), x.getAccuracy(), x.getSpeed(), x.getBearing(), x.getProvider()));
                if (--left <= 0) { lm.removeUpdates(this); handler.removeCallbacksAndMessages(null); Log.i("kwloc", "done"); finish(); }
            }
        };
        lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000, 0, l, Looper.getMainLooper());
        handler.postDelayed(() -> { Log.i("kwloc", "timeout"); lm.removeUpdates(l); finish(); }, 120000);
    }
}

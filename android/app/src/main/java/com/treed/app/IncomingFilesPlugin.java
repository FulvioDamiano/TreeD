package com.treed.app;

import android.content.ClipData;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * File traccia aperti con "Apri con TreeD" o condivisi verso TreeD (GPX, FIT, TCX, ZIP).
 * Legge i byte dagli URI ricevuti e li passa al JavaScript con l'evento "files"
 * (trattenuto finché la pagina non registra il listener: copre anche l'avvio a freddo,
 * perché BridgeActivity inoltra l'intent iniziale a handleOnNewIntent).
 */
@CapacitorPlugin(name = "IncomingFiles")
public class IncomingFilesPlugin extends Plugin {

    private static final String HANDLED = "com.treed.app.HANDLED";
    private static final int MAX_BYTES = 40 * 1024 * 1024;

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent == null || intent.getBooleanExtra(HANDLED, false)) return;
        String action = intent.getAction();
        final List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_VIEW.equals(action)) {
            if (intent.getData() != null) uris.add(intent.getData());
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        } else {
            return;
        }
        if (uris.isEmpty()) {
            ClipData clip = intent.getClipData();
            if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        }
        // non reimportare lo stesso intent (es. activity ricreata)
        intent.putExtra(HANDLED, true);
        if (uris.isEmpty()) return;

        // lettura fuori dal thread principale: i file possono essere di qualche MB
        new Thread(() -> {
            JSArray files = new JSArray();
            for (Uri uri : uris) {
                JSObject f = new JSObject();
                f.put("name", displayName(uri));
                try {
                    f.put("data", Base64.encodeToString(readAll(uri), Base64.NO_WRAP));
                } catch (Exception e) {
                    f.put("error", String.valueOf(e.getMessage()));
                }
                files.put(f);
            }
            JSObject data = new JSObject();
            data.put("files", files);
            notifyListeners("files", data, true);
        }).start();
    }

    private String displayName(Uri uri) {
        String name = null;
        if ("content".equals(uri.getScheme())) {
            try (Cursor c = getContext().getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                if (c != null && c.moveToFirst() && !c.isNull(0)) name = c.getString(0);
            } catch (Exception ignored) {}
        }
        if (name == null) name = uri.getLastPathSegment();
        return name != null ? name : "traccia";
    }

    private byte[] readAll(Uri uri) throws Exception {
        try (InputStream in = getContext().getContentResolver().openInputStream(uri)) {
            if (in == null) throw new Exception("file non leggibile");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > MAX_BYTES) throw new Exception("file troppo grande");
            }
            return out.toByteArray();
        }
    }

    /** Apre un indirizzo nel browser esterno (es. Garmin Connect). */
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            call.reject("url non valido");
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("nessun browser disponibile");
        }
    }
}

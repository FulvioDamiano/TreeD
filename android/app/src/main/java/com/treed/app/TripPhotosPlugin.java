package com.treed.app;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Size;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foto della galleria scattate durante un'uscita.
 * - status / request: permesso di lettura delle foto ("granted", "limited" = Android 14 con accesso parziale, "prompt", "denied").
 * - query: foto con DATE_TAKEN tra from e to (ms), con miniatura JPEG in base64.
 * - load: copia le foto scelte nella cache dell'app (originali, con i dati GPS) e ne restituisce il percorso.
 * - cleanup: svuota la cache delle copie.
 * Gli alias dei permessi sono separati perché lo stato di un alias è "concesso" solo se lo sono tutti i suoi permessi,
 * e su Android 14 con accesso parziale READ_MEDIA_IMAGES resta negato mentre READ_MEDIA_VISUAL_USER_SELECTED è concesso.
 */
@CapacitorPlugin(
    name = "TripPhotos",
    permissions = {
        @Permission(alias = "media", strings = { Manifest.permission.READ_MEDIA_IMAGES }),
        @Permission(alias = "mediaSelected", strings = { "android.permission.READ_MEDIA_VISUAL_USER_SELECTED" }),
        @Permission(alias = "legacy", strings = { Manifest.permission.READ_EXTERNAL_STORAGE }),
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_MEDIA_LOCATION })
    }
)
public class TripPhotosPlugin extends Plugin {

    private static final String USER_SELECTED = "android.permission.READ_MEDIA_VISUAL_USER_SELECTED";
    private static final int MAX_RESULTS = 300;
    private static final int THUMB = 240;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private boolean granted(String perm) {
        return ContextCompat.checkSelfPermission(getContext(), perm) == PackageManager.PERMISSION_GRANTED;
    }

    private String mainAlias() {
        return Build.VERSION.SDK_INT >= 33 ? "media" : "legacy";
    }

    private String accessState() {
        boolean full = Build.VERSION.SDK_INT >= 33 ? granted(Manifest.permission.READ_MEDIA_IMAGES) : granted(Manifest.permission.READ_EXTERNAL_STORAGE);
        if (full) return "granted";
        if (Build.VERSION.SDK_INT >= 34 && granted(USER_SELECTED)) return "limited";
        PermissionState s = getPermissionState(mainAlias());
        return s == PermissionState.DENIED ? "denied" : "prompt";
    }

    private JSObject statusObj() {
        JSObject r = new JSObject();
        r.put("photos", accessState());
        r.put("location", Build.VERSION.SDK_INT < 29 || granted(Manifest.permission.ACCESS_MEDIA_LOCATION));
        return r;
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(statusObj());
    }

    @PluginMethod
    public void request(PluginCall call) {
        List<String> aliases = new ArrayList<>();
        aliases.add(mainAlias());
        if (Build.VERSION.SDK_INT >= 34) aliases.add("mediaSelected");
        if (Build.VERSION.SDK_INT >= 29) aliases.add("location");
        requestPermissionForAliases(aliases.toArray(new String[0]), call, "permCallback");
    }

    @PermissionCallback
    private void permCallback(PluginCall call) {
        call.resolve(statusObj());
    }

    private Uri collection() {
        return Build.VERSION.SDK_INT >= 29
            ? MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)
            : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
    }

    @PluginMethod
    public void query(PluginCall call) {
        // i ms epoch arrivano come Long (getDouble li ignorerebbe): si accetta qualunque numero
        Object fromV = call.getData().opt("from");
        Object toV = call.getData().opt("to");
        if (!(fromV instanceof Number) || !(toV instanceof Number)) {
            call.reject("from/to mancanti");
            return;
        }
        String st = accessState();
        if (!st.equals("granted") && !st.equals("limited")) {
            call.reject("Permesso foto non concesso", "NO_PERMISSION");
            return;
        }
        final long from = ((Number) fromV).longValue();
        final long to = ((Number) toV).longValue();
        executor.execute(() -> {
            try {
                ContentResolver cr = getContext().getContentResolver();
                Uri base = collection();
                String[] proj = {
                    MediaStore.Images.Media._ID,
                    MediaStore.Images.Media.DATE_TAKEN,
                    MediaStore.Images.Media.DATE_ADDED,
                    MediaStore.Images.Media.WIDTH,
                    MediaStore.Images.Media.HEIGHT,
                    MediaStore.Images.Media.DISPLAY_NAME,
                    MediaStore.Images.Media.MIME_TYPE,
                    MediaStore.Images.Media.ORIENTATION
                };
                // DATE_TAKEN è in ms (UTC); se manca si ripiega su DATE_ADDED (in secondi)
                String sel =
                    "(" + MediaStore.Images.Media.DATE_TAKEN + " BETWEEN ? AND ?) OR (" +
                    MediaStore.Images.Media.DATE_TAKEN + " IS NULL AND " + MediaStore.Images.Media.DATE_ADDED + " BETWEEN ? AND ?)";
                String[] args = { String.valueOf(from), String.valueOf(to), String.valueOf(from / 1000), String.valueOf(to / 1000) };
                JSArray out = new JSArray();
                int count = 0;
                try (Cursor c = cr.query(base, proj, sel, args, MediaStore.Images.Media.DATE_TAKEN + " ASC")) {
                    if (c != null) {
                        int iId = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID);
                        int iTaken = c.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_TAKEN);
                        int iAdded = c.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_ADDED);
                        int iW = c.getColumnIndexOrThrow(MediaStore.Images.Media.WIDTH);
                        int iH = c.getColumnIndexOrThrow(MediaStore.Images.Media.HEIGHT);
                        int iName = c.getColumnIndexOrThrow(MediaStore.Images.Media.DISPLAY_NAME);
                        int iMime = c.getColumnIndexOrThrow(MediaStore.Images.Media.MIME_TYPE);
                        int iOri = c.getColumnIndexOrThrow(MediaStore.Images.Media.ORIENTATION);
                        while (c.moveToNext() && count < MAX_RESULTS) {
                            long id = c.getLong(iId);
                            long taken = c.isNull(iTaken) ? c.getLong(iAdded) * 1000L : c.getLong(iTaken);
                            int ori = c.isNull(iOri) ? 0 : c.getInt(iOri);
                            int w = c.getInt(iW), h = c.getInt(iH);
                            if (ori == 90 || ori == 270) {
                                int t = w;
                                w = h;
                                h = t;
                            }
                            JSObject o = new JSObject();
                            o.put("id", String.valueOf(id));
                            o.put("time", taken);
                            o.put("w", w);
                            o.put("h", h);
                            o.put("name", c.getString(iName));
                            o.put("mime", c.getString(iMime));
                            o.put("thumb", thumbnail(cr, base, id, ori));
                            out.put(o);
                            count++;
                        }
                    }
                }
                JSObject r = new JSObject();
                r.put("photos", out);
                r.put("access", st);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Lettura galleria non riuscita: " + e.getMessage(), e);
            }
        });
    }

    /** Miniatura JPEG ~240 px in base64 (stringa vuota se non disponibile). */
    @SuppressWarnings("deprecation")
    private String thumbnail(ContentResolver cr, Uri base, long id, int orientation) {
        Bitmap bmp = null;
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                // loadThumbnail applica già l'orientamento
                bmp = cr.loadThumbnail(ContentUris.withAppendedId(base, id), new Size(THUMB, THUMB), null);
            } else {
                bmp = MediaStore.Images.Thumbnails.getThumbnail(cr, id, MediaStore.Images.Thumbnails.MINI_KIND, null);
                if (bmp != null && orientation != 0) {
                    Matrix m = new Matrix();
                    m.postRotate(orientation);
                    Bitmap r = Bitmap.createBitmap(bmp, 0, 0, bmp.getWidth(), bmp.getHeight(), m, true);
                    if (r != bmp) bmp.recycle();
                    bmp = r;
                }
            }
            if (bmp == null) return "";
            int max = Math.max(bmp.getWidth(), bmp.getHeight());
            if (max > THUMB * 1.5) {
                float k = (float) THUMB / max;
                Bitmap s = Bitmap.createScaledBitmap(bmp, Math.max(1, Math.round(bmp.getWidth() * k)), Math.max(1, Math.round(bmp.getHeight() * k)), true);
                if (s != bmp) bmp.recycle();
                bmp = s;
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            bmp.compress(Bitmap.CompressFormat.JPEG, 70, bos);
            return Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
        } catch (Exception e) {
            return "";
        } finally {
            if (bmp != null) bmp.recycle();
        }
    }

    private File cacheDir() {
        File d = new File(getContext().getCacheDir(), "tripphotos");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    @PluginMethod
    public void load(PluginCall call) {
        JSArray idsArr = call.getArray("ids");
        if (idsArr == null) {
            call.reject("ids mancanti");
            return;
        }
        final List<String> ids = new ArrayList<>();
        try {
            for (int i = 0; i < idsArr.length(); i++) ids.add(idsArr.getString(i));
        } catch (Exception e) {
            call.reject("ids non validi");
            return;
        }
        executor.execute(() -> {
            ContentResolver cr = getContext().getContentResolver();
            Uri base = collection();
            // senza ACCESS_MEDIA_LOCATION (o setRequireOriginal) Android toglie le coordinate GPS dai dati EXIF
            boolean original = Build.VERSION.SDK_INT >= 29 && granted(Manifest.permission.ACCESS_MEDIA_LOCATION);
            File dir = cacheDir();
            JSArray files = new JSArray();
            for (String sid : ids) {
                JSObject o = new JSObject();
                o.put("id", sid);
                try {
                    long id = Long.parseLong(sid);
                    Uri uri = ContentUris.withAppendedId(base, id);
                    String mime = cr.getType(uri);
                    boolean heif = mime != null && (mime.contains("heic") || mime.contains("heif"));
                    File raw = new File(dir, sid + (heif ? ".heic" : ".jpg"));
                    boolean gps = copy(cr, original ? MediaStore.setRequireOriginal(uri) : uri, raw);
                    if (!gps) copy(cr, uri, raw); // l'originale non è accessibile: copia senza GPS
                    o.put("gps", original && gps);
                    if (heif && Build.VERSION.SDK_INT >= 28) {
                        // la WebView non decodifica HEIC: si converte in JPEG e si passano a parte le coordinate
                        try {
                            ExifInterface ex = new ExifInterface(raw.getAbsolutePath());
                            float[] ll = new float[2];
                            if (ex.getLatLong(ll)) {
                                o.put("lat", (double) ll[0]);
                                o.put("lon", (double) ll[1]);
                            }
                        } catch (Exception ignored) {}
                        File jpg = new File(dir, sid + ".jpg");
                        Bitmap bmp = ImageDecoder.decodeBitmap(ImageDecoder.createSource(raw), (decoder, info, src) -> {
                            decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE); // compress() su bitmap software
                            int max = Math.max(info.getSize().getWidth(), info.getSize().getHeight());
                            if (max > 2400) {
                                float k = 2400f / max;
                                decoder.setTargetSize(
                                    Math.max(1, Math.round(info.getSize().getWidth() * k)),
                                    Math.max(1, Math.round(info.getSize().getHeight() * k))
                                );
                            }
                        });
                        try (OutputStream os = new FileOutputStream(jpg)) {
                            bmp.compress(Bitmap.CompressFormat.JPEG, 90, os);
                        }
                        bmp.recycle();
                        raw.delete();
                        raw = jpg;
                        o.put("converted", true);
                    }
                    o.put("path", raw.getAbsolutePath());
                } catch (Exception e) {
                    o.put("error", String.valueOf(e.getMessage()));
                }
                files.put(o);
            }
            JSObject r = new JSObject();
            r.put("files", files);
            call.resolve(r);
        });
    }

    /** Copia un contenuto della galleria in un file; false se non leggibile. */
    private boolean copy(ContentResolver cr, Uri uri, File dest) {
        try (InputStream in = cr.openInputStream(uri); OutputStream os = new FileOutputStream(dest)) {
            if (in == null) return false;
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    @PluginMethod
    public void cleanup(PluginCall call) {
        executor.execute(() -> {
            File[] list = cacheDir().listFiles();
            if (list != null) for (File f : list) f.delete();
            call.resolve();
        });
    }
}

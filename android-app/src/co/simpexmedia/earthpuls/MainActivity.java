package co.simpexmedia.earthpuls;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.net.http.SslError;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Locale;

/**
 * Earthpuls Android app: a hardened WebView around https://earthpuls.simpexmedia.co
 * with native PDF picking, DOCX saving to Downloads and clipboard support.
 */
public class MainActivity extends Activity {

    private static final String HOST = "earthpuls.simpexmedia.co";
    private static final String START_URL = "https://" + HOST + "/";
    private static final int REQ_FILE = 1001;
    private static final int REQ_STORAGE = 1002;

    private WebView web;
    private ProgressBar progress;
    private View offline;
    private ValueCallback<Uri[]> fileCallback;
    private final Handler ui = new Handler(Looper.getMainLooper());

    // A download waiting for the storage permission (Android 6 to 9 only).
    private String pendingName, pendingMime;
    private byte[] pendingBytes;

    // Injected into every page of the site: keeps generated files (blob: URLs)
    // so the DOCX export can be saved natively, and routes Copy to the native
    // clipboard, which works on every WebView version.
    private static final String BRIDGE_JS =
        "(function(){if(window.__epBridge)return;window.__epBridge=1;"
        + "var B=window.EarthpulsApp;if(!B)return;var blobs={};"
        + "var oc=URL.createObjectURL;URL.createObjectURL=function(o){var u=oc.apply(URL,arguments);"
        + "try{if(o instanceof Blob)blobs[u]=o;}catch(e){}return u;};"
        + "var orv=URL.revokeObjectURL;URL.revokeObjectURL=function(u){setTimeout(function(){delete blobs[u];"
        + "try{orv.call(URL,u);}catch(e){}},120000);};"
        + "function send(b,n){var r=new FileReader();r.onload=function(){var s=String(r.result);"
        + "B.saveFile(n||'download',b.type||'',s.slice(s.indexOf(',')+1));};"
        + "r.onerror=function(){B.toast('Download failed');};r.readAsDataURL(b);}"
        + "function grab(a){var h=a.href||'';var n=a.getAttribute('download')||'';"
        + "if(h.indexOf('blob:')===0){var b=blobs[h];if(b){send(b,n);}else{fetch(h).then(function(x){return x.blob();})"
        + ".then(function(b){send(b,n);}).catch(function(){B.toast('Download failed');});}return true;}"
        + "if(h.indexOf('data:')===0){fetch(h).then(function(x){return x.blob();}).then(function(b){send(b,n);}).catch(function(){B.toast('Download failed');});return true;}"
        + "return false;}"
        + "var ac=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){"
        + "if(grab(this))return;return ac.apply(this,arguments);};"
        + "document.addEventListener('click',function(e){var t=e.target;var a=t&&t.closest?t.closest('a[href]'):null;"
        + "if(a&&grab(a)){e.preventDefault();e.stopPropagation();}},true);"
        + "var w=function(t){B.copy(String(t));return Promise.resolve();};"
        + "try{if(navigator.clipboard){Object.defineProperty(navigator.clipboard,'writeText',{value:w,configurable:true});}"
        + "else{Object.defineProperty(navigator,'clipboard',{value:{writeText:w},configurable:true});}}catch(e){}"
        + "})();";

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // The root is brand teal: on Android 15+ the status/navigation bar area
        // is drawn by the app (edge to edge), so this keeps the white status
        // bar icons readable. The page itself sits on white.
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0d9488"));

        web = new WebView(this);
        web.setBackgroundColor(Color.WHITE);
        root.addView(web, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setIndeterminate(false);
        FrameLayout.LayoutParams pl = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(4), Gravity.TOP);
        root.addView(progress, pl);

        offline = buildOfflineView();
        offline.setVisibility(View.GONE);
        root.addView(offline, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Keep content clear of the status bar, navigation bar and keyboard on
        // every Android version (Android 15 draws apps edge to edge).
        if (Build.VERSION.SDK_INT >= 20) {
            root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                @Override
                public WindowInsets onApplyWindowInsets(View v, WindowInsets in) {
                    v.setPadding(in.getSystemWindowInsetLeft(), in.getSystemWindowInsetTop(),
                        in.getSystemWindowInsetRight(), in.getSystemWindowInsetBottom());
                    return in;
                }
            });
        }
        setContentView(root);

        configureWebView();

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        }
        if (web.getUrl() == null) {
            web.loadUrl(START_URL);
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void configureWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);           // keeps the login between launches
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setUserAgentString(s.getUserAgentString() + " EarthpulsApp/1.0");

        // Security: no access to files on the phone, HTTPS only.
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setGeolocationEnabled(false);
        s.setSaveFormData(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (Build.VERSION.SDK_INT >= 26) s.setSafeBrowsingEnabled(true);
        WebView.setWebContentsDebuggingEnabled(false);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(web, false);

        web.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
        web.addJavascriptInterface(new Bridge(), "EarthpulsApp");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        web.setDownloadListener((url, ua, cd, mime, len) -> {
            // Ordinary https downloads are handed to the phone's browser.
            if (url != null && url.startsWith("https://")) openExternal(Uri.parse(url));
        });
    }

    // ---------------------------------------------------------------- clients

    private static boolean isOurs(Uri u) {
        return u != null && "https".equalsIgnoreCase(u.getScheme())
            && HOST.equalsIgnoreCase(u.getHost());
    }

    private boolean currentPageIsOurs() {
        final String[] url = new String[1];
        if (Looper.myLooper() == Looper.getMainLooper()) {
            url[0] = web == null ? null : web.getUrl();
        } else {
            final Object lock = new Object();
            synchronized (lock) {
                ui.post(() -> {
                    synchronized (lock) {
                        url[0] = web == null ? null : web.getUrl();
                        lock.notifyAll();
                    }
                });
                try { lock.wait(2000); } catch (InterruptedException ignored) { }
            }
        }
        return url[0] != null && isOurs(Uri.parse(url[0]));
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            return route(req.getUrl());
        }

        @SuppressWarnings("deprecation")
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return route(Uri.parse(url));
        }

        private boolean route(Uri u) {
            if (isOurs(u)) return false;
            if (u != null && "http".equalsIgnoreCase(u.getScheme()) && HOST.equalsIgnoreCase(u.getHost())) {
                web.loadUrl(u.buildUpon().scheme("https").build().toString());
                return true;
            }
            openExternal(u);
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            progress.setVisibility(View.VISIBLE);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            progress.setVisibility(View.GONE);
            if (url != null && isOurs(Uri.parse(url))) view.evaluateJavascript(BRIDGE_JS, null);
            CookieManager.getInstance().flush();
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
            if (req.isForMainFrame()) showOffline();
        }

        @SuppressWarnings("deprecation")
        @Override
        public void onReceivedError(WebView view, int code, String desc, String url) {
            if (Build.VERSION.SDK_INT < 23) showOffline();
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel(); // never accept a bad certificate
            showOffline();
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // The page crashed (usually low memory): rebuild instead of closing the app.
            ViewGroup parent = (ViewGroup) view.getParent();
            if (parent != null) parent.removeView(view);
            view.destroy();
            if (view == web) web = null;
            recreate();
            return true;
        }
    }

    private class Chrome extends WebChromeClient {
        @Override
        public void onProgressChanged(WebView view, int p) {
            progress.setProgress(p);
            progress.setVisibility(p >= 100 ? View.GONE : View.VISIBLE);
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = cb;

            ArrayList<String> mimes = new ArrayList<>();
            if (params != null && params.getAcceptTypes() != null) {
                for (String t : params.getAcceptTypes()) {
                    if (t == null) continue;
                    for (String part : t.split(",")) {
                        String p = part.trim().toLowerCase(Locale.ROOT);
                        if (p.isEmpty()) continue;
                        if (p.startsWith(".")) {
                            String m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(p.substring(1));
                            if (m != null) p = m; else continue;
                        }
                        if (!mimes.contains(p)) mimes.add(p);
                    }
                }
            }

            Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
            pick.addCategory(Intent.CATEGORY_OPENABLE);
            if (mimes.size() == 1) {
                pick.setType(mimes.get(0));
            } else {
                pick.setType("*/*");
                if (!mimes.isEmpty()) pick.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
            }
            boolean multiple = params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
            pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
            try {
                startActivityForResult(Intent.createChooser(pick, "Choose file"), REQ_FILE);
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                toast("No file picker found on this phone");
                return false;
            }
            return true;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            if (fileCallback == null) return;
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    ClipData cd = data.getClipData();
                    result = new Uri[cd.getItemCount()];
                    for (int i = 0; i < cd.getItemCount(); i++) result[i] = cd.getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    // ---------------------------------------------------------------- bridge

    private class Bridge {
        @JavascriptInterface
        public void saveFile(String name, String mime, String base64) {
            if (!currentPageIsOurs()) return;
            final byte[] bytes;
            try {
                bytes = Base64.decode(base64, Base64.DEFAULT);
            } catch (IllegalArgumentException e) {
                toast("Download failed");
                return;
            }
            final String safe = safeName(name, mime);
            final String type = (mime == null || mime.isEmpty()) ? guessMime(safe) : mime;
            ui.post(() -> saveDownload(safe, type, bytes));
        }

        @JavascriptInterface
        public void copy(final String text) {
            if (!currentPageIsOurs()) return;
            ui.post(() -> {
                ClipboardManager cb = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cb != null) {
                    cb.setPrimaryClip(ClipData.newPlainText("Earthpuls", text));
                    if (Build.VERSION.SDK_INT < 33) toast("Copied");
                }
            });
        }

        @JavascriptInterface
        public void toast(String msg) {
            if (!currentPageIsOurs()) return;
            MainActivity.this.toast(msg);
        }
    }

    private static String safeName(String name, String mime) {
        String n = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (n.isEmpty()) n = "download";
        if (n.length() > 120) n = n.substring(0, 120);
        if (!n.contains(".") && mime != null) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime);
            if (ext != null) n = n + "." + ext;
        }
        return n;
    }

    private static String guessMime(String name) {
        int dot = name.lastIndexOf('.');
        if (dot >= 0) {
            String m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(
                name.substring(dot + 1).toLowerCase(Locale.ROOT));
            if (m != null) return m;
        }
        if (name.toLowerCase(Locale.ROOT).endsWith(".docx")) {
            return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        }
        return "application/octet-stream";
    }

    private void saveDownload(String name, String mime, byte[] bytes) {
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                ContentResolver cr = getContentResolver();
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                cv.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                if (uri == null) throw new IllegalStateException("no uri");
                try (OutputStream os = cr.openOutputStream(uri)) {
                    if (os == null) throw new IllegalStateException("no stream");
                    os.write(bytes);
                }
                savedDialog(name, uri, mime);
            } catch (Exception e) {
                toast("Could not save the file");
            }
            return;
        }

        if (Build.VERSION.SDK_INT >= 23
            && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            pendingName = name;
            pendingMime = mime;
            pendingBytes = bytes;
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_STORAGE);
            return;
        }
        writeLegacy(name, bytes);
    }

    @SuppressWarnings("deprecation")
    private void writeLegacy(String name, byte[] bytes) {
        try {
            File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("no dir");
            File out = new File(dir, name);
            int i = 1;
            String base = name, ext = "";
            int dot = name.lastIndexOf('.');
            if (dot > 0) { base = name.substring(0, dot); ext = name.substring(dot); }
            while (out.exists()) out = new File(dir, base + " (" + (i++) + ")" + ext);
            try (FileOutputStream fos = new FileOutputStream(out)) {
                fos.write(bytes);
            }
            toast("Saved to Downloads: " + out.getName());
        } catch (Exception e) {
            toast("Could not save the file");
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        if (requestCode == REQ_STORAGE) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED && pendingBytes != null) {
                writeLegacy(pendingName, pendingBytes);
            } else {
                toast("Storage permission is needed to save files");
            }
            pendingName = null;
            pendingMime = null;
            pendingBytes = null;
        }
    }

    private void savedDialog(String name, final Uri uri, final String mime) {
        if (isFinishing()) return;
        new AlertDialog.Builder(this)
            .setTitle("Saved to Downloads")
            .setMessage(name)
            .setPositiveButton("Open", (d, w) -> {
                Intent view = new Intent(Intent.ACTION_VIEW);
                view.setDataAndType(uri, mime);
                view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    startActivity(Intent.createChooser(view, "Open with"));
                } catch (ActivityNotFoundException e) {
                    toast("No app found to open this file");
                }
            })
            .setNegativeButton("OK", null)
            .show();
    }

    // ---------------------------------------------------------------- helpers

    private void openExternal(Uri u) {
        if (u == null) return;
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
        // Never hand intent:// or javascript: URLs to the system.
        if (!(scheme.equals("https") || scheme.equals("http") || scheme.equals("mailto")
            || scheme.equals("tel") || scheme.equals("whatsapp"))) {
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, u);
            i.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(i);
        } catch (ActivityNotFoundException e) {
            toast("No app found to open this link");
        }
    }

    private View buildOfflineView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.WHITE);
        box.setPadding(dp(32), dp(32), dp(32), dp(32));
        box.setClickable(true);

        TextView title = new TextView(this);
        title.setText("No connection");
        title.setTextSize(20);
        title.setTextColor(Color.parseColor("#111827"));
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        TextView msg = new TextView(this);
        msg.setText("Earthpuls could not be reached. Check your internet and try again.");
        msg.setTextSize(15);
        msg.setTextColor(Color.parseColor("#6b7280"));
        msg.setGravity(Gravity.CENTER);
        msg.setPadding(0, dp(8), 0, dp(20));
        box.addView(msg);

        Button retry = new Button(this);
        retry.setText("Try again");
        retry.setOnClickListener(v -> {
            if (!isOnline()) {
                toast("Still offline");
                return;
            }
            offline.setVisibility(View.GONE);
            String url = web.getUrl();
            if (url == null || !isOurs(Uri.parse(url))) web.loadUrl(START_URL); else web.reload();
        });
        box.addView(retry);
        return box;
    }

    private void showOffline() {
        ui.post(() -> offline.setVisibility(View.VISIBLE));
    }

    @SuppressWarnings("deprecation")
    private boolean isOnline() {
        ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return true;
        NetworkInfo ni = cm.getActiveNetworkInfo();
        return ni != null && ni.isConnected();
    }

    private void toast(final String msg) {
        ui.post(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show());
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    // ---------------------------------------------------------------- lifecycle

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (web == null || offline.getVisibility() == View.VISIBLE) {
            super.onBackPressed();
        } else if (web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (web != null) web.saveState(out);
    }

    @Override
    protected void onPause() {
        super.onPause();
        // Timers are NOT paused, so a PDF that is being read keeps going if the
        // user switches apps for a moment. Only the login cookie is flushed.
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.setWebChromeClient(null);
            web.setWebViewClient(new WebViewClient());
            web.removeJavascriptInterface("EarthpulsApp");
            web.destroy();
        }
        super.onDestroy();
    }
}

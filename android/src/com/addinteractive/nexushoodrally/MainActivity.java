package com.addinteractive.nexushoodrally;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

/**
 * Nexus Hood Rally — a thin native shell over the live Nexus Hood web app.
 *
 * The server (Node/Express) runs on Jeff's MSI and serves the full terminal
 * on port 4173. This activity is one full-screen WebView pointed at that
 * server (MSI Tailscale address by default), so every web feature ships to
 * the phone automatically — there is no forked Android codebase.
 *
 * The server address is user-editable (options menu) and persisted in
 * SharedPreferences. Navigation to the configured host stays in the WebView;
 * anything else opens in the system browser.
 */
public class MainActivity extends Activity {

    private static final String PREFS = "nexushood";
    private static final String KEY_SERVER_URL = "server_url";

    static final String DEFAULT_URL = "http://100.94.217.46:4173";   // MSI (Tailscale)
    static final String LOCAL_URL   = "http://127.0.0.1:4173";        // This device
    static final String EMU_URL     = "http://10.0.2.2:4173";         // Emulator host

    private static final int BG = Color.rgb(0x0B, 0x0F, 0x14);
    private static final int CYAN = Color.rgb(0x22, 0xD3, 0xEE);
    private static final int TEXT = Color.rgb(0xE5, 0xED, 0xF5);
    private static final int MUTED = Color.rgb(0x8A, 0x99, 0xAD);

    private static final int MENU_SERVER = 1;
    private static final int MENU_RELOAD = 2;
    private static final int MENU_PRESET_MSI = 3;
    private static final int MENU_PRESET_LOCAL = 4;
    private static final int MENU_PRESET_EMU = 5;
    private static final int MENU_RESET = 6;

    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout errorView;
    private TextView errorDetail;
    private String currentUrl;
    private boolean pageError = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        currentUrl = getPrefs().getString(KEY_SERVER_URL, DEFAULT_URL);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BG);

        webView = new WebView(this);
        webView.setBackgroundColor(BG);
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setVisibility(View.GONE);
        FrameLayout.LayoutParams progressLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3));
        progressLp.gravity = Gravity.TOP;
        root.addView(progressBar, progressLp);

        errorView = buildErrorView();
        errorView.setVisibility(View.GONE);
        root.addView(errorView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);
        configureWebView();

        if (savedInstanceState != null && webView.restoreState(savedInstanceState) != null) {
            // Restored (e.g. rotation) — history is back, nothing to reload.
        } else {
            webView.loadUrl(currentUrl);
        }
    }

    private void configureWebView() {
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(newProgress);
                }
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleNavigation(request.getUrl());
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleNavigation(Uri.parse(url));
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                pageError = false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progressBar.setVisibility(View.GONE);
                if (!pageError) {
                    errorView.setVisibility(View.GONE);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request,
                                        WebResourceError error) {
                if (request.isForMainFrame()) {
                    pageError = true;
                    showError(String.valueOf(error.getDescription()),
                            request.getUrl() == null ? currentUrl : request.getUrl().toString());
                }
            }

            @SuppressWarnings("deprecation")
            @Override
            public void onReceivedError(WebView view, int errorCode, String description,
                                        String failingUrl) {
                pageError = true;
                showError(description, failingUrl);
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                            WebResourceResponse errorResponse) {
                int code = errorResponse.getStatusCode();
                if (request.isForMainFrame() && (code == 404 || code >= 500)) {
                    pageError = true;
                    showError("Server answered with HTTP " + code + ".",
                            request.getUrl() == null ? currentUrl : request.getUrl().toString());
                }
            }
        });
    }

    /** Keep the configured host in the WebView; everything else goes to the browser. */
    private boolean handleNavigation(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if (scheme == null) return false;
        if (scheme.equals("http") || scheme.equals("https")) {
            String configuredHost = Uri.parse(currentUrl).getHost();
            if (configuredHost != null && configuredHost.equalsIgnoreCase(uri.getHost())) {
                return false; // same host — WebView loads it
            }
            openExternally(uri);
            return true;
        }
        // tel:, mailto:, intent:, market: etc — hand to the system.
        openExternally(uri);
        return true;
    }

    private void openExternally(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException ignored) {
            // No app can handle it — stay put rather than crash.
        }
    }

    private LinearLayout buildErrorView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(BG);
        int pad = dp(32);
        box.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("Can't reach the Nexus Hood server");
        title.setTextColor(CYAN);
        title.setTextSize(20);
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        errorDetail = new TextView(this);
        errorDetail.setTextColor(TEXT);
        errorDetail.setTextSize(15);
        errorDetail.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams detailLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        detailLp.topMargin = dp(16);
        box.addView(errorDetail, detailLp);

        TextView hint = new TextView(this);
        hint.setText("Check Tailscale is on and the MSI is awake, then retry.");
        hint.setTextColor(MUTED);
        hint.setTextSize(14);
        hint.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams hintLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hintLp.topMargin = dp(12);
        box.addView(hint, hintLp);

        Button retry = new Button(this);
        retry.setText("Retry");
        LinearLayout.LayoutParams retryLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        retryLp.topMargin = dp(28);
        box.addView(retry, retryLp);
        retry.setOnClickListener(v -> {
            errorView.setVisibility(View.GONE);
            pageError = false;
            String url = webView.getUrl();
            if (url == null || url.isEmpty() || url.equals("about:blank")) {
                webView.loadUrl(currentUrl);
            } else {
                webView.reload();
            }
        });
        return box;
    }

    private void showError(String detail, String failingUrl) {
        progressBar.setVisibility(View.GONE);
        errorDetail.setText(detail + "\n\n" + failingUrl);
        errorView.setVisibility(View.VISIBLE);
        errorView.bringToFront();
    }

    // ---- Options menu: server address, presets, reload, reset ----

    @Override
    public boolean onCreateOptionsMenu(Menu menu) {
        menu.add(0, MENU_SERVER, 0, "Server address");
        menu.add(0, MENU_PRESET_MSI, 1, "Preset: MSI (Tailscale)");
        menu.add(0, MENU_PRESET_LOCAL, 2, "Preset: This device (localhost)");
        menu.add(0, MENU_PRESET_EMU, 3, "Preset: Emulator host");
        menu.add(0, MENU_RELOAD, 4, "Reload");
        menu.add(0, MENU_RESET, 5, "Reset to MSI default");
        return true;
    }

    @Override
    public boolean onOptionsItemSelected(MenuItem item) {
        switch (item.getItemId()) {
            case MENU_SERVER:
                showServerDialog();
                return true;
            case MENU_PRESET_MSI:
                setServerUrl(DEFAULT_URL);
                return true;
            case MENU_PRESET_LOCAL:
                setServerUrl(LOCAL_URL);
                return true;
            case MENU_PRESET_EMU:
                setServerUrl(EMU_URL);
                return true;
            case MENU_RELOAD:
                errorView.setVisibility(View.GONE);
                pageError = false;
                webView.reload();
                return true;
            case MENU_RESET:
                setServerUrl(DEFAULT_URL);
                return true;
            default:
                return super.onOptionsItemSelected(item);
        }
    }

    private void showServerDialog() {
        final EditText input = new EditText(this);
        input.setText(currentUrl);
        input.setSelection(currentUrl.length());
        input.setSingleLine(true);
        input.setHint("http://100.94.217.46:4173");
        int pad = dp(20);
        input.setPadding(pad, dp(8), pad, dp(8));
        new AlertDialog.Builder(this)
                .setTitle("Nexus Hood server address")
                .setView(input)
                .setPositiveButton("Save", (dialog, which) ->
                        setServerUrl(normalizeUrl(input.getText().toString())))
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void setServerUrl(String url) {
        if (url == null || url.isEmpty()) return;
        currentUrl = url;
        getPrefs().edit().putString(KEY_SERVER_URL, url).apply();
        errorView.setVisibility(View.GONE);
        pageError = false;
        webView.loadUrl(url);
    }

    private static String normalizeUrl(String raw) {
        String url = raw == null ? "" : raw.trim();
        if (url.isEmpty()) return url;
        if (!url.contains("://")) url = "http://" + url;
        while (url.endsWith("/")) url = url.substring(0, url.length() - 1);
        return url;
    }

    // ---- Back key: WebView history first, exit only at the root ----

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && webView.canGoBack()) {
            webView.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    protected void onPause() {
        webView.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        webView.onResume();
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }

    private SharedPreferences getPrefs() {
        return getSharedPreferences(PREFS, MODE_PRIVATE);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}

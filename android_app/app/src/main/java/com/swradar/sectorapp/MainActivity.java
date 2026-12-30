package com.swradar.sectorapp;

import android.annotation.SuppressLint;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Message;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ProgressBar;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

public class MainActivity extends AppCompatActivity {

    private WebView webView;
    private SwipeRefreshLayout swipeRefresh;
    private ProgressBar progressBar;
    private long lastBackPressTs = 0L;
    private boolean loadErrorShown = false;

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView = findViewById(R.id.web_view);
        swipeRefresh = findViewById(R.id.swipe_refresh);
        progressBar = findViewById(R.id.progress_bar);

        swipeRefresh.setColorSchemeColors(0xFF1D4ED8, 0xFF0F2942);
        swipeRefresh.setOnRefreshListener(() -> {
            loadErrorShown = false;
            String current = webView.getUrl();
            if (current == null || current.startsWith("data:") || current.startsWith("about:")) {
                webView.loadUrl(BuildConfig.DASHBOARD_URL);
            } else {
                webView.reload();
            }
        });
        // 仅在网页滚动至最顶部时启用下拉刷新，避免与抽屉或表格滚动冲突
        swipeRefresh.setOnChildScrollUpCallback((parent, child) -> webView.getScrollY() > 0);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        // 暴露原生剪贴板桥与重连方法给前端网页
        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                progressBar.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                progressBar.setVisibility(View.GONE);
                swipeRefresh.setRefreshing(false);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                String url = uri.toString();
                // 看板本站页面在 App 内加载；GitHub 设置/Actions 等外链自动拉起系统浏览器
                if (url.startsWith(BuildConfig.DASHBOARD_URL)) {
                    return false;
                }
                openExternal(url);
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request.isForMainFrame() && !loadErrorShown) {
                    loadErrorShown = true;
                    swipeRefresh.setRefreshing(false);
                    progressBar.setVisibility(View.GONE);
                    showOfflinePage();
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progressBar.setProgress(newProgress);
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                }
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                WebView.HitTestResult hit = view.getHitTestResult();
                String extra = hit.getExtra();
                if (extra != null && (extra.startsWith("http://") || extra.startsWith("https://"))) {
                    openExternal(extra);
                    return false;
                }
                WebView temp = new WebView(MainActivity.this);
                temp.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        if (req.getUrl() != null) {
                            openExternal(req.getUrl().toString());
                        }
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(temp);
                resultMsg.sendToTarget();
                return true;
            }
        });

        // 安卓返回键：优先通知前端关闭抽屉/弹窗 -> 再网页后退 -> 最后双击退出
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                webView.evaluateJavascript(
                        "(function(){return typeof window.__SW_HANDLE_BACK__==='function' ? window.__SW_HANDLE_BACK__() : false;})()",
                        val -> {
                            if ("true".equals(val)) {
                                return;
                            }
                            if (webView.canGoBack()) {
                                webView.goBack();
                                return;
                            }
                            long now = System.currentTimeMillis();
                            if (now - lastBackPressTs < 2000L) {
                                finish();
                            } else {
                                lastBackPressTs = now;
                                Toast.makeText(MainActivity.this, "再按一次退出申万行业看板", Toast.LENGTH_SHORT).show();
                            }
                        }
                );
            }
        });

        webView.loadUrl(BuildConfig.DASHBOARD_URL);
    }

    private void openExternal(String url) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开外部链接", Toast.LENGTH_SHORT).show();
        }
    }

    private void showOfflinePage() {
        String html = "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
                + "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>body{font-family:-apple-system,sans-serif;background:#f3f6fa;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:92vh;margin:0;padding:24px;box-sizing:border-box}"
                + ".box{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 22px;max-width:360px;text-align:center;box-shadow:0 4px 16px rgba(15,23,42,.06)}"
                + "h2{margin:0 0 8px;color:#0f2942;font-size:18px}p{margin:0 0 18px;color:#64748b;font-size:13.5px;line-height:1.6}"
                + "button{background:#0f2942;color:#fff;border:none;border-radius:8px;padding:10px 22px;font-size:14px;font-weight:700}</style></head>"
                + "<body><div class='box'><h2>暂时无法连接看板服务</h2>"
                + "<p>请检查手机网络连接（或确认可正常访问 GitHub Pages），也可以下拉刷新重试。</p>"
                + "<button onclick='window.AndroidBridge.reloadDashboard()'>重新连接</button></div></body></html>";
        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    public class AndroidBridge {
        @JavascriptInterface
        public boolean copyText(String text) {
            if (text == null) return false;
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("sw_sector_brief", text));
                    return true;
                }
            } catch (Exception ignored) {
            }
            return false;
        }

        @JavascriptInterface
        public void reloadDashboard() {
            runOnUiThread(() -> {
                loadErrorShown = false;
                webView.loadUrl(BuildConfig.DASHBOARD_URL);
            });
        }
    }
}

# Keep JavascriptInterface bridge methods
-keepclassmembers class com.swradar.sectorapp.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}

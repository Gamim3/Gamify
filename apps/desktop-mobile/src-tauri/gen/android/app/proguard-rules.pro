# Keep all Tauri JNI, WebView JavascriptInterface, and Android Auto Media3 classes
-keep class dev.emify.client.** { *; }
-keep class app.tauri.** { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class androidx.media3.** { *; }
-keepattributes SourceFile,LineNumberTable

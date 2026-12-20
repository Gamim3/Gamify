import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val appTauriProperties = Properties().apply {
    val propFile = rootProject.file("app/tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

val tauriConfVersion: String = run {
    val confFile = rootProject.file("../../tauri.conf.json")
    val match = if (confFile.exists()) {
        Regex(""""version"\s*:\s*"([^"]+)"""").find(confFile.readText())
    } else {
        null
    }
    match?.groupValues?.getOrNull(1) ?: "2.6.1-dev-2"
}

val resolvedVersionCode: Int =
    appTauriProperties.getProperty("tauri.android.versionCode")?.toIntOrNull()
        ?: run {
            val parts = tauriConfVersion.substringBefore("-").split(".")
            val major = parts.getOrNull(0)?.toIntOrNull() ?: 2
            val minor = parts.getOrNull(1)?.toIntOrNull() ?: 6
            val patch = parts.getOrNull(2)?.toIntOrNull() ?: 1
            major * 1_000_000 + minor * 1_000 + patch
        }

android {
    namespace = "dev.emify.wear"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.emify.client"
        minSdk = 30
        targetSdk = 35
        versionCode = resolvedVersionCode
        versionName = tauriConfVersion
    }

    buildFeatures {
        compose = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.wear.compose:compose-material:1.4.0")
    implementation("androidx.wear.compose:compose-foundation:1.4.0")
    implementation("com.google.android.gms:play-services-wearable:18.2.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}

#!/usr/bin/env bash
set -euo pipefail

# Mirrors custom Android native Kotlin sources between gen/android and automotive/android
# so regenerating Tauri's gen/android tree never clobbers Media3, Widgets, or System UI code.
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GEN_JAVA="$ROOT_DIR/gen/android/app/src/main/java/dev/emify/client"
MIRROR_DIR="$ROOT_DIR/automotive/android"

MODE="${1:-export}"

if [[ "$MODE" == "export" ]]; then
  mkdir -p "$MIRROR_DIR/auto" "$MIRROR_DIR/systemui" "$MIRROR_DIR/widget" "$MIRROR_DIR/wear"
  cp -f "$GEN_JAVA/MainActivity.kt" "$MIRROR_DIR/"
  cp -f "$GEN_JAVA/GamifyMediaLibraryService.kt" "$MIRROR_DIR/"
  cp -f "$GEN_JAVA/auto/"*.kt "$MIRROR_DIR/auto/"
  cp -f "$GEN_JAVA/systemui/"*.kt "$MIRROR_DIR/systemui/"
  cp -f "$GEN_JAVA/widget/"*.kt "$MIRROR_DIR/widget/"
  if [[ -d "$GEN_JAVA/wear" ]] && compgen -G "$GEN_JAVA/wear/*.kt" > /dev/null; then
    cp -f "$GEN_JAVA/wear/"*.kt "$MIRROR_DIR/wear/"
  fi
  echo "Synced native Android sources -> $MIRROR_DIR"
elif [[ "$MODE" == "restore" ]]; then
  mkdir -p "$GEN_JAVA/auto" "$GEN_JAVA/systemui" "$GEN_JAVA/widget" "$GEN_JAVA/wear"
  cp -f "$MIRROR_DIR/MainActivity.kt" "$GEN_JAVA/"
  cp -f "$MIRROR_DIR/GamifyMediaLibraryService.kt" "$GEN_JAVA/"
  cp -f "$MIRROR_DIR/auto/"*.kt "$GEN_JAVA/auto/"
  cp -f "$MIRROR_DIR/systemui/"*.kt "$GEN_JAVA/systemui/"
  cp -f "$MIRROR_DIR/widget/"*.kt "$GEN_JAVA/widget/"
  if [[ -d "$MIRROR_DIR/wear" ]] && compgen -G "$MIRROR_DIR/wear/*.kt" > /dev/null; then
    cp -f "$MIRROR_DIR/wear/"*.kt "$GEN_JAVA/wear/"
  fi
  echo "Restored native Android sources -> $GEN_JAVA"
else
  echo "Usage: $0 [export|restore]" >&2
  exit 1
fi

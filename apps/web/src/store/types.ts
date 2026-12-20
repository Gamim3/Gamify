import type { StateCreator } from "zustand";
import type { AuthSlice } from "./slices/authSlice";
import type { CatalogSlice } from "./slices/catalogSlice";
import type { ConnectJamSlice } from "./slices/connectJamSlice";
import type { OfflineSlice } from "./slices/offlineSlice";
import type { PlaybackSlice } from "./slices/playbackSlice";
import type { PreferencesSlice } from "./slices/preferencesSlice";

export type EmifyStore = AuthSlice &
  PlaybackSlice &
  CatalogSlice &
  OfflineSlice &
  ConnectJamSlice &
  PreferencesSlice;

export type EmifySliceCreator<T> = StateCreator<EmifyStore, [], [], T>;

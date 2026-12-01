import type HlsType from "hls.js";
import {
  buildVodProxyUrl,
  getBackupVodProxyUrl,
  isBackupApiActive,
} from "../api";
import { t } from "../i18n";
import { icons } from "../icons";
import { stripM3u8Ads } from "../m3u8Filter";
import type { DanmakuTuple } from "../types";
import {
  createDanmakuOverlay,
  DanmakuOverlayController,
  isDesktopDanmakuSupported,
} from "./DanmakuOverlay";
import {
  createVideoUpscaler,
  isDesktopUpscaleSupported,
  VideoUpscalerController,
} from "./VideoUpscaler";

declare global {
  interface Window {
    Hls?: typeof HlsType;
  }
}

// NOTE: DO NOT statically import hls.js into the main IIFE (~160 KiB gzip savings on browse pages).
// Keep on-demand script loading, and keep iOS Safari on native HLS via hasStandardMSE().
const HLS_SCRIPT_URL = "/vendor/hls.light-1.7.4.min.js";
let hlsLoadPromise: Promise<typeof HlsType | null> | null = null;

export function normalizeStreamUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function hasStandardMSE(): boolean {
  return (
    typeof window !== "undefined" &&
    (typeof (window as any).MediaSource === "function" ||
      typeof (window as any).WebKitMediaSource === "function")
  );
}

/**
 * Wraps Hls.js's built-in playlist loader via ES5-safe composition (no `class extends`)
 * so Samsung Tizen 4.0 / Chromium 56 works cleanly with the ES5 light bundle while
 * stripping confirmed spliced ad blocks before segments are queued.
 */
function createAdFilterPlaylistLoader(HlsCtor: typeof HlsType): any {
  const BaseLoader =
    (HlsCtor as any)?.DefaultConfig?.pLoader ||
    (HlsCtor as any)?.DefaultConfig?.loader;
  if (typeof BaseLoader !== "function") {
    return undefined;
  }

  function AdFilterPlaylistLoader(this: any, config: any) {
    this._inner = new BaseLoader(config);
  }

  Object.defineProperty(AdFilterPlaylistLoader.prototype, "context", {
    get: function (this: any) {
      return this._inner ? this._inner.context : null;
    },
    set: function (this: any, val: any) {
      if (this._inner) {
        this._inner.context = val;
      }
    },
  });

  Object.defineProperty(AdFilterPlaylistLoader.prototype, "stats", {
    get: function (this: any) {
      return this._inner ? this._inner.stats : null;
    },
    set: function (this: any, val: any) {
      if (this._inner) {
        this._inner.stats = val;
      }
    },
  });

  AdFilterPlaylistLoader.prototype.load = function (
    this: any,
    context: any,
    config: any,
    callbacks: any
  ) {
    const inner = this._inner;
    const isPlaylist =
      context && (context.type === "level" || context.type === "manifest");

    const wrappedCallbacks =
      isPlaylist && callbacks && typeof callbacks.onSuccess === "function"
        ? Object.assign({}, callbacks, {
            onSuccess: (
              response: any,
              stats: any,
              ctx: any,
              networkDetails: any
            ) => {
              let nextResponse = response;
              if (nextResponse && typeof nextResponse.data === "string") {
                const baseUrl =
                  (nextResponse.url as string | undefined) ||
                  (ctx && (ctx.url as string | undefined)) ||
                  undefined;
                const alreadyFilteredByProxy =
                  typeof baseUrl === "string" &&
                  /\/api\/vod\/proxy\b/i.test(baseUrl);
                if (!alreadyFilteredByProxy) {
                  try {
                    const filtered = stripM3u8Ads(nextResponse.data, baseUrl);
                    if (filtered.removedCount > 0) {
                      nextResponse = Object.assign({}, nextResponse, {
                        data: filtered.content,
                      });
                    }
                  } catch {
                    // Fall back to unfiltered manifest on unexpected parser errors
                  }
                }
              }
              callbacks.onSuccess(nextResponse, stats, ctx, networkDetails);
            },
          })
        : callbacks;

    return inner.load(context, config, wrappedCallbacks);
  };

  AdFilterPlaylistLoader.prototype.abort = function (this: any) {
    if (this._inner && typeof this._inner.abort === "function") {
      this._inner.abort();
    }
  };

  AdFilterPlaylistLoader.prototype.destroy = function (this: any) {
    if (this._inner && typeof this._inner.destroy === "function") {
      this._inner.destroy();
    }
  };

  AdFilterPlaylistLoader.prototype.getCacheAge = function (this: any) {
    if (this._inner && typeof this._inner.getCacheAge === "function") {
      return this._inner.getCacheAge();
    }
    return null;
  };

  AdFilterPlaylistLoader.prototype.getResponseHeader = function (
    this: any,
    name: string
  ) {
    if (this._inner && typeof this._inner.getResponseHeader === "function") {
      return this._inner.getResponseHeader(name);
    }
    return null;
  };

  return AdFilterPlaylistLoader;
}

/**
 * Lazy-loads the standalone Hls.js ES5 bundle when standard MSE playback is
 * available, skipping mobile Safari/iOS where native HLS is used.
 */
export function preloadHlsLibrary(): Promise<typeof HlsType | null> {
  if (!hasStandardMSE() || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (window.Hls) {
    return Promise.resolve(window.Hls);
  }
  if (hlsLoadPromise) {
    return hlsLoadPromise;
  }

  hlsLoadPromise = new Promise<typeof HlsType | null>((resolve) => {
    const script = document.createElement("script");
    script.src = HLS_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      resolve(window.Hls ?? null);
    };
    script.onerror = () => {
      hlsLoadPromise = null;
      script.remove();
      resolve(null);
    };
    document.head.appendChild(script);
  });

  return hlsLoadPromise;
}

export interface HlsPlayerOptions {
  src: string;
  initialTime?: number;
  isAnimation?: boolean;
  danmakuEnabled?: boolean;
  onToggleDanmaku?: () => boolean | void;
  allowProxyFallback?: boolean;
  forceProxy?: boolean;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onPersistProgress?: (currentTime: number, duration: number) => void;
  onError?: () => void;
  onQualityDetected?: (quality: string) => void;
}

export interface HlsPlayerController {
  destroy: () => void;
  getVideoElement: () => HTMLVideoElement;
  enterUpscaleFullscreen: () => void;
  setUpscaleAnimation: (isAnimation: boolean) => void;
  setDanmakuEnabled: (enabled: boolean) => void;
  setDanmakuComments: (comments: DanmakuTuple[]) => void;
}

export function createHlsPlayer(
  container: HTMLElement,
  options: HlsPlayerOptions
): HlsPlayerController {
  const ac = new AbortController();
  const { signal } = ac;

  const video = document.createElement("video");
  video.controls = true;
  video.autoplay = true;
  video.playsInline = true;
  video.className = "player-video";
  container.replaceChildren(video);

  let upscaler: VideoUpscalerController | null = null;
  let danmaku: DanmakuOverlayController | null = null;
  let fsBtn: HTMLButtonElement | null = null;
  const desktopDanmaku = isDesktopDanmakuSupported();
  let isUpscaleMode = false;
  let isContainerFullscreen = false;
  let exitingAllFullscreen = false;
  let controlsTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerInControlsZone = false;

  let hls: HlsType | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  let playbackGen = 0;
  let pendingSeek = options.initialTime ?? 0;

  const normalizedSrc = normalizeStreamUrl(options.src);
  const allowProxyFallback = options.allowProxyFallback !== false;
  const isHttpOnHttps =
    typeof window !== "undefined" &&
    window.location.protocol === "https:" &&
    normalizedSrc.startsWith("http://");
  const isMp4 =
    normalizedSrc.toLowerCase().includes(".mp4") &&
    !normalizedSrc.toLowerCase().includes(".m3u8");
  const alreadyProxied = normalizedSrc.startsWith("/api/vod/proxy");

  let useProxy = Boolean(options.forceProxy);
  const useHttpManifestProxy =
    !useProxy && allowProxyFallback && isHttpOnHttps && !isMp4;
  let useBackupManifest = false;
  let useDirectNativeHls = false;
  let triedFullProxy = useProxy;
  let triedBackupManifest = false;
  let triedDirectNative = false;

  const getEffectiveSrc = () => {
    if (useProxy) {
      return buildVodProxyUrl(normalizedSrc, "full");
    }
    if (useHttpManifestProxy) {
      return buildVodProxyUrl(normalizedSrc, "manifest");
    }
    if (isHttpOnHttps) {
      return allowProxyFallback
        ? buildVodProxyUrl(normalizedSrc, "manifest")
        : normalizedSrc.replace(/^http:\/\//i, "https://");
    }
    return normalizedSrc;
  };

  const exitCurrentFullscreen = () => {
    if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if ((document as any).webkitExitFullscreen) {
      (document as any).webkitExitFullscreen();
    }
  };

  const requestElementFullscreen = (
    el: HTMLElement,
    onFail?: () => void
  ): boolean => {
    if (el.requestFullscreen) {
      try {
        el.requestFullscreen({ navigationUI: "hide" } as FullscreenOptions).catch(
          () => {
            onFail?.();
          }
        );
      } catch {
        el.requestFullscreen().catch(() => {
          onFail?.();
        });
      }
      return true;
    }
    if ((el as any).webkitRequestFullscreen) {
      (el as any).webkitRequestFullscreen();
      return true;
    }
    return false;
  };

  const toggleNormalFullscreen = () => {
    const fsEl =
      document.fullscreenElement || (document as any).webkitFullscreenElement;
    if (!fsEl) {
      const targetEl: HTMLElement = desktopDanmaku ? container : video;
      requestElementFullscreen(targetEl);
    } else {
      exitingAllFullscreen = true;
      isContainerFullscreen = false;
      if (isUpscaleMode) disableUpscaleFullscreen();
      exitCurrentFullscreen();
    }
  };

  const syncControlsVisibility = (keepOpen = false) => {
    if (destroyed) return;
    if (controlsTimer) {
      clearTimeout(controlsTimer);
      controlsTimer = null;
    }
    const shouldStayVisible =
      video.paused || video.ended || pointerInControlsZone;

    if (keepOpen || shouldStayVisible) {
      container.classList.add("is-controls-visible");
      if (!shouldStayVisible) {
        controlsTimer = setTimeout(() => {
          if (!destroyed && !video.paused && !video.ended && !pointerInControlsZone) {
            container.classList.remove("is-controls-visible");
          }
        }, 2500);
      }
    } else {
      container.classList.remove("is-controls-visible");
    }
  };

  const disableUpscaleFullscreen = () => {
    isUpscaleMode = false;
    container.classList.remove("is-upscaling");
    upscaler?.setEnabled(false);
  };

  const enterUpscaleFullscreen = () => {
    if (destroyed || !upscaler) return;
    exitingAllFullscreen = false;
    const fsEl =
      document.fullscreenElement || (document as any).webkitFullscreenElement;
    if (fsEl === container) {
      isUpscaleMode = true;
      upscaler.setEnabled(true);
      return;
    }
    if (fsEl) {
      disableUpscaleFullscreen();
      return;
    }

    isUpscaleMode = true;
    upscaler.setEnabled(true);
    if (!requestElementFullscreen(container, disableUpscaleFullscreen)) {
      disableUpscaleFullscreen();
    }
  };

  if (desktopDanmaku) {
    danmaku = createDanmakuOverlay({
      container,
      video,
      initialEnabled: Boolean(options.danmakuEnabled),
    });
  }

  if (isDesktopUpscaleSupported()) {
    upscaler = createVideoUpscaler({
      container,
      video,
      initialEnabled: false,
      isAnimation: Boolean(options.isAnimation),
      onActiveChange: (active) => {
        container.classList.toggle("is-upscaling", active && isUpscaleMode);
        if (active && isUpscaleMode) {
          syncControlsVisibility(true);
        }
      },
      onTaintedSource: () => {
        if (destroyed || useProxy) return;
        pendingSeek = video.currentTime || pendingSeek;
        useProxy = true;
        triedFullProxy = true;
        video.crossOrigin = "anonymous";
        void startPlayback();
      },
    });
  }

  const supportsCustomFsSlot =
    desktopDanmaku &&
    typeof container.requestFullscreen === "function" &&
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("selector(video::-webkit-media-controls-fullscreen-button)");

  const syncFsBtn = () => {
    if (!fsBtn) return;
    const fsEl =
      document.fullscreenElement || (document as any).webkitFullscreenElement;
    const isFs = Boolean(fsEl);
    fsBtn.innerHTML = isFs ? icons.minimize("", 18) : icons.maximize("", 18);
    const label = isFs
      ? t("player.exitFullscreenAria")
      : t("player.enterFullscreenAria");
    fsBtn.setAttribute("aria-label", label);
    fsBtn.title = label;
  };

  if (supportsCustomFsSlot) {
    container.classList.add("has-custom-fs");
    fsBtn = document.createElement("button");
    fsBtn.type = "button";
    fsBtn.className = "player-fs-btn";
    fsBtn.addEventListener("pointerdown", (e) => e.stopPropagation(), {
      signal,
    });
    fsBtn.addEventListener("mousedown", (e) => e.stopPropagation(), {
      signal,
    });
    fsBtn.addEventListener("dblclick", (e) => e.stopPropagation(), {
      signal,
    });
    fsBtn.addEventListener(
      "click",
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        const fsEl =
          document.fullscreenElement || (document as any).webkitFullscreenElement;
        if (fsEl) {
          exitingAllFullscreen = true;
          isContainerFullscreen = false;
          if (isUpscaleMode) disableUpscaleFullscreen();
          exitCurrentFullscreen();
        } else {
          toggleNormalFullscreen();
        }
        fsBtn?.blur();
      },
      { signal }
    );
    container.appendChild(fsBtn);
    syncFsBtn();
    syncControlsVisibility(true);
  }

  const applyInitialSeekAndPlay = () => {
    if (destroyed) return;
    if (pendingSeek > 0) {
      if (Math.abs(video.currentTime - pendingSeek) > 2) {
        try {
          video.currentTime = pendingSeek;
        } catch {}
      }
      pendingSeek = 0;
    }
    video.play().catch(() => {});
  };

  const checkResolution = (w: number, h: number) => {
    if (destroyed || (w <= 0 && h <= 0)) return;
    if (w >= 3800 || h >= 2000) options.onQualityDetected?.("4K");
    else if (w >= 2400 || h >= 1400) options.onQualityDetected?.("2K");
    else if (w >= 1800 || h >= 800) options.onQualityDetected?.("1080P");
    else if (w >= 1200 || h >= 600) options.onQualityDetected?.("720P");
    else options.onQualityDetected?.("SD");
  };

  const handleVideoDims = () => {
    checkResolution(video.videoWidth, video.videoHeight);
  };

  video.addEventListener("loadedmetadata", handleVideoDims, { signal });
  video.addEventListener("resize", handleVideoDims, { signal });
  video.addEventListener(
    "timeupdate",
    () => {
      if (video.currentTime > 0) {
        options.onTimeUpdate?.(video.currentTime, video.duration || 0);
      }
    },
    { signal }
  );
  video.addEventListener(
    "error",
    () => {
      if (destroyed || hls !== null) return;
      const currentPlayingSrc = video.currentSrc || video.src || "";
      if (
        !triedDirectNative &&
        !useDirectNativeHls &&
        !isMp4 &&
        !alreadyProxied &&
        !isHttpOnHttps &&
        video.canPlayType("application/vnd.apple.mpegurl") &&
        currentPlayingSrc.includes("/api/vod/proxy")
      ) {
        triedDirectNative = true;
        pendingSeek = video.currentTime || pendingSeek;
        useDirectNativeHls = true;
        useProxy = false;
        useBackupManifest = false;
        void startPlayback();
      } else if (
        !triedBackupManifest &&
        !isBackupApiActive() &&
        !isMp4 &&
        !alreadyProxied &&
        video.canPlayType("application/vnd.apple.mpegurl") &&
        getBackupVodProxyUrl(normalizedSrc)
      ) {
        triedBackupManifest = true;
        pendingSeek = video.currentTime || pendingSeek;
        useBackupManifest = true;
        useDirectNativeHls = false;
        useProxy = false;
        void startPlayback();
      } else if (!triedFullProxy && allowProxyFallback && !isBackupApiActive()) {
        triedFullProxy = true;
        pendingSeek = video.currentTime || pendingSeek;
        useProxy = true;
        useDirectNativeHls = false;
        useBackupManifest = false;
        void startPlayback();
      } else {
        options.onError?.();
      }
    },
    { signal }
  );

  const destroyHlsInstance = () => {
    if (hls) {
      try {
        hls.stopLoad();
      } catch {}
      try {
        hls.detachMedia();
      } catch {}
      try {
        hls.destroy();
      } catch {}
      hls = null;
    }
  };

  const startPlayback = async () => {
    if (destroyed || !normalizedSrc) return;
    const gen = ++playbackGen;
    destroyHlsInstance();
    const effectiveSrc = getEffectiveSrc();

    if (isMp4) {
      video.src = effectiveSrc;
      if (typeof video.load === "function") {
        video.load();
      }
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (destroyed || gen !== playbackGen) return;
          applyInitialSeekAndPlay();
          handleVideoDims();
        },
        { once: true, signal }
      );
      return;
    }

    const Hls = hasStandardMSE()
      ? window.Hls || (await preloadHlsLibrary())
      : null;
    if (destroyed || gen !== playbackGen) return;

    if (Hls && Hls.isSupported()) {
      let mediaErrorRetries = 0;
      const pLoader = createAdFilterPlaylistLoader(Hls);
      // NOTE: DO NOT raise buffer limits; capped for low-RAM Smart TVs (Samsung Tizen 4.0) to avoid OOM crashes.
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 60,
        maxBufferSize: 60000000,
        backBufferLength: 30,
        startPosition: pendingSeek > 0 ? pendingSeek : -1,
        startFragPrefetch: true,
        testBandwidth: false,
        ...(pLoader ? { pLoader } : {}),
        manifestLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 8000,
            maxLoadTimeMs: 12000,
            timeoutRetry: {
              maxNumRetry: 1,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
            errorRetry: {
              maxNumRetry: 1,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
          },
        },
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 8000,
            maxLoadTimeMs: 15000,
            timeoutRetry: {
              maxNumRetry: 2,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
            errorRetry: {
              maxNumRetry: 2,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
          },
        },
      });

      hls.loadSource(effectiveSrc);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
        if (destroyed || gen !== playbackGen) return;
        applyInitialSeekAndPlay();
        if (Array.isArray(data.levels) && data.levels.length > 0) {
          const maxW = Math.max(...data.levels.map((l) => l.width || 0));
          const maxH = Math.max(...data.levels.map((l) => l.height || 0));
          checkResolution(maxW, maxH);
        }
      });

      hls.on(Hls.Events.ERROR, (_, data) => {
        if (destroyed || gen !== playbackGen || !data.fatal) return;
        if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          !useProxy &&
          allowProxyFallback &&
          !isBackupApiActive()
        ) {
          pendingSeek = video.currentTime || pendingSeek;
          destroyHlsInstance();
          useProxy = true;
          triedFullProxy = true;
          void startPlayback();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          mediaErrorRetries++;
          if (mediaErrorRetries === 1) {
            hls?.recoverMediaError();
          } else if (mediaErrorRetries === 2) {
            if (typeof hls?.swapAudioCodec === "function") {
              hls.swapAudioCodec();
            }
            hls?.recoverMediaError();
          } else {
            destroyHlsInstance();
            options.onError?.();
          }
        } else {
          destroyHlsInstance();
          options.onError?.();
        }
      });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      const backupManifestUrl = useBackupManifest
        ? getBackupVodProxyUrl(normalizedSrc)
        : null;
      if (useDirectNativeHls) {
        triedDirectNative = true;
      }
      video.src = useDirectNativeHls
        ? normalizedSrc
        : backupManifestUrl
        ? backupManifestUrl
        : useProxy || alreadyProxied
        ? effectiveSrc
        : buildVodProxyUrl(normalizedSrc, "manifest");
      if (typeof video.load === "function") {
        video.load();
      }
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (destroyed || gen !== playbackGen) return;
          applyInitialSeekAndPlay();
          handleVideoDims();
        },
        { once: true, signal }
      );
    } else {
      options.onError?.();
    }
  };

  // Auto-release focus so native fullscreen controls auto-hide on idle
  const releaseFocus = () => {
    if (destroyed) return;
    try {
      const active = document.activeElement;
      if (active instanceof HTMLElement && (active === video || video.contains(active))) {
        active.blur();
      }
      video.blur();
    } catch {}
  };

  const updateControlsHoverZone = (e: PointerEvent) => {
    const rect = container.getBoundingClientRect();
    pointerInControlsZone = rect.height > 0 && rect.bottom - e.clientY <= 96;
    syncControlsVisibility(true);
  };

  container.addEventListener("pointermove", updateControlsHoverZone, { signal });
  container.addEventListener(
    "pointerdown",
    (e) => {
      updateControlsHoverZone(e);
    },
    { signal }
  );
  container.addEventListener(
    "pointerleave",
    () => {
      pointerInControlsZone = false;
      syncControlsVisibility(false);
    },
    { signal }
  );

  // Double-click enters/exits container fullscreen so danmaku & upscale overlays stay visible
  container.addEventListener(
    "dblclick",
    (e) => {
      const rect = container.getBoundingClientRect();
      if (!isUpscaleMode && rect.height > 0 && rect.bottom - e.clientY <= 56) {
        return;
      }
      const fsEl =
        document.fullscreenElement || (document as any).webkitFullscreenElement;
      if (isUpscaleMode || fsEl === container) {
        e.preventDefault();
        e.stopPropagation();
        exitingAllFullscreen = true;
        isContainerFullscreen = false;
        if (isUpscaleMode) disableUpscaleFullscreen();
        exitCurrentFullscreen();
      } else if (desktopDanmaku && !fsEl) {
        e.preventDefault();
        e.stopPropagation();
        toggleNormalFullscreen();
      }
    },
    { capture: true, signal }
  );

  video.addEventListener(
    "enterpictureinpicture",
    () => {
      if (!isUpscaleMode) return;
      disableUpscaleFullscreen();
      const fsEl =
        document.fullscreenElement || (document as any).webkitFullscreenElement;
      if (fsEl === container) {
        exitCurrentFullscreen();
      }
    },
    { signal }
  );

  video.addEventListener("play", () => syncControlsVisibility(false), { signal });
  video.addEventListener(
    "pause",
    () => {
      syncControlsVisibility(true);
      if (!destroyed && video.currentTime > 0) {
        options.onPersistProgress?.(video.currentTime, video.duration || 0);
      }
    },
    { signal }
  );
  video.addEventListener(
    "seeked",
    () => {
      if (!destroyed && video.currentTime > 0) {
        options.onPersistProgress?.(video.currentTime, video.duration || 0);
      }
    },
    { signal }
  );
  video.addEventListener("ended", () => syncControlsVisibility(true), { signal });

  video.addEventListener(
    "pointermove",
    () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(releaseFocus, 2500);
    },
    { signal }
  );

  video.addEventListener(
    "pointerleave",
    () => {
      if (idleTimer) clearTimeout(idleTimer);
      releaseFocus();
    },
    { signal }
  );

  video.addEventListener(
    "pointerdown",
    () => {
      setTimeout(releaseFocus, 150);
    },
    { signal }
  );

  const handleFullscreenChange = () => {
    const fsEl =
      document.fullscreenElement || (document as any).webkitFullscreenElement;
    if (exitingAllFullscreen) {
      if (!fsEl) {
        exitingAllFullscreen = false;
        isContainerFullscreen = false;
      } else {
        exitCurrentFullscreen();
      }
    } else if (isUpscaleMode) {
      if (!fsEl) {
        disableUpscaleFullscreen();
        isContainerFullscreen = false;
      } else if (fsEl === container) {
        isContainerFullscreen = true;
      } else if (fsEl === video) {
        // Native fullscreen button pushed <video> on top of container; pop the whole stack
        exitingAllFullscreen = true;
        isContainerFullscreen = false;
        disableUpscaleFullscreen();
        exitCurrentFullscreen();
      }
    } else if (fsEl === container) {
      isContainerFullscreen = true;
    } else if (!fsEl) {
      isContainerFullscreen = false;
    } else if (fsEl === video && isContainerFullscreen && desktopDanmaku) {
      // Fallback if native <video> fullscreen is somehow pushed on top of container fullscreen
      exitingAllFullscreen = true;
      isContainerFullscreen = false;
      exitCurrentFullscreen();
    }
    syncFsBtn();
    syncControlsVisibility(true);
    setTimeout(releaseFocus, 100);
    setTimeout(releaseFocus, 400);
  };
  document.addEventListener("fullscreenchange", handleFullscreenChange, { signal });
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange, {
    signal,
  });
  document.addEventListener(
    "fullscreenerror",
    () => {
      if (isUpscaleMode) disableUpscaleFullscreen();
    },
    { signal }
  );

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const activeEl = (document.activeElement || e.target) as HTMLElement | null;
      const tag = activeEl?.tagName?.toLowerCase();
      if (
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        activeEl?.isContentEditable
      ) {
        return;
      }
      const isInteractiveControl =
        tag === "button" ||
        tag === "a" ||
        Boolean(
          activeEl?.closest(
            ".player-bottom-bar, .back-btn, .episodes-popover, .modal-backdrop"
          )
        );
      if (
        !document.fullscreenElement &&
        isInteractiveControl &&
        (e.code === "Space" || e.code === "ArrowLeft" || e.code === "ArrowRight")
      ) {
        return;
      }

      if (e.code === "Space") {
        e.preventDefault();
        if (video.paused) video.play().catch(() => {});
        else video.pause();
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        video.currentTime = Math.min(video.duration || 0, video.currentTime + 10);
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        video.currentTime = Math.max(0, video.currentTime - 10);
      } else if (e.code === "KeyF") {
        e.preventDefault();
        toggleNormalFullscreen();
      } else if (e.code === "KeyM") {
        e.preventDefault();
        video.muted = !video.muted;
      } else if (e.code === "KeyD" && options.onToggleDanmaku) {
        if (options.onToggleDanmaku() !== false) {
          e.preventDefault();
        }
      }
    },
    { signal }
  );

  void startPlayback();

  return {
    getVideoElement: () => video,
    enterUpscaleFullscreen,
    setUpscaleAnimation(isAnimation: boolean) {
      if (destroyed) return;
      upscaler?.setAnimation(isAnimation);
    },
    setDanmakuEnabled(enabled: boolean) {
      if (destroyed) return;
      danmaku?.setEnabled(enabled);
    },
    setDanmakuComments(nextComments: DanmakuTuple[]) {
      if (destroyed) return;
      danmaku?.setComments(nextComments);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      playbackGen++;
      isUpscaleMode = false;
      isContainerFullscreen = false;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (controlsTimer) {
        clearTimeout(controlsTimer);
        controlsTimer = null;
      }
      ac.abort();
      danmaku?.destroy();
      danmaku = null;
      upscaler?.destroy();
      upscaler = null;
      fsBtn?.remove();
      fsBtn = null;
      container.classList.remove(
        "is-upscaling",
        "is-controls-visible",
        "has-custom-fs"
      );
      destroyHlsInstance();
      try {
        video.pause();
      } catch {}
      video.removeAttribute("src");
      try {
        video.load();
      } catch {}
      video.remove();
    },
  };
}

import { onLangChange, t } from "../i18n";
import { icons } from "../icons";

export interface PlayerControlsOptions {
  container: HTMLElement;
  video: HTMLVideoElement;
  signal: AbortSignal;
  canUpscale: boolean;
  isUpscaleActive: () => boolean;
  onToggleUpscale: () => void;
  isDanmakuAllowed: () => boolean;
  isDanmakuActive: () => boolean;
  onToggleDanmaku?: () => boolean | void;
  isFullscreen: () => boolean;
  onToggleFullscreen: () => void;
  onVisibilityChange?: (visible: boolean) => void;
}

export interface PlayerControlsController {
  syncState: () => void;
  syncLang: () => void;
  showControls: (keepOpen?: boolean) => void;
  isMenuOpen: () => boolean;
  closeMenu: () => void;
  destroy: () => void;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2];

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const padSecs = secs < 10 ? `0${secs}` : `${secs}`;
  if (hrs > 0) {
    const padMins = mins < 10 ? `0${mins}` : `${mins}`;
    return `${hrs}:${padMins}:${padSecs}`;
  }
  return `${mins}:${padSecs}`;
}

function stopEvent(e: Event): void {
  e.stopPropagation();
}

export function createPlayerControls(
  options: PlayerControlsOptions
): PlayerControlsController {
  const { container, video, signal } = options;

  let destroyed = false;
  let controlsTimer: ReturnType<typeof setTimeout> | null = null;
  let singleClickTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerOverBar = false;
  let isDraggingSeek = false;
  let dragTime = 0;
  let menuOpen = false;
  let isBuffering = false;
  let activeSeekPointerId: number | null = null;

  const layer = document.createElement("div");
  layer.className = "pctrl-layer";

  // Interactive video surface (tap/click to play-pause or toggle controls, double-click fullscreen)
  const hitArea = document.createElement("div");
  hitArea.className = "pctrl-hit-area";

  // Center buffering spinner
  const spinner = document.createElement("div");
  spinner.className = "pctrl-spinner";
  spinner.setAttribute("aria-hidden", "true");
  spinner.hidden = true;

  // Center big play / replay button when paused
  const centerPlayBtn = document.createElement("button");
  centerPlayBtn.type = "button";
  centerPlayBtn.className = "pctrl-center-play";
  centerPlayBtn.hidden = true;
  centerPlayBtn.innerHTML = icons.play("", 28);

  // Settings popover menu
  const menuEl = document.createElement("div");
  menuEl.className = "pctrl-menu";
  menuEl.setAttribute("role", "dialog");
  menuEl.hidden = true;

  // Danmaku row (desktop + Chinese UI only)
  const danmakuRow = document.createElement("button");
  danmakuRow.type = "button";
  danmakuRow.className = "pctrl-menu-row";
  danmakuRow.setAttribute("role", "switch");
  const danmakuRowLeft = document.createElement("span");
  danmakuRowLeft.className = "pctrl-menu-row-left";
  danmakuRowLeft.innerHTML = icons.danmaku("pctrl-menu-icon", 16);
  const danmakuLabelEl = document.createElement("span");
  danmakuLabelEl.className = "pctrl-menu-label";
  const danmakuKbd = document.createElement("kbd");
  danmakuKbd.className = "pctrl-kbd";
  danmakuKbd.textContent = "D";
  danmakuRowLeft.append(danmakuLabelEl, danmakuKbd);
  const danmakuSwitch = document.createElement("span");
  danmakuSwitch.className = "pctrl-switch";
  danmakuSwitch.innerHTML = `<span class="pctrl-switch-thumb"></span>`;
  danmakuRow.append(danmakuRowLeft, danmakuSwitch);

  // AI Upscale row (desktop WebGPU/WebGL2 only)
  let upscaleRow: HTMLButtonElement | null = null;
  let upscaleLabelEl: HTMLSpanElement | null = null;
  let upscaleSwitch: HTMLSpanElement | null = null;
  if (options.canUpscale) {
    upscaleRow = document.createElement("button");
    upscaleRow.type = "button";
    upscaleRow.className = "pctrl-menu-row";
    upscaleRow.setAttribute("role", "switch");
    const left = document.createElement("span");
    left.className = "pctrl-menu-row-left";
    left.innerHTML = icons.sparkles("pctrl-menu-icon", 16);
    upscaleLabelEl = document.createElement("span");
    upscaleLabelEl.className = "pctrl-menu-label";
    left.appendChild(upscaleLabelEl);
    upscaleSwitch = document.createElement("span");
    upscaleSwitch.className = "pctrl-switch";
    upscaleSwitch.innerHTML = `<span class="pctrl-switch-thumb"></span>`;
    upscaleRow.append(left, upscaleSwitch);
  }

  // Speed selector section
  const speedSection = document.createElement("div");
  speedSection.className = "pctrl-menu-section";
  const speedHeader = document.createElement("div");
  speedHeader.className = "pctrl-menu-section-title";
  const speedPillsWrap = document.createElement("div");
  speedPillsWrap.className = "pctrl-speed-pills";
  const speedPills: { rate: number; btn: HTMLButtonElement }[] = [];
  SPEED_OPTIONS.forEach((rate) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pctrl-speed-pill";
    btn.textContent = `${rate}x`;
    btn.addEventListener(
      "click",
      (e) => {
        e.stopPropagation();
        video.playbackRate = rate;
        syncState();
        showControls(false);
      },
      { signal }
    );
    speedPillsWrap.appendChild(btn);
    speedPills.push({ rate, btn });
  });
  speedSection.append(speedHeader, speedPillsWrap);

  // Picture-in-Picture row (where supported)
  const canPip =
    typeof document !== "undefined" &&
    Boolean((document as any).pictureInPictureEnabled) &&
    typeof (video as any).requestPictureInPicture === "function";
  let pipRow: HTMLButtonElement | null = null;
  let pipLabelEl: HTMLSpanElement | null = null;
  if (canPip) {
    pipRow = document.createElement("button");
    pipRow.type = "button";
    pipRow.className = "pctrl-menu-row";
    const left = document.createElement("span");
    left.className = "pctrl-menu-row-left";
    left.innerHTML = icons.pip("pctrl-menu-icon", 16);
    pipLabelEl = document.createElement("span");
    pipLabelEl.className = "pctrl-menu-label";
    left.appendChild(pipLabelEl);
    pipRow.appendChild(left);
    pipRow.addEventListener(
      "click",
      (e) => {
        e.stopPropagation();
        closeMenu();
        try {
          if ((document as any).pictureInPictureElement === video) {
            void (document as any).exitPictureInPicture?.();
          } else {
            void (video as any).requestPictureInPicture?.();
          }
        } catch {}
        pipRow?.blur();
      },
      { signal }
    );
  }

  menuEl.appendChild(danmakuRow);
  if (upscaleRow) menuEl.appendChild(upscaleRow);
  menuEl.appendChild(speedSection);
  if (pipRow) menuEl.appendChild(pipRow);

  // Bottom bar
  const bar = document.createElement("div");
  bar.className = "pctrl-bar";

  // Seek progress bar
  const progress = document.createElement("div");
  progress.className = "pctrl-progress";
  progress.setAttribute("role", "slider");
  progress.tabIndex = 0;

  const progressTrack = document.createElement("div");
  progressTrack.className = "pctrl-progress-track";
  const progressBuffered = document.createElement("div");
  progressBuffered.className = "pctrl-progress-buffered";
  const progressPlayed = document.createElement("div");
  progressPlayed.className = "pctrl-progress-played";
  const progressThumb = document.createElement("div");
  progressThumb.className = "pctrl-progress-thumb";
  progressTrack.append(progressBuffered, progressPlayed, progressThumb);

  const progressTooltip = document.createElement("div");
  progressTooltip.className = "pctrl-progress-tooltip";
  progressTooltip.hidden = true;

  progress.append(progressTrack, progressTooltip);

  // Controls row
  const row = document.createElement("div");
  row.className = "pctrl-row";

  const leftGroup = document.createElement("div");
  leftGroup.className = "pctrl-left";

  const playBtn = document.createElement("button");
  playBtn.type = "button";
  playBtn.className = "pctrl-btn pctrl-play-btn";

  const volumeGroup = document.createElement("div");
  volumeGroup.className = "pctrl-volume";
  const muteBtn = document.createElement("button");
  muteBtn.type = "button";
  muteBtn.className = "pctrl-btn pctrl-mute-btn";
  const volSlider = document.createElement("input");
  volSlider.type = "range";
  volSlider.className = "pctrl-vol-slider";
  volSlider.min = "0";
  volSlider.max = "1";
  volSlider.step = "0.02";
  volumeGroup.append(muteBtn, volSlider);

  const timeEl = document.createElement("div");
  timeEl.className = "pctrl-time";
  const timeCurEl = document.createElement("span");
  timeCurEl.className = "pctrl-time-cur";
  timeCurEl.textContent = "0:00";
  const timeSepEl = document.createElement("span");
  timeSepEl.className = "pctrl-time-sep";
  timeSepEl.textContent = "/";
  const timeDurEl = document.createElement("span");
  timeDurEl.className = "pctrl-time-dur";
  timeDurEl.textContent = "0:00";
  timeEl.append(timeCurEl, timeSepEl, timeDurEl);

  leftGroup.append(playBtn, volumeGroup, timeEl);

  const rightGroup = document.createElement("div");
  rightGroup.className = "pctrl-right";

  const settingsBtn = document.createElement("button");
  settingsBtn.type = "button";
  settingsBtn.className = "pctrl-btn pctrl-settings-btn";
  settingsBtn.setAttribute("aria-haspopup", "dialog");
  settingsBtn.setAttribute("aria-expanded", "false");
  settingsBtn.innerHTML = `${icons.settings("", 18)}<span class="pctrl-settings-dot" hidden></span>`;
  const settingsDot = settingsBtn.querySelector<HTMLSpanElement>(
    ".pctrl-settings-dot"
  )!;

  const fsBtn = document.createElement("button");
  fsBtn.type = "button";
  fsBtn.className = "pctrl-btn pctrl-fs-btn";

  rightGroup.append(settingsBtn, fsBtn);
  row.append(leftGroup, rightGroup);
  bar.append(progress, row);

  layer.append(hitArea, spinner, centerPlayBtn, menuEl, bar);
  container.appendChild(layer);

  // Helper queries & visual syncing
  const getDuration = (): number => {
    const dur = video.duration;
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  };

  const setControlsVisibleClass = (visible: boolean) => {
    const had = container.classList.contains("is-controls-visible");
    if (visible !== had) {
      container.classList.toggle("is-controls-visible", visible);
      options.onVisibilityChange?.(visible);
    }
  };

  const clearControlsTimer = () => {
    if (controlsTimer) {
      clearTimeout(controlsTimer);
      controlsTimer = null;
    }
  };

  const showControls = (keepOpen = false) => {
    if (destroyed) return;
    clearControlsTimer();
    const pinned =
      video.paused || video.ended || isDraggingSeek || menuOpen || pointerOverBar;

    if (keepOpen || pinned) {
      setControlsVisibleClass(true);
      if (!pinned) {
        controlsTimer = setTimeout(() => {
          if (
            !destroyed &&
            !video.paused &&
            !video.ended &&
            !isDraggingSeek &&
            !menuOpen &&
            !pointerOverBar
          ) {
            setControlsVisibleClass(false);
          }
        }, 2500);
      }
    } else {
      setControlsVisibleClass(false);
    }
  };

  const hideControlsNow = () => {
    if (destroyed || video.paused || video.ended || isDraggingSeek || menuOpen) {
      return;
    }
    clearControlsTimer();
    setControlsVisibleClass(false);
  };

  const closeMenu = () => {
    if (!menuOpen) return;
    menuOpen = false;
    menuEl.hidden = true;
    settingsBtn.setAttribute("aria-expanded", "false");
    settingsBtn.classList.remove("is-open");
    showControls(true);
  };

  const openMenu = () => {
    if (menuOpen) return;
    menuOpen = true;
    syncMenuRows();
    menuEl.hidden = false;
    settingsBtn.setAttribute("aria-expanded", "true");
    settingsBtn.classList.add("is-open");
    showControls(true);
  };

  const syncProgressVisual = () => {
    const dur = getDuration();
    const cur = isDraggingSeek ? dragTime : video.currentTime || 0;
    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    progressPlayed.style.width = `${pct}%`;
    progressThumb.style.left = `${pct}%`;
    timeCurEl.textContent = formatTime(cur);
    timeDurEl.textContent = formatTime(dur);

    progress.setAttribute("aria-valuemin", "0");
    progress.setAttribute("aria-valuemax", String(Math.round(dur)));
    progress.setAttribute("aria-valuenow", String(Math.round(cur)));
    progress.setAttribute(
      "aria-valuetext",
      `${formatTime(cur)} / ${formatTime(dur)}`
    );

    // Buffered range containing or after cur
    let bufferedEnd = 0;
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        const end = video.buffered.end(i);
        if (cur >= start - 0.5 && end > bufferedEnd) {
          bufferedEnd = end;
        } else if (bufferedEnd === 0 && end > 0) {
          bufferedEnd = end;
        }
      }
    } catch {}
    const bufPct =
      dur > 0 ? Math.max(pct, Math.min(100, (bufferedEnd / dur) * 100)) : 0;
    progressBuffered.style.width = `${bufPct}%`;
  };

  const syncVolumeVisual = () => {
    const muted = video.muted || video.volume === 0;
    const effVol = muted ? 0 : video.volume;
    const pct = Math.round(effVol * 100);
    volSlider.value = String(effVol);
    volSlider.style.background = `linear-gradient(to right, #ffffff ${pct}%, rgba(255, 255, 255, 0.25) ${pct}%)`;
    muteBtn.innerHTML = muted
      ? icons.volumeX("", 18)
      : effVol < 0.5
      ? icons.volume1("", 18)
      : icons.volume2("", 18);
    const muteLabel = muted ? t("player.unmuteAria") : t("player.muteAria");
    muteBtn.setAttribute("aria-label", muteLabel);
    muteBtn.title = muteLabel;
  };

  const syncMenuRows = () => {
    const dmAllowed = options.isDanmakuAllowed();
    const dmActive = dmAllowed && options.isDanmakuActive();
    danmakuRow.hidden = !dmAllowed;
    danmakuRow.setAttribute("aria-checked", String(dmActive));
    danmakuSwitch.classList.toggle("is-on", dmActive);

    const upActive = Boolean(options.canUpscale && options.isUpscaleActive());
    if (upscaleRow && upscaleSwitch) {
      upscaleRow.setAttribute("aria-checked", String(upActive));
      upscaleSwitch.classList.toggle("is-on", upActive);
    }

    const rate = video.playbackRate || 1;
    speedPills.forEach((item) => {
      const isCurrent = Math.abs(item.rate - rate) < 0.01;
      item.btn.classList.toggle("is-active", isCurrent);
      item.btn.setAttribute("aria-pressed", String(isCurrent));
    });

    const hasActiveSetting =
      dmActive || upActive || Math.abs(rate - 1) >= 0.01;
    settingsDot.hidden = !hasActiveSetting;
  };

  const syncPlaybackStatusVisual = () => {
    const isPaused = video.paused || video.ended;
    playBtn.innerHTML = isPaused ? icons.play("", 18) : icons.pause("", 18);
    const playLabel = isPaused ? t("player.playAria") : t("player.pauseAria");
    playBtn.setAttribute("aria-label", playLabel);
    playBtn.title = playLabel;

    centerPlayBtn.innerHTML = video.ended
      ? icons.refreshCw("", 26)
      : icons.play("", 28);
    centerPlayBtn.setAttribute("aria-label", t("player.playAria"));
    const showCenterPlay =
      video.paused && !isDraggingSeek && (video.ended || video.readyState >= 1);
    centerPlayBtn.hidden = !showCenterPlay;

    const showSpin =
      !video.paused &&
      !video.ended &&
      !isDraggingSeek &&
      (isBuffering || video.readyState < 3);
    spinner.hidden = !showSpin;

    const isFs = options.isFullscreen();
    fsBtn.innerHTML = isFs ? icons.minimize("", 18) : icons.maximize("", 18);
    const fsLabel = isFs
      ? t("player.exitFullscreenAria")
      : t("player.enterFullscreenAria");
    fsBtn.setAttribute("aria-label", fsLabel);
    fsBtn.title = fsLabel;
  };

  const syncLang = () => {
    if (destroyed) return;
    progress.setAttribute("aria-label", t("player.seekAria"));
    volSlider.setAttribute("aria-label", t("player.volumeAria"));
    settingsBtn.setAttribute("aria-label", t("player.settingsAria"));
    settingsBtn.title = t("player.settingsAria");
    danmakuLabelEl.textContent = t("player.danmaku");
    if (upscaleLabelEl) upscaleLabelEl.textContent = t("player.upscaleLabel");
    speedHeader.textContent = t("player.speed");
    if (pipLabelEl) pipLabelEl.textContent = t("player.pip");
    syncPlaybackStatusVisual();
    syncVolumeVisual();
    syncMenuRows();
  };

  const syncState = () => {
    if (destroyed) return;
    syncPlaybackStatusVisual();
    syncProgressVisual();
    syncVolumeVisual();
    syncMenuRows();
  };

  // Playback actions
  const togglePlay = () => {
    if (video.paused || video.ended) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  };

  // Prevent bar/menu clicks from bubbling into hitArea or container handlers
  [bar, menuEl, centerPlayBtn].forEach((el) => {
    el.addEventListener("pointerdown", stopEvent, { signal });
    el.addEventListener("mousedown", stopEvent, { signal });
    el.addEventListener("dblclick", stopEvent, { signal });
  });

  bar.addEventListener(
    "pointerenter",
    () => {
      pointerOverBar = true;
      showControls(true);
    },
    { signal }
  );
  bar.addEventListener(
    "pointerleave",
    () => {
      pointerOverBar = false;
      showControls(true);
    },
    { signal }
  );

  playBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      togglePlay();
      playBtn.blur();
    },
    { signal }
  );

  centerPlayBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      if (menuOpen) {
        closeMenu();
        return;
      }
      video.play().catch(() => {});
      centerPlayBtn.blur();
    },
    { signal }
  );

  muteBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      if (video.muted || video.volume === 0) {
        video.muted = false;
        if (video.volume === 0) video.volume = 1;
      } else {
        video.muted = true;
      }
      syncVolumeVisual();
      muteBtn.blur();
    },
    { signal }
  );

  volSlider.addEventListener(
    "input",
    () => {
      const val = parseFloat(volSlider.value);
      if (Number.isFinite(val)) {
        video.volume = Math.max(0, Math.min(1, val));
        video.muted = video.volume === 0;
        syncVolumeVisual();
      }
    },
    { signal }
  );

  settingsBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      if (menuOpen) closeMenu();
      else openMenu();
      settingsBtn.blur();
    },
    { signal }
  );

  danmakuRow.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      options.onToggleDanmaku?.();
      syncMenuRows();
    },
    { signal }
  );

  if (upscaleRow) {
    upscaleRow.addEventListener(
      "click",
      (e) => {
        e.stopPropagation();
        if (!options.isFullscreen() && !options.isUpscaleActive()) {
          closeMenu();
        }
        options.onToggleUpscale();
        syncState();
      },
      { signal }
    );
  }

  fsBtn.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      closeMenu();
      options.onToggleFullscreen();
      fsBtn.blur();
    },
    { signal }
  );

  // Seek bar scrubbing & hover time preview
  const computeProgressRatio = (clientX: number): number => {
    const rect = progress.getBoundingClientRect();
    if (!rect.width) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const updateTooltip = (clientX: number) => {
    const dur = getDuration();
    if (dur <= 0) {
      progressTooltip.hidden = true;
      return;
    }
    const rect = progress.getBoundingClientRect();
    const ratio = computeProgressRatio(clientX);
    const hoverTime = ratio * dur;
    progressTooltip.textContent = formatTime(hoverTime);
    const px = Math.max(20, Math.min(rect.width - 20, ratio * rect.width));
    progressTooltip.style.left = `${px}px`;
    progressTooltip.hidden = false;
  };

  progress.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const dur = getDuration();
      if (dur <= 0) return;
      isDraggingSeek = true;
      activeSeekPointerId = e.pointerId;
      progress.classList.add("is-dragging");
      try {
        progress.setPointerCapture(e.pointerId);
      } catch {}
      dragTime = computeProgressRatio(e.clientX) * dur;
      syncProgressVisual();
      if (e.pointerType !== "touch") {
        updateTooltip(e.clientX);
      }
      showControls(true);
    },
    { signal }
  );

  progress.addEventListener(
    "pointermove",
    (e: PointerEvent) => {
      if (isDraggingSeek && e.pointerId === activeSeekPointerId) {
        const dur = getDuration();
        if (dur > 0) {
          dragTime = computeProgressRatio(e.clientX) * dur;
          syncProgressVisual();
        }
        if (e.pointerType !== "touch") {
          updateTooltip(e.clientX);
        }
        return;
      }
      if (e.pointerType !== "touch") {
        updateTooltip(e.clientX);
      }
    },
    { signal }
  );

  const finishSeekDrag = (e: PointerEvent) => {
    if (!isDraggingSeek || e.pointerId !== activeSeekPointerId) return;
    isDraggingSeek = false;
    activeSeekPointerId = null;
    progress.classList.remove("is-dragging");
    try {
      if (progress.hasPointerCapture(e.pointerId)) {
        progress.releasePointerCapture(e.pointerId);
      }
    } catch {}
    const dur = getDuration();
    if (dur > 0) {
      try {
        video.currentTime = Math.max(0, Math.min(dur, dragTime));
      } catch {}
    }
    syncState();
    showControls(true);
  };

  progress.addEventListener("pointerup", finishSeekDrag, { signal });
  progress.addEventListener("pointercancel", finishSeekDrag, { signal });
  progress.addEventListener(
    "pointerleave",
    () => {
      if (!isDraggingSeek) {
        progressTooltip.hidden = true;
      }
    },
    { signal }
  );

  progress.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      const dur = getDuration();
      if (dur <= 0) return;
      if (e.code === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        video.currentTime = Math.max(0, video.currentTime - 5);
        syncProgressVisual();
        showControls(true);
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        video.currentTime = Math.min(dur, video.currentTime + 5);
        syncProgressVisual();
        showControls(true);
      }
    },
    { signal }
  );

  // Surface tap / click / double-click interactions
  hitArea.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      if (e.pointerType === "touch") {
        e.preventDefault();
        if (menuOpen) {
          closeMenu();
          return;
        }
        if (container.classList.contains("is-controls-visible") && !video.paused) {
          hideControlsNow();
        } else {
          showControls(true);
        }
      }
    },
    { signal }
  );

  hitArea.addEventListener(
    "click",
    (e: MouseEvent) => {
      if (menuOpen) {
        closeMenu();
        return;
      }
      // Ignore synthetic click immediately following touch tap (handled in pointerdown)
      if ((e as any).pointerType === "touch") return;
      if (singleClickTimer) clearTimeout(singleClickTimer);
      singleClickTimer = setTimeout(() => {
        singleClickTimer = null;
        if (!destroyed) togglePlay();
      }, 180);
    },
    { signal }
  );

  hitArea.addEventListener(
    "dblclick",
    (e: MouseEvent) => {
      e.preventDefault();
      if (singleClickTimer) {
        clearTimeout(singleClickTimer);
        singleClickTimer = null;
      }
      if (menuOpen) closeMenu();
      options.onToggleFullscreen();
    },
    { signal }
  );

  container.addEventListener(
    "pointermove",
    (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      showControls(true);
    },
    { signal }
  );

  container.addEventListener(
    "pointerleave",
    () => {
      pointerOverBar = false;
      showControls(false);
    },
    { signal }
  );

  // Outside click & Escape close settings popover
  document.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      if (!menuOpen) return;
      const target = e.target as Node | null;
      if (
        target &&
        (menuEl.contains(target) || settingsBtn.contains(target))
      ) {
        return;
      }
      closeMenu();
    },
    { capture: true, signal }
  );

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (e.code === "Escape" && menuOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
      }
    },
    { capture: true, signal }
  );

  // Sync with HTMLMediaElement lifecycle events
  const onVideoPlay = () => {
    isBuffering = false;
    syncPlaybackStatusVisual();
    showControls(true);
  };
  const onVideoPauseOrEnd = () => {
    isBuffering = false;
    syncState();
    showControls(true);
  };
  const onBuffering = () => {
    isBuffering = true;
    syncPlaybackStatusVisual();
  };
  const onReady = () => {
    isBuffering = false;
    syncState();
  };

  video.addEventListener("loadstart", onBuffering, { signal });
  video.addEventListener("waiting", onBuffering, { signal });
  video.addEventListener("seeking", onBuffering, { signal });
  video.addEventListener("playing", onVideoPlay, { signal });
  video.addEventListener("play", onVideoPlay, { signal });
  video.addEventListener("canplay", onReady, { signal });
  video.addEventListener("canplaythrough", onReady, { signal });
  video.addEventListener("loadedmetadata", syncState, { signal });
  video.addEventListener("durationchange", syncProgressVisual, { signal });
  video.addEventListener("timeupdate", syncProgressVisual, { signal });
  video.addEventListener("progress", syncProgressVisual, { signal });
  video.addEventListener("seeked", onReady, { signal });
  video.addEventListener("pause", onVideoPauseOrEnd, { signal });
  video.addEventListener("ended", onVideoPauseOrEnd, { signal });
  video.addEventListener("error", onReady, { signal });
  video.addEventListener("volumechange", syncVolumeVisual, { signal });
  video.addEventListener("ratechange", syncMenuRows, { signal });

  onLangChange(syncLang, signal);

  syncLang();
  syncState();
  showControls(true);

  return {
    syncState,
    syncLang,
    showControls,
    isMenuOpen: () => menuOpen,
    closeMenu,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearControlsTimer();
      if (singleClickTimer) {
        clearTimeout(singleClickTimer);
        singleClickTimer = null;
      }
      layer.remove();
    },
  };
}

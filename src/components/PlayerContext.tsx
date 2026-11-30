"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  BookBookmark,
  BookChapter,
  BookshelfBook,
} from "@/lib/storytel/types";
import { AmbienceEngine, type AmbienceSound } from "@/lib/ambience";

export interface DesktopUpdateState {
  status:
    | "idle"
    | "checking"
    | "available"
    | "manual-available"
    | "downloading"
    | "downloaded"
    | "not-available"
    | "error";
  version?: string;
  percent?: number;
  releaseUrl?: string;
  error?: string;
}

export interface DesktopDownloadItem {
  id: string;
  fileName: string;
  savePath: string;
  totalBytes: number;
  receivedBytes: number;
  percent: number;
  state: "downloading" | "completed" | "failed" | "cancelled";
  startedAt: string;
  completedAt?: string;
}

export interface StorytelDesktopBridge {
  isElectron?: boolean;
  toggleMiniMode?: () => Promise<boolean>;
  setMiniMode?: (enabled: boolean) => Promise<boolean>;
  getMiniMode?: () => Promise<boolean>;
  sendPlayerState?: (state: { isPlaying: boolean; title?: string }) => void;
  checkForUpdates?: () => Promise<DesktopUpdateState>;
  downloadUpdate?: () => Promise<boolean>;
  installUpdate?: () => Promise<boolean>;
  getUpdateStatus?: () => Promise<DesktopUpdateState>;
  getDesktopDownloads?: () => Promise<DesktopDownloadItem[]>;
  clearDesktopDownloads?: () => Promise<DesktopDownloadItem[]>;
  showItemInFolder?: (filePath: string) => Promise<boolean>;
  openPath?: (filePath: string) => Promise<boolean>;
  onMiniModeChange?: (cb: (isMini: boolean) => void) => () => void;
  onTrayCommand?: (cb: (cmd: "toggle-play" | "skip-back" | "skip-forward") => void) => () => void;
  onUpdateStatus?: (cb: (state: DesktopUpdateState) => void) => () => void;
  onDownloadUpdated?: (cb: (item: DesktopDownloadItem) => void) => () => void;
}

declare global {
  interface Window {
    storytelDesktop?: StorytelDesktopBridge;
  }
}

export interface PlayingBook {
  id: string;
  abookId?: string | null;
  title: string;
  authors: string;
  narrators?: string;
  coverUrl: string;
  durationMs: number;
  positionMs?: number;
}

export type SleepTimerMode =
  | { type: "off" }
  | { type: "countdown"; endsAt: number; remainingSec: number }
  | { type: "end_of_chapter"; chapterIndex: number };

interface PlayerContextValue {
  currentBook: PlayingBook | null;
  isPlaying: boolean;
  isBuffering: boolean;
  currentTime: number; // seconds
  duration: number; // seconds
  playbackRate: number;
  volume: number;
  isMuted: boolean;
  voiceBoost: boolean;
  silenceTrim: boolean;
  ambienceSound: AmbienceSound;
  ambienceVolume: number;
  isElectronApp: boolean;
  isElectronMini: boolean;
  chapters: BookChapter[];
  activeChapter: BookChapter | null;
  bookmarks: BookBookmark[];
  sleepTimer: SleepTimerMode;
  error: string | null;
  playBook: (book: PlayingBook, startSeconds?: number) => Promise<void>;
  togglePlay: () => void;
  seek: (seconds: number) => void;
  skip: (deltaSeconds: number) => void;
  setPlaybackRate: (rate: number) => void;
  setVolume: (vol: number) => void;
  toggleMute: () => void;
  setVoiceBoost: (enabled: boolean) => void;
  setSilenceTrim: (enabled: boolean) => void;
  setAmbienceSound: (sound: AmbienceSound) => void;
  setAmbienceVolume: (vol: number) => void;
  toggleElectronMini: () => Promise<void>;
  setSleepMinutes: (minutes: number | null) => void;
  setSleepEndOfChapter: () => void;
  jumpToChapter: (chapter: BookChapter) => void;
  addQuickBookmark: (note: string) => Promise<boolean>;
  deleteBookmark: (bookmarkId: string) => Promise<void>;
  refreshBookmarks: () => Promise<void>;
  syncPositionNow: () => Promise<void>;
  stopPlayer: () => void;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

const RATE_STORAGE_KEY = "st_studio_playback_rate";
const VOL_STORAGE_KEY = "st_studio_volume";
const LAST_PLAYED_STORAGE_KEY = "st_studio_last_played";
const VOICE_BOOST_KEY = "st_studio_voice_boost";
const SILENCE_TRIM_KEY = "st_studio_silence_trim";
const AMBIENCE_SOUND_KEY = "st_studio_ambience_sound";
const AMBIENCE_VOL_KEY = "st_studio_ambience_vol";

export function PlayerProvider({ children }: { children: React.ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [currentBook, setCurrentBook] = useState<PlayingBook | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRateState] = useState(1);
  const [volume, setVolumeState] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [voiceBoost, setVoiceBoostState] = useState(false);
  const [silenceTrim, setSilenceTrimState] = useState(false);
  const [ambienceSound, setAmbienceSoundState] = useState<AmbienceSound>("off");
  const [ambienceVolume, setAmbienceVolumeState] = useState(0.35);
  const [isElectronApp, setIsElectronApp] = useState(false);
  const [isElectronMini, setIsElectronMini] = useState(false);
  const [chapters, setChapters] = useState<BookChapter[]>([]);
  const [bookmarks, setBookmarks] = useState<BookBookmark[]>([]);
  const [sleepTimer, setSleepTimer] = useState<SleepTimerMode>({ type: "off" });
  const [error, setError] = useState<string | null>(null);

  const ambienceRef = useRef<AmbienceEngine | null>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null);
  const compressorRef = useRef<DynamicsCompressorNode | null>(null);
  const boostGainRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);

  const pendingSeekRef = useRef<number | null>(null);
  const lastSyncRef = useRef<number>(0);
  const currentBookRef = useRef<PlayingBook | null>(null);
  const isPlayingRef = useRef<boolean>(false);
  const listeningAccRef = useRef<number>(0);

  currentBookRef.current = currentBook;
  isPlayingRef.current = isPlaying;

  // Restore saved playback rate, volume, and DSP toggles
  useEffect(() => {
    try {
      const savedRate = parseFloat(localStorage.getItem(RATE_STORAGE_KEY) || "1");
      if (savedRate >= 0.5 && savedRate <= 3) setPlaybackRateState(savedRate);
      const savedVol = parseFloat(localStorage.getItem(VOL_STORAGE_KEY) || "1");
      if (savedVol >= 0 && savedVol <= 1) setVolumeState(savedVol);
      if (localStorage.getItem(VOICE_BOOST_KEY) === "1") setVoiceBoostState(true);
      if (localStorage.getItem(SILENCE_TRIM_KEY) === "1") setSilenceTrimState(true);
      const savedAmbVol = parseFloat(localStorage.getItem(AMBIENCE_VOL_KEY) || "0.35");
      if (!Number.isNaN(savedAmbVol) && savedAmbVol >= 0 && savedAmbVol <= 1) {
        setAmbienceVolumeState(savedAmbVol);
      }
      const savedAmb = localStorage.getItem(AMBIENCE_SOUND_KEY) as AmbienceSound | null;
      if (savedAmb && ["off", "rain", "fireplace", "library", "train"].includes(savedAmb)) {
        setAmbienceSoundState(savedAmb);
      }
    } catch {
      // ignore
    }
  }, []);

  // Initialize & sync AmbienceEngine
  useEffect(() => {
    if (!ambienceRef.current) {
      ambienceRef.current = new AmbienceEngine();
    }
    return () => {
      ambienceRef.current?.destroy();
      ambienceRef.current = null;
    };
  }, []);

  const setAmbienceSound = useCallback((sound: AmbienceSound) => {
    setAmbienceSoundState(sound);
    ambienceRef.current?.setSound(sound);
    try {
      localStorage.setItem(AMBIENCE_SOUND_KEY, sound);
    } catch {}
  }, []);

  const setAmbienceVolume = useCallback((vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    setAmbienceVolumeState(clamped);
    ambienceRef.current?.setVolume(clamped);
    try {
      localStorage.setItem(AMBIENCE_VOL_KEY, String(clamped));
    } catch {}
  }, []);

  useEffect(() => {
    ambienceRef.current?.setVolume(ambienceVolume);
  }, [ambienceVolume]);

  useEffect(() => {
    if (ambienceSound !== "off") {
      ambienceRef.current?.setSound(ambienceSound);
    }
  }, [ambienceSound]);

  // Electron Desktop & Android TV media command bridge
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.storytelDesktop : undefined;
    const handleMediaCmd = (cmd: "toggle-play" | "skip-back" | "skip-forward") => {
      if (cmd === "toggle-play") {
        const audio = audioRef.current;
        if (!audio || !currentBookRef.current) return;
        if (audio.paused) void audio.play().catch(() => {});
        else {
          audio.pause();
          void syncPositionNow();
        }
      } else if (cmd === "skip-back") {
        const audio = audioRef.current;
        if (audio) {
          const next = Math.max(0, (audio.currentTime || 0) - 15);
          audio.currentTime = next;
          setCurrentTime(next);
        }
      } else if (cmd === "skip-forward") {
        const audio = audioRef.current;
        if (audio) {
          const next = Math.min(audio.duration || (audio.currentTime || 0) + 15, (audio.currentTime || 0) + 15);
          audio.currentTime = next;
          setCurrentTime(next);
        }
      }
    };

    const onTvCmd = (ev: Event) => {
      const cmd = (ev as CustomEvent<"toggle-play" | "skip-back" | "skip-forward">).detail;
      if (cmd) handleMediaCmd(cmd);
    };
    window.addEventListener("storytel-tv-command", onTvCmd);

    let unsubMini: (() => void) | undefined;
    let unsubTray: (() => void) | undefined;
    if (bridge?.isElectron) {
      setIsElectronApp(true);
      void bridge.getMiniMode?.().then((v) => setIsElectronMini(Boolean(v))).catch(() => {});
      unsubMini = bridge.onMiniModeChange?.((v) => setIsElectronMini(v));
      unsubTray = bridge.onTrayCommand?.(handleMediaCmd);
    }
    return () => {
      window.removeEventListener("storytel-tv-command", onTvCmd);
      unsubMini?.();
      unsubTray?.();
    };
  }, []);

  useEffect(() => {
    window.storytelDesktop?.sendPlayerState?.({
      isPlaying,
      title: currentBook?.title || "",
    });
    window.storytelAndroidTv?.sendPlayerState?.(
      isPlaying,
      currentBook?.title || "",
    );
  }, [isPlaying, currentBook?.title]);

  const toggleElectronMini = useCallback(async () => {
    const bridge = window.storytelDesktop;
    if (!bridge?.toggleMiniMode) return;
    const next = await bridge.toggleMiniMode();
    setIsElectronMini(Boolean(next));
  }, []);

  const setVoiceBoost = useCallback((enabled: boolean) => {
    setVoiceBoostState(enabled);
    try {
      localStorage.setItem(VOICE_BOOST_KEY, enabled ? "1" : "0");
    } catch {}
  }, []);

  const setSilenceTrim = useCallback((enabled: boolean) => {
    setSilenceTrimState(enabled);
    try {
      localStorage.setItem(SILENCE_TRIM_KEY, enabled ? "1" : "0");
    } catch {}
  }, []);

  // Web Audio API Pipeline: Voice Boost (DynamicsCompressor + Gain) & Silence Trimming (AnalyserNode)
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || (!voiceBoost && !silenceTrim)) {
      if (audio && audio.playbackRate !== playbackRate) {
        audio.playbackRate = playbackRate;
      }
      if (boostGainRef.current) {
        boostGainRef.current.gain.value = 1;
      }
      return;
    }

    try {
      if (!audioCtxRef.current && typeof window !== "undefined") {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          const source = ctx.createMediaElementSource(audio);
          const compressor = ctx.createDynamicsCompressor();
          compressor.threshold.value = -24;
          compressor.knee.value = 20;
          compressor.ratio.value = 4;
          compressor.attack.value = 0.005;
          compressor.release.value = 0.15;

          const gain = ctx.createGain();
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;

          source.connect(compressor);
          compressor.connect(gain);
          gain.connect(analyser);
          analyser.connect(ctx.destination);

          audioCtxRef.current = ctx;
          sourceNodeRef.current = source;
          compressorRef.current = compressor;
          boostGainRef.current = gain;
          analyserRef.current = analyser;
        }
      }

      if (audioCtxRef.current?.state === "suspended" && isPlaying) {
        void audioCtxRef.current.resume();
      }
      if (boostGainRef.current) {
        boostGainRef.current.gain.value = voiceBoost ? 1.45 : 1.0;
      }
      if (compressorRef.current) {
        compressorRef.current.ratio.value = voiceBoost ? 5 : 1;
      }
    } catch {
      // ignore Web Audio initialization issues
    }

    if (!silenceTrim || !isPlaying || !analyserRef.current) {
      if (audio.playbackRate !== playbackRate) {
        audio.playbackRate = playbackRate;
      }
      return;
    }

    const dataArr = new Uint8Array(analyserRef.current.fftSize);
    let silentSince: number | null = null;
    const timer = setInterval(() => {
      const analyser = analyserRef.current;
      const el = audioRef.current;
      if (!analyser || !el || el.paused) return;

      analyser.getByteTimeDomainData(dataArr);
      let sumSq = 0;
      for (let i = 0; i < dataArr.length; i++) {
        const norm = (dataArr[i] - 128) / 128;
        sumSq += norm * norm;
      }
      const rms = Math.sqrt(sumSq / dataArr.length);

      if (rms < 0.012) {
        if (!silentSince) silentSince = Date.now();
        else if (Date.now() - silentSince > 350) {
          const targetBoosted = Math.min(3.0, Number((playbackRate * 1.75).toFixed(2)));
          if (el.playbackRate !== targetBoosted) el.playbackRate = targetBoosted;
        }
      } else {
        silentSince = null;
        if (el.playbackRate !== playbackRate) el.playbackRate = playbackRate;
      }
    }, 120);

    return () => {
      clearInterval(timer);
      if (audioRef.current && audioRef.current.playbackRate !== playbackRate) {
        audioRef.current.playbackRate = playbackRate;
      }
    };
  }, [voiceBoost, silenceTrim, isPlaying, playbackRate]);

  // Save active book & playback position to localStorage for persistence across reloads
  useEffect(() => {
    if (!currentBook) return;
    try {
      localStorage.setItem(
        LAST_PLAYED_STORAGE_KEY,
        JSON.stringify({
          book: currentBook,
          positionSec: currentTime,
          duration,
          updatedAt: Date.now(),
        }),
      );
    } catch {}
  }, [currentBook, currentTime, duration]);

  // Restore last played book on app mount so refreshing the page preserves playback state
  useEffect(() => {
    try {
      const raw = localStorage.getItem(LAST_PLAYED_STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data?.book?.id) return;

      const book: PlayingBook = data.book;
      const initialSec = Math.max(0, Number(data.positionSec) || 0);

      setCurrentBook(book);
      if (book.durationMs > 0) {
        setDuration(book.durationMs / 1000);
      }
      setCurrentTime(initialSec);
      pendingSeekRef.current = initialSec;

      const isLocal = book.id.startsWith("local-");
      const audio = audioRef.current;
      if (audio) {
        if (isLocal) {
          audio.src = `/api/local-books/${encodeURIComponent(book.id)}/stream`;
        } else {
          const query = book.abookId
            ? `?abookId=${encodeURIComponent(book.abookId)}`
            : "";
          audio.src = `/api/stream/${encodeURIComponent(book.id)}${query}`;
        }
      }

      if (!isLocal) {
        // Pre-fetch chapters & bookmarks so chapters list is ready
        fetch(`/api/books/${encodeURIComponent(book.id)}?quick=1`)
          .then((r) => (r.ok ? r.json() : null))
          .then((detail) => {
            if (!detail) return;
            if (Array.isArray(detail.chapters)) setChapters(detail.chapters);
          if (Array.isArray(detail.bookmarks)) setBookmarks(detail.bookmarks);
          if (detail.durationMs > 0) setDuration(detail.durationMs / 1000);
        })
        .catch(() => {});
      }
    } catch {
      // ignore
    }
  }, []);

  // Create single HTMLAudioElement
  useEffect(() => {
    const audio = new Audio();
    audio.preload = "metadata";
    audioRef.current = audio;

    const onPlay = () => {
      setIsPlaying(true);
      setIsBuffering(false);
    };
    const onPlaying = () => {
      setIsPlaying(true);
      setIsBuffering(false);
    };
    const onPause = () => {
      setIsPlaying(false);
    };
    const onWaiting = () => setIsBuffering(true);
    const onCanPlay = () => {
      setIsBuffering(false);
      if (pendingSeekRef.current !== null) {
        const target = pendingSeekRef.current;
        pendingSeekRef.current = null;
        if (Number.isFinite(target) && target >= 0 && Math.abs((audio.currentTime || 0) - target) > 1.5) {
          audio.currentTime = target;
          setCurrentTime(target);
        }
      }
    };
    const onLoadedMetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      }
      if (pendingSeekRef.current !== null) {
        const target = pendingSeekRef.current;
        pendingSeekRef.current = null;
        if (Number.isFinite(target) && target >= 0 && Math.abs((audio.currentTime || 0) - target) > 1.5) {
          audio.currentTime = target;
          setCurrentTime(target);
        }
      }
    };
    const onTimeUpdate = () => {
      setCurrentTime(audio.currentTime || 0);
    };
    const onError = () => {
      setIsBuffering(false);
      setIsPlaying(false);
      setError("Ses akışı yüklenirken hata oluştu.");
    };

    audio.addEventListener("play", onPlay);
    audio.addEventListener("playing", onPlaying);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("waiting", onWaiting);
    audio.addEventListener("canplay", onCanPlay);
    audio.addEventListener("canplaythrough", onCanPlay);
    audio.addEventListener("loadedmetadata", onLoadedMetadata);
    audio.addEventListener("timeupdate", onTimeUpdate);
    audio.addEventListener("error", onError);

    return () => {
      audio.pause();
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("playing", onPlaying);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("waiting", onWaiting);
      audio.removeEventListener("canplay", onCanPlay);
      audio.removeEventListener("canplaythrough", onCanPlay);
      audio.removeEventListener("loadedmetadata", onLoadedMetadata);
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.removeEventListener("error", onError);
      audio.src = "";
    };
  }, []);

  // Sync playbackRate & volume to audio element
  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = isMuted ? 0 : volume;
    }
  }, [volume, isMuted]);

  const activeChapter = useMemo(() => {
    if (chapters.length === 0) return null;
    const ms = currentTime * 1000;
    for (let i = chapters.length - 1; i >= 0; i--) {
      if (ms >= chapters[i].startMs) return chapters[i];
    }
    return chapters[0];
  }, [chapters, currentTime]);

  const syncPositionNow = useCallback(async () => {
    const book = currentBookRef.current;
    const audio = audioRef.current;
    if (!book || !audio || !Number.isFinite(audio.currentTime)) return;
    const positionMs = Math.round(audio.currentTime * 1000);
    try {
      await fetch("/api/bookmarks/position", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consumableId: book.id, positionMs }),
      });
      lastSyncRef.current = Date.now();
    } catch {
      // non-fatal
    }
  }, []);

  // Periodic position sync & listening stats every 15s while playing
  useEffect(() => {
    if (!isPlaying || !currentBook) return;
    const interval = setInterval(() => {
      listeningAccRef.current += 15;
      void syncPositionNow();
      const audio = audioRef.current;
      void fetch("/api/stats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seconds: 15,
          book: {
            id: currentBook.id,
            title: currentBook.title,
            authors: currentBook.authors,
            coverUrl: currentBook.coverUrl,
            positionMs: Math.round((audio?.currentTime || 0) * 1000),
            durationMs:
              Math.round((audio?.duration || 0) * 1000) || currentBook.durationMs,
          },
        }),
      }).catch(() => {});
    }, 15000);

    return () => clearInterval(interval);
  }, [isPlaying, currentBook, syncPositionNow]);

  // Sync position on tab close via sendBeacon
  useEffect(() => {
    const handleUnload = () => {
      const book = currentBookRef.current;
      const audio = audioRef.current;
      if (!book || !audio || !audio.currentTime) return;
      const payload = JSON.stringify({
        consumableId: book.id,
        positionMs: Math.round(audio.currentTime * 1000),
      });
      navigator.sendBeacon?.(
        "/api/bookmarks/position",
        new Blob([payload], { type: "application/json" }),
      );
    };
    window.addEventListener("beforeunload", handleUnload);
    return () => window.removeEventListener("beforeunload", handleUnload);
  }, []);

  // Sleep timer ticker with Soft Fade-out (last 10s linear attenuation)
  useEffect(() => {
    if (sleepTimer.type === "off") return;

    const restoreVolumes = () => {
      if (audioRef.current) {
        audioRef.current.volume = isMuted ? 0 : volume;
      }
      ambienceRef.current?.setVolume(ambienceVolume);
    };

    if (sleepTimer.type === "countdown") {
      const timer = setInterval(() => {
        const remaining = Math.max(
          0,
          Math.ceil((sleepTimer.endsAt - Date.now()) / 1000),
        );

        // Soft fade-out during the final 10 seconds
        if (remaining > 0 && remaining <= 10) {
          const factor = remaining / 10;
          if (audioRef.current && !isMuted) {
            audioRef.current.volume = Math.max(0, volume * factor);
          }
          ambienceRef.current?.setVolume(ambienceVolume * factor);
        }

        if (remaining <= 0) {
          audioRef.current?.pause();
          restoreVolumes();
          if (ambienceSound !== "off") {
            setAmbienceSound("off");
          }
          void syncPositionNow();
          setSleepTimer({ type: "off" });
        } else {
          setSleepTimer((prev) =>
            prev.type === "countdown"
              ? { ...prev, remainingSec: remaining }
              : prev,
          );
        }
      }, 1000);
      return () => {
        clearInterval(timer);
        restoreVolumes();
      };
    }

    if (
      sleepTimer.type === "end_of_chapter" &&
      activeChapter &&
      activeChapter.index !== sleepTimer.chapterIndex
    ) {
      // Quick 2-second soft fade-out at chapter end
      ambienceRef.current?.fadeOut(2);
      const steps = 10;
      let step = 0;
      const startVol = isMuted ? 0 : volume;
      const fadeTimer = setInterval(() => {
        step++;
        if (audioRef.current) {
          audioRef.current.volume = Math.max(0, startVol * (1 - step / steps));
        }
        if (step >= steps) {
          clearInterval(fadeTimer);
          audioRef.current?.pause();
          restoreVolumes();
          if (ambienceSound !== "off") {
            setAmbienceSound("off");
          }
          void syncPositionNow();
          setSleepTimer({ type: "off" });
        }
      }, 200);
      return () => {
        clearInterval(fadeTimer);
        restoreVolumes();
      };
    }
  }, [sleepTimer, activeChapter, syncPositionNow, volume, isMuted, ambienceVolume, ambienceSound, setAmbienceSound]);

  const playBook = useCallback(
    async (book: PlayingBook, startSeconds?: number) => {
      const audio = audioRef.current;
      if (!audio) return;

      // Sync previous book position before switching
      if (currentBookRef.current && currentBookRef.current.id !== book.id) {
        void syncPositionNow();
      }

      setError(null);
      setIsBuffering(true);
      setCurrentBook(book);
      setChapters([]);
      setBookmarks([]);
      setSleepTimer({ type: "off" });
      if (book.durationMs > 0) {
        setDuration(book.durationMs / 1000);
      }

      const initialSec =
        typeof startSeconds === "number"
          ? startSeconds
          : (book.positionMs ?? 0) / 1000;

      pendingSeekRef.current = initialSec > 0 ? initialSec : null;
      setCurrentTime(initialSec);

      const isLocal = book.id.startsWith("local-");

      // Start streaming IMMEDIATELY without waiting for /api/books/[id] metadata
      if (isLocal) {
        audio.src = `/api/local-books/${encodeURIComponent(book.id)}/stream`;
      } else {
        const query = book.abookId
          ? `?abookId=${encodeURIComponent(book.abookId)}`
          : "";
        audio.src = `/api/stream/${encodeURIComponent(book.id)}${query}`;
      }
      audio.playbackRate = playbackRate;
      audio.volume = isMuted ? 0 : volume;

      const playPromise = audio.play();

      // Fetch metadata (position, chapters, bookmarks) in parallel in the background
      if (!isLocal) {
        void fetch(`/api/books/${encodeURIComponent(book.id)}?quick=1`)
          .then((r) => (r.ok ? r.json() : null))
          .then((detail) => {
            if (!detail || currentBookRef.current?.id !== book.id) return;
            if (Array.isArray(detail.chapters)) setChapters(detail.chapters);
            if (Array.isArray(detail.bookmarks)) setBookmarks(detail.bookmarks);
            if (detail.durationMs > 0) {
              setDuration(detail.durationMs / 1000);
            }
            if (
              typeof startSeconds !== "number" &&
              typeof detail.positionMs === "number" &&
              detail.positionMs > 0
            ) {
              const serverSec = detail.positionMs / 1000;
              if (Math.abs((audio.currentTime || 0) - serverSec) > 3) {
                if (audio.readyState >= 1) {
                  audio.currentTime = serverSec;
                  setCurrentTime(serverSec);
                } else {
                  pendingSeekRef.current = serverSec;
                }
              }
            }
          })
          .catch(() => {});
      }

      try {
        await playPromise;
      } catch {
        setIsBuffering(false);
      }
    },
    [playbackRate, volume, isMuted, syncPositionNow],
  );

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !currentBookRef.current) return;
    if (audio.paused) {
      void audio.play().catch(() => {});
    } else {
      audio.pause();
      void syncPositionNow();
    }
  }, [syncPositionNow]);

  const seek = useCallback((seconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const clamped = Math.max(0, Math.min(seconds, audio.duration || duration || seconds));
    audio.currentTime = clamped;
    setCurrentTime(clamped);
  }, [duration]);

  const skip = useCallback(
    (deltaSeconds: number) => {
      const audio = audioRef.current;
      if (!audio) return;
      seek((audio.currentTime || 0) + deltaSeconds);
    },
    [seek],
  );

  const setPlaybackRate = useCallback((rate: number) => {
    const clamped = Math.max(0.5, Math.min(3, Math.round(rate * 20) / 20));
    setPlaybackRateState(clamped);
    try {
      localStorage.setItem(RATE_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, []);

  const setVolume = useCallback((vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    setVolumeState(clamped);
    if (clamped > 0) setIsMuted(false);
    try {
      localStorage.setItem(VOL_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, []);

  const toggleMute = useCallback(() => {
    setIsMuted((m) => !m);
  }, []);

  const setSleepMinutes = useCallback((minutes: number | null) => {
    if (!minutes || minutes <= 0) {
      setSleepTimer({ type: "off" });
      return;
    }
    const endsAt = Date.now() + minutes * 60 * 1000;
    setSleepTimer({ type: "countdown", endsAt, remainingSec: minutes * 60 });
  }, []);

  const setSleepEndOfChapter = useCallback(() => {
    if (!activeChapter) return;
    setSleepTimer({ type: "end_of_chapter", chapterIndex: activeChapter.index });
  }, [activeChapter]);

  const jumpToChapter = useCallback(
    (chapter: BookChapter) => {
      seek(chapter.startMs / 1000);
      if (audioRef.current?.paused) {
        void audioRef.current.play().catch(() => {});
      }
    },
    [seek],
  );

  const refreshBookmarks = useCallback(async () => {
    const book = currentBookRef.current;
    if (!book) return;
    try {
      const res = await fetch(`/api/bookmarks/${encodeURIComponent(book.id)}`);
      if (res.ok) {
        const data = await res.json();
        setBookmarks(data.bookmarks || []);
      }
    } catch {
      // ignore
    }
  }, []);

  const addQuickBookmark = useCallback(async (note: string): Promise<boolean> => {
    const book = currentBookRef.current;
    const audio = audioRef.current;
    if (!book || !audio) return false;
    try {
      const res = await fetch(`/api/bookmarks/${encodeURIComponent(book.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          positionMs: Math.round((audio.currentTime || 0) * 1000),
          note,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        setBookmarks(data.bookmarks || []);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, []);

  const deleteBookmark = useCallback(async (bookmarkId: string) => {
    const book = currentBookRef.current;
    if (!book) return;
    try {
      const res = await fetch(
        `/api/bookmarks/${encodeURIComponent(book.id)}/${encodeURIComponent(bookmarkId)}`,
        { method: "DELETE" },
      );
      if (res.ok) {
        setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
      }
    } catch {
      // ignore
    }
  }, []);

  const stopPlayer = useCallback(() => {
    void syncPositionNow();
    try {
      localStorage.removeItem(LAST_PLAYED_STORAGE_KEY);
    } catch {}
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = "";
    }
    setCurrentBook(null);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setChapters([]);
    setBookmarks([]);
    setSleepTimer({ type: "off" });
  }, [syncPositionNow]);

  // Reset active player state when switching profiles so previous profile's playback doesn't leak
  useEffect(() => {
    const onProfileSwitch = () => {
      try {
        localStorage.removeItem(LAST_PLAYED_STORAGE_KEY);
      } catch {}
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = "";
      }
      setCurrentBook(null);
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
      setChapters([]);
      setBookmarks([]);
      setSleepTimer({ type: "off" });
    };
    window.addEventListener("profile-switched", onProfileSwitch);
    return () => window.removeEventListener("profile-switched", onProfileSwitch);
  }, []);

  // Windows / OS Media Session API integration (hardware media keys!)
  useEffect(() => {
    if (!("mediaSession" in navigator) || !currentBook) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: activeChapter
        ? `${currentBook.title} · ${activeChapter.title}`
        : currentBook.title,
      artist: currentBook.authors || "Storytel",
      album: "Storytel Studio",
      artwork: currentBook.coverUrl
        ? [{ src: currentBook.coverUrl, sizes: "512x512", type: "image/jpeg" }]
        : [],
    });

    navigator.mediaSession.setActionHandler("play", () => {
      void audioRef.current?.play().catch(() => {});
    });
    navigator.mediaSession.setActionHandler("pause", () => {
      audioRef.current?.pause();
      void syncPositionNow();
    });
    navigator.mediaSession.setActionHandler("seekbackward", () => skip(-15));
    navigator.mediaSession.setActionHandler("seekforward", () => skip(30));
    navigator.mediaSession.setActionHandler("seekto", (d) => {
      if (typeof d.seekTime === "number") seek(d.seekTime);
    });
  }, [currentBook, activeChapter, skip, seek, syncPositionNow]);

  // Keyboard shortcuts (desktop/web only; TV uses D-pad for navigation and hardware media keys for seek)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const isTv =
        Boolean(window.storytelAndroidTv?.isAndroidTv) ||
        /AndroidTV|StorytelAndroidTV/i.test(navigator.userAgent);
      if (isTv) return;

      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (!currentBookRef.current) return;

      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        skip(-15);
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        skip(30);
      } else if (e.key === "m" || e.key === "M") {
        toggleMute();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [togglePlay, skip, toggleMute]);

  return (
    <PlayerContext.Provider
      value={{
        currentBook,
        isPlaying,
        isBuffering,
        currentTime,
        duration,
        playbackRate,
        volume,
        isMuted,
        voiceBoost,
        silenceTrim,
        ambienceSound,
        ambienceVolume,
        isElectronApp,
        isElectronMini,
        chapters,
        activeChapter,
        bookmarks,
        sleepTimer,
        error,
        playBook,
        togglePlay,
        seek,
        skip,
        setPlaybackRate,
        setVolume,
        toggleMute,
        setVoiceBoost,
        setSilenceTrim,
        setAmbienceSound,
        setAmbienceVolume,
        toggleElectronMini,
        setSleepMinutes,
        setSleepEndOfChapter,
        jumpToChapter,
        addQuickBookmark,
        deleteBookmark,
        refreshBookmarks,
        syncPositionNow,
        stopPlayer,
      }}
    >
      {children}
    </PlayerContext.Provider>
  );
}

export function usePlayer(): PlayerContextValue {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error("usePlayer must be used inside PlayerProvider");
  return ctx;
}

export function toPlayingBook(book: BookshelfBook): PlayingBook {
  return {
    id: book.id,
    abookId: book.abookId,
    title: book.title,
    authors: book.authors,
    narrators: book.narrators,
    coverUrl: book.coverUrl,
    durationMs: book.durationMs,
    positionMs: book.positionMs,
  };
}

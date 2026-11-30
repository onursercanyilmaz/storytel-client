"use client";

import React, { useEffect, useRef, useState } from "react";
import { Check, CheckCircle2, ChevronDown, Edit2, Loader2, LogOut, Plus, ShieldCheck, Tv, Users, X } from "lucide-react";
import { MAX_PROFILES } from "@/lib/profile-types";
import { useProfiles } from "./ProfileContext";
import { usePreferences } from "./PreferencesContext";

interface ProfileDropdownProps {
  email: string;
  onLogout: () => void;
}

export default function ProfileDropdown({ email, onLogout }: ProfileDropdownProps) {
  const { profiles, activeProfile, switchProfile, setShowPickerModal } = useProfiles();
  const { lang } = usePreferences();
  const [open, setOpen] = useState(false);
  const [isAndroidTv, setIsAndroidTv] = useState(false);
  const [showTvModal, setShowTvModal] = useState(false);
  const [tvUrl, setTvUrl] = useState("");
  const [tvSending, setTvSending] = useState(false);
  const [tvError, setTvError] = useState("");
  const [tvSuccess, setTvSuccess] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setIsAndroidTv(Boolean(window.storytelAndroidTv?.isAndroidTv));
  }, []);

  const handlePushTvSession = async (e: React.FormEvent) => {
    e.preventDefault();
    setTvError("");
    setTvSuccess("");
    setTvSending(true);
    try {
      const res = await fetch("/api/auth/tv-pair/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tvUrl: tvUrl.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTvError(data.error || "TV'ye bağlanılamadı.");
        return;
      }
      setTvSuccess(
        lang === "en"
          ? `Session sent to TV (${data.email || email})!`
          : `Oturum TV'ye aktarıldı (${data.email || email})!`,
      );
      setTvUrl("");
    } catch {
      setTvError(
        lang === "en"
          ? "Could not reach TV on local Wi-Fi."
          : "Yerel ağdaki TV'ye ulaşılamadı.",
      );
    } finally {
      setTvSending(false);
    }
  };

  // Close dropdown on click outside
  useEffect(() => {
    const onClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    if (open) {
      document.addEventListener("mousedown", onClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", onClickOutside);
    };
  }, [open]);

  if (!activeProfile) {
    return (
      <div className="flex items-center gap-1.5 pl-1.5 pr-2.5 py-1 rounded-full st-bg border st-border text-xs">
        <span className="w-6 h-6 rounded-full st-accent-bg text-white font-bold flex items-center justify-center">
          {(email || "S").charAt(0).toUpperCase()}
        </span>
        <span className="text-xs font-semibold st-ink truncate max-w-[120px]">
          {email?.split("@")[0] || "Storytel"}
        </span>
      </div>
    );
  }

  return (
    <div ref={containerRef} className="relative">
      {/* Trigger Button */}
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 pl-1.5 pr-3 py-1 rounded-full st-bg border st-border hover:border-[#FF5500] transition cursor-pointer group"
      >
        <span
          className="w-7 h-7 rounded-full flex items-center justify-center text-sm shrink-0 shadow"
          style={{
            backgroundColor: `${activeProfile.color}22`,
            border: `2px solid ${activeProfile.color}`,
          }}
        >
          {activeProfile.avatar}
        </span>
        <div className="flex flex-col text-left">
          <div className="flex items-center gap-1">
            <span className="text-xs font-bold st-ink max-w-[110px] truncate group-hover:text-[#FF5500] transition">
              {activeProfile.name}
            </span>
            {activeProfile.isKid && (
              <span className="px-1.5 py-0.2 rounded-md bg-emerald-500/15 text-emerald-500 text-[10px] font-extrabold flex items-center gap-0.5">
                <ShieldCheck className="w-2.5 h-2.5" />
                Çocuk
              </span>
            )}
          </div>
        </div>
        <ChevronDown className="w-3.5 h-3.5 st-muted group-hover:st-ink transition ml-0.5" />
      </button>

      {/* Dropdown Popup Menu */}
      {open && (
        <div className="absolute right-0 mt-2 w-64 rounded-2xl st-surface border st-border shadow-2xl p-2 z-50 animate-in fade-in zoom-in-95 duration-150">
          {/* Header Info */}
          <div className="px-3 py-2 border-b st-border/60">
            <div className="text-[11px] font-bold st-muted uppercase tracking-wider">
              Aktif Profil
            </div>
            <div className="text-sm font-bold st-ink truncate flex items-center gap-1.5 mt-0.5">
              <span>{activeProfile.avatar}</span>
              <span>{activeProfile.name}</span>
              {activeProfile.isMain && (
                <span className="text-[10px] font-bold text-[#FF5500]">(Ana Hesap)</span>
              )}
            </div>
            <div className="text-[11px] st-muted truncate mt-0.5">{email}</div>
          </div>

          {/* Profiles List for Quick Switch */}
          <div className="py-1 space-y-0.5">
            <div className="px-3 pt-2 pb-1 text-[11px] font-bold st-muted uppercase tracking-wider">
              Profil Değiştir
            </div>
            {profiles.map((p) => {
              const isActive = p.id === activeProfile.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    switchProfile(p.id);
                    setOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-left text-xs font-semibold transition cursor-pointer ${
                    isActive
                      ? "bg-white/10 text-[#FF5500]"
                      : "st-ink hover:bg-white/5"
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className="w-7 h-7 rounded-full flex items-center justify-center text-sm shrink-0"
                      style={{
                        backgroundColor: `${p.color}22`,
                        border: `2px solid ${p.color}`,
                      }}
                    >
                      {p.avatar}
                    </span>
                    <div className="truncate">
                      <div className="truncate font-bold">{p.name}</div>
                      <div className="text-[10px] st-muted">
                        {p.isMain ? "Ana Hesap" : p.isKid ? "Çocuk (Korumalı)" : "Alt Hesap"}
                      </div>
                    </div>
                  </div>
                  {isActive && <Check className="w-4 h-4 text-[#FF5500] shrink-0" />}
                </button>
              );
            })}
          </div>

          {/* Action Links */}
          <div className="border-t st-border/60 pt-1 mt-1 space-y-0.5">
            {profiles.length < MAX_PROFILES && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setShowPickerModal(true);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-xs font-semibold st-ink hover:bg-white/5 transition cursor-pointer"
              >
                <Plus className="w-4 h-4 text-[#FF5500]" />
                <span>Yeni Profil Ekle ({profiles.length}/{MAX_PROFILES})</span>
              </button>
            )}

            {!isAndroidTv && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setTvError("");
                  setTvSuccess("");
                  setShowTvModal(true);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-xs font-semibold st-ink hover:bg-white/5 transition cursor-pointer"
              >
                <Tv className="w-4 h-4 text-[#FF5500]" />
                <span>
                  {lang === "en" ? "Link TV (QR / Wi-Fi)" : "TV'ye Bağla (QR / Wi-Fi)"}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setShowPickerModal(true);
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-xs font-semibold st-ink hover:bg-white/5 transition cursor-pointer"
            >
              <Users className="w-4 h-4 st-muted" />
              <span>Profilleri Yönet...</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onLogout();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-xs font-semibold text-red-500 hover:bg-red-500/10 transition cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
              <span>Çıkış Yap</span>
            </button>
          </div>
        </div>
      )}

      {showTvModal && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !tvSending && setShowTvModal(false)}
        >
          <div
            className="w-full max-w-md st-surface border st-border rounded-3xl p-6 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Tv className="w-5 h-5 text-[#FF5500]" />
                <h2 className="font-serif-st text-lg font-bold st-ink">
                  {lang === "en" ? "Link Android TV" : "Android TV'ye Oturum Aktar"}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowTvModal(false)}
                className="p-1.5 rounded-full st-muted hover:text-[#FF5500] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs st-muted leading-relaxed">
              {lang === "en"
                ? 'On your TV login screen, select "Sign in from Phone / PC (QR)" and paste the http://... address shown on the TV below. Your active Google/Storytel session will be sent over local Wi-Fi.'
                : 'TV giriş ekranında "Telefondan / PC\'den Giriş (QR)" butonuna basın ve TV\'de görünen http://... adresini aşağıya yapıştırın. Aktif Google / Storytel oturumunuz aynı Wi-Fi üzerinden TV\'ye aktarılır.'}
            </p>

            <form onSubmit={handlePushTvSession} className="space-y-3">
              <input
                type="url"
                required
                value={tvUrl}
                onChange={(e) => setTvUrl(e.target.value)}
                placeholder="http://192.168.1.45:54321/?t=..."
                className="w-full px-3.5 py-2.5 rounded-2xl st-bg border st-border text-xs font-mono st-ink placeholder:text-[#9A938A] focus:outline-none focus:border-[#FF5500]"
              />

              {tvError && (
                <div className="rounded-2xl bg-red-500/10 border border-red-500/30 px-3.5 py-2 text-xs text-red-500 font-medium">
                  {tvError}
                </div>
              )}

              {tvSuccess && (
                <div className="rounded-2xl bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2 text-xs text-emerald-500 font-medium flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{tvSuccess}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowTvModal(false)}
                  className="px-4 py-2 rounded-full st-bg border st-border text-xs font-semibold st-ink hover:opacity-80 cursor-pointer"
                >
                  {lang === "en" ? "Close" : "Kapat"}
                </button>
                <button
                  type="submit"
                  disabled={tvSending}
                  className="px-5 py-2 rounded-full st-accent-bg text-white text-xs font-semibold hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-2 cursor-pointer"
                >
                  {tvSending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {lang === "en" ? "Send Session to TV" : "Oturumu TV'ye Gönder"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

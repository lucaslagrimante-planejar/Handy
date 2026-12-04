// Fork feature: warns, in the recording overlay, that no audio has arrived for
// a while (muted or disconnected mic, call audio not captured). Self-contained
// on purpose: it listens to the backend events itself, so the upstream overlay
// only calls the hook and swaps the waveform for <SilenceLabel/> (see the
// runbook table "Onde o fork encosta no upstream"). Styles: ./silenceAlert.css.
import { listen } from "@tauri-apps/api/event";
import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { commands } from "@/bindings";
import "./silenceAlert.css";

// Nothing above this level, for this long, while capturing. Levels are
// sqrt-compressed RMS in 0..1, so room noise sits well above it.
const SILENCE_LEVEL = 0.05;
const SILENCE_ALERT_MS = 30_000;

/**
 * True once capture has been quiet for SILENCE_ALERT_MS; cleared as soon as
 * audio is picked up again or capture ends. Runs on a timer (not on mic-level
 * events) so a capture that stops delivering levels at all is caught too, and
 * plays a sound once per silent stretch.
 */
export const useSilenceAlert = (capturing: boolean): boolean => {
  const [silent, setSilent] = useState(false);
  const lastAudioRef = useRef(Date.now());

  useEffect(() => {
    const unlisteners: Promise<() => void>[] = [
      listen<number[]>("mic-level", (event) => {
        if (event.payload.some((v) => v > SILENCE_LEVEL)) {
          lastAudioRef.current = Date.now();
          setSilent(false);
        }
      }),
      listen("recording-ready", () => {
        lastAudioRef.current = Date.now();
      }),
    ];
    return () => {
      unlisteners.forEach((u) => u.then((off) => off()));
    };
  }, []);

  useEffect(() => {
    if (!capturing) {
      setSilent(false);
      return;
    }
    lastAudioRef.current = Date.now();
    const id = setInterval(() => {
      if (Date.now() - lastAudioRef.current < SILENCE_ALERT_MS) return;
      setSilent((was) => {
        if (!was) commands.playTestSound("stop").catch(() => {});
        return true;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [capturing]);

  return silent;
};

/** Replaces the waveform while the capture is silent. */
export const SilenceLabel: React.FC = () => {
  const { t } = useTranslation();
  return (
    <span className="ssilent-label" title={t("overlay.noAudioFull")}>
      {t("overlay.noAudio")}
    </span>
  );
};

"use client";

import { Button, Notice } from "@/components/ui";
import { apiFetch } from "@/lib/client/api";
import { useEffect, useRef, useState } from "react";
import type { BroadcastStatus } from "@/server/youtube";

const labels = {
  idle: "Ready",
  starting: "Connecting",
  live: "Sending to YouTube",
  stopping: "Stopping",
  failed: "Broadcast failed",
};

export function YouTubePanel({ sessionId, token, connected }: { sessionId: string; token: string; connected: boolean }) {
  const path = `/sessions/${sessionId}/youtube`;
  const [status, setStatus] = useState<BroadcastStatus>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestVersion = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const version = requestVersion.current;
      try {
        const next = await apiFetch<BroadcastStatus>(path, { token, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (version === requestVersion.current) setStatus(next);
        if (!next.enabled) return;
      } catch {
        if (controller.signal.aborted) return;
        if (version === requestVersion.current) {
          setStatus((prior) => prior?.enabled ? { ...prior, reachable: false } : prior);
        }
      }
      timer = setTimeout(read, 3000);
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, token]);

  const act = async (method: "POST" | "DELETE") => {
    setBusy(true);
    setConfirm(false);
    setError(null);
    requestVersion.current++;
    try {
      setStatus(await apiFetch<BroadcastStatus>(path, { method, token }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "The broadcast request failed.");
    } finally {
      requestVersion.current++;
      setBusy(false);
    }
  };

  if (!status?.enabled) return null;
  const active = status.state === "live" || status.state === "starting" || status.state === "stopping";
  return (
    <section className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface p-3.5" aria-label="YouTube Live">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">YouTube Live</span>
        <span role="status" className="text-sm text-muted">{status.reachable ? labels[status.state] : "Connection unavailable"}</span>
      </div>
      {confirm && <p className="text-sm text-text-2">Confirm that everyone agreed to broadcast this call on YouTube.</p>}
      {error && <p role="alert" className="text-sm text-accent-strong">{error}</p>}
      {confirm ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button size="sm" variant="record" disabled={busy || active || !connected} onClick={() => void act("POST")}>Start broadcast</Button>
        </div>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || (!active && !connected) || (active && status.state === "stopping")}
          onClick={() => active ? void act("DELETE") : setConfirm(true)}
        >
          {active ? "Stop broadcast" : "Start broadcast"}
        </Button>
      )}
    </section>
  );
}

export function YouTubeGuestNotice({ sessionId, token }: { sessionId: string; token: string }) {
  const [notice, setNotice] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void apiFetch<BroadcastStatus>(`/sessions/${sessionId}/youtube`, { token, signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setNotice(!result.enabled && result.notice === true);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [sessionId, token]);
  return notice ? <Notice tone="warn">The host may broadcast this call on YouTube.</Notice> : null;
}

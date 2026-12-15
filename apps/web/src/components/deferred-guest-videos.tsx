"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { apiFetch, ApiRequestError } from "@/lib/client/api";
import type { DeferredGuestVideoAction, DeferredGuestVideoSummary, RecordingSummary } from "@/server/processing";
import type { GuestVideoPolicy } from "@/server/services";
import { outputUrl } from "./recordings";
import { Button, Notice } from "./ui";

const utcTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export function guestVideoAvailability(policy: GuestVideoPolicy, processedAt: number | null = null) {
  if (policy.immediate) return "Original uploads can be removed immediately after processing.";
  const days = policy.rawRetentionDays;
  if (days === null) return "Guest videos are available while the original uploads are kept.";
  if (processedAt === null) {
    return `This server schedules original upload removal ${days} ${days === 1 ? "day" : "days"} after processing.`;
  }
  const eligibleAt = processedAt + days * 86_400_000;
  return `Original uploads can be removed from ${utcTime.format(eligibleAt)} UTC under the current server setting.`;
}

const statusLabel = {
  available: "",
  queued: "Queued",
  running: "Making video",
  ready: "Ready",
  failed: "Failed",
  stale: "Superseded",
  cancelled: "Cancelled",
  stopping: "Stopping…",
} satisfies Record<DeferredGuestVideoSummary["state"], string>;

export function GuestVideoRows({
  studioId, recordingId, guests, rawDeleted, sourceCurrent, processedAt, policy, onRequest, onManage, busy = false,
}: {
  studioId: string;
  recordingId: string;
  guests: DeferredGuestVideoSummary[];
  rawDeleted: boolean;
  sourceCurrent: boolean;
  processedAt: number | null;
  policy: GuestVideoPolicy;
  onRequest: (guestId: string, retry: boolean) => void;
  onManage: (guestId: string, action: DeferredGuestVideoAction) => void;
  busy?: boolean;
}) {
  const availability = rawDeleted ? "The original uploads were removed."
    : !sourceCurrent ? "Guest videos will be available after the newer uploads are processed."
      : guestVideoAvailability(policy, processedAt);
  return (
    <>
      <p className="pb-2 text-sm text-muted">{availability}</p>
      <ul>
        {guests.map((guest) => (
          <li key={guest.guestId} className="flex flex-wrap items-center justify-between gap-2 border-t border-divider py-2.5">
            <span className="min-w-0 break-words text-sm">{guest.name}</span>
            <span className="flex items-center gap-2 text-sm text-muted">
              <span role="status">{rawDeleted && guest.state === "available" ? "Not available" : statusLabel[guest.state]}</span>
              {guest.outputId && (
                <a className="underline underline-offset-3" href={outputUrl(studioId, recordingId, guest.outputId)} aria-label={`Download video for ${guest.name}`}>
                  Download
                </a>
              )}
              {(guest.state === "queued" || guest.state === "running") && (
                <Button variant="secondary" size="sm" disabled={busy} aria-label={`Cancel video for ${guest.name}`}
                  onClick={() => onManage(guest.guestId, { action: "cancel" })}>
                  Cancel
                </Button>
              )}
              {guest.outputId && (
                <Button variant="danger" size="sm" disabled={busy} aria-label={`Delete video for ${guest.name}`}
                  onClick={() => {
                    const question = rawDeleted
                      ? `Delete the video for ${guest.name}? The original uploads were removed, so it can't be made again.`
                      : `Delete the video for ${guest.name}?`;
                    if (confirm(question)) onManage(guest.guestId, { action: "delete", outputId: guest.outputId! });
                  }}>
                  Delete
                </Button>
              )}
              {!rawDeleted && sourceCurrent && (guest.state === "available" || guest.state === "failed" || guest.state === "cancelled") && (
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => onRequest(guest.guestId, guest.state === "failed")}
                  aria-label={`${guest.state === "failed" ? "Retry video for" : "Make video for"} ${guest.name}`}>
                  {guest.state === "failed" ? "Retry" : "Make video"}
                </Button>
              )}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

export function DeferredGuestVideos({ studioId, recording, policy }: {
  studioId: string;
  recording: RecordingSummary;
  policy: GuestVideoPolicy | null;
}) {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (!policy || !recording.deferredGuestVideos?.length) return null;

  async function submit(guestId: string, action: { retry: boolean } | DeferredGuestVideoAction) {
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch(`/studios/${studioId}/recordings/${recording.id}/guests/${guestId}/video`, {
        method: "action" in action ? "PATCH" : "POST",
        body: { revision: recording.revision, ...action },
      });
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't update the guest video. Try again.");
    } finally {
      startTransition(() => router.refresh());
      setSubmitting(false);
    }
  }

  return (
    <section className="flex flex-col rounded-xl border border-border bg-surface px-[18px] py-1">
      <h2 className="pt-3 pb-1 font-medium">Guest videos</h2>
      {error && <Notice tone="danger">{error}</Notice>}
      <GuestVideoRows studioId={studioId} recordingId={recording.id} guests={recording.deferredGuestVideos}
        rawDeleted={recording.rawDeleted} sourceCurrent={recording.guestVideoSourceCurrent === true} processedAt={recording.processedAt}
        policy={policy} busy={submitting || refreshing}
        onRequest={(guestId, retry) => void submit(guestId, { retry })}
        onManage={(guestId, action) => void submit(guestId, action)} />
    </section>
  );
}

import {
  acceptInviteBody,
  commitChunkBody,
  completeTrackBody,
  confirmStorageCheckBody,
  createStudioBody,
  createTrackRegistrationBody,
  forgotPasswordBody,
  inviteMemberBody,
  joinBody,
  loginBody,
  ownStorageBody,
  seqParam,
  recapBody,
  resetPasswordBody,
  setFiltersBody,
  aiNotesBody,
  shareBody,
  apiKeyBody,
  webhookBody,
  commentBody,
  memberRoleBody,
  safeTranscriptBody,
  clipBody,
  soloJoinBody,
  soloSettingsBody,
  brandBody,
  educationDecisionBody,
  educationRequestBody,
  guestNoteBody,
  guideBody,
  markerBody,
  producerBody,
  appearanceBody,
  chatBody,
  removeWaitlistBody,
  setPlanBody,
  waitlistBody,
  telemetryBody,
  diagBody,
  techCheckReport,
  SPEED_TEST_MAX_BYTES,
  signupBody,
  updateStudioBody,
  uploadUrlBody,
  verifyEmailBody,
  type SessionState,
} from "@tapry/shared";
import { downloadZip, predictLength } from "client-zip";
import { zipDownloadBody } from "./zip-stream";
import { z } from "zod";
import type { User } from "./auth";
import { readWebhook } from "./billing-webhooks";
import { ApiError, isApiError, isZodError } from "./errors";
import type { Participant } from "./live";
import type { Services } from "./services";
import { AVATAR_MAX_BYTES } from "./avatars";
import { LOGO_MAX_BYTES } from "./brand";
import { clientAddress, drainBody, siteCors, speedTestCors } from "./speed-test";
import { APP_VERSION } from "./worker-info";
import { contentDisposition } from "./storage";
import { makeSafe, safeFile } from "./redaction";
import { KEY_PREFIX } from "./integrations";
import { TIMELINE_FORMATS } from "./timeline-export";

type Params = Record<string, string>;
type Handler = (req: Request, params: Params) => Promise<Response>;

export const SESSION_COOKIE = "ot_session";
const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;
const SSE_PING_MS = 15_000;
const deferredGuestVideoBody = z.strictObject({ revision: z.number().int().min(1).max(2_147_483_647), retry: z.boolean().optional() });
const deferredGuestVideoAction = z.discriminatedUnion("action", [
  z.strictObject({ revision: deferredGuestVideoBody.shape.revision, action: z.literal("cancel") }),
  z.strictObject({ revision: deferredGuestVideoBody.shape.revision, action: z.literal("delete"), outputId: z.string().min(1).max(128) }),
]);

/**
 * Every API endpoint as a plain (Request, params) → Response function.
 * Framework-free so tests call them directly; Next.js route files just bind them.
 *
 * Two kinds of caller:
 * - hosts managing studios: `ot_session` cookie (HttpOnly, SameSite=Lax, origin-checked);
 * - anyone inside a session (host or guest): participant bearer token.
 */
export function createApiHandlers(getServices: () => Promise<Services>) {
  const handler =
    (fn: (svc: Services, req: Request, params: Params) => Promise<Response>): Handler =>
    async (req, params) => {
      try {
        // Next.js gives a route with no parameters in its address none at all.
        return await fn(await getServices(), req, params ?? {});
      } catch (err) {
        return errorResponse(err);
      }
    };

  /**
   * A signed-in person. A viewer (a member who may only look, listen, download and comment) is
   * refused everything that isn't a GET, unless the handler says viewers may (`viewers: true`).
   */
  const asUser = (fn: (svc: Services, user: User, req: Request, params: Params) => Promise<Response>, opts: { enabled?: (svc: Services) => boolean; viewers?: boolean; /** An API key may do this too. */ keys?: boolean; /** What this does, for the account's activity log ("Deleted a studio"). */ log?: string } = {}) =>
    handler(async (svc, req, params) => {
      if (opts.enabled && !opts.enabled(svc)) throw new ApiError(404, "not_found", "Not found");
      if (req.method !== "GET") checkOrigin(req);
      // An API key instead of a log-in: it reads what a member can read, and changes only what a handler opens to keys.
      const key = bearerToken(req);
      const user = key?.startsWith(KEY_PREFIX) ? await svc.apiKeys.userFor(key) : await svc.auth.requireUser(readCookie(req, SESSION_COOKIE));
      if (user.apiKey && req.method !== "GET" && !opts.keys) throw new ApiError(403, "not_for_keys", "This can't be done with an API key");
      if (user.viewer && req.method !== "GET" && !opts.viewers) throw new ApiError(403, "viewer", "You can look and download in this account, not change it. Its owner can give you more.");
      // Named before it runs: afterwards the thing may be gone.
      const target = opts.log ? await svc.activity.describe(user, params) : "";
      const res = await fn(svc, user, req, params);
      if (opts.log && res.status < 400) await svc.activity.record(user, opts.log, target);
      return res;
    });

  const asParticipant = (fn: (svc: Services, p: Participant, req: Request, params: Params) => Promise<Response>) =>
    handler(async (svc, req, params) =>
      fn(svc, await svc.live.authenticate(bearerToken(req), params.sessionId!), req, params),
    );

  return {
    // ── Host accounts ──────────────────────────────────────────────────────────
    signup: handler(async (svc, req) => {
      checkOrigin(req);
      const { user, token } = await svc.auth.signup(await parseBody(req, signupBody), clientAddress(req));
      // Where addresses must be confirmed, the link goes out with the welcome. A limit or a
      // mail problem here never undoes the sign-up: they can ask again from the dashboard.
      await svc.account.sendVerification(user).catch(() => false);
      svc.events.capture(user.accountId, "signed_up");
      return withSessionCookie(json(201, { user }), req, token);
    }),
    login: handler(async (svc, req) => {
      checkOrigin(req);
      const { user, token } = await svc.auth.login(await parseBody(req, loginBody), clientAddress(req));
      return withSessionCookie(json(200, { user }), req, token);
    }),
    logout: handler(async (svc, req) => {
      checkOrigin(req);
      await svc.auth.logout(readCookie(req, SESSION_COOKIE));
      return withSessionCookie(new Response(null, { status: 204 }), req, "", 0);
    }),
    me: handler(async (svc, req) => {
      const user = await svc.auth.userForToken(readCookie(req, SESSION_COOKIE));
      return user ? json(200, { user }) : json(401, { error: "unauthorized", message: "Not signed in" });
    }),

    /**
     * Whether this browser is signed in: all the project website learns, so its menu can show
     * "Open studio" instead of Log in and Get Started. The website is another origin on the same
     * site, so the session cookie comes along; only SITE_ORIGINS may read the answer.
     */
    authStatus: handler(async (svc, req) => {
      const user = await svc.auth.userForToken(readCookie(req, SESSION_COOKIE));
      return json(200, { signedIn: !!user }, { ...siteCors(req, svc.siteOrigins, { methods: "GET", credentials: true }), "cache-control": "no-store" });
    }),
    /** The website's waitlist for paid plans. The same answer whether or not the address was already on it. */
    joinWaitlist: handler(async (svc, req) => {
      const cors = siteCors(req, svc.siteOrigins);
      try {
        const body = await parseBody(req, waitlistBody);
        await svc.waitlist.join(body.email, body.plan, clientAddress(req));
        return json(200, { ok: true }, cors);
      } catch (err) {
        const res = errorResponse(err);
        for (const [k, v] of Object.entries(cors)) res.headers.set(k, v); // readable by the website too
        return res;
      }
    }),
    waitlistPreflight: handler(async (svc, req) => new Response(null, { status: 204, headers: siteCors(req, svc.siteOrigins) })),
    adminWaitlist: asUser(async (svc, user) => json(200, { entries: await svc.waitlist.list(user) })),
    adminRemoveWaitlist: asUser(async (svc, user, req) => {
      await svc.waitlist.remove(user, (await parseBody(req, removeWaitlistBody)).email);
      return json(200, { ok: true });
    }),

    /** "I forgot my password": always the same answer, whether or not the address has an account. */
    forgotPassword: handler(async (svc, req) => {
      checkOrigin(req);
      await svc.account.requestReset((await parseBody(req, forgotPasswordBody)).email, clientAddress(req));
      return json(200, { ok: true });
    }),
    /** Set a new password with the emailed link. */
    resetPassword: handler(async (svc, req) => {
      checkOrigin(req);
      const body = await parseBody(req, resetPasswordBody);
      await svc.account.reset(body.token, body.password);
      return json(200, { ok: true });
    }),
    /** Confirm the address with the emailed link. No sign-in needed: the link is the proof. */
    verifyEmail: handler(async (svc, req) => {
      checkOrigin(req);
      await svc.account.verify((await parseBody(req, verifyEmailBody)).token);
      return json(200, { ok: true });
    }),
    /** Send the "confirm your address" email again. */
    sendVerification: asUser(async (svc, user) => json(200, { sent: await svc.account.sendVerification(user) })),

    // ── Studios ────────────────────────────────────────────────────────────────
    listStudios: asUser(async (svc, user) => json(200, { studios: await svc.studios.list(user) })),
    createStudio: asUser(async (svc, user, req) => {
      svc.account.requireVerified(user);
      const studio = await svc.studios.create(user, await parseBody(req, createStudioBody));
      svc.events.capture(user.accountId, "studio_created", { via_api_key: !!user.apiKey });
      return json(201, studio);
    }, { log: "Created a studio", keys: true }),
    getStudio: asUser(async (svc, user, _req, params) => json(200, await svc.studios.get(user, params.studioId!))),
    updateStudio: asUser(async (svc, user, req, params) =>
      json(200, await svc.studios.update(user, params.studioId!, await parseBody(req, updateStudioBody))), { log: "Changed a studio", keys: true }),
    /** Deletes every recording in it (files included) and ends its session. */
    deleteStudio: asUser(async (svc, user, _req, params) => {
      await svc.studios.delete(user, params.studioId!);
      return new Response(null, { status: 204 });
    }, { log: "Deleted a studio and its recordings" }),
    rotateInvite: asUser(async (svc, user, _req, params) =>
      json(200, await svc.studios.rotateInvite(user, params.studioId!)), { log: "Replaced a studio's invite link", keys: true }),
    /** Host enters the studio → session ticket (host participant token). */
    openStudio: asUser(async (svc, user, _req, params) => {
      svc.account.requireVerified(user);
      const ticket = await svc.studios.openAsHost(user, params.studioId!);
      svc.events.capture(user.accountId, "studio_opened");
      return json(200, ticket);
    }),

    // ── Recordings (host) ─────────────────────────────────────────────────────
    listRecordings: asUser(async (svc, user, _req, params) =>
      json(200, { recordings: await svc.processing.listForStudio(user, params.studioId!) }),
    ),
    /** Removes the recording's files from storage and the list. Not while it records or a worker is on it. */
    deleteRecording: asUser(async (svc, user, _req, params) => {
      await svc.processing.deleteRecording(user, params.studioId!, params.recordingId!);
      return new Response(null, { status: 204 });
    }, { log: "Deleted a recording", keys: true }),
    /** Process now, without tracks that never finished uploading. */
    processRecording: asUser(async (svc, user, req, params) => {
      // The body is optional: `{ "filters": false }` gives the files as recorded, true puts people's filters back.
      const text = await readJsonText(req);
      const { filters } = text.trim() ? processBody.parse(parseJson(text)) : {};
      await svc.processing.processNow(user, params.studioId!, params.recordingId!, { filters });
      return json(202, { queued: true });
    }, { log: "Processed a recording again", keys: true }),
    requestDeferredGuestVideo: asUser(async (svc, user, req, params) => {
      const { revision, retry } = await parseBody(req, deferredGuestVideoBody);
      const work = await svc.processing.enqueueDeferredGuestVideo(user, params.studioId!, params.recordingId!, revision, params.guestId!, retry);
      return json(202, { revision: work.expected_revision, guestId: work.guest_id, state: work.state });
    }, { enabled: (svc) => svc.deferredGuestVideo, log: "Requested a guest video" }),
    manageDeferredGuestVideo: asUser(async (svc, user, req, params) => {
      const change = await parseBody(req, deferredGuestVideoAction);
      await svc.processing.manageDeferredGuestVideo(user, params.studioId!, params.recordingId!, change.revision, params.guestId!, change);
      const target = await svc.activity.describe(user, params);
      await svc.activity.record(user, change.action === "cancel" ? "Cancelled a guest video" : "Deleted a guest video", target);
      return new Response(null, { status: 204 });
    }, { enabled: (svc) => svc.deferredGuestVideo }),
    /** Stop making this recording's files or transcript. The uploads stay; it can be processed again. */
    cancelProcessing: asUser(async (svc, user, _req, params) => {
      await svc.processing.cancelProcessing(user, params.studioId!, params.recordingId!);
      return json(202, { stopping: true });
    }, { log: "Stopped processing a recording", keys: true }),
    /** Redirects to a short-lived signed storage URL, so big files never pass through this server. */
    downloadOutput: asUser(async (svc, user, _req, params) => {
      const url = await svc.processing.downloadUrl(user, params.studioId!, params.recordingId!, params.outputId!);
      svc.events.capture(user.accountId, "files_downloaded", { what: "one_file" });
      return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store" } });
    }),

    /**
     * Every file of a recording in one zip, streamed from storage as it is read: nothing is
     * built ahead or kept on disk, and the transcript is in it as soon as it exists. Files are
     * stored, not compressed (video and audio don't shrink), so the size is known up front
     * and browsers show real progress. ZIP64, so files over 4 GB are fine.
     */
    // ── The dashboard: read-only views across all of the host's studios ─────────
    /** Every recording of the host's, newest first; `?studio=` for one studio, `?limit=` up to 500. */
    listAllRecordings: asUser(async (svc, user, req) => {
      const q = new URL(req.url).searchParams;
      const limit = Number(q.get("limit") ?? "") || undefined;
      return json(200, { recordings: await svc.processing.listForOwner(user, { studioId: q.get("studio") ?? undefined, limit }) });
    }),
    getRecording: asUser(async (svc, user, _req, params) => json(200, await svc.processing.getForOwner(user, params.recordingId!))),
    /** What was said, turn by turn, from the recording's transcript file. */
    recordingTranscript: asUser(async (svc, user, _req, params) =>
      json(200, await svc.library.transcriptTurns(user, params.recordingId!)),
    ),
    /** Each studio with its numbers (recordings, hours, space) and who recorded in it lately. */
    studioCards: asUser(async (svc, user) => json(200, { studios: await svc.library.studioCards(user) })),
    /** Everyone who recorded as a guest, with the newest tech check under their name. */
    listGuests: asUser(async (svc, user) => json(200, { guests: await svc.library.guests(user) })),
    /** A contact address and notes about a guest, kept by the account. */
    setGuestNote: asUser(async (svc, user, req) => json(200, await svc.library.setGuestNote(user, await parseBody(req, guestNoteBody)))),
    /** Recordings with a transcript; `?q=` searches what was said. */
    listTranscripts: asUser(async (svc, user, req) => {
      const q = new URL(req.url).searchParams.get("q") ?? undefined;
      return json(200, { model: await svc.library.transcriptsModel(), transcripts: await svc.library.transcripts(user, q) });
    }),
    /** Space used; for admins also whether storage answers and how it's set up (never the secret). */
    usageStats: asUser(async (svc, user) => json(200, await svc.library.usage(user))),
    storageOverview: asUser(async (svc, user) => json(200, await svc.library.storageOverview(user))),
    /** How this server is set up, read-only (admins only; others get 404). */
    workspaceSettings: asUser(async (svc, user) => json(200, await svc.library.workspace(user))),

    // ── Seats: the people in an account ─────────────────────────────────────────
    members: asUser(async (svc, user) => json(200, await svc.members.view(user))),
    /** Invite someone by email (the owner). The link comes back too, to pass on by hand. */
    inviteMember: asUser(async (svc, user, req) =>
      {
        const body = await parseBody(req, inviteMemberBody);
        return json(201, await svc.members.invite(user, body.email, new URL(req.url).origin, body.role));
      }, { log: "Invited someone to the account" }),
    /** The owner changes what a member may do. */
    setMemberRole: asUser(async (svc, user, req, params) => {
      await svc.members.setRole(user, params.userId!, (await parseBody(req, memberRoleBody)).role);
      return json(200, { ok: true });
    }, { log: "Changed what a member may do" }),
    revokeInvite: asUser(async (svc, user, _req, params) => {
      await svc.members.revokeInvite(user, params.inviteId!);
      return new Response(null, { status: 204 });
    }),
    /** The owner removes a member, or a member leaves. */
    removeMember: asUser(
      async (svc, user, _req, params) => {
        await svc.members.remove(user, params.userId!);
        return new Response(null, { status: 204 });
      },
      { viewers: true }, // a viewer can leave; removing someone else is the owner's, checked inside
    ),
    /** What an invitation says, before anyone signs in. */
    invitation: handler(async (svc, _req, params) => {
      const found = await svc.members.invitation(params.token!);
      if (!found) throw new ApiError(404, "invite_not_found", "This invitation has been used, withdrawn or has run out. Ask for a new one.");
      return json(200, found);
    }),
    /** Accept it: a new account for the invited address, or the signed-in person joins. */
    acceptInvite: handler(async (svc, req, params) => {
      checkOrigin(req);
      const signedIn = await svc.auth.userForToken(readCookie(req, SESSION_COOKIE));
      const { token } = await svc.members.accept(params.token!, await parseBody(req, acceptInviteBody), signedIn);
      const res = json(200, { ok: true });
      return token ? withSessionCookie(res, req, token) : res;
    }),

    // ── Own storage: the account's own bucket ───────────────────────────────────
    ownStorage: asUser(async (svc, user) => json(200, await svc.ownStorage.view(user))),
    /** Save a bucket's settings, once this server could write, read and delete there. */
    saveOwnStorage: asUser(async (svc, user, req) => json(200, await svc.ownStorage.save(user, await parseBody(req, ownStorageBody)))),
    removeOwnStorage: asUser(async (svc, user) => json(200, await svc.ownStorage.remove(user))),
    /** A signed test upload for the browser to try, as a guest's browser would. */
    ownStorageCheck: asUser(async (svc, user) => json(200, await svc.ownStorage.browserCheck(user))),
    /** The browser's test upload went through: from now on new sessions record into the bucket. */
    confirmOwnStorageCheck: asUser(async (svc, user, req) =>
      json(200, await svc.ownStorage.confirmBrowserCheck(user, (await parseBody(req, confirmStorageCheckBody)).key)),
    ),

    // ── Tapry Cloud: plans and billing (404 on a self-hosted server) ────────────
    /** The signed-in host's plan, what they have used of it, and where to change it. */
    billing: asUser(async (svc, user) => json(200, await svc.billing.overview(user))),
    /** Education accounts (Tapry Cloud): the account's status, asking for it, and the admin's list and decision. */
    education: asUser(async (svc, user) => json(200, await svc.education.status(user))),
    requestEducation: asUser(async (svc, user, req) => json(200, await svc.education.request(user, (await parseBody(req, educationRequestBody)).school)), { log: "Asked for an education account" }),
    educationRequests: asUser(async (svc, user) => json(200, { requests: await svc.education.pending(user) })),
    decideEducation: asUser(async (svc, user, req, params) => {
      await svc.education.decide(user, params.userId!, (await parseBody(req, educationDecisionBody)).approve);
      return json(200, { ok: true });
    }),
    /**
     * Open Paddle's customer portal: a session minted for the signed-in account's own customer,
     * then a redirect to it. A form posts here from the Plan tab; problems go back there.
     */
    billingPortal: asUser(async (svc, user) => {
      const back = (code: string) => new Response(null, { status: 303, headers: { location: `/settings?tab=plan&portal=${code}` } });
      if (!svc.paddle?.portalAvailable) throw new ApiError(404, "not_found", "Not found");
      try {
        return new Response(null, { status: 303, headers: { location: await svc.paddle.portalUrl(user), "cache-control": "no-store" } });
      } catch (err) {
        if (isApiError(err)) return back(err.code);
        // Paddle's message can name the customer: its class only.
        console.error(`[billing] portal session failed: ${err instanceof Error ? err.name : "unknown"}`);
        return back("unavailable");
      }
    }),
    /** How AI notes are written for this account. */
    aiNotes: asUser(async (svc, user) => json(200, await svc.notes.view(user))),
    /** The owner allows, or stops allowing, an outside AI model for notes. */
    setAiNotes: asUser(async (svc, user, req) => json(200, await svc.notes.setOutside(user, (await parseBody(req, aiNotesBody)).outside)), { log: "Changed the AI notes setting" }),
    /** Write a recording's notes now (again), from its transcript. */
    makeNotes: asUser(async (svc, user, _req, params) => {
      await svc.notes.request(user, params.studioId!, params.recordingId!);
      return json(202, { ok: true });
    }, { log: "Asked for AI notes", keys: true }),
    /** Accounts and their plans (admins). */
    adminAccounts: asUser(async (svc, user) => json(200, { accounts: await svc.billing.accounts(user) })),
    /** Put an account on a plan by hand: a founding member, an organisation paying by invoice (admins). */
    adminSetPlan: asUser(async (svc, user, req, params) => {
      const body = await parseBody(req, setPlanBody);
      await svc.billing.setPlan(user, params.userId!, body.plan, body.endsAt ? new Date(body.endsAt) : null);
      return json(200, { ok: true });
    }, { log: "Set an account's plan" }),
    /**
     * The payment provider calls this when a subscription starts, changes or ends. Trusted by
     * its signature alone (no cookie, no origin). The log line says what was done, never whose.
     */
    billingWebhook: handler(async (svc, req) => {
      if (!svc.billing.cloud || !svc.billingWebhook) throw new ApiError(404, "not_found", "Not found");
      // The raw text, exactly as signed: parsing it first would break the signature check.
      const webhookBytes = await readCapped(req.body, 4_000_000);
      if (webhookBytes.byteLength > 4_000_000) throw new ApiError(413, "too_large", "Webhook body too large");
      const raw = new TextDecoder().decode(webhookBytes);
      if (raw.length > 1_000_000) throw new ApiError(413, "too_large", "Webhook body too large");
      if (svc.billingWebhook.provider === "paddle") {
        if (!svc.paddle) throw new ApiError(404, "not_found", "Not found");
        const { type, result } = await svc.paddle.handleWebhook(raw, req.headers.get("paddle-signature"));
        console.log(`[billing] paddle ${type}: ${result}`);
        return json(200, { result });
      }
      let event;
      try {
        event = readWebhook(svc.billingWebhook, raw, req.headers, Date.now());
      } catch (err) {
        if (isApiError(err)) throw err;
        throw new ApiError(400, "bad_webhook", "The webhook's body couldn't be read");
      }
      const result = event ? await svc.billing.apply(event) : "ignored";
      console.log(`[billing] webhook ${event?.status ?? "other"}: ${result}`);
      return json(200, { result });
    }),

    /** The admin health page's checks, as JSON (admins only; others get 404). */
    adminHealth: asUser(async (svc, user) => {
      if (!user.isAdmin) throw new ApiError(404, "not_found", "Not found");
      return json(200, await svc.health.report());
    }),
    /** Who agreed to be recorded in a recording, when, and to which text: a plain-text file. */
    consentRecord: asUser(async (svc, user, _req, params) => {
      const { fileName, body } = await svc.processing.consentRecord(user, params.studioId!, params.recordingId!);
      return new Response(body, {
        headers: { "content-type": "text/plain; charset=utf-8", "content-disposition": contentDisposition(fileName), "cache-control": "no-store" },
      });
    }),
    /**
     * A share-safe copy of a recording's transcript: neutral speaker names, contact details and
     * listed words masked. Made on the spot, never stored; `preview` only counts what would go.
     */
    safeTranscript: asUser(async (svc, user, req, params) => {
      const body = await parseBody(req, safeTranscriptBody);
      const source = await svc.library.cues(user, params.recordingId!);
      if (!source) throw new ApiError(409, "no_transcript", "This recording has no finished transcript");
      const safe = makeSafe(source.cues, body);
      if (body.preview) return json(200, { counts: safe.counts, speakers: safe.speakers.length });
      const file = safeFile(safe.lines, body.format, `Transcript: ${source.title}`);
      return new Response(file.body as BodyInit, { headers: { "content-type": file.contentType, "content-disposition": contentDisposition(file.fileName), "cache-control": "no-store" } });
    }, { viewers: true, keys: true }), // a download: nothing is changed or stored
    /** API keys and webhooks, for the account's owner. A new key or secret is shown only in the answer that makes it. */
    listApiKeys: asUser(async (svc, user) => json(200, { keys: await svc.apiKeys.list(user) })),
    createApiKey: asUser(async (svc, user, req) => json(201, await svc.apiKeys.create(user, (await parseBody(req, apiKeyBody)).name)), { log: "Made an API key" }),
    revokeApiKey: asUser(
      async (svc, user, _req, params) => {
        await svc.apiKeys.revoke(user, params.keyId!);
        return new Response(null, { status: 204 });
      },
      { log: "Revoked an API key" },
    ),
    listWebhooks: asUser(async (svc, user) => json(200, { webhooks: await svc.webhooks.list(user) })),
    createWebhook: asUser(async (svc, user, req) => json(201, await svc.webhooks.create(user, (await parseBody(req, webhookBody)).url)), { log: "Added a webhook" }),
    deleteWebhook: asUser(
      async (svc, user, _req, params) => {
        await svc.webhooks.remove(user, params.webhookId!);
        return new Response(null, { status: 204 });
      },
      { log: "Removed a webhook" },
    ),
    /** Comments on a recording: anyone in the account reads and writes them, viewers too. */
    listComments: asUser(async (svc, user, _req, params) => json(200, { comments: await svc.comments.list(user, params.recordingId!) })),
    addComment: asUser(
      async (svc, user, req, params) => {
        await svc.comments.add(user, params.recordingId!, await parseBody(req, commentBody));
        return json(201, { ok: true });
      }, { viewers: true, keys: true }),
    deleteComment: asUser(
      async (svc, user, _req, params) => {
        await svc.comments.remove(user, params.recordingId!, params.commentId!);
        return new Response(null, { status: 204 });
      },
      { viewers: true },
    ),
    /** The account's activity log, for its owner. */
    listActivity: asUser(async (svc, user, req) => {
      if (new URL(req.url).searchParams.get("format") !== "csv") return json(200, { activity: await svc.activity.list(user) });
      return new Response(await svc.activity.csv(user), {
        headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": contentDisposition("Tapry activity log.csv"), "cache-control": "no-store" },
      });
    }),
    /** A recording's public share page: on or off, with or without the transcript. */
    getShare: asUser(async (svc, user, _req, params) => json(200, await svc.share.get(user, params.studioId!, params.recordingId!))),
    setShare: asUser(async (svc, user, req, params) => json(200, await svc.share.set(user, params.studioId!, params.recordingId!, await parseBody(req, shareBody))), { log: "Changed a recording's share page" }),
    /** What a share page plays: a redirect to a signed link, for anyone holding the page's link. */
    sharedMedia: handler(async (svc, _req, params) => {
      const url = await svc.share.mediaUrl(params.code!);
      if (!url) throw new ApiError(404, "not_found", "This recording isn't shared");
      return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    }),
    /** Clips cut out of a finished recording. */
    listClips: asUser(async (svc, user, _req, params) => json(200, { clips: await svc.clips.list(user, params.recordingId!) })),
    createClip: asUser(async (svc, user, req, params) => json(201, await svc.clips.create(user, params.studioId!, params.recordingId!, await parseBody(req, clipBody))), { log: "Cut a clip", keys: true }),
    deleteClip: asUser(async (svc, user, _req, params) => {
      await svc.clips.remove(user, params.studioId!, params.recordingId!, params.clipId!);
      return new Response(null, { status: 204 });
    }, { keys: true }),
    /** A project file for an editor (OpenTimelineIO, Final Cut XML or REAPER) that lays the recording's files out. */
    downloadTimeline: asUser(async (svc, user, req, params) => {
      const format = TIMELINE_FORMATS.find((f) => f === params.format);
      if (!format) throw new ApiError(404, "not_found", "No such timeline format");
      // ?pauses=out: long pauses (nobody speaking, by the transcript) are left out of every track alike.
      const tighten = new URL(req.url).searchParams.get("pauses") === "out";
      const file = await svc.timelines.file(user, params.studioId!, params.recordingId!, format, tighten ? await svc.library.speech(user, params.recordingId!) : undefined);
      return new Response(file.body, { headers: { "content-type": file.contentType, "content-disposition": contentDisposition(file.fileName), "cache-control": "no-store" } });
    }),
    downloadZip: asUser(async (svc, user, req, params) => {
      const stopReads = new AbortController();
      const started = performance.now();
      const headOnly = req.method === "HEAD";
      const signal = AbortSignal.any([req.signal, stopReads.signal]);
      const { fileName, files, about, consent, timelines, renew, release } = await svc.processing.leaseZip(user, params.studioId!, params.recordingId!, headOnly);
      try {
        signal.throwIfAborted();
        const storage = svc.storage;
        const encoder = new TextEncoder();
        const aboutBytes = encoder.encode(about.body);
        // The revision note goes first, then storage files, timeline projects and the consent record.
        const made = [...timelines, consent].map((file) => ({ name: file.fileName, bytes: encoder.encode(file.body) }));
        async function* entries() {
          yield { name: about.fileName, size: aboutBytes.byteLength, lastModified: new Date(), input: aboutBytes };
          for (const file of files) {
            signal.throwIfAborted();
            const source = await storage.openRead(file.key, signal);
            // client-zip owns the reader. Abort the pipe to cancel the underlying storage body.
            const input = source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
            yield { name: file.name, size: file.size, lastModified: file.lastModified, input };
          }
          for (const file of made) yield { name: file.name, size: file.bytes.byteLength, lastModified: new Date(), input: file.bytes };
        }
        const metadata = [{ name: about.fileName, size: aboutBytes.byteLength }, ...files.map((f) => ({ name: f.name, size: f.size })), ...made.map((m) => ({ name: m.name, size: m.bytes.byteLength }))];
        const headers = {
          "content-type": "application/zip",
          "content-length": String(predictLength(metadata)),
          "content-disposition": contentDisposition(fileName),
          "cache-control": "no-store",
        };
        if (headOnly) return new Response(null, { headers });
        svc.events.capture(user.accountId, "files_downloaded", { what: "zip", files: files.length, missing: about.missing });
        const zip = downloadZip(entries());
        return new Response(zipDownloadBody(zip.body!, signal, stopReads, release, renew, started), { headers });
      } catch (err) {
        stopReads.abort(err);
        await release();
        throw err;
      }
    }, { log: "Downloaded all files of a recording" }),

    // ── Guests ─────────────────────────────────────────────────────────────────
    join: handler(async (svc, req) => {
      const ticket = await svc.studios.join(await parseBody(req, joinBody));
      // Counted for the studio's account; nothing about the guest is sent.
      void svc.events.captureForSession(ticket.sessionId, "guest_joined");
      return json(201, ticket);
    }),
    /** Tech check: test data for the upload-speed check, read and thrown away. */
    speedTest: handler(async (svc, req, params) =>
      json(200, await svc.studios.speedTest(params.inviteCode!, req.body, SPEED_TEST_MAX_BYTES)),
    ),
    /**
     * Public upload-speed test (no account): throwaway bytes, read and dropped, limited per
     * address. The project website may call it from its origin (SPEED_TEST_ORIGINS).
     */
    publicSpeedTest: handler(async (svc, req) => {
      const cors = speedTestCors(req, svc.speedTest.origins);
      const key = clientAddress(req);
      const allowed = Math.min(SPEED_TEST_MAX_BYTES, svc.speedTest.limiter.remaining(key));
      if (allowed === 0) {
        await req.body?.cancel().catch(() => {});
        return json(429, { error: "slow_down", message: "Too many speed tests from your address. Try again in a minute." }, cors);
      }
      try {
        const bytes = await drainBody(req.body, allowed);
        svc.speedTest.limiter.record(key, bytes);
        return json(200, { bytes }, cors);
      } catch (err) {
        svc.speedTest.limiter.record(key, allowed);
        if (!isApiError(err)) throw err;
        return json(err.status, { error: err.code, message: err.message }, cors); // readable by the website too
      }
    }),
    publicSpeedTestPreflight: handler(async (svc, req) => new Response(null, { status: 204, headers: speedTestCors(req, svc.speedTest.origins) })),
    /** Tech check: the guest sends their results to the host. */
    reportTechCheck: handler(async (svc, req, params) => {
      await svc.studios.reportTechCheck(params.inviteCode!, await parseBody(req, techCheckReport));
      return new Response(null, { status: 204 });
    }),

    // ── Live session ───────────────────────────────────────────────────────────
    time: handler(async (svc) => json(200, { serverTime: svc.live.serverTime() })),
    /** Liveness for Docker / load balancers: services built, migrations applied, database answering. */
    health: handler(async (svc) => {
      await svc.db.query("SELECT 1");
      return json(200, { ok: true, version: APP_VERSION });
    }),
    sessionState: asParticipant(async (svc, p) => json(200, await svc.live.state(p.sessionId))),
    sessionEvents: asParticipant(async (svc, p, req) => sseResponse(req, (send, signal) => svc.live.subscribe(p.sessionId, send, signal))),
    startRecording: asParticipant(async (svc, p) => {
      const started = await svc.live.startRecording(p);
      void svc.events.captureForSession(p.sessionId, "recording_started", { solo: p.solo });
      return json(201, started);
    }),
    stopRecording: asParticipant(async (svc, p, _req, params) => {
      const stopped = await svc.live.stopRecording(p, params.recordingId!);
      void svc.events.captureForSession(p.sessionId, "recording_stopped", { solo: p.solo });
      return json(200, stopped);
    }),
    endSession: asParticipant(async (svc, p) => json(200, await svc.live.endSession(p))),
    /** A device's quality report: alert codes and upload lag, no media. Every few seconds. */
    telemetry: asParticipant(async (svc, p, req) => {
      svc.live.reportHealth(p, await parseBody(req, telemetryBody));
      return new Response(null, { status: 204 });
    }),
    /** Technical events from a device's call, for the server's log (no media, nothing a person wrote). */
    diag: asParticipant(async (svc, p, req) => {
      svc.live.reportDiag(p, await parseBody(req, diagBody));
      return new Response(null, { status: 204 });
    }),
    /** A person's filters (how they look and sound in their files), for their tracks in the running recording. */
    setFilters: asParticipant(async (svc, p, req) => {
      const body = await parseBody(req, setFiltersBody);
      return json(200, await svc.uploads.setFilters(p, body.filters, body.at));
    }),
    /** The end screen: this participant's own files from the session, and the promo link. */
    ownRecordings: asParticipant(async (svc, p) =>
      json(200, await svc.processing.ownRecordings(p, await svc.billing.promoFor(p.sessionId, svc.guestPromoUrl))),
    ),
    /** The end screen's recap email: whether it's offered and how it's going; asking for one. */
    /** A studio's solo link: where one person records alone. */
    getSolo: asUser(async (svc, user, _req, params) => json(200, await svc.studios.solo(user, params.studioId!))),
    setSolo: asUser(async (svc, user, req, params) => json(200, await svc.studios.setSolo(user, params.studioId!, await parseBody(req, soloSettingsBody))), { log: "Changed a studio's solo link", keys: true }),
    /** Someone starts recording alone on a solo link. No account. */
    soloJoin: handler(async (svc, req) => json(201, await svc.studios.soloJoin(await parseBody(req, soloJoinBody), clientAddress(req)))),
    /** The signed-in person's own profile picture (the image is the request's body). Viewers too: it is theirs. */
    setAvatar: asUser(async (svc, user, req) => json(200, await svc.avatars.set(user, await readCapped(req.body, AVATAR_MAX_BYTES))), { viewers: true }),
    removeAvatar: asUser(
      async (svc, user) => {
        await svc.avatars.remove(user);
        return new Response(null, { status: 204 });
      },
      { viewers: true },
    ),
    /** Public: a guest sees their host's picture on the invite. Served as an image and nothing else. */
    avatar: handler(async (svc, req, params) => {
      const picture = await svc.avatars.get(params.userId!);
      if (!picture) return json(404, { error: "not_found", message: "No picture" });
      return new Response(Buffer.from(picture.bytes), {
        status: 200,
        headers: {
          "Content-Type": picture.type,
          "Content-Length": String(picture.bytes.byteLength),
          "Cache-Control": new URL(req.url).searchParams.has("v") ? "public, max-age=31536000, immutable" : "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        },
      });
    }),

    /** A studio's logo and colour for the pages its guests open. */
    getBrand: asUser(async (svc, user, _req, params) => json(200, await svc.brand.view(user, params.studioId!))),
    setBrand: asUser(
      async (svc, user, req, params) => {
        const body = await parseBody(req, brandBody);
        let view = await svc.brand.view(user, params.studioId!);
        if (body.accent !== undefined) view = await svc.brand.setAccent(user, params.studioId!, body.accent);
        if (body.onVideo !== undefined) view = await svc.brand.setOnVideo(user, params.studioId!, body.onVideo);
        return json(200, view);
      },
      { log: "Changed a studio's branding" },
    ),
    /** The image itself is the request's body. */
    setBrandLogo: asUser(async (svc, user, req, params) => json(200, await svc.brand.setLogo(user, params.studioId!, await readCapped(req.body, LOGO_MAX_BYTES))), { log: "Changed a studio's branding" }),
    removeBrandLogo: asUser(async (svc, user, _req, params) => json(200, await svc.brand.removeLogo(user, params.studioId!)), { log: "Changed a studio's branding" }),
    /** Public: guests see the logo before they have joined. Served as an image and nothing else. */
    brandLogo: handler(async (svc, req, params) => {
      const logo = await svc.brand.logo(params.studioId!);
      if (!logo) return json(404, { error: "not_found", message: "No logo" });
      const versioned = new URL(req.url).searchParams.has("v");
      return new Response(Buffer.from(logo.bytes), {
        status: 200,
        headers: {
          "Content-Type": logo.type,
          "Content-Length": String(logo.bytes.byteLength),
          "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Cross-Origin-Resource-Policy": "cross-origin",
        },
      });
    }),

    /** A studio's guide (run of show), for the people of its account. */
    getGuide: asUser(async (svc, user, _req, params) => json(200, { guide: await svc.guide.get(user, params.studioId!) })),
    setGuide: asUser(async (svc, user, req, params) => json(200, { guide: await svc.guide.set(user, params.studioId!, (await parseBody(req, guideBody)).guide) }), { log: "Changed a studio's guide", keys: true }),
    /** The guide, for a host in the room. */
    sessionGuide: asParticipant(async (svc, p) => json(200, { guide: await svc.guide.forHost(p) })),
    /** Mark this moment of the running recording. */
    addMarker: asParticipant(async (svc, p, req) => json(201, await svc.guide.mark(p, (await parseBody(req, markerBody)).label ?? "Marker"))),
    /** A host becomes a producer (never recorded), or someone who is recorded again. */
    setProducer: asParticipant(async (svc, p, req) => {
      await svc.live.setProducer(p, (await parseBody(req, producerBody)).producer);
      return json(200, { ok: true });
    }),
    /** Shown mirrored on everyone's screen in the call, or not. Display only. */
    setAppearance: asParticipant(async (svc, p, req) => {
      await svc.live.setAppearance(p, (await parseBody(req, appearanceBody)).mirrored);
      return new Response(null, { status: 204 });
    }),
    /** Text messages between the people in the session: in memory only, never stored or logged. */
    sendChat: asParticipant(async (svc, p, req) => json(201, await svc.live.sendChat(p, (await parseBody(req, chatBody)).text))),
    chat: asParticipant(async (svc, p, req) => {
      const after = Number(new URL(req.url).searchParams.get("after") ?? 0);
      return json(200, svc.live.chatSince(p, Number.isFinite(after) ? after : 0));
    }),
    recapStatus: asParticipant(async (svc, p) => json(200, await svc.recaps.status(p))),
    requestRecap: asParticipant(async (svc, p, req) => json(200, await svc.recaps.request(p, (await parseBody(req, recapBody)).email))),
    /** LiveKit token for the live call (or enabled: false when no LiveKit is configured). */
    callToken: asParticipant(async (svc, p) => json(200, await svc.call.token(p))),

    // ── Chunk uploads (docs/decisions/0001-one-object-per-chunk.md) ────────────
    createTrack: asParticipant(async (svc, p, req) =>
      json(201, await svc.uploads.createTrack(p, await parseBody(req, createTrackRegistrationBody))),
    ),
    uploadUrl: asParticipant(async (svc, p, req, params) =>
      json(200, await svc.uploads.createUploadUrl(p, params.trackId!, parseSeq(params), await parseBody(req, uploadUrlBody))),
    ),
    commitChunk: asParticipant(async (svc, p, req, params) =>
      json(200, await svc.uploads.commitChunk(p, params.trackId!, parseSeq(params), await parseBody(req, commitChunkBody))),
    ),
    completeTrack: asParticipant(async (svc, p, req, params) =>
      json(200, await svc.uploads.completeTrack(p, params.trackId!, await parseBody(req, completeTrackBody))),
    ),
  };
}

export type ApiHandlers = ReturnType<typeof createApiHandlers>;

/** Server-Sent Events stream of `state` snapshots, with keep-alive pings. Ends when the client disconnects. */
function sseResponse(req: Request, subscribe: (send: (s: SessionState) => void, signal: AbortSignal) => Promise<() => void>) {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const subscription = new AbortController();
      let unsubscribe = () => {};
      let ping: ReturnType<typeof setInterval> | undefined;
      cleanup = () => {
        if (closed) return;
        closed = true;
        subscription.abort();
        req.signal.removeEventListener("abort", cleanup);
        if (ping) clearInterval(ping);
        unsubscribe();
        try { controller.close(); } catch { /* already closed by the client */ }
      };
      req.signal.addEventListener("abort", cleanup, { once: true });
      if (req.signal.aborted) cleanup();
      const write = (text: string) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(text)); } catch { cleanup(); }
      };
      write("retry: 2000\n\n");
      try {
        unsubscribe = await subscribe((state) => write(`event: state\ndata: ${JSON.stringify(state)}\n\n`), subscription.signal);
        if (closed) unsubscribe();
        else ping = setInterval(() => write(": ping\n\n"), SSE_PING_MS);
      } catch (err) {
        cleanup();
        throw err;
      }
    },
    cancel() { cleanup(); },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no", // stop reverse proxies from buffering the stream
    },
  });
}

// ── Request helpers ───────────────────────────────────────────────────────────

function bearerToken(req: Request) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  return match?.[1];
}

function readCookie(req: Request, name: string) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/**
 * Cookie-authenticated writes must come from our own pages. SameSite=Lax already keeps the
 * cookie off cross-site POSTs; this also rejects any browser request whose Origin isn't us.
 */
function checkOrigin(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin) return; // non-browser clients (curl, tests) don't send one
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new ApiError(403, "bad_origin", "Cross-origin request refused");
  }
  if (originHost !== host) throw new ApiError(403, "bad_origin", "Cross-origin request refused");
}

function isHttps(req: Request) {
  return new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
}

function withSessionCookie(res: Response, req: Request, token: string, maxAge = SESSION_MAX_AGE_S) {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (isHttps(req)) attrs.push("Secure");
  res.headers.append("set-cookie", attrs.join("; "));
  return res;
}

async function parseBody<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  let text: string;
  try {
    text = await readJsonText(req);
  } catch (err) {
    if (isApiError(err)) throw err;
    throw new ApiError(400, "invalid_json", "Request body must be JSON");
  }
  return schema.parse(parseJson(text));
}

const JSON_BODY_MAX_BYTES = 256 * 1024;

async function readJsonText(req: Request): Promise<string> {
  const bytes = await readCapped(req.body, JSON_BODY_MAX_BYTES);
  if (bytes.byteLength > JSON_BODY_MAX_BYTES) throw new ApiError(413, "too_large", "Request body too large");
  return new TextDecoder().decode(bytes);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must be JSON");
  }
}

/** "Process again": with people's filters (true), without (false), or as it was last time (left out). */
const processBody = z.object({ filters: z.boolean().optional() });

function parseSeq(params: Params) {
  const seq = seqParam.safeParse(params.seq);
  if (!seq.success) throw new ApiError(400, "invalid_seq", "seq must be a non-negative integer");
  return seq.data;
}

/** A request body of at most `max` bytes; one byte more is read so a bigger one is told apart (and refused by the caller's own check). */
async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = max + 1 - size;
    chunks.push(value.subarray(0, remaining));
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return Buffer.concat(chunks);
}

function json(status: number, body: unknown, headers?: Record<string, string>) {
  return Response.json(body, { status, headers });
}

function errorResponse(err: unknown) {
  if (isApiError(err)) return json(err.status, { error: err.code, message: err.message });
  if (isZodError(err)) {
    return json(400, { error: "invalid_body", issues: err.issues.map((i) => ({ path: i.path, message: i.message })) });
  }
  if (typeof err === "object" && err !== null && "code" in err && err.code === "57014") {
    console.warn("[api] PostgreSQL cancelled a statement");
    return json(503, { error: "database_query_cancelled", message: "The database cancelled the request. Try again." });
  }
  // Metadata only — never request bodies or media.
  console.error("[api] unhandled error", err);
  return json(500, { error: "internal", message: "Internal server error" });
}

import { api } from "@/server/context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ studioId: string; recordingId: string; guestId: string }> }) {
  return api.requestDeferredGuestVideo(req, await ctx.params);
}

export async function PATCH(req: Request, ctx: Parameters<typeof POST>[1]) {
  return api.manageDeferredGuestVideo(req, await ctx.params);
}

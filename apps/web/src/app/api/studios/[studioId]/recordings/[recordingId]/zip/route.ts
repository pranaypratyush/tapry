import { api } from "@/server/context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ studioId: string; recordingId: string }> }) {
  return api.downloadZip(req, await ctx.params);
}

export const HEAD = GET;

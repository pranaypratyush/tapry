import { api } from "@/server/context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Route = { params: Promise<{ sessionId: string }> };

export async function GET(req: Request, ctx: Route) {
  return api.youtubeStatus(req, await ctx.params);
}

export async function POST(req: Request, ctx: Route) {
  return api.youtubeStart(req, await ctx.params);
}

export async function DELETE(req: Request, ctx: Route) {
  return api.youtubeStop(req, await ctx.params);
}

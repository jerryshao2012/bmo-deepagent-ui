import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BLOB_BYTES = 10 * 1024 * 1024;

type RouteContext = {
  params: Promise<{ markdownId: string }>;
};

export async function POST(request: NextRequest, context: RouteContext) {
  const { markdownId } = await context.params;
  if (!/^\d{6}$/.test(markdownId)) {
    return Response.json(
      { detail: "Markdown ID must contain exactly six digits" },
      { status: 422 }
    );
  }
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return Response.json(
      { detail: "Vercel Blob is not configured" },
      { status: 501 }
    );
  }

  try {
    const body = (await request.json()) as HandleUploadBody;
    const jsonResponse = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async () => ({
        maximumSizeInBytes: MAX_BLOB_BYTES,
        addRandomSuffix: true,
      }),
      onUploadCompleted: async () => {
        // Metadata is registered immediately by the client via POST /api/markdown-images/[markdownId]
      },
    });
    return Response.json(jsonResponse);
  } catch (err) {
    console.error("[Markdown Images] Blob token error:", err);
    return Response.json(
      { detail: "Failed to authorize blob upload" },
      { status: 400 }
    );
  }
}

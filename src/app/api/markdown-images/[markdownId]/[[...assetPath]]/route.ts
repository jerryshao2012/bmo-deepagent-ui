import { randomUUID } from "node:crypto";
import {
  del as delBlob,
  get as getBlob,
  list as listBlobs,
  put as putBlob,
} from "@vercel/blob";
import { NextRequest } from "next/server";
import { createClient } from "redis";
import {
  isHtmlFilename,
  officeFamilyForFilename,
} from "@/lib/markdown-attachment-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 51 * 1024 * 1024;
const REDIS_ASSET_PREFIX = "markdown_asset:";
const REDIS_ASSET_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type AssetRedisClient = {
  isOpen: boolean;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { EX?: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
};

declare global {
  var __assetRedisClientPromise: Promise<AssetRedisClient> | undefined;
}

async function getAssetRedisClient(): Promise<AssetRedisClient | null> {
  const url = process.env.REDIS_URL;
  if (!url) return null;

  if (!globalThis.__assetRedisClientPromise) {
    const client = createClient({ url });
    client.on("error", (err) =>
      console.error("[Markdown Images] Redis error:", err)
    );
    globalThis.__assetRedisClientPromise = client
      .connect()
      .then(() => client as unknown as AssetRedisClient)
      .catch((err) => {
        globalThis.__assetRedisClientPromise = undefined;
        throw err;
      });
  }

  const client = await globalThis.__assetRedisClientPromise;
  if (!client || !client.isOpen) {
    globalThis.__assetRedisClientPromise = undefined;
    return getAssetRedisClient();
  }
  return client;
}

async function handleRedisMarkdownImageRequest(
  request: NextRequest,
  markdownId: string,
  assetPath: string[] | undefined
): Promise<Response> {
  const redis = await getAssetRedisClient();
  if (!redis) return errorResponse("Redis is not configured", 502);

  try {
    if (request.method === "POST") {
      const reqContentType = request.headers.get("content-type") || "";
      if (reqContentType.includes("application/json")) {
        const body = (await request.json()) as {
          blobAssets?: Array<{
            id?: string;
            filename?: string;
            content_type?: string;
            size?: number;
            blobUrl?: string;
          }>;
        };
        const items = Array.isArray(body?.blobAssets) ? body.blobAssets : [];
        if (items.length === 0) {
          return errorResponse("No blob assets provided", 400);
        }
        const assets = [];
        for (const item of items) {
          if (typeof item.blobUrl !== "string" || !item.blobUrl) {
            return errorResponse("Invalid blobUrl", 400);
          }
          const id =
            typeof item.id === "string" && UUID_RE.test(item.id)
              ? item.id
              : randomUUID();
          const filename = item.filename || "attachment";
          const contentType =
            officeFamilyForFilename(filename) !== null ||
            isHtmlFilename(filename)
              ? "application/octet-stream"
              : item.content_type || "application/octet-stream";
          const size = typeof item.size === "number" ? item.size : 0;
          await redis.set(
            `${REDIS_ASSET_PREFIX}${markdownId}:${id}`,
            JSON.stringify({
              id,
              filename,
              content_type: contentType,
              size,
              blobUrl: item.blobUrl,
            }),
            { EX: REDIS_ASSET_TTL_SECONDS }
          );
          assets.push({ id, filename, content_type: contentType, size });
        }
        return Response.json({ assets, errors: [] }, { status: 200 });
      }

      const formData = await request.formData();
      const files = formData
        .getAll("files")
        .filter((entry): entry is File => entry instanceof File);
      if (files.length === 0) {
        return errorResponse("No files uploaded", 400);
      }

      const useBlob = Boolean(process.env.BLOB_READ_WRITE_TOKEN);
      const assets = [];
      for (const file of files) {
        const id = randomUUID();
        const bytes = Buffer.from(await file.arrayBuffer());
        const filename = file.name || "attachment";
        const contentType =
          officeFamilyForFilename(filename) !== null || isHtmlFilename(filename)
            ? "application/octet-stream"
            : file.type || "application/octet-stream";

        if (useBlob) {
          const blob = await putBlob(
            `markdown-assets/${markdownId}/${id}-${filename}`,
            bytes,
            {
              access: "private",
              contentType,
              addRandomSuffix: false,
            }
          );
          await redis.set(
            `${REDIS_ASSET_PREFIX}${markdownId}:${id}`,
            JSON.stringify({
              id,
              filename,
              content_type: contentType,
              size: bytes.length,
              blobUrl: blob.url,
            }),
            { EX: REDIS_ASSET_TTL_SECONDS }
          );
        } else {
          await redis.set(
            `${REDIS_ASSET_PREFIX}${markdownId}:${id}`,
            JSON.stringify({
              id,
              filename,
              content_type: contentType,
              size: bytes.length,
              data: bytes.toString("base64"),
            }),
            { EX: REDIS_ASSET_TTL_SECONDS }
          );
        }
        assets.push({
          id,
          filename,
          content_type: contentType,
          size: bytes.length,
        });
      }

      return Response.json({ assets, errors: [] }, { status: 200 });
    }

    if (request.method === "GET") {
      const assetId = assetPath?.[0];
      if (!assetId) return errorResponse("Image asset ID is required", 405);
      const raw = await redis.get(`${REDIS_ASSET_PREFIX}${markdownId}:${assetId}`);
      if (!raw) return errorResponse("Asset not found", 404);

      const stored = JSON.parse(raw) as {
        filename: string;
        content_type: string;
        size?: number;
        data?: string;
        blobUrl?: string;
      };
      const isDownload = assetPath?.[1] === "download";
      const safeName = (stored.filename || "attachment").replace(/["\\\r\n]/g, "_");
      const headers: Record<string, string> = {
        "Content-Type": stored.content_type || "application/octet-stream",
        "Content-Disposition": `${isDownload ? "attachment" : "inline"}; filename="${safeName}"`,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      };

      if (stored.blobUrl) {
        const blobResult = await getBlob(stored.blobUrl, { access: "private" });
        if (!blobResult || blobResult.statusCode !== 200 || !blobResult.stream) {
          return errorResponse("Asset not found", 404);
        }
        if (typeof stored.size === "number") {
          headers["Content-Length"] = String(stored.size);
        }
        return new Response(blobResult.stream, { status: 200, headers });
      }

      if (!stored.data) return errorResponse("Asset not found", 404);
      const bytes = Buffer.from(stored.data, "base64");
      headers["Content-Length"] = String(bytes.length);
      return new Response(bytes, { status: 200, headers });
    }

    if (request.method === "DELETE") {
      if (process.env.BLOB_READ_WRITE_TOKEN) {
        const { blobs } = await listBlobs({
          prefix: `markdown-assets/${markdownId}/`,
        });
        if (blobs.length > 0) {
          await delBlob(blobs.map((b) => b.url));
        }
      }
      return Response.json({ deleted: true }, { status: 200 });
    }

    return errorResponse("Method not allowed", 405);
  } catch (err) {
    console.error("[Markdown Images] Redis operation failed:", err);
    return errorResponse("Markdown image storage is unavailable", 502);
  }
}

type RouteContext = {
  params: Promise<{ markdownId: string; assetPath?: string[] }>;
};

function errorResponse(message: string, status: number): Response {
  return Response.json({ detail: message }, { status });
}

function backendAuthorization(request: NextRequest): string {
  return (
    process.env.UPLOAD_API_KEY ||
    process.env.LANGGRAPH_API_KEY ||
    request.cookies.get("session_token")?.value ||
    ""
  );
}

function backendBaseUrl(): string {
  return (
    process.env.BACKEND_API_URL ||
    process.env.NEXT_PUBLIC_LANGGRAPH_URL ||
    "http://localhost:2024"
  ).replace(/\/+$/, "");
}

function assetSuffix(assetPath: string[] | undefined): string | null {
  if (!assetPath || assetPath.length === 0) return "";
  if (!UUID_RE.test(assetPath[0])) return null;
  if (assetPath.length === 1) return `/${assetPath[0]}`;
  if (assetPath.length === 2 && assetPath[1] === "download") {
    return `/${assetPath[0]}/download`;
  }
  return null;
}

async function proxyMarkdownImageRequest(
  request: NextRequest,
  context: RouteContext
): Promise<Response> {
  const { markdownId, assetPath } = await context.params;
  if (!/^\d{6}$/.test(markdownId)) {
    return errorResponse("Markdown ID must contain exactly six digits", 422);
  }

  const suffix = assetSuffix(assetPath);
  if (suffix === null) return errorResponse("Invalid image asset path", 422);
  if (request.method === "GET" && suffix === "") {
    return errorResponse("Image asset ID is required", 405);
  }
  if (request.method !== "GET" && suffix !== "") {
    return errorResponse("Image mutation path is invalid", 405);
  }

  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > MAX_REQUEST_BYTES) {
    return errorResponse("Image upload request is too large", 413);
  }

  if (process.env.REDIS_URL) {
    return handleRedisMarkdownImageRequest(request, markdownId, assetPath);
  }

  const authorization = backendAuthorization(request);
  if (!authorization) {
    return errorResponse(
      "Markdown image backend credentials are not configured",
      401
    );
  }

  const body = request.method === "POST" ? await request.formData() : undefined;
  let backendResponse: Response;
  try {
    backendResponse = await fetch(
      `${backendBaseUrl()}/markdown-threads/${markdownId}/images${suffix}`,
      {
        method: request.method,
        headers: { "X-API-Key": authorization },
        body,
        cache: "no-store",
      }
    );
  } catch {
    return errorResponse("Markdown image backend is unavailable", 502);
  }

  const headers = new Headers();
  for (const name of [
    "cache-control",
    "content-disposition",
    "content-length",
    "content-type",
    "retry-after",
    "x-content-type-options",
  ]) {
    const value = backendResponse.headers.get(name);
    if (value) headers.set(name, value);
  }

  return new Response(backendResponse.body, {
    status: backendResponse.status,
    headers,
  });
}

export async function GET(request: NextRequest, context: RouteContext) {
  return proxyMarkdownImageRequest(request, context);
}

export async function POST(request: NextRequest, context: RouteContext) {
  return proxyMarkdownImageRequest(request, context);
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return proxyMarkdownImageRequest(request, context);
}

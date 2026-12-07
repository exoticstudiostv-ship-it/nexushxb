export function audioResponse(req: Request, blob: Blob, headers: HeadersInit) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Accept-Ranges", "bytes");
  const range = req.headers.has("If-Range") ? null : req.headers.get("Range")?.match(/^bytes=(\d*)-(\d*)$/i);
  if (!range || (!range[1] && !range[2])) {
    responseHeaders.set("Content-Length", String(blob.size));
    return new Response(blob, { headers: responseHeaders });
  }

  const start = range[1] ? Number(range[1]) : Math.max(0, blob.size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), blob.size - 1) : blob.size - 1;
  if (start >= blob.size || end < start) {
    responseHeaders.set("Content-Range", `bytes */${blob.size}`);
    return new Response(null, { status: 416, headers: responseHeaders });
  }

  responseHeaders.set("Content-Range", `bytes ${start}-${end}/${blob.size}`);
  responseHeaders.set("Content-Length", String(end - start + 1));
  return new Response(blob.slice(start, end + 1), { status: 206, headers: responseHeaders });
}

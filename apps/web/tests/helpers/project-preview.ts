/** Reply to a desktop HTML preview request. The frame gets a scoped URL, never the host's raw file URL. */
export function previewResponse(input: RequestInfo | URL): Response | undefined {
  const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
  const match = /^\/api\/projects\/([^/]+)\/preview-url$/.exec(url.pathname);
  if (!match) return;
  const file = url.searchParams.get('file');
  if (!file) return new Response(null, { status: 400 });
  return Response.json({
    url: '/api/projects/' + match[1] + '/preview/scope-live/' + file.split('/').map(encodeURIComponent).join('/'),
    expiresAt: Date.now() + 3_600_000,
  });
}

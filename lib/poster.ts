export function posterUrl(source: string) {
  if (typeof source !== "string" || !source || source.length > 4096) return "";
  const url = URL.parse(source.trim().replace(/^(?:http:)?\/\//i, "https://"));
  if (url?.protocol !== "https:" || url.username || url.password) return "";
  url.hash = "";
  if (url.href.length > 4096) return "";
  return url.href;
}

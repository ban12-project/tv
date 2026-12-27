import catalog from "@/dictionaries/catalog.zh.json" with { type: "json" };
import type { MacCMSVideo } from "./types";

function synopsis(text: unknown, title: string) {
  if (typeof text !== "string") return "";
  const clean = text
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:amp;)?(?:nbsp|#160|#xa0);/gi, " ")
    .replace(/[ \t\u00a0]+/g, " ")
    .trim();
  return clean === title ||
    /^(?:暂无(?:简介|介绍|剧情)?|null|undefined)$/i.test(clean)
    ? ""
    : clean;
}

function matchDescription(title: string, sport: string) {
  if (sport !== "足球" && sport !== "篮球") return "";
  const match =
    /^(\S{1,40})\s+(\S{1,60}?)\s*VS\s*(\S{1,60}?)(20\d{2})(\d{2})(\d{2})$/i.exec(
      title,
    );
  if (!match) return "";
  const [, league, teamA, teamB, year, month, day] = match;
  const date = new Date(Date.UTC(+year, +month - 1, +day));
  if (date.toISOString().slice(0, 10) !== `${year}-${month}-${day}`) return "";
  const fields: Record<string, string> = {
    league,
    teamA,
    teamB,
    year,
    month: String(+month),
    day: String(+day),
    sport,
  };
  return catalog.match.replace(/\{(\w+)\}/g, (_, key) => fields[key]);
}

const dramas: Record<string, Record<string, string>> = catalog.dramas;

// Keep source-language metadata identical on the title, player and sitemap.
// A provider's numeric ID alone cannot identify a work across different feeds.
export function catalogMetadata(item: MacCMSVideo) {
  const title = item.vod_name.trim();
  const image =
    typeof item.vod_pic === "string"
      ? item.vod_pic.replace(/^http:\/\//i, "https://")
      : "";
  const correction = catalog.posters.find(
    (entry) =>
      entry.doubanId === String(item.vod_douban_id) && entry.title === title,
  );
  const blurb = synopsis(item.vod_blurb, title);
  const collection =
    item.type_name === "AI漫剧" && Object.hasOwn(dramas, item.vod_year)
      ? dramas[item.vod_year]
      : undefined;
  const description =
    synopsis(item.vod_content, title) ||
    blurb ||
    correction?.description ||
    (collection && Object.hasOwn(collection, title) ? collection[title] : "") ||
    matchDescription(title, item.type_name);
  return {
    description,
    blurb,
    image: correction?.original === image ? correction.replacement : image,
  };
}

type Id = string | number | null;

export type SourceCategory = {
  type_id?: Id;
  type_pid?: Id;
  type_name?: string | null;
};

type Row = SourceCategory & {
  type_id_1?: Id;
  vod_name?: string | null;
  vod_class?: string | null;
  vod_tag?: string | null;
};

function normalized(value: unknown) {
  return typeof value === "string"
    ? value
        .normalize("NFKC")
        .replace(/<[^<>]*>/g, "")
        .replace(/[\s·_\u200b-\u200d\ufeff]+/g, "")
    : "";
}

function level(value: unknown) {
  const text = normalized(value);
  if (
    /色情|成人视频|成人影片|成人电影|成人片|成人专区|成人动漫|成人情色|无码|無碼|有码|有碼|三级片|三級片|里番|AV女优|AV女優|女优系列|国产AV|日本AV|日韩AV|歐美AV|成人電影|成人專區|成人動畫|成人向|porn|hentai|xxx|javhd|乱伦|亂倫|性爱|性愛|成人黄剧|裸聊|AV解说|AV明星|偷拍|巨乳|群交/i.test(
      text,
    )
  )
    return 2;
  if (
    /伦理|倫理|情色|福利姬|写真|寫真|18禁|18\+|R-?18|限制级|限制級|adult|^AV$|^成人[类類]?$|三级|三級|理论片|理論片|擦边|擦邊|两性课堂|兩性課堂/i.test(
      text,
    )
  )
    return 1;
  return 0;
}

function id(value: Id | undefined) {
  const key = String(value ?? "");
  return /^[1-9]\d*$/.test(key) ? key : "";
}

// Mixed catalogs also use neutral labels for adult sections. Accept only
// identifiable mainstream genres there, never a free-form "other" section.
const mainstream = [
  /^(?:4K|Netflix|邵氏|动画|动漫)?电影片?$/i,
  /^(?:动作|喜剧|恐怖|科幻|爱情|剧情|战争|纪录|记录|动画|动漫|灾难|悬疑|犯罪|奇幻|惊悚|家庭|古装|历史|西部|预告|短)片$/,
  /^(?:电视|连续|国产|欧美|香港|韩国|台湾|日本|海外|泰国|内地|大陆|美国|港澳|港台|马泰|日韩|Netflix自制|韩|日|美|港|台|泰)剧$/i,
  /^(?:国产|日韩|欧美|港台|海外|中国)动漫$/,
  /^(?:大陆|港台|日韩|欧美)?综艺片?$/,
  /^(?:影视|电影|预告)解说$/,
  /^(?:体育(?:赛事)?|足球|篮球|网球|台球|斯诺克|其他赛事|德甲|意甲|英超|西甲|法甲|NBA|W?CBA|LPL)$/i,
  /^(?:演唱会|纪录|科普学习|短剧(?:大全)?|现代都市|反转爽剧|古装仙侠|脑洞悬疑|重生民国|穿越年代|现代言情|反转爽文|女恋总裁|闪婚离婚|都市脑洞)$/,
  /^(?:女频恋爱|年代穿越|言情总裁|爽文短剧|穿越现代|成长逆袭|悬疑烧脑|AI漫剧|漫剧)$/i,
  /^(?:Movies?|Films?|TV(?:Series|Shows?)?|Drama|Documentary|Sports|Comedy|Action|Sci-Fi)$/i,
];

function ordinary(name: string) {
  return mainstream.some((pattern) => pattern.test(name));
}

export function createContentFilter(categories: SourceCategory[]) {
  const names = new Map<string, string>();
  const children = new Map<string, string[]>();
  const blocked = new Set<string>();
  let categoryRisk = 0;
  for (const category of categories) {
    const name = normalized(category?.type_name);
    const risk = level(name);
    categoryRisk = Math.max(categoryRisk, risk);
    const key = id(category?.type_id);
    if (!key) continue;
    if (name) names.set(key, name);
    if (risk) blocked.add(key);
    const parent = id(category.type_pid);
    if (parent) {
      const group = children.get(parent) ?? [];
      group.push(key);
      children.set(parent, group);
    }
  }
  // Set iteration visits newly added descendants and terminates even on cycles.
  for (const parent of blocked)
    for (const child of children.get(parent) ?? []) blocked.add(child);

  const hasGeneralSections = categories.some(
    (c) => !blocked.has(id(c?.type_id)) && ordinary(normalized(c?.type_name)),
  );
  const identifiable = (name: string) =>
    ordinary(name) ||
    (hasGeneralSections && /^(?:动漫|日本动漫|AI短剧)$/i.test(name));

  function blockedCategory(row: Row) {
    return (
      blocked.has(id(row.type_id)) ||
      blocked.has(id(row.type_pid)) ||
      blocked.has(id(row.type_id_1)) ||
      !!level(row.type_name)
    );
  }

  function allows(row: Row) {
    if (
      !row ||
      blockedCategory(row) ||
      level(row.vod_name) ||
      level(row.vod_class) ||
      level(row.vod_tag)
    )
      return false;
    const listed = names.get(id(row.type_id));
    const name = normalized(row.type_name) || listed;
    if (!name) return false;
    if (!categoryRisk) return true;
    if (names.size && id(row.type_id) && !listed) return false;
    return identifiable(name) && (!listed || identifiable(listed));
  }

  function summarize(rows: Row[], complete: boolean) {
    const signals = new Set<"category" | "title" | "tag">();
    let severity = categoryRisk;
    if (severity) signals.add("category");
    for (const row of rows) {
      const category = level(row.type_name);
      const title = level(row.vod_name);
      const tag = Math.max(level(row.vod_class), level(row.vod_tag));
      if (category) signals.add("category");
      if (title) signals.add("title");
      if (tag) signals.add("tag");
      severity = Math.max(severity, category, title, tag);
    }
    const risk =
      severity === 2
        ? "detected"
        : severity === 1
          ? "suspected"
          : complete && rows.some(allows)
            ? "notSeen"
            : "unknown";
    return { risk, signals: [...signals] } as const;
  }
  return { allows, summarize };
}

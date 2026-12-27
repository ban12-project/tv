import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { MacCMSAdapter } from "@/lib/adapters/mac-cms-adapter";

test("catalog pagination covers every title and only returns public fields", async ({
  baseURL,
}) => {
  const port =
    process.env.E2E_FIXTURE_PORT ?? Number(new URL(baseURL ?? "").port) + 1000;
  const adapter = new MacCMSAdapter(`http://127.0.0.1:${port}/catalog`);
  const first = await adapter.getCatalogPage(1);
  expect(first?.pageCount).toBe(2);
  expect(first?.items.map(({ id }) => id)).toEqual(
    Array.from({ length: 20 }, (_, index) => String(index + 1)),
  );
  expect(await adapter.getCatalogPage(2)).toEqual({
    pageCount: 2,
    items: [{ id: "21", title: "ECheng Dispatch", count: 2 }],
  });
  expect(await adapter.getCatalogPage(3)).toBeNull();
});

test("catalog rejects invalid responses and skips malformed titles", async () => {
  const adapter = new MacCMSAdapter("http://127.0.0.1/catalog");
  const video = {
    vod_id: 1,
    type_name: "电影",
    vod_name: " Fixture ",
    vod_play_url: "Main$//fixture/test.m3u8",
  };
  const ok = { code: 1, page: 1, pagecount: 2, list: [video] };
  let payload: unknown;
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    Response.json(payload),
  );
  try {
    for (const page of [0, 0.5, Number.NaN]) {
      expect(await adapter.getCatalogPage(page)).toBeNull();
    }
    expect(fetchMock.mock.callCount()).toBe(0);
    for (payload of [
      null,
      { ...ok, code: 0 },
      { ...ok, page: 2 },
      { ...ok, pagecount: "bad" },
      { ...ok, list: [] },
      { ...ok, list: [{ ...video, type_name: "" }] },
      { ...ok, list: Array(21).fill(video) },
      {
        ...ok,
        list: [
          {
            ...video,
            vod_play_url: Array(2001).fill(video.vod_play_url).join("#"),
          },
        ],
      },
    ]) {
      expect(await adapter.getCatalogPage(1)).toBeNull();
    }
    payload = {
      ...ok,
      list: [
        null,
        { ...video, vod_id: ["2"] },
        { ...video, vod_id: "3/4" },
        { ...video, vod_id: 4, vod_name: {} },
        { ...video, vod_id: 5, vod_play_url: {} },
        video,
        video,
      ],
    };
    expect(await adapter.getCatalogPage(1)).toEqual({
      pageCount: 2,
      items: [{ id: "1", title: "Fixture", count: 1 }],
    });
  } finally {
    fetchMock.mock.restore();
  }
});

import { expect, test } from "@playwright/test";
import {
  mapOriginalTimeToStrippedTime,
  mapStrippedTimeToOriginalTime,
  parseAdSkipRangesFromPlaylistText,
  parseAdSkipRangesFromPlaylistTextWithSideChannel,
  rewritePlaylistWithoutAds,
  stripSkipRangesFromPlaylistText,
} from "../lib/player/ad-tag-parser";
import {
  buildTimelineSampleIndex,
  type FragmentTimelineSample,
  getMediaBoundsFromFragment,
  getPlaylistBoundsFromFragment,
  mapSkipRangesToMediaTime,
  upsertFragmentTimelineSample,
} from "../lib/player/timeline-mapper";

interface PlayerProbe {
  loads: number;
  time: number;
  wireless: boolean;
  remoteState: "disconnected" | "connecting" | "connected";
  visibility: DocumentVisibilityState;
  width: number;
  height: number;
  paused: boolean;
  wakeLocks: number;
  releasedWakeLocks: number;
}

declare global {
  interface Window {
    playerProbe: PlayerProbe;
  }
}

test("Space toggles playback once per press with native controls focused", async ({
  page,
}) => {
  test.skip(process.env.ACCESS_MODE !== "public", "requires public playback");

  // Give the browser a real video track so its native Space handling runs.
  // Mocking play(), pause() or paused would hide a second toggle on keyup.
  await page.addInitScript(() => {
    const video = HTMLVideoElement.prototype;
    Object.defineProperty(video, "webkitCurrentPlaybackTargetIsWireless", {
      value: false,
    });
    video.canPlayType = () => "probably";
    video.load = function () {
      if (!this.hasAttribute("src")) return;
      const canvas = document.createElement("canvas");
      this.srcObject = canvas.captureStream();
      canvas.getContext("2d")?.fillRect(0, 0, 1, 1);
    };
  });

  await page.goto("/en/watch/fixture/1001/1");
  const video = page.locator("video");
  await expect(video).toHaveJSProperty("paused", false);
  await video.focus();
  await page.keyboard.press("Space");
  await expect(video).toHaveJSProperty("paused", true);
  await page.keyboard.press("Space");
  await expect(video).toHaveJSProperty("paused", false);

  await page.keyboard.down("Space");
  await page.keyboard.down("Space");
  await page.keyboard.up("Space");
  await expect(video).toHaveJSProperty("paused", true);
});

// Simulate Safari's native media/remote APIs, without claiming to exercise
// a physical AirPlay receiver. The real React player and preferences run.
test.describe("native HLS playback lifecycle", () => {
  test.skip(
    process.env.ACCESS_MODE !== "public",
    "fixture playback requires public access",
  );

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("auto-skip", "true");
      const probe: PlayerProbe = {
        loads: 0,
        time: 0,
        wireless: false,
        remoteState: "disconnected",
        visibility: "visible",
        width: 1920,
        height: 1080,
        paused: true,
        wakeLocks: 0,
        releasedWakeLocks: 0,
      };
      window.playerProbe = probe;
      const remote = new EventTarget();
      Object.defineProperty(remote, "state", {
        get: () => probe.remoteState,
      });
      Object.defineProperty(document, "visibilityState", {
        get: () => probe.visibility,
      });
      Object.defineProperties(HTMLMediaElement.prototype, {
        canPlayType: {
          value: (type: string) => (type.includes("mpegurl") ? "probably" : ""),
        },
        remote: { get: () => remote },
        currentTime: {
          get: () => probe.time,
          set: (time: number) => {
            probe.time = time;
          },
        },
        duration: { get: () => 120 },
        readyState: { get: () => 4 },
        paused: { get: () => probe.paused },
        load: {
          value: function (this: HTMLMediaElement) {
            probe.loads += 1;
            if (this.getAttribute("src")) {
              queueMicrotask(() =>
                this.dispatchEvent(new Event("loadedmetadata")),
              );
            }
          },
        },
        play: {
          value: function (this: HTMLMediaElement) {
            probe.paused = false;
            this.dispatchEvent(new Event("play"));
            this.dispatchEvent(new Event("playing"));
            return Promise.resolve();
          },
        },
      });
      Object.defineProperties(HTMLVideoElement.prototype, {
        videoWidth: { get: () => probe.width },
        videoHeight: { get: () => probe.height },
        webkitCurrentPlaybackTargetIsWireless: {
          get: () => probe.wireless,
        },
        requestVideoFrameCallback: { value: () => 1 },
        cancelVideoFrameCallback: { value: () => {} },
      });
      Object.defineProperty(navigator, "wakeLock", {
        value: {
          request: async () => {
            probe.wakeLocks += 1;
            const sentinel = new EventTarget();
            return Object.assign(sentinel, {
              release: async () => {
                probe.releasedWakeLocks += 1;
                sentinel.dispatchEvent(new Event("release"));
              },
            });
          },
        },
      });
    });
    await page.route("**/media/*.m3u8", (route) =>
      route.fulfill({
        contentType: "application/vnd.apple.mpegurl",
        headers: { "access-control-allow-origin": "*" },
        body: [
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:10",
          "#EXTINF:10,",
          "first.ts",
          "#EXTINF:10,",
          "second.ts",
          "#EXT-X-CUE-OUT:10",
          "#EXTINF:10,",
          "ad.ts",
          "#EXT-X-CUE-IN",
          "#EXTINF:10,",
          "last.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"),
      }),
    );
    await page.route("**/media/*.ts", (route) =>
      route.fulfill({
        contentType: "video/mp2t",
        headers: { "access-control-allow-origin": "*" },
        body: "",
      }),
    );
    await page.goto("/en/watch/fixture/1001/1");
    await expect(page.locator("#auto-skip")).toBeChecked();
    await expect(page.locator("video")).toHaveAttribute(
      "src",
      /bullet-train\.m3u8$/,
    );
    // Verify that a real parsed ad range works locally before checking that
    // remote playback suppresses it.
    await page.evaluate(() => {
      window.playerProbe.time = 25;
      document.querySelector("video")?.dispatchEvent(new Event("timeupdate"));
    });
    await expect
      .poll(() => page.evaluate(() => window.playerProbe.time))
      .toBe(30);
  });

  test("preferences and metadata preserve the native source and position", async ({
    page,
  }) => {
    const loads = await page.evaluate(() => window.playerProbe.loads);
    await page.locator("#auto-skip").click();
    await expect(page.locator("#auto-skip")).not.toBeChecked();
    await page.locator("#auto-skip").click();
    await expect(page.locator("#auto-skip")).toBeChecked();

    await page.evaluate(() => {
      window.playerProbe.width = 1080;
      window.playerProbe.height = 1920;
      document
        .querySelector("video")
        ?.dispatchEvent(new Event("loadedmetadata"));
    });
    await expect(
      page.getByText("Short-burst mode", { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.playerProbe.loads))
      .toBe(loads);
    expect(await page.evaluate(() => window.playerProbe.time)).toBe(30);
    await expect(page.locator("video")).toHaveAttribute(
      "x-webkit-airplay",
      "allow",
    );
    await expect(page.locator("video")).toHaveAttribute("src", /\.m3u8$/);
  });

  for (const target of ["webkit", "remote-api"] as const) {
    test(`${target} transitions suspend auto-seek and release the screen lock`, async ({
      page,
    }) => {
      const loads = await page.evaluate(() => window.playerProbe.loads);
      await expect
        .poll(() => page.evaluate(() => window.playerProbe.wakeLocks))
        .toBe(1);
      await page.evaluate((kind) => {
        const video = document.querySelector("video");
        if (!video) throw new Error("Missing player");
        window.playerProbe.time = 25;
        if (kind === "webkit") {
          window.playerProbe.wireless = true;
          video.dispatchEvent(
            new Event("webkitcurrentplaybacktargetiswirelesschanged"),
          );
        } else {
          window.playerProbe.remoteState = "connecting";
          video.remote.dispatchEvent(new Event("connecting"));
          window.playerProbe.remoteState = "connected";
          video.remote.dispatchEvent(new Event("connect"));
        }
        window.playerProbe.visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        video.dispatchEvent(new Event("timeupdate"));
      }, target);
      await page.locator("#auto-skip").click();
      await page.locator("#auto-skip").click();
      await expect(page.locator("#auto-skip")).toBeChecked();
      await expect
        .poll(() => page.evaluate(() => window.playerProbe.releasedWakeLocks))
        .toBe(1);
      expect(await page.evaluate(() => window.playerProbe.time)).toBe(25);
      expect(await page.evaluate(() => window.playerProbe.loads)).toBe(loads);

      await page.evaluate(() => {
        const video = document.querySelector("video");
        if (!video) throw new Error("Missing player");
        window.playerProbe.wireless = false;
        window.playerProbe.remoteState = "disconnected";
        window.playerProbe.visibility = "visible";
        video.dispatchEvent(
          new Event("webkitcurrentplaybacktargetiswirelesschanged"),
        );
        video.remote.dispatchEvent(new Event("disconnect"));
        document.dispatchEvent(new Event("visibilitychange"));
        video.dispatchEvent(new Event("timeupdate"));
      });
      await expect
        .poll(() => page.evaluate(() => window.playerProbe.time))
        .toBe(30);
      expect(await page.evaluate(() => window.playerProbe.loads)).toBe(loads);
      await expect(page.locator("video")).toHaveAttribute("src", /\.m3u8$/);
    });
  }

  test("pre-mutes before ad boundary, restores on seeked, and releases mute on AirPlay", async ({
    page,
  }) => {
    // Settle the beforeEach skip at t=30 so the initial mute guard releases cleanly
    await page.evaluate(() => {
      document.querySelector("video")?.dispatchEvent(new Event("seeked"));
    });
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector("video")?.muted ?? true),
      )
      .toBe(false);

    // Move to the pre-mute window (start=20, pre-mute=0.28s -> 19.72..19.84s)
    await page.evaluate(() => {
      const video = document.querySelector("video");
      if (!video) throw new Error("Missing player");
      window.playerProbe.time = 19.8;
      video.dispatchEvent(new Event("timeupdate"));
    });
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector("video")?.muted ?? false),
      )
      .toBe(true);
    expect(await page.evaluate(() => window.playerProbe.time)).toBe(19.8);

    // Advance into pre-roll window (start - 0.16s -> 19.84s): jumps to 30 and keeps muted until seeked
    await page.evaluate(() => {
      const video = document.querySelector("video");
      if (!video) throw new Error("Missing player");
      window.playerProbe.time = 19.9;
      video.dispatchEvent(new Event("timeupdate"));
    });
    await expect
      .poll(() => page.evaluate(() => window.playerProbe.time))
      .toBe(30);
    expect(
      await page.evaluate(() => document.querySelector("video")?.muted),
    ).toBe(true);

    // Dispatch seeked outside ad range -> mute guard restores user's unmuted state
    await page.evaluate(() => {
      document.querySelector("video")?.dispatchEvent(new Event("seeked"));
    });
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector("video")?.muted ?? true),
      )
      .toBe(false);

    // Re-enter pre-mute window and switch to AirPlay -> mute must release immediately
    await page.evaluate(() => {
      const video = document.querySelector("video");
      if (!video) throw new Error("Missing player");
      window.playerProbe.time = 19.8;
      video.dispatchEvent(new Event("timeupdate"));
    });
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector("video")?.muted ?? false),
      )
      .toBe(true);

    await page.evaluate(() => {
      const video = document.querySelector("video");
      if (!video) throw new Error("Missing player");
      window.playerProbe.wireless = true;
      video.dispatchEvent(
        new Event("webkitcurrentplaybacktargetiswirelesschanged"),
      );
    });
    await expect
      .poll(() =>
        page.evaluate(() => document.querySelector("video")?.muted ?? true),
      )
      .toBe(false);
  });
});

test.describe("hls.js pLoader ad stripping", () => {
  test.skip(
    process.env.ACCESS_MODE !== "public",
    "fixture playback requires public access",
  );

  test("strips VOD ad segments before hls.js fetches them so ad segments are never requested", async ({
    page,
  }) => {
    const requestedSegments: string[] = [];
    const mainSps = [
      0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0,
      0x44, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xf0, 0x3c,
      0x60, 0xc6, 0x58,
    ];
    const tsBytes = Buffer.from(
      buildSyntheticTsSegment({
        spsBytes: mainSps,
        ppsBytes: [0x68, 0xeb, 0xe3, 0x11],
      }),
    );

    await page.addInitScript(() => {
      localStorage.setItem("auto-skip", "true");
    });

    await page.route("**/media/*.m3u8", (route) =>
      route.fulfill({
        contentType: "application/vnd.apple.mpegurl",
        headers: { "access-control-allow-origin": "*" },
        body: [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-TARGETDURATION:10",
          "#EXT-X-MEDIA-SEQUENCE:0",
          "#EXT-X-CUE-OUT:10",
          "#EXTINF:10,",
          "preroll-ad.ts",
          "#EXT-X-CUE-IN",
          "#EXT-X-DISCONTINUITY",
          "#EXTINF:10,",
          "first.ts",
          "#EXT-X-DISCONTINUITY",
          "#EXT-X-CUE-OUT:10",
          "#EXTINF:10,",
          "midroll-ad.ts",
          "#EXT-X-CUE-IN",
          "#EXT-X-DISCONTINUITY",
          "#EXTINF:10,",
          "last.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"),
      }),
    );

    await page.route("**/media/*.ts", (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const fileName = pathname.split("/").pop() ?? pathname;
      requestedSegments.push(fileName);
      return route.fulfill({
        contentType: "video/mp2t",
        headers: { "access-control-allow-origin": "*" },
        body: tsBytes,
      });
    });

    const consoleMessages: string[] = [];
    page.on("console", (msg) => {
      consoleMessages.push(`[${msg.type()}] ${msg.text()}`);
    });
    page.on("pageerror", (err) => {
      consoleMessages.push(`[pageerror] ${err.message}`);
    });

    await page.goto("/en/watch/fixture/1001/1");
    await expect(page.locator("#auto-skip")).toBeChecked();

    await expect
      .poll(() => requestedSegments.includes("first.ts"), { timeout: 10_000 })
      .toBe(true);
    await expect
      .poll(() => requestedSegments.includes("last.ts"), { timeout: 10_000 })
      .toBe(true);

    expect(
      requestedSegments,
      `Console:\n${consoleMessages.join("\n")}`,
    ).not.toContain("preroll-ad.ts");
    expect(
      requestedSegments,
      `Console:\n${consoleMessages.join("\n")}`,
    ).not.toContain("midroll-ad.ts");
  });

  test("normalizes restored and persisted watch progress between original and stripped timelines", async ({
    page,
  }) => {
    const requestedSegments: string[] = [];
    const mainSps = [
      0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0,
      0x44, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xf0, 0x3c,
      0x60, 0xc6, 0x58,
    ];
    const tsBytes = Buffer.from(
      buildSyntheticTsSegment({
        spsBytes: mainSps,
        ppsBytes: [0x68, 0xeb, 0xe3, 0x11],
      }),
    );

    await page.addInitScript(() => {
      localStorage.setItem("auto-skip", "true");
      const progressState = {
        beaconPayloads: [] as Array<{
          url: string;
          body: Record<string, unknown>;
        }>,
        time: 0,
      };
      (
        window as unknown as {
          __progressSyncProbe: typeof progressState;
        }
      ).__progressSyncProbe = progressState;

      Object.defineProperties(HTMLMediaElement.prototype, {
        currentTime: {
          configurable: true,
          get: () => progressState.time,
          set: (next: number) => {
            progressState.time = next;
          },
        },
        duration: {
          configurable: true,
          get: () => 20,
        },
        readyState: {
          configurable: true,
          get: () => 4,
        },
      });

      navigator.sendBeacon = (url: string | URL, data?: BodyInit | null) => {
        if (typeof data === "string") {
          try {
            progressState.beaconPayloads.push({
              url: String(url),
              body: JSON.parse(data) as Record<string, unknown>,
            });
          } catch {
            // ignore non-JSON beacons
          }
        }
        return true;
      };
    });

    await page.route("**/api/auth/get-session", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          session: {
            id: "sess-1",
            userId: "user-1",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
          user: {
            id: "user-1",
            email: "agent@example.com",
            name: "Agent",
            emailVerified: true,
            isAnonymous: false,
          },
        }),
      }),
    );

    await page.route("**/api/history*", (route) => {
      if (route.request().method() === "GET") {
        // Saved original-timeline position 15s (5s into first.ts after 10s preroll)
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            epIndex: 0,
            progress: 15,
            duration: 40,
          }),
        });
      }
      return route.fulfill({ status: 200, body: "OK" });
    });

    await page.route("**/media/*.m3u8", (route) =>
      route.fulfill({
        contentType: "application/vnd.apple.mpegurl",
        headers: { "access-control-allow-origin": "*" },
        body: [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-TARGETDURATION:10",
          "#EXT-X-MEDIA-SEQUENCE:0",
          "#EXT-X-CUE-OUT:10",
          "#EXTINF:10,",
          "preroll-ad.ts",
          "#EXT-X-CUE-IN",
          "#EXT-X-DISCONTINUITY",
          "#EXTINF:10,",
          "first.ts",
          "#EXT-X-DISCONTINUITY",
          "#EXT-X-CUE-OUT:10",
          "#EXTINF:10,",
          "midroll-ad.ts",
          "#EXT-X-CUE-IN",
          "#EXT-X-DISCONTINUITY",
          "#EXTINF:10,",
          "last.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"),
      }),
    );

    await page.route("**/media/*.ts", (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const fileName = pathname.split("/").pop() ?? pathname;
      requestedSegments.push(fileName);
      return route.fulfill({
        contentType: "video/mp2t",
        headers: { "access-control-allow-origin": "*" },
        body: tsBytes,
      });
    });

    await page.goto("/en/watch/fixture/1001/1");
    await expect(page.locator("#auto-skip")).toBeChecked();

    // Wait for pLoader to process the stripped playlist before verifying restored time
    await expect
      .poll(() => requestedSegments.includes("first.ts"), { timeout: 10_000 })
      .toBe(true);

    // Original progress 15s maps to stripped 5s (15 - 10s preroll)
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __progressSyncProbe: { time: number };
              }
            ).__progressSyncProbe.time,
        ),
      )
      .toBe(5);

    // Advance to stripped 12s (2s into last.ts = original 32s after 10s preroll + 10s midroll)
    // and trigger pagehide beacon -> persisted progress must be original-timeline 32s / 40s
    await page.evaluate(() => {
      const video = document.querySelector("video");
      if (!video) throw new Error("Missing player");
      video.currentTime = 12;
      window.dispatchEvent(new Event("pagehide"));
    });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __progressSyncProbe: {
                  beaconPayloads: Array<{
                    url: string;
                    body: Record<string, unknown>;
                  }>;
                };
              }
            ).__progressSyncProbe.beaconPayloads.find(
              (entry) => entry.url === "/api/history",
            )?.body,
        ),
      )
      .toMatchObject({
        progress: 32,
        duration: 40,
      });
  });
});

function createTsPacket(pid: number, payload: number[], pusi = true): number[] {
  const packet = new Array<number>(188).fill(0xff);
  packet[0] = 0x47;
  packet[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
  packet[2] = pid & 0xff;
  packet[3] = 0x10;
  for (let index = 0; index < payload.length && index + 4 < 188; index++) {
    packet[4 + index] = payload[index];
  }
  return packet;
}

function buildSyntheticTsSegment(options: {
  spsBytes: number[];
  ppsBytes: number[];
}): Uint8Array {
  // PAT (PID 0x0000 -> Program 1 -> PMT PID 0x1000)
  const patSection = [
    0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xf0,
    0x00, 0x00, 0x00, 0x00, 0x00,
  ];
  // PMT (PID 0x1000 -> Video H.264 PID 0x0100, Audio AAC PID 0x0101)
  const pmtSection = [
    0x00, 0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00, 0xf0,
    0x00, 0x1b, 0xe1, 0x00, 0xf0, 0x00, 0x0f, 0xe1, 0x01, 0xf0, 0x00, 0x00,
    0x00, 0x00, 0x00,
  ];
  // PES + Annex B SPS (NAL 7) + PPS (NAL 8)
  const pesHeader = [0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x00, 0x00];
  const videoPayload = [
    ...pesHeader,
    0x00,
    0x00,
    0x00,
    0x01,
    ...options.spsBytes,
    0x00,
    0x00,
    0x00,
    0x01,
    ...options.ppsBytes,
  ];
  // PES + ADTS AAC header (48kHz stereo LC)
  const audioPayload = [
    0x00, 0x00, 0x01, 0xc0, 0x00, 0x00, 0x80, 0x00, 0x00, 0xff, 0xf1, 0x50,
    0x80, 0x01, 0xff, 0xfc,
  ];

  const bytes = [
    ...createTsPacket(0x0000, patSection, true),
    ...createTsPacket(0x1000, pmtSection, true),
    ...createTsPacket(0x0100, videoPayload, true),
    ...createTsPacket(0x0101, audioPayload, true),
  ];
  return new Uint8Array(bytes);
}

test.describe("ad skip accuracy and timeline calibration", () => {
  test("avoids partial skips on explicit #EXT-X-CUE-IN and avoids overshooting on unclosed VOD #EXT-X-CUE-OUT", () => {
    const cueInPlaylist = [
      "#EXTM3U",
      "#EXTINF:10,",
      "main-0.ts",
      "#EXT-X-CUE-OUT:10",
      "#EXTINF:5.3,",
      "ad-0.ts",
      "#EXTINF:5.3,",
      "ad-1.ts",
      "#EXT-X-CUE-IN",
      "#EXTINF:10,",
      "main-1.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const cueInRanges = parseAdSkipRangesFromPlaylistText(cueInPlaylist);
    expect(cueInRanges).toHaveLength(1);
    expect(cueInRanges[0].start).toBeCloseTo(10, 3);
    expect(cueInRanges[0].end).toBeCloseTo(20.6, 3);

    const unclosedVodPlaylist = [
      "#EXTM3U",
      "#EXTINF:20,",
      "main-0.ts",
      "#EXT-X-DISCONTINUITY",
      "#EXT-X-CUE-OUT",
      "#EXTINF:6,",
      "ad-0.ts",
      "#EXTINF:6,",
      "ad-1.ts",
      "#EXT-X-DISCONTINUITY",
      "#EXTINF:100,",
      "main-1.ts",
      "#EXTINF:100,",
      "main-2.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const unclosedVodRanges =
      parseAdSkipRangesFromPlaylistText(unclosedVodPlaylist);
    expect(unclosedVodRanges).toEqual([{ start: 20, end: 32 }]);
  });

  test("detects structural foreign-directory and repeated ad blocks while preventing baseline poisoning and PPS-only false positives", async () => {
    // High-profile 1080p-like SPS vs Baseline 720p-like SPS
    const mainSps = [
      0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0,
      0x44, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xf0, 0x3c,
      0x60, 0xc6, 0x58,
    ];
    const adSps = [
      0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40, 0x00,
      0x00, 0x03, 0x00, 0x40, 0x00, 0x00, 0x0f, 0x03, 0xc6, 0x0c, 0x65, 0x80,
    ];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      const isAd = url.includes("/20260423/ad/") || url.includes("same-dir-ad");
      const chunkVariant = url.includes("main-b") ? 0x22 : 0x11;
      const segmentBytes = buildSyntheticTsSegment({
        spsBytes: isAd ? adSps : mainSps,
        // Main content varies PPS bytes across discontinuity chunks while keeping SPS identical
        ppsBytes: isAd
          ? [0x68, 0xce, 0x3c, 0x80]
          : [0x68, 0xeb, 0xe3, chunkVariant],
      });
      return new Response(Buffer.from(segmentBytes), {
        status: 206,
        headers: {
          "Content-Range": `bytes 0-${segmentBytes.byteLength - 1}/${
            isAd ? 900_000 : 300_000
          }`,
        },
      });
    };

    try {
      const playlist = [
        "#EXTM3U",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-a-0.ts",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-a-1.ts",
        "#EXT-X-DISCONTINUITY",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-a-2.ts",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-a-3.ts",
        "#EXT-X-DISCONTINUITY",
        // 10-segment foreign-directory ad block ending with a 0.76s tail segment (20.235s total)
        "#EXTINF:2.0,",
        "https://cdn.example.com/20260423/ad/hls/ad-0.ts",
        "#EXTINF:2.0,",
        "https://cdn.example.com/20260423/ad/hls/ad-1.ts",
        "#EXTINF:2.0,",
        "https://cdn.example.com/20260423/ad/hls/ad-2.ts",
        "#EXTINF:2.0,",
        "https://cdn.example.com/20260423/ad/hls/ad-3.ts",
        "#EXTINF:2.0,",
        "https://cdn.example.com/20260423/ad/hls/ad-4.ts",
        "#EXTINF:2.0,",
        "https://cdn.example.com/20260423/ad/hls/ad-5.ts",
        "#EXTINF:2.0,",
        "https://cdn.example.com/20260423/ad/hls/ad-6.ts",
        "#EXTINF:2.0,",
        "https://cdn.example.com/20260423/ad/hls/ad-7.ts",
        "#EXTINF:3.475,",
        "https://cdn.example.com/20260423/ad/hls/ad-8.ts",
        "#EXTINF:0.76,",
        "https://cdn.example.com/20260423/ad/hls/ad-9.ts",
        "#EXT-X-DISCONTINUITY",
        // Subsequent main-content discontinuity blocks with different PPS hash
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-b-0.ts",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-b-1.ts",
        "#EXT-X-DISCONTINUITY",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-b-2.ts",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-b-3.ts",
        "#EXT-X-DISCONTINUITY",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-a-4.ts",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-a-5.ts",
        "#EXT-X-ENDLIST",
      ].join("\n");

      // Even when playbackTime is 60.235 (right after the 10-segment ad block),
      // the baseline is not poisoned and main-b blocks are not falsely skipped.
      const ranges = await parseAdSkipRangesFromPlaylistTextWithSideChannel(
        playlist,
        {
          playlistUrl: "https://cdn.example.com/20250723/main/hls/index.m3u8",
          playbackTime: 60.235,
          enableMediaFingerprintProbe: true,
        },
      );

      expect(ranges).toHaveLength(1);
      expect(ranges[0].start).toBeCloseTo(40, 3);
      expect(ranges[0].end).toBeCloseTo(60.235, 3);

      // Also verify same-directory ad at playbackTime = 0 with 15 segments (>12) and a 0.8s tail segment
      const sameDirAdSegments: string[] = [];
      for (let index = 0; index < 14; index++) {
        sameDirAdSegments.push("#EXTINF:2.0,");
        sameDirAdSegments.push(
          `https://cdn.example.com/20250723/main/hls/same-dir-ad-${index}.ts`,
        );
      }
      sameDirAdSegments.push("#EXTINF:0.8,");
      sameDirAdSegments.push(
        "https://cdn.example.com/20250723/main/hls/same-dir-ad-14.ts",
      );

      const sameDirPlaylist = [
        "#EXTM3U",
        "#EXTINF:10,",
        "https://cdn.example.com/20250723/main/hls/main-a-0.ts",
        "#EXT-X-DISCONTINUITY",
        ...sameDirAdSegments,
        "#EXT-X-DISCONTINUITY",
        "#EXTINF:25,",
        "https://cdn.example.com/20250723/main/hls/main-a-1.ts",
        "#EXTINF:25,",
        "https://cdn.example.com/20250723/main/hls/main-a-2.ts",
        "#EXTINF:25,",
        "https://cdn.example.com/20250723/main/hls/main-a-3.ts",
        "#EXT-X-ENDLIST",
      ].join("\n");

      const startupRanges =
        await parseAdSkipRangesFromPlaylistTextWithSideChannel(
          sameDirPlaylist,
          {
            playlistUrl: "https://cdn.example.com/20250723/main/hls/index.m3u8",
            playbackTime: 0,
            enableMediaFingerprintProbe: true,
          },
        );
      expect(startupRanges).toHaveLength(1);
      expect(startupRanges[0].start).toBeCloseTo(10, 3);
      expect(startupRanges[0].end).toBeCloseTo(38.8, 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("calibrates partial timeline drift and converges fragment boundaries without losing raw playlist bounds", () => {
    const samples = new Map<string, FragmentTimelineSample>();

    // Initial playlist load before PTS demuxing
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=1:sn=10:url=seg10.ts",
      cc: 1,
      playlistStart: 1680,
      playlistEnd: 1688,
    });
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=2:sn=11:url=ad1.ts",
      cc: 2,
      playlistStart: 1688,
      playlistEnd: 1693,
    });

    // Media demuxing reveals +2.95s cumulative PTS drift at ad start
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=1:sn=10:url=seg10.ts",
      cc: 1,
      playlistStart: 1680,
      playlistEnd: 1688,
      mediaStart: 1682.95,
      mediaEnd: 1690.98,
    });
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=2:sn=11:url=ad1.ts",
      cc: 2,
      playlistStart: 1688,
      playlistEnd: 1693,
      mediaStart: 1690.95,
      mediaEnd: 1695.95,
    });

    // Subsequent playlist refresh after hls.js mutated frag.start in-place must not overwrite playlistStart
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=2:sn=11:url=ad1.ts",
      cc: 2,
      playlistStart: 1690.95,
      playlistEnd: 1695.95,
    });

    const index = buildTimelineSampleIndex(samples);
    // End of ad (1713s) is not buffered yet, but start (1688s) and first ad segment (1693s) are calibrated
    const partiallyCalibrated = mapSkipRangesToMediaTime(index, [
      { start: 1688, end: 1713 },
    ]);
    expect(partiallyCalibrated).toHaveLength(1);
    expect(partiallyCalibrated[0].calibrated).toBe(true);
    expect(partiallyCalibrated[0].start).toBeCloseTo(1690.95, 2);
    expect(partiallyCalibrated[0].end).toBeCloseTo(1715.95, 2);

    // Once the ad tail and post-ad main fragment are buffered, end converges to max(adEnd, postAdStart)
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=2:sn=15:url=ad5.ts",
      cc: 2,
      playlistStart: 1708,
      playlistEnd: 1713,
      mediaStart: 1710.95,
      mediaEnd: 1716.02,
    });
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=3:sn=16:url=seg16.ts",
      cc: 3,
      playlistStart: 1713,
      playlistEnd: 1720,
      mediaStart: 1715.96,
      mediaEnd: 1722.96,
    });

    const fullyCalibrated = mapSkipRangesToMediaTime(
      buildTimelineSampleIndex(samples),
      [{ start: 1688, end: 1713 }],
    );
    expect(fullyCalibrated[0].calibrated).toBe(true);
    expect(fullyCalibrated[0].end).toBeCloseTo(1716.02, 2);
  });

  test("strips VOD ad segments cleanly while preserving AES-128 implicit IVs, coalescing discontinuities, and leaving live streams intact", async () => {
    const encryptedVod = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:10",
      "#EXT-X-MEDIA-SEQUENCE:10",
      "#EXT-X-CUE-OUT:10",
      "#EXTINF:10,",
      "preroll-ad.ts",
      "#EXT-X-CUE-IN",
      "#EXT-X-DISCONTINUITY",
      '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
      "#EXTINF:10,",
      "main-0.ts",
      "#EXT-X-DISCONTINUITY",
      "#EXT-X-KEY:METHOD=NONE",
      "#EXT-X-CUE-OUT:10",
      "#EXTINF:5,",
      "mid-ad-0.ts",
      "#EXTINF:5,",
      "mid-ad-1.ts",
      "#EXT-X-CUE-IN",
      "#EXT-X-DISCONTINUITY",
      '#EXT-X-KEY:METHOD=AES-128,URI="main.key"',
      "#EXTINF:10,",
      "main-1.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const rewritten = await rewritePlaylistWithoutAds(encryptedVod, {
      playlistUrl: "https://cdn.example.com/hls/index.m3u8",
      enableMediaFingerprintProbe: false,
      stripAds: true,
    });

    expect(rewritten.stripped).toBe(true);
    expect(rewritten.strippedRanges).toHaveLength(2);
    expect(rewritten.strippedRanges[0]).toMatchObject({
      originalStart: 0,
      originalEnd: 10,
      strippedCutTime: 0,
      duration: 10,
    });
    expect(rewritten.strippedRanges[1]).toMatchObject({
      originalStart: 20,
      originalEnd: 30,
      strippedCutTime: 10,
      duration: 10,
    });
    expect(rewritten.remainingRawRanges).toEqual([]);

    const lines = rewritten.playlistText.split("\n");
    expect(lines).not.toContain("preroll-ad.ts");
    expect(lines).not.toContain("mid-ad-0.ts");
    expect(lines).not.toContain("mid-ad-1.ts");
    expect(lines).toContain("main-0.ts");
    expect(lines).toContain("main-1.ts");
    // No leading discontinuity before first kept segment; single discontinuity between main-0 and main-1
    expect(lines.indexOf("main-0.ts")).toBeGreaterThan(-1);
    expect(
      lines.slice(0, lines.indexOf("main-0.ts")).includes("#EXT-X-DISCONTINUITY"),
    ).toBe(false);
    expect(
      lines.filter((line) => line === "#EXT-X-DISCONTINUITY"),
    ).toHaveLength(1);
    // Implicit AES-128 IVs synthesized from original sequence numbers (11 = 0xb, 14 = 0xe)
    expect(rewritten.playlistText).toContain(
      `#EXT-X-KEY:METHOD=AES-128,URI="main.key",IV=0x${(11).toString(16).padStart(32, "0")}`,
    );
    expect(rewritten.playlistText).toContain(
      `#EXT-X-KEY:METHOD=AES-128,URI="main.key",IV=0x${(14).toString(16).padStart(32, "0")}`,
    );

    // Bidirectional time mapping
    expect(mapOriginalTimeToStrippedTime(5, rewritten.strippedRanges)).toBe(0);
    expect(mapOriginalTimeToStrippedTime(15, rewritten.strippedRanges)).toBe(5);
    expect(mapOriginalTimeToStrippedTime(25, rewritten.strippedRanges)).toBe(
      10,
    );
    expect(mapOriginalTimeToStrippedTime(35, rewritten.strippedRanges)).toBe(
      15,
    );
    expect(mapStrippedTimeToOriginalTime(0, rewritten.strippedRanges)).toBe(10);
    expect(mapStrippedTimeToOriginalTime(5, rewritten.strippedRanges)).toBe(15);
    expect(mapStrippedTimeToOriginalTime(15, rewritten.strippedRanges)).toBe(
      35,
    );

    // Live playlists (no #EXT-X-ENDLIST) must not be stripped
    const livePlaylist = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:10",
      "#EXTINF:10,",
      "seg-0.ts",
      "#EXT-X-CUE-OUT:10",
      "#EXTINF:10,",
      "ad-0.ts",
      "#EXT-X-CUE-IN",
      "#EXTINF:10,",
      "seg-1.ts",
    ].join("\n");
    const liveResult = stripSkipRangesFromPlaylistText(livePlaylist, [
      { start: 10, end: 20 },
    ]);
    expect(liveResult.stripped).toBe(false);
    expect(liveResult.playlistText).toBe(livePlaylist);
  });

  test("ignores unparsed fragments, aligns ad start to minEndPTS, and extrapolates preceding PTS drift", () => {
    // Unparsed hls.js fragments have start/end populated by alignSliding, but startPTS/endPTS undefined
    expect(
      getMediaBoundsFromFragment({
        start: 100,
        end: 110,
        duration: 10,
      }),
    ).toBeNull();

    // Immutable playlistOffset takes precedence over mutated start
    expect(
      getPlaylistBoundsFromFragment({
        playlistOffset: 100,
        start: 102.4,
        duration: 10,
      }),
    ).toEqual({ playlistStart: 100, playlistEnd: 110 });

    const parsedBounds = getMediaBoundsFromFragment({
      start: 590,
      end: 600,
      startPTS: 589.2,
      endPTS: 599.2,
      minEndPTS: 598.85,
    });
    expect(parsedBounds).toEqual({
      mediaStart: 589.2,
      mediaEnd: 599.2,
      mediaSafeEnd: 598.85,
    });

    const samples = new Map<string, FragmentTimelineSample>();
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=0:sn=59:url=main59.ts",
      cc: 0,
      playlistStart: 590,
      playlistEnd: 600,
      mediaStart: 589.2,
      mediaEnd: 599.2,
      mediaSafeEnd: 598.85,
    });
    upsertFragmentTimelineSample(samples, {
      key: "level=0:cc=1:sn=60:url=ad0.ts",
      cc: 1,
      playlistStart: 600,
      playlistEnd: 610,
      mediaStart: 599.2,
      mediaEnd: 609.2,
    });

    // Ad start aligns to earlier minEndPTS (598.85) so ad audio does not bleed during A/V tail gap
    const mappedAtBoundary = mapSkipRangesToMediaTime(
      buildTimelineSampleIndex(samples),
      [{ start: 600, end: 620 }],
    );
    expect(mappedAtBoundary[0].calibrated).toBe(true);
    expect(mappedAtBoundary[0].start).toBeCloseTo(598.85, 2);

    // Unbuffered ad range 30s ahead extrapolates preceding -0.8s PTS drift
    const extrapolated = mapSkipRangesToMediaTime(
      buildTimelineSampleIndex(samples),
      [{ start: 640, end: 660 }],
    );
    expect(extrapolated[0].calibrated).toBe(true);
    expect(extrapolated[0].start).toBeCloseTo(639.2, 2);
    expect(extrapolated[0].end).toBeCloseTo(659.2, 2);
  });

  test("resolves implicit #EXT-X-BYTERANGE offsets before stripping ad segments", () => {
    const byteRangeVod = [
      "#EXTM3U",
      "#EXT-X-VERSION:4",
      "#EXT-X-TARGETDURATION:10",
      "#EXTINF:10,",
      "#EXT-X-BYTERANGE:100@0",
      "bundle.ts",
      "#EXT-X-CUE-OUT:10",
      "#EXTINF:10,",
      "#EXT-X-BYTERANGE:150",
      "bundle.ts",
      "#EXT-X-CUE-IN",
      "#EXTINF:10,",
      "#EXT-X-BYTERANGE:200",
      "bundle.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const stripped = stripSkipRangesFromPlaylistText(
      byteRangeVod,
      [{ start: 10, end: 20 }],
      { playlistUrl: "https://cdn.example.com/hls/index.m3u8" },
    );

    expect(stripped.stripped).toBe(true);
    expect(stripped.playlistText).toContain("#EXT-X-BYTERANGE:100@0");
    // Final retained segment must retain its original byte offset (100 + 150 = 250)
    expect(stripped.playlistText).toContain("#EXT-X-BYTERANGE:200@250");
    expect(stripped.playlistText).not.toContain("#EXT-X-BYTERANGE:150");

    // Malformed leading implicit byte-range with no prior offset is left unstripped
    const malformedByteRangeVod = [
      "#EXTM3U",
      "#EXT-X-VERSION:4",
      "#EXT-X-TARGETDURATION:10",
      "#EXTINF:10,",
      "#EXT-X-BYTERANGE:100",
      "bundle.ts",
      "#EXTINF:10,",
      "#EXT-X-BYTERANGE:150",
      "bundle.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const unchanged = stripSkipRangesFromPlaylistText(
      malformedByteRangeVod,
      [{ start: 0, end: 10 }],
      { playlistUrl: "https://cdn.example.com/hls/index.m3u8" },
    );
    expect(unchanged.stripped).toBe(false);
    expect(unchanged.playlistText).toBe(malformedByteRangeVod);
  });

  test("enforces maxTotalProbeDurationMs on stalling fetches without poisoning fingerprint cache", async () => {
    const mainSps = [
      0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0,
      0x44, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xf0, 0x3c,
      0x60, 0xc6, 0x58,
    ];
    const adSps = [
      0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40, 0x00,
      0x00, 0x03, 0x00, 0x40, 0x00, 0x00, 0x0f, 0x03, 0xc6, 0x0c, 0x65, 0x80,
    ];

    const playlist = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:10",
      "#EXT-X-CUE-OUT:10",
      "#EXTINF:10,",
      "https://cdn.example.com/budget-test/cue-ad-0.ts",
      "#EXT-X-CUE-IN",
      "#EXT-X-DISCONTINUITY",
      "#EXTINF:35,",
      "https://cdn.example.com/budget-test/main-0.ts",
      "#EXTINF:35,",
      "https://cdn.example.com/budget-test/main-1.ts",
      "#EXT-X-DISCONTINUITY",
      "#EXTINF:5,",
      "https://cdn.example.com/budget-test/untagged-ad-0.ts",
      "#EXTINF:5,",
      "https://cdn.example.com/budget-test/untagged-ad-1.ts",
      "#EXT-X-DISCONTINUITY",
      "#EXTINF:35,",
      "https://cdn.example.com/budget-test/main-2.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const originalFetch = globalThis.fetch;
    try {
      // Phase 1: Stalling fetches must abort promptly at maxTotalProbeDurationMs
      globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const onAbort = () =>
            reject(new DOMException("Aborted", "AbortError"));
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
        });

      const startedAt = Date.now();
      const budgeted = await rewritePlaylistWithoutAds(playlist, {
        playlistUrl: "https://cdn.example.com/budget-test/index.m3u8",
        playbackTime: 0,
        enableMediaFingerprintProbe: true,
        maxTotalProbeDurationMs: 120,
        stripAds: true,
      });
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(800);
      expect(budgeted.stripped).toBe(true);
      expect(budgeted.playlistText).not.toContain("cue-ad-0.ts");
      expect(budgeted.hasUnprobedCandidates).toBe(true);

      // Phase 2: Background follow-up probe must still detect untagged-ad (cache not poisoned)
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = String(input);
        const isAd = url.includes("untagged-ad");
        const segmentBytes = buildSyntheticTsSegment({
          spsBytes: isAd ? adSps : mainSps,
          ppsBytes: isAd ? [0x68, 0xce, 0x3c, 0x80] : [0x68, 0xeb, 0xe3, 0x11],
        });
        return new Response(Buffer.from(segmentBytes), {
          status: 206,
          headers: {
            "Content-Range": `bytes 0-${segmentBytes.byteLength - 1}/${
              isAd ? 900_000 : 300_000
            }`,
          },
        });
      };

      const followUpRanges =
        await parseAdSkipRangesFromPlaylistTextWithSideChannel(playlist, {
          playlistUrl: "https://cdn.example.com/budget-test/index.m3u8",
          playbackTime: 0,
          enableMediaFingerprintProbe: true,
        });

      expect(followUpRanges).toEqual([
        { start: 0, end: 10 },
        { start: 80, end: 90 },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

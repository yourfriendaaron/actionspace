/**
 * The built workbench's stories, for the specs that open each one: ids from
 * `storybook-static/index.json` (read synchronously, since `test(...)`
 * registration runs before any hook) and the URL that opens a story in a
 * theme. `globals=theme:...` is Storybook 10's URL form for the toolbar
 * global the preview decorator reads.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

import { motionSettled } from "../../src/layout.js";
import { NO_BASELINE_TAG } from "../../src/stories/index.js";

const INDEX_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "storybook-static", "index.json");

const index = JSON.parse(readFileSync(INDEX_PATH, "utf8")) as {
  entries: Record<string, { id: string; type: string; importPath: string; tags?: string[] }>;
};

/** Every story, sorted by id; `docs` entries are not stories. */
const STORIES = Object.values(index.entries)
  .filter((entry) => entry.type === "story")
  .sort((a, b) => a.id.localeCompare(b.id));

/** Every story's id, sorted. */
export const STORY_IDS: readonly string[] = STORIES.map((entry) => entry.id);

/**
 * The stories `stories.spec.ts` holds this run: every story, or, when CI's
 * visual step names a file of ids in `WF_VISUAL_STORIES`
 * (`scripts/visual-stories.mjs`), the stories the change can move. An id the
 * build did not make is refused, so a stale list fails rather than runs less.
 */
export const SELECTED_STORY_IDS: readonly string[] = selected();

function selected(): readonly string[] {
  const listPath = process.env["WF_VISUAL_STORIES"];
  if (listPath === undefined || listPath === "") return STORY_IDS;
  const ids = readFileSync(listPath, "utf8").split("\n").filter((line) => line !== "");
  const unknown = ids.filter((id) => !STORY_IDS.includes(id));
  if (ids.length === 0 || unknown.length > 0) {
    throw new Error(`WF_VISUAL_STORIES names no story, or ones the build did not make: ${JSON.stringify(unknown)}`);
  }
  return ids;
}

/**
 * The ids of the stories the package ships (`./stories`): those whose file is
 * under `src/stories/`. The rest are the example page stories, kept here.
 */
export const SHIPPED_STORY_IDS: ReadonlySet<string> = new Set(
  STORIES.filter((entry) => entry.importPath.startsWith("./src/stories/")).map((entry) => entry.id),
);

/**
 * The ids of the stories tagged `NO_BASELINE_TAG` in the built index: they
 * render a kept story's markup, so `stories.spec.ts` takes no screenshot of
 * them and runs every other check.
 */
export const NO_BASELINE_STORY_IDS: ReadonlySet<string> = new Set(
  STORIES.filter((entry) => entry.tags?.includes(NO_BASELINE_TAG) === true).map((entry) => entry.id),
);

/**
 * The story's own frame in `theme`. The URL names a story, so the preview
 * applies its globals: `a11y.manual` turns the a11y addon's automatic axe
 * pass off (`showStory` sets the same global in the store, since its empty
 * preview names no story). The specs run the package's own engine where they
 * check axe.
 */
export function storyUrl(storyId: string, theme: string): string {
  return `/iframe.html?id=${storyId}&viewMode=story&globals=theme:${theme};a11y.manual:!true`;
}

/** Opens `storyId` in `theme` and waits until React rendered it, its play ended, its fonts loaded and its motion settled. */
export async function openStory(page: Page, storyId: string, theme: string): Promise<void> {
  await page.goto(storyUrl(storyId, theme));
  // The decorator's wrapper present means React rendered, not the loading frame.
  await page.waitForSelector("#storybook-root > *", { state: "attached" });
  await storyPlayed(page);
  await motionSettled(page);
}

/**
 * Waits until Storybook has run the story's play function to its end (or
 * failed it): the screen a play opens, a popover or a dialog, is drawn by
 * then. Its phases are Storybook's own `StoryRender` phases. Given `storyId`,
 * it waits for that story's own render, not a torn-down one before it.
 *
 * `completing` counts: the play has ended, and Storybook is waiting for the
 * page's animations to finish. That wait counts a scroll-driven animation (a
 * tab row's fade) as one that ends, so it runs to its 5 s cap on every story
 * with one; `motionSettled` is the wait the checks read, and it leaves those out.
 */
export async function storyPlayed(page: Page, storyId?: string): Promise<void> {
  const render = "window.__STORYBOOK_PREVIEW__?.currentRender";
  const own = storyId === undefined ? "" : `${render}?.id === ${JSON.stringify(storyId)} && !${render}.torndown && `;
  await page.waitForFunction(`${own}["completing", "completed", "afterEach", "finished", "errored", "aborted"].includes(${render}?.phase)`);
}

/**
 * What a story can leave behind outside its own root, read with no story
 * mounted: the root and body attributes, every node in the body but the
 * story's root (Storybook's own elements by id and child count, since its view
 * toggles their classes), the stylesheets in the head, web storage, focus and
 * scroll. A fresh preview reads the same with its story torn down, so a
 * difference is state a story left. It cannot read cookies, IndexedDB,
 * service workers or listeners on the document or window.
 */
const OUTSIDE_THE_STORY = `(() => {
  // Storybook's vision filter at rest, set on the body at a story's first render.
  const style = (value) => value.replace(/(^|;)\\s*filter: none;?/, "$1").trim();
  const attributes = (element) => [...element.attributes]
    .map((attribute) => attribute.name === "class" ? "class=" + [...element.classList].filter((name) => !name.startsWith("sb-")).sort().join(".")
      : attribute.name === "style" ? "style=" + style(attribute.value) : attribute.name + "=" + attribute.value)
    .filter((attribute) => attribute !== "style=")
    .sort().join(" ");
  const own = (element) => element.id.startsWith("storybook-") || [...element.classList].some((name) => name.startsWith("sb-"));
  // The highlight root is Storybook's, made at a story's first render.
  const body = [...document.body.children].filter((element) => element.id !== "storybook-highlights-root").map((element) =>
    own(element) ? element.tagName + "#" + element.id + "[" + element.querySelectorAll("*").length + "]" : element.outerHTML);
  const head = [...document.head.querySelectorAll("style, link[rel=stylesheet]")].map((element) => element.getAttribute("href") ?? element.textContent.length);
  return JSON.stringify({
    html: attributes(document.documentElement),
    body: attributes(document.body),
    nodes: body,
    head,
    storage: [Object.keys(localStorage).sort(), Object.keys(sessionStorage).sort()],
    focus: document.activeElement === null || document.activeElement === document.body,
    scroll: [scrollX, scrollY],
  });
})()`;

/** The preview with no story selected: what a story's teardown must leave. */
const EMPTY_PREVIEW = "/iframe.html?viewMode=story";

/** Each kept page's reading of the empty preview. */
const pristine = new WeakMap<Page, string>();

/**
 * Loads the empty preview on `page` at `viewport`, warm: every webfont loaded,
 * so no story placed after it measures text in a fallback font, and the a11y
 * addon's automatic pass off (`a11y.manual`) in the globals every story
 * shown in place reads. With no story selected, the preview applies no URL
 * globals, so they are set in the store.
 */
async function bootPreview(page: Page, viewport: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(viewport);
  await page.goto(EMPTY_PREVIEW);
  await page.waitForFunction(`window.__STORYBOOK_PREVIEW__?.storyStoreValue !== undefined && document.body.classList.contains("sb-show-nopreview")`);
  await page.evaluate(`(async () => {
    await Promise.all([...document.fonts].map((face) => face.load()));
    window.__STORYBOOK_PREVIEW__.storyStoreValue.userGlobals.update({ a11y: { manual: true } });
  })()`);
}

/**
 * Shows `storyId` in `theme` on a kept page at `viewport`, as
 * `page.goto(storyUrl(...))` shows it on a fresh one, and says how: "clean",
 * or the state the story before it left. The story before it is torn down
 * once no phase of it is pending (Storybook reloads the page to tear down a
 * pending one), focus, scroll and web storage are let go, and the page is
 * read outside any story. When it reads as the empty preview does, the story
 * renders in place through Storybook's own selection, as the manager selects
 * one, the same story in its next theme among them. When it does not, the
 * page boots the empty preview again, warm, and renders the story there.
 */
export async function showStory(page: Page, storyId: string, theme: string, viewport: { width: number; height: number }): Promise<string> {
  let known = pristine.get(page);
  if (known === undefined) {
    await bootPreview(page, viewport);
    known = (await page.evaluate(OUTSIDE_THE_STORY)) as string;
    pristine.set(page, known);
  }
  const why = (await page.evaluate(`(async () => {
    const preview = window.__STORYBOOK_PREVIEW__;
    // The check and the teardown share a task, so no phase starts between them.
    while (preview.currentRender?.isPending?.()) await new Promise((resolve) => setTimeout(resolve, 0));
    if (preview.currentRender !== undefined) await preview.teardownRender(preview.currentRender);
    document.activeElement?.blur?.();
    window.scrollTo(0, 0);
    // A fresh page's context starts with no web storage, and a reload keeps what a story wrote.
    localStorage.clear();
    sessionStorage.clear();
    const read = ${OUTSIDE_THE_STORY};
    if (read === ${JSON.stringify(known)}) return "clean";
    const now = JSON.parse(read), was = JSON.parse(${JSON.stringify(known)});
    return "left: " + JSON.stringify(Object.keys(now).filter((key) => JSON.stringify(now[key]) !== JSON.stringify(was[key])).map((key) => [key, was[key], now[key]]));
  })()`)) as string;
  if (why === "clean") {
    const size = page.viewportSize();
    if (size?.width !== viewport.width || size.height !== viewport.height) await page.setViewportSize(viewport);
  } else {
    await bootPreview(page, viewport);
  }
  await page.evaluate(`(() => {
    const preview = window.__STORYBOOK_PREVIEW__;
    preview.storyStoreValue.userGlobals.update({ theme: ${JSON.stringify(theme)} });
    preview.onSetCurrentStory({ storyId: ${JSON.stringify(storyId)}, viewMode: "story" });
  })()`);
  // The pointer starts on the page's top-left corner, which hovers whatever control sits there and opens its tooltip; off the page, it hovers nothing.
  await page.mouse.move(-1, -1);
  // The decorator's wrapper present means React rendered, not the loading frame.
  await page.waitForSelector("#storybook-root > *", { state: "attached" });
  await storyPlayed(page, storyId);
  return why;
}

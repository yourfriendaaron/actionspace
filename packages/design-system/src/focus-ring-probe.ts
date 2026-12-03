/**
 * The in-page focus-ring probe `expectPointerFocusRings`, `sweepFocusRings`
 * and `readFocusRing` (`./layout`, `DSN-29`) install, as a string: the
 * package's Playwright checks run in a test project whose lib has no DOM
 * types, and a string is evaluated as it is.
 *
 * `__asFocusRing(el)` lists the visible ring paint (an outline, a box-shadow
 * whose colour shows, a border whose colour shows) on the control, its
 * `::before` and `::after`, and, for an input or a switch, on the label it
 * focuses for (its next sibling's subtree), which is where Carbon's Checkbox,
 * RadioButton and Toggle draw their ring.
 *
 * `__asFocusSweep(scope, roving)` finds each visible control under `scope`
 * (the document when null), text fields aside, which keep their ring however
 * they are reached, and focuses it twice through `focus()`'s `focusVisible`
 * option: as a pointer focuses it and as the keyboard does. It reports, per
 * control, whether `:focus-visible` matched and the paint each focus added
 * over the control at rest. A control at `tabindex="-1"` is a programmatic
 * target and is skipped, unless it is a roving one: a menu item, a tab, an
 * option, a radio, or what `roving` selects. Transitions and animations are
 * held still while it runs, through a constructed stylesheet, which a page's
 * content security policy does not refuse, so a computed style is the end
 * state and not the first frame of a fade into it. It returns null when
 * `scope` selects nothing.
 *
 * `__asFocusRead(el)` reads one control as focus left it, for
 * `readFocusRing`: whether it holds focus, whether `:focus-visible` matched,
 * and the ring paint the focus adds, which is its paint now less its paint
 * once blurred. It then focuses the control again with the same
 * `focusVisible`, so the control ends focused as it was, with one blur and
 * focus event pair spent. A control that does not hold focus reads no ring.
 * Motion is held still as in the sweep. It returns null for no element or
 * the document's body.
 *
 * `__asFocusHolder()` names the element that holds focus, as the sweep names
 * a control, or returns null when nothing does (focus is on the body), and
 * `__asFocusOn(el)` names `el` and says whether it holds focus, for
 * `expectFocusOn`.
 */
export const FOCUS_RING_PROBE = `
(() => {
  if (window.__asFocusSweep) return;
  const STILL = "*, *::before, *::after { transition: none !important; animation: none !important; }";
  const holdStill = () => {
    const still = new CSSStyleSheet();
    still.replaceSync(STILL);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== still);
    };
  };
  const visibleColour = (c) => !(c === "transparent" || /rgba\\([^)]*,\\s*0\\)$/.test(c));
  const shadows = (s) => s === "none" ? [] : s.split(/,(?![^(]*\\))/).map((x) => x.trim()).filter((x) => {
    const colour = /rgba?\\([^)]*\\)/.exec(x);
    return colour === null ? true : visibleColour(colour[0]);
  });
  const paints = (node, tag) => {
    const out = [];
    for (const pseudo of [null, "::before", "::after"]) {
      const s = getComputedStyle(node, pseudo);
      if (pseudo !== null && (s.content === "none" || s.content === "normal")) continue;
      const at = tag + (pseudo ?? "");
      if (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 && visibleColour(s.outlineColor)) {
        out.push(at + " outline " + s.outlineWidth + " " + s.outlineColor);
      }
      for (const x of shadows(s.boxShadow)) out.push(at + " box-shadow " + x);
      for (const side of ["Top", "Right", "Bottom", "Left"]) {
        const w = parseFloat(s["border" + side + "Width"]);
        const c = s["border" + side + "Color"];
        if (w > 0 && s["border" + side + "Style"] !== "none" && visibleColour(c)) out.push(at + " border-" + side + " " + c);
      }
    }
    return out;
  };
  const labelled = (el) => el.matches("input, [role=switch]") && el.nextElementSibling !== null
    ? [el.nextElementSibling, ...el.nextElementSibling.querySelectorAll("*")]
    : [];
  window.__asFocusRing = (el) => {
    const out = paints(el, "control");
    labelled(el).forEach((node, i) => out.push(...paints(node, "label[" + i + "]")));
    return out;
  };
  const textEntry = (el) =>
    el.matches("textarea, select, [contenteditable=''], [contenteditable=true], [role=combobox]") ||
    (el.matches("input") && !el.matches("[type=checkbox], [type=radio], [type=button], [type=submit], [type=reset], [type=file], [type=range], [type=color]"));
  const name = (el) => {
    const label = el.getAttribute("aria-label") ?? el.labels?.[0]?.textContent ?? el.textContent ?? "";
    return el.tagName.toLowerCase() + (el.getAttribute("role") ? "[role=" + el.getAttribute("role") + "]" : "") +
      "." + String(el.className.baseVal ?? el.className).split(" ").filter(Boolean).slice(0, 3).join(".") +
      ' "' + label.trim().replace(/\\s+/g, " ").slice(0, 50) + '"';
  };
  const shown = (el) => {
    if (el.matches("input[type=checkbox], input[type=radio]")) {
      const label = el.nextElementSibling;
      return label !== null && label.checkVisibility();
    }
    // A skip link, out of sight until the keyboard reaches it, is no pointer's target.
    const box = el.getBoundingClientRect();
    return el.checkVisibility({ visibilityProperty: true }) && box.width > 1 && box.height > 1;
  };
  const ROVING = "[role=menuitem], [role=tab], [role=option], [role=radio]";
  window.__asFocusSweep = (scope, roving) => {
    const root = scope ? document.querySelector(scope) : document;
    if (root === null) return null;
    const rovingSelector = roving ? ROVING + ", " + roving : ROVING;
    const controls = [...root.querySelectorAll(
      "a[href], button, input, select, textarea, summary, [tabindex], [role=tab], [role=switch], [role=menuitem], [role=option], [role=button]",
    )].filter((el) => !el.disabled && !el.closest("[inert]") && shown(el) && !textEntry(el) && (
      el.getAttribute("tabindex") !== "-1" || el.matches(rovingSelector)
    ));
    const release = holdStill();
    const report = [];
    try {
      for (const el of controls) {
        document.activeElement?.blur?.();
        const rest = window.__asFocusRing(el);
        el.focus({ preventScroll: true, focusVisible: false });
        if (document.activeElement !== el) continue;
        const pointerVisible = el.matches(":focus-visible");
        const pointer = window.__asFocusRing(el).filter((p) => !rest.includes(p));
        el.blur();
        el.focus({ preventScroll: true, focusVisible: true });
        const keyboardVisible = el.matches(":focus-visible");
        const keyboard = window.__asFocusRing(el).filter((p) => !rest.includes(p));
        el.blur();
        report.push({ control: name(el), pointerVisible, keyboardVisible, pointer, keyboard });
      }
    } finally {
      release();
    }
    return report;
  };
  const holder = () => {
    const el = document.activeElement;
    return el === null || el === document.body || el === document.documentElement ? null : el;
  };
  window.__asFocusHolder = () => {
    const el = holder();
    return el === null ? null : name(el);
  };
  window.__asFocusOn = (el) => ({ control: name(el), focused: holder() === el });
  window.__asFocusRead = (el) => {
    if (el === null || el === document.body || el === document.documentElement) return null;
    if (document.activeElement !== el) return { control: name(el), focused: false, focusVisible: false, ring: [] };
    const release = holdStill();
    try {
      const focusVisible = el.matches(":focus-visible");
      const held = window.__asFocusRing(el);
      el.blur();
      const rest = window.__asFocusRing(el);
      el.focus({ preventScroll: true, focusVisible });
      return { control: name(el), focused: true, focusVisible, ring: held.filter((p) => !rest.includes(p)) };
    } finally {
      release();
    }
  };
})();
`;

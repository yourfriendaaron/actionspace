/**
 * Draft rescue: a dirty form is written to sessionStorage before a reload,
 * restored into the same form after it, then cleared; a password or a
 * `data-no-draft` or `data-secret` control never reaches storage.
 */

import { PasswordInput } from "@carbon/react";
import { Window } from "happy-dom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DRAFT_KEY_PREFIX,
  createDraftRegistry,
  type DraftForm,
  type DraftStorage,
} from "../src/live/drafts.js";
import { DesignSystemRefusal } from "../src/refusals.js";

interface TestInput {
  value: string;
  checked: boolean;
}

interface TestSelect {
  options: ArrayLike<{ selected: boolean; value: string }>;
}

interface TestElement {
  value: string;
  checked: boolean;
  addEventListener(type: string, listener: () => void): void;
}

let page: Window;
let storage: DraftStorage;

function buildForm(markup: string): DraftForm {
  // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is a literal in this file, never ingested input
  page.document.body.innerHTML = `<form>${markup}</form>`;
  const form = page.document.querySelector("form");
  if (form === null) throw new Error("the fixture form did not render");
  return form as unknown as DraftForm;
}

function field<T>(form: DraftForm, name: string): T {
  for (let index = 0; index < form.elements.length; index += 1) {
    const control = form.elements[index];
    if (control?.name === name) return control as unknown as T;
  }
  throw new Error(`the fixture has no control named ${name}`);
}

beforeEach(() => {
  page = new Window();
  storage = page.sessionStorage;
  page.sessionStorage.clear();
});

describe("a draft is its person's", () => {
  const markup = '<input name="payee" value="">';
  function rescue(person: string | undefined, typed: string): void {
    const form = buildForm(markup);
    const registry = createDraftRegistry({ storage, ...(person === undefined ? {} : { person }) });
    registry.register("invoice", form);
    field<TestInput>(form, "payee").value = typed;
    registry.snapshot();
  }
  function opened(person: string | undefined): string {
    const form = buildForm(markup);
    createDraftRegistry({ storage, ...(person === undefined ? {} : { person }) }).register("invoice", form);
    return field<TestInput>(form, "payee").value;
  }

  // Catches the next person at a shared browser given what the last one typed.
  it("restores for the same person, after a page that names nobody too, and never for another", () => {
    rescue("ada", "Marsh Lane Ltd");
    createDraftRegistry({ storage, person: "ada" }).sessionEnded();
    expect(opened(undefined)).toBe("");
    expect(opened("ada")).toBe("Marsh Lane Ltd");
    rescue("ada", "Marsh Lane Ltd");
    expect(opened("ben")).toBe("");
    expect(opened("ada"), "removed when Ben's page mounted the form").toBe("");
  });

  it("goes with the session when the page names no person", () => {
    rescue(undefined, "Marsh Lane Ltd");
    storage.setItem("theirs", "kept");
    createDraftRegistry({ storage }).sessionEnded();
    expect(opened(undefined)).toBe("");
    expect(storage.getItem("theirs")).toBe("kept");
  });

  // Catches a reload after the session ended keeping what the last person typed for whoever signs in next.
  it("keeps nothing typed before the session ended when the page names no person, and what a later form holds", () => {
    const registry = createDraftRegistry({ storage });
    const before = buildForm(markup);
    registry.register("invoice", before);
    field<TestInput>(before, "payee").value = "Marsh Lane Ltd";
    registry.sessionEnded();
    registry.snapshot();
    expect(opened(undefined)).toBe("");
    const after = buildForm(markup);
    registry.register("invoice", after);
    field<TestInput>(after, "payee").value = "Harbour Ltd";
    registry.snapshot();
    expect(opened(undefined)).toBe("Harbour Ltd");
  });

  // Catches a page still naming the last person giving their draft to whoever signed in from another tab.
  it("restores nothing on a page that outlived its session, and keeps the draft for its person's next page", () => {
    rescue("ada", "Marsh Lane Ltd");
    const registry = createDraftRegistry({ storage, person: "ada" });
    registry.sessionEnded();
    const form = buildForm(markup);
    registry.register("invoice", form);
    expect(field<TestInput>(form, "payee").value).toBe("");
    expect(opened("ada")).toBe("Marsh Lane Ltd");
  });

  it("reads the person from the page's root", () => {
    vi.stubGlobal("document", { getElementById: () => ({ dataset: { personId: "ada" } }) });
    rescue(undefined, "Marsh Lane Ltd");
    vi.unstubAllGlobals();
    expect(opened("ada")).toBe("Marsh Lane Ltd");
  });
});

describe("a dirty form survives a reload", () => {
  it("snapshots before the reload, restores into the same form, then clears", () => {
    const form = buildForm(
      '<input name="title" value="Untitled"><textarea name="notes">first</textarea>',
    );
    const registry = createDraftRegistry({ storage });
    const unregister = registry.register("invoice", form);
    field<TestInput>(form, "title").value = "Quarterly report";
    expect(registry.isDirty()).toBe(true);

    registry.snapshot();
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toContain("Quarterly report");
    unregister();

    // The next document mounts the same form empty, as a reload does.
    const reloaded = buildForm(
      '<input name="title" value="Untitled"><textarea name="notes">first</textarea>',
    );
    const next = createDraftRegistry({ storage });
    next.register("invoice", reloaded);

    expect(field<TestInput>(reloaded, "title").value).toBe("Quarterly report");
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toBeNull();
    // Restored, never saved input is dirty: a second reload must keep it.
    expect(next.isDirty()).toBe(true);
  });

  // Catches a form whose controls carry only an id losing its input on a reload.
  it("keys a control with no name by its id", () => {
    const form = buildForm('<input id="title" value="Untitled"><input value="no key">');
    const registry = createDraftRegistry({ storage });
    const unregister = registry.register("invoice", form);
    const [titled, unkeyed] = [form.elements[0], form.elements[1]] as unknown as TestInput[];
    if (titled === undefined || unkeyed === undefined) throw new Error("the fixture form lost a control");
    titled.value = "Quarterly report";
    unkeyed.value = "typed";
    registry.snapshot();
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).not.toContain("typed");
    unregister();

    const reloaded = buildForm('<input id="other" value=""><input id="title" value="Untitled">');
    createDraftRegistry({ storage }).register("invoice", reloaded);
    expect((reloaded.elements[1] as unknown as TestInput).value).toBe("Quarterly report");
    expect((reloaded.elements[0] as unknown as TestInput).value).toBe("");
  });

  it("re-snapshots restored input on a second reload before the user types", () => {
    const form = buildForm('<input name="title" value="Untitled">');
    const registry = createDraftRegistry({ storage });
    registry.register("invoice", form);
    field<TestInput>(form, "title").value = "Quarterly report";
    registry.snapshot();

    const reloaded = buildForm('<input name="title" value="Untitled">');
    const next = createDraftRegistry({ storage });
    next.register("invoice", reloaded);
    expect(field<TestInput>(reloaded, "title").value).toBe("Quarterly report");
    expect(next.isDirty()).toBe(true);

    // The stored draft is cleared by the restore; a reload before the user
    // types must write it again rather than lose it.
    next.snapshot();
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toContain("Quarterly report");

    const again = buildForm('<input name="title" value="Untitled">');
    createDraftRegistry({ storage }).register("invoice", again);
    expect(field<TestInput>(again, "title").value).toBe("Quarterly report");
  });

  it("keeps restored input dirty when the same form detaches and re-registers, as StrictMode does", () => {
    const form = buildForm('<input name="title" value="Untitled">');
    const before = createDraftRegistry({ storage });
    before.register("invoice", form);
    field<TestInput>(form, "title").value = "Quarterly report";
    before.snapshot();

    const reloaded = buildForm('<input name="title" value="Untitled">');
    const registry = createDraftRegistry({ storage });
    const detach = registry.register("invoice", reloaded);
    detach();
    registry.register("invoice", reloaded);
    expect(field<TestInput>(reloaded, "title").value).toBe("Quarterly report");
    expect(registry.isDirty()).toBe(true);
  });

  it("does not snapshot a form nobody has changed", () => {
    const form = buildForm('<input name="title" value="Untitled">');
    const registry = createDraftRegistry({ storage });
    registry.register("invoice", form);
    registry.snapshot();
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toBeNull();
  });

  it("restores checkboxes and a multiple select", () => {
    const markup =
      '<input type="checkbox" name="agree"><select name="size" multiple><option value="s">S</option><option value="m">M</option><option value="l">L</option></select>';
    const form = buildForm(markup);
    const registry = createDraftRegistry({ storage });
    registry.register("prefs", form);
    field<TestInput>(form, "agree").checked = true;
    const select = field<TestSelect>(form, "size");
    select.options[0]!.selected = false;
    select.options[1]!.selected = true;
    select.options[2]!.selected = true;
    registry.snapshot();

    const reloaded = buildForm(markup);
    createDraftRegistry({ storage }).register("prefs", reloaded);
    expect(field<TestInput>(reloaded, "agree").checked).toBe(true);
    const restored = field<TestSelect>(reloaded, "size");
    const selected = Array.from(restored.options)
      .filter((option) => option.selected)
      .map((option) => option.value);
    expect(selected).toEqual(["m", "l"]);
  });
});

describe("a React-controlled form", () => {
  it("restores through the native setter, which React's own value tracker does not intercept", () => {
    const form = buildForm('<input name="title" value="Untitled">');
    const input = form.elements[0] as unknown as TestElement;
    // React tracks a controlled control with its own `value` property; a
    // direct assignment stops there. The prototype's setter is the write the
    // next render reads.
    Object.defineProperty(input, "value", {
      configurable: true,
      get: () => "Untitled",
      set: () => {},
    });
    const events: string[] = [];
    input.addEventListener("input", () => events.push("input"));

    storage.setItem(
      `${DRAFT_KEY_PREFIX}invoice`,
      JSON.stringify([{ name: "title", value: "Quarterly report" }]),
    );
    createDraftRegistry({ storage }).register("invoice", form);

    const native = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value");
    expect(native?.get?.call(input)).toBe("Quarterly report");
    expect(events).toEqual(["input"]);
  });

  it("fires input and change for a select and a checkbox", () => {
    const form = buildForm(
      '<input type="checkbox" name="agree"><select name="size"><option value="s">S</option><option value="m">M</option></select>',
    );
    const checkbox = form.elements[0] as unknown as TestElement;
    const select = form.elements[1] as unknown as TestElement;
    const events: string[] = [];
    checkbox.addEventListener("input", () => events.push("check:input"));
    checkbox.addEventListener("change", () => events.push("check:change"));
    select.addEventListener("input", () => events.push("select:input"));
    select.addEventListener("change", () => events.push("select:change"));

    storage.setItem(
      `${DRAFT_KEY_PREFIX}prefs`,
      JSON.stringify([
        { name: "agree", value: "on", checked: true },
        { name: "size", value: "m" },
      ]),
    );
    createDraftRegistry({ storage }).register("prefs", form);

    expect(checkbox.checked).toBe(true);
    expect(select.value).toBe("m");
    expect(events).toEqual(["check:input", "check:change", "select:input", "select:change"]);
  });
});

describe("a React-controlled checkable", () => {
  it("clicks a restored checkbox or radio instead of setting checked", () => {
    for (const type of ["checkbox", "radio"] as const) {
      const clicks: string[] = [];
      const control = {
        tagName: "INPUT",
        type,
        name: "choice",
        value: "on",
        checked: false,
        closest: () => null,
        click() {
          clicks.push(type);
          this.checked = !this.checked;
        },
      };
      const form = { elements: [control] } as unknown as DraftForm;
      storage.setItem(
        `${DRAFT_KEY_PREFIX}prefs`,
        JSON.stringify([{ name: "choice", value: "on", checked: true }]),
      );
      createDraftRegistry({ storage }).register("prefs", form);

      expect(control.checked).toBe(true);
      expect(clicks).toEqual([type]);
    }
  });
});

describe("what a snapshot never carries", () => {
  it("leaves a password, a hidden field, a data-no-draft and a data-secret control out", () => {
    const markup =
      '<input name="email" value="old@example.com">' +
      '<input type="password" name="password" value="">' +
      '<input name="secret" value="visible" data-no-draft>' +
      '<div data-no-draft><input name="oneTimeCode" value=""></div>' +
      '<input name="apiKey" value="" data-secret>' +
      '<div data-secret><input name="apiSecret" value=""></div>' +
      '<input type="hidden" name="csrf" value="original-token">';
    const form = buildForm(markup);
    const registry = createDraftRegistry({ storage });
    registry.register("sign-in", form);
    field<TestInput>(form, "email").value = "new@example.com";
    field<TestInput>(form, "password").value = "hunter2";
    field<TestInput>(form, "secret").value = "changed-secret";
    field<TestInput>(form, "oneTimeCode").value = "123456";
    field<TestInput>(form, "apiKey").value = "sk-live-abcdef";
    field<TestInput>(form, "apiSecret").value = "shh-9876";
    field<TestInput>(form, "csrf").value = "changed-token";
    registry.snapshot();

    const stored = storage.getItem(`${DRAFT_KEY_PREFIX}sign-in`) ?? "";
    expect(stored).toContain("new@example.com");
    expect(stored).not.toContain("hunter2");
    expect(stored).not.toContain("changed-secret");
    expect(stored).not.toContain("123456");
    expect(stored).not.toContain("sk-live-abcdef");
    expect(stored).not.toContain("shh-9876");
    expect(stored).not.toContain("changed-token");

    const reloaded = buildForm(markup);
    createDraftRegistry({ storage }).register("sign-in", reloaded);
    expect(field<TestInput>(reloaded, "email").value).toBe("new@example.com");
    expect(field<TestInput>(reloaded, "password").value).toBe("");
    expect(field<TestInput>(reloaded, "secret").value).toBe("visible");
    expect(field<TestInput>(reloaded, "oneTimeCode").value).toBe("");
    expect(field<TestInput>(reloaded, "apiKey").value).toBe("");
    expect(field<TestInput>(reloaded, "apiSecret").value).toBe("");
    expect(field<TestInput>(reloaded, "csrf").value).toBe("original-token");
  });

  it("leaves out a revealed Carbon PasswordInput and a field autocomplete names a secret", () => {
    // Carbon starts in the given type, so `type: "text"` renders the revealed state.
    const revealed = renderToStaticMarkup(
      createElement(PasswordInput, { id: "pw", name: "password", labelText: "Password", type: "text" }),
    );
    expect(revealed).toMatch(/<input[^>]*type="text"/);
    const markup =
      '<input name="email" value="">' +
      revealed +
      '<input name="newPassword" autocomplete="new-password" value="">' +
      '<input name="code" autocomplete="section-login One-Time-Code" value="">';
    const form = buildForm(markup);
    const registry = createDraftRegistry({ storage });
    registry.register("sign-in", form);
    field<TestInput>(form, "email").value = "ada@example.com";
    field<TestInput>(form, "password").value = "hunter2";
    field<TestInput>(form, "newPassword").value = "correct-horse";
    field<TestInput>(form, "code").value = "123456";
    registry.snapshot();

    const stored = storage.getItem(`${DRAFT_KEY_PREFIX}sign-in`) ?? "";
    expect(stored).toContain("ada@example.com");
    expect(stored).not.toContain("hunter2");
    expect(stored).not.toContain("correct-horse");
    expect(stored).not.toContain("123456");
  });

  it("leaves out a card's number, security code and expiry, and a secret select or textarea", () => {
    const markup =
      '<input name="holder" autocomplete="cc-name" value="">' +
      '<input name="card" autocomplete="cc-number" value="">' +
      '<input name="csc" autocomplete="billing CC-CSC" value="">' +
      '<input name="expiry" autocomplete="cc-exp" value="">' +
      '<input name="month" autocomplete="cc-exp-month" value="">' +
      '<select name="year" autocomplete="cc-exp-year"><option value="">Year</option><option value="2031">2031</option></select>' +
      '<textarea name="code" autocomplete="one-time-code"></textarea>' +
      '<select name="plan" autocomplete="off"><option value="">Plan</option><option value="annual">Annual</option></select>';
    const form = buildForm(markup);
    const registry = createDraftRegistry({ storage });
    registry.register("pay", form);
    field<TestInput>(form, "holder").value = "Ada Lovelace";
    field<TestInput>(form, "card").value = "4242424242424242";
    field<TestInput>(form, "csc").value = "737";
    field<TestInput>(form, "expiry").value = "12/30";
    field<TestInput>(form, "month").value = "11";
    field<TestInput>(form, "year").value = "2031";
    field<TestInput>(form, "code").value = "918273";
    field<TestInput>(form, "plan").value = "annual";
    registry.snapshot();

    const stored = storage.getItem(`${DRAFT_KEY_PREFIX}pay`) ?? "";
    expect(stored).toContain("Ada Lovelace");
    expect(stored).toContain("annual");
    expect(stored).not.toContain("4242424242424242");
    expect(stored).not.toContain("737");
    expect(stored).not.toContain("12/30");
    expect(stored).not.toContain('"11"');
    expect(stored).not.toContain("2031");
    expect(stored).not.toContain("918273");
  });

  it("is not dirty when only a password was typed", () => {
    const form = buildForm('<input type="password" name="password" value="">');
    const registry = createDraftRegistry({ storage });
    registry.register("sign-in", form);
    field<TestInput>(form, "password").value = "hunter2";
    expect(registry.isDirty()).toBe(false);
    registry.snapshot();
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}sign-in`)).toBeNull();
  });
});

describe("markSaved", () => {
  it("makes the current values the clean baseline and drops the saved draft", () => {
    const onSaved = vi.fn();
    const form = buildForm('<input name="title" value="Untitled">');
    const registry = createDraftRegistry({ storage, onSaved });
    registry.register("invoice", form);
    const title = field<TestInput>(form, "title");
    title.value = "Quarterly report";
    registry.snapshot();
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).not.toBeNull();

    registry.markSaved("invoice");
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(registry.isDirty()).toBe(false);
    expect(storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toBeNull();

    title.value = "Annual report";
    expect(registry.isDirty()).toBe(true);
  });
});

describe("the form id", () => {
  it("must be a stable, non-empty name", () => {
    const form = buildForm('<input name="title">');
    const registry = createDraftRegistry({ storage });
    expect(() => registry.register("", form)).toThrow(DesignSystemRefusal);
    expect(() => registry.register("  ", form)).toThrow(DesignSystemRefusal);
    expect(() => registry.register(" invoice", form)).toThrow(DesignSystemRefusal);
  });
});

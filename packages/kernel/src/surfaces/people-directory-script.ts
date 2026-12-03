/**
 * The invite form's people directory script, served same-origin as
 * `DIRECTORY_SCRIPT_PATH` (`script-src 'self'`; no inline script). It is a
 * progressive enhancement: without it the field is a plain address field and
 * the invite works as typed.
 *
 * - Two or more characters typed, after a short pause, read the directory
 *   search route named by the field's `data-directory-src` (`connect-src
 *   'self'`), and fill the field's `<datalist>` with one option per person:
 *   the value is the address, the label "Name, address".
 * - Choosing an option puts its address in the field; the form's hidden
 *   `display_name` then holds that person's name. Any other value clears it,
 *   so a name is never sent with an address it was not offered for.
 * - A refusal, a failure or a degraded answer leaves the list empty; a
 *   degraded answer stops further reads for the page's life.
 * - Every value is set through the DOM's `value` and `label` properties, never
 *   parsed as markup (`SEC-07`).
 */
export const PEOPLE_DIRECTORY_SCRIPT = `"use strict";
(() => {
  const input = document.querySelector("input[data-directory-src]");
  if (!(input instanceof HTMLInputElement) || input.form === null) return;
  const list = input.list;
  const name = input.form.elements.namedItem("display_name");
  const src = input.getAttribute("data-directory-src");
  if (list === null || !(name instanceof HTMLInputElement) || src === null) return;
  let offered = new Map();
  let timer;
  let pending;
  let stopped = false;
  const key = () => input.value.trim().toLowerCase();
  const settleName = () => {
    name.value = offered.get(key()) ?? "";
  };
  const read = async (text) => {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    try {
      const response = await fetch(src + "?q=" + encodeURIComponent(text), {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) return;
      const body = await response.json();
      if (body.degraded === true) stopped = true;
      const people = Array.isArray(body.people) ? body.people : [];
      const options = [];
      const next = new Map();
      for (const person of people) {
        if (typeof person.name !== "string" || typeof person.address !== "string") continue;
        const option = document.createElement("option");
        option.value = person.address;
        option.label = person.name + ", " + person.address;
        options.push(option);
        next.set(person.address.toLowerCase(), person.name);
      }
      offered = next;
      list.replaceChildren(...options);
      settleName();
    } catch {
      // Aborted by a newer read, or the route did not answer: the field stays plain.
    }
  };
  input.addEventListener("input", () => {
    settleName();
    clearTimeout(timer);
    const text = input.value.trim();
    if (stopped || text.length < 2 || offered.has(key())) return;
    timer = setTimeout(() => void read(text), 200);
  });
})();
`;

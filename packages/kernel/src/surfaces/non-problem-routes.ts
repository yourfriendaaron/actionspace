/**
 * The kernel routes whose refusal is not a problem document (`ERR-01`,
 * `ERR-06`): the OAuth protocol endpoints, which answer in their RFC's
 * `{ "error": … }` shape, and the pages a browser navigates to or posts a
 * form to, which answer a refusal as a page. Every other refusal the kernel
 * app gives is `application/problem+json`.
 *
 * An adopter's test of its own composed kernel reads this list instead of
 * typing it out, keeping the entries whose route its app mounts: an optional
 * area's routes are listed here whether or not a composition serves them.
 * The kernel's own test holds the list to what the app answers, so an entry
 * no refusal uses, or a refusal no entry names, fails there.
 */

import { AGENT_REGISTRY_PAGE_ACTIONS, AGENT_REGISTRY_PAGE_PATH } from "./agent-registry-page.js";
import {
  ADMIN_AUDIT_PATH,
  ADMIN_HOME_ALIAS_PATH,
  ADMIN_HOME_PATH,
  ADMIN_SETTINGS_PATH,
} from "./admin-shell.js";
import { AUTHORIZATION_ACTIONS, AUTHORIZATION_PAGE_PATH, AUTHORIZATION_PEOPLE_PATH } from "./authorization-page.js";
import { DISPLAYS_PAGE_ACTIONS, DISPLAYS_PAGE_PATH } from "./displays-page.js";
import { FREEZE_PAGE_ACTIONS, FREEZE_PAGE_PATH } from "./freeze-page.js";
import { INBOX_PATH } from "./inbox-page.js";
import { MODEL_CREDENTIALS_PAGE_ACTIONS, MODEL_CREDENTIALS_PAGE_PATH } from "./model-credentials-page.js";
import { DEVICE_AUTHORIZATION_PATH } from "./protocol-device.js";
import { SIGN_OUT_PATH } from "./sign-out-page.js";
import { SPEND_PAGE_ACTIONS, SPEND_PAGE_PATH } from "./spend-page.js";

export interface NonProblemRoute {
  readonly method: "GET" | "POST";
  /** The route as the app mounts it, a parameter written `:name`. */
  readonly path: string;
  /** `oauth`: a JSON body with a string `error` member. `page`: an HTML page. */
  readonly kind: "oauth" | "page";
  readonly reason: string;
}

const OAUTH = "the OAuth endpoint answers in its RFC's error shape (ERR-01)";
const PAGE = "a page a browser navigates to answers its refusal as a page";
const FORM = "a page's form post answers its refusal as a page";

const oauth = (method: NonProblemRoute["method"], path: string, reason = OAUTH): NonProblemRoute => ({ method, path, kind: "oauth", reason });
const page = (path: string): NonProblemRoute => ({ method: "GET", path, kind: "page", reason: PAGE });
const forms = (actions: Readonly<Record<string, string>>): NonProblemRoute[] =>
  Object.values(actions).map((path) => ({ method: "POST", path, kind: "page", reason: FORM }));

const routes: NonProblemRoute[] = [
  oauth("GET", "/authorize"),
  oauth("POST", "/authorize"),
  oauth("GET", "/authorize/callback", "the sign-in callback ends the authorization request in RFC 6749's error shape"),
  oauth("POST", "/token"),
  oauth("POST", "/revoke"),
  oauth("POST", DEVICE_AUTHORIZATION_PATH),
  page(ADMIN_HOME_PATH),
  page(ADMIN_HOME_ALIAS_PATH),
  page(ADMIN_AUDIT_PATH),
  page(ADMIN_SETTINGS_PATH),
  page(AUTHORIZATION_PAGE_PATH),
  page(`${AUTHORIZATION_PEOPLE_PATH}/:subject`),
  ...forms(AUTHORIZATION_ACTIONS),
  page(DISPLAYS_PAGE_PATH),
  ...forms(DISPLAYS_PAGE_ACTIONS),
  page(SPEND_PAGE_PATH),
  ...forms(SPEND_PAGE_ACTIONS),
  page(FREEZE_PAGE_PATH),
  ...forms(FREEZE_PAGE_ACTIONS),
  page(MODEL_CREDENTIALS_PAGE_PATH),
  ...forms(MODEL_CREDENTIALS_PAGE_ACTIONS),
  page(AGENT_REGISTRY_PAGE_PATH),
  ...forms(AGENT_REGISTRY_PAGE_ACTIONS),
  page(INBOX_PATH),
  page(`${INBOX_PATH}/:id`),
  ...forms({ confirm: `${INBOX_PATH}/:id/confirm`, decline: `${INBOX_PATH}/:id/decline` }),
  page("/mandates/:id/sign"),
  ...forms({ sign: "/mandates/:id/sign" }),
  { method: "POST", path: SIGN_OUT_PATH, kind: "page", reason: "the sign-out form post answers its refusal as a page" },
];

export const NON_PROBLEM_ROUTES: readonly NonProblemRoute[] = Object.freeze(routes.map((route) => Object.freeze(route)));
